import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { VideoDraft } from "@/types/news";
import {
    canCarryOutroAudio, clamp, EXPORT_MAX_SCENE_DURATION_SEC, fpsToGopFrames, fpsToTrackTimescale, frameDurationSec, frameToTime, getActiveSourceCrop, getAudioSampleCount,
    getSceneMediaSpans, getTimelineStructure, materializeVisibleExportScenes, MAX_OUTRO_DURATION_SEC, rationalFromFloat, rationalToFfmpegRate,
    resolveEffectiveSceneMedia, resolveExportRationalFps, resolveOutroAudioFadeSec, resolveOutroCarryPlayableDur,
    resolveQuantizedExportTimeline, timeToFrame, wrapMediaTime,
} from "@/types/news";
import { extractIngestMediaId } from "@/utils/idUtils";
import { VIDEO_FORMAT_CONFIGS } from "@/config/omnichannel";
import {
    assertDiskHeadroom, CACHE_DIR, computeExportVbvCeiling, createFfmpegProgressListener, createFileWebStream,
    createNdjsonResponse, fileExists, getFilterComplexScriptFlag, getWorkerThreadCount, guardLocalMediaRoute,
    handleRouteError, HttpRouteError, jsonNoStore, probeMediaFile, resolveAndPinCachedVideo, SAFE_EXPORT_ID_RE,
    spawnExec, sweepStaleExportFiles, withExportSlot,
} from "@/lib/server/videoMedia";
import { buildAssSubtitles, buildAudioFadeFilters, buildBroadcastAudioMasterFilter, escapeFfmpegFilterPath } from "@/lib/server/ffmpegFilters";
import {
    build45ProgressBarYExpr, buildGlobalMotionFilters, buildOutroMotionFilters, buildProgressBarFilters, buildSceneFilterStages,
    isValidEmblemMeta, isValidSlashMeta, isValidWordmarkMeta, OV_SCALE_FLAGS, OVERLAY_OUTPUT_TAIL, shouldAllocateLoopAudioPad,
} from "@/lib/server/ffmpegSceneGraph";
import type { ExportMotionManifest } from "@/app/admin/utils/exportMotionSprites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_EXPORT_UPLOAD_BYTES = 550 * 1024 * 1024;
const MAX_DRAFT_JSON_BYTES = 10 * 1024 * 1024;
const MAX_ASSET_BLOB_BYTES = 25 * 1024 * 1024;
const MAX_TIMELINE_EXPORT_SEC = 600;
const LOOP_EPSILON_SEC = 0.05;
const DEMUX_HEADROOM_SEC = 0.05;
const withDemuxHeadroom = (start: number, take: number, srcDur: number): string =>
    Math.min(take + DEMUX_HEADROOM_SEC, Math.max(0.05, srcDur - start)).toFixed(6);
const badRequest = (error: string) => jsonNoStore({ error }, 400);

const probeVideoInfo = async (filePath: string, signal?: AbortSignal) => {
    const probe = await probeMediaFile(filePath, { signal });
    if (!probe.probeOk) {
        throw new HttpRouteError(probe.probeError ? `Unable to inspect media: ${probe.probeError}` : "Unable to inspect media file.", 422);
    }
    const { durationSec, hasAudio, mediaInfo } = probe;
    const rational = mediaInfo.fpsNum && mediaInfo.fpsDen
        ? { num: mediaInfo.fpsNum, den: mediaInfo.fpsDen }
        : rationalFromFloat(mediaInfo.exactFps || 30, 30);
    return {
        width: mediaInfo.width, height: mediaInfo.height, duration: durationSec || 60,
        hasAudio, rational,
        fps: mediaInfo.exactFps, isHdr: mediaInfo.isHdr, videoBitrate: mediaInfo.videoBitrate,
    };
};

const resolveImageExt = (mime: string): string =>
    mime === "image/jpeg" || mime === "image/jpg" ? ".jpg" : mime === "image/webp" ? ".webp" : ".png";

const clampOffset = (raw: number | undefined, maxDur: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.min(n, Math.max(0, maxDur - LOOP_EPSILON_SEC)) : 0;
};

/** Streams a completed broadcast MP4 once and unlinks it on stream close (`unlinkOnClose: true`). */
export async function GET(request: Request) {
    const blocked = guardLocalMediaRoute(request, "Server export unavailable on serverless.");
    if (blocked) return blocked;
    const id = extractIngestMediaId(request.url) || "";
    if (!SAFE_EXPORT_ID_RE.test(id)) return badRequest("Invalid export id");
    const filePath = path.join(CACHE_DIR, path.basename(id));
    const servingPath = `${filePath}.serving`;
    try {
        await fs.promises.rename(filePath, servingPath);
    } catch {
        return jsonNoStore({ error: "Export file not found or already downloaded" }, 404);
    }
    const stat = await fs.promises.stat(servingPath).catch(() => null);
    if (!stat?.isFile()) {
        await fs.promises.unlink(servingPath).catch(() => {});
        return jsonNoStore({ error: "Export file not found or already downloaded" }, 404);
    }

    return new Response(createFileWebStream(servingPath, { unlinkOnClose: true }), {
        status: 200,
        headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(stat.size),
            "Content-Disposition": `attachment; filename="${path.basename(id)}"`,
            "Cache-Control": "no-store",
        },
    });
}

/** Renders the multi-scene timeline via native FFmpeg (`libx264` + `48kHz AAC`) with live NDJSON progress telemetry. */
export async function POST(request: Request) {
    const blocked = guardLocalMediaRoute(request, "Server-side FFmpeg MP4 export is unavailable on serverless deployments. Use PNG Overlays (.ZIP) or run the studio locally.");
    if (blocked) return blocked;

    const wantsNdjson = Boolean(request.headers.get("accept")?.includes("application/x-ndjson"));
    let streamedCleanupOwned = false;
    const tempFiles: string[] = [];
    const releasePins: Array<() => void> = [];
    const releaseAllPins = () => {
        while (releasePins.length) releasePins.pop()?.();
    };
    let tempSeq = 0;
    const uid = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    void sweepStaleExportFiles();

    const writeTempBuffer = async (buf: Buffer, ext: string): Promise<string> => {
        const p = path.join(CACHE_DIR, `exp-${uid}-${tempSeq++}${ext}`);
        tempFiles.push(p);
        await fs.promises.writeFile(p, buf);
        return p;
    };

    const cleanupTemps = async () => {
        await Promise.all(tempFiles.map((f) => fs.promises.unlink(f).catch(() => { })));
        tempFiles.length = 0;
    };

    try {
        const contentLength = Number(request.headers.get("content-length") || 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_EXPORT_UPLOAD_BYTES) {
            return jsonNoStore({ error: "Export payload exceeds 550MB upload limit" }, 413);
        }

        let formData: FormData;
        try { formData = await request.formData(); } catch { return badRequest("Invalid multipart export form data"); }
        const draftRaw = formData.get("draft");
        if (typeof draftRaw !== "string") return badRequest("Missing draft payload");
        if (draftRaw.length > MAX_DRAFT_JSON_BYTES) return jsonNoStore({ error: "Draft payload exceeds 10MB limit" }, 413);

        let totalFormBytes = draftRaw.length;
        for (const [key, val] of formData.entries()) {
            if (val instanceof Blob) {
                totalFormBytes += val.size;
                if (!key.startsWith("sceneMedia_") && val.size > MAX_ASSET_BLOB_BYTES) {
                    return jsonNoStore({ error: `Asset ${key} exceeds 25MB limit` }, 413);
                }
                if (totalFormBytes > MAX_EXPORT_UPLOAD_BYTES) {
                    return jsonNoStore({ error: "Export payload exceeds 550MB upload limit" }, 413);
                }
            }
        }

        let draft: VideoDraft;
        try { draft = JSON.parse(draftRaw) as VideoDraft; } catch { return badRequest("Invalid draft JSON payload"); }
        if (!draft || typeof draft !== "object") return badRequest("Invalid draft payload");

        const format = typeof draft.aspectRatio === "string" && Object.hasOwn(VIDEO_FORMAT_CONFIGS, draft.aspectRatio)
            ? VIDEO_FORMAT_CONFIGS[draft.aspectRatio]
            : undefined;
        if (!format) return badRequest("Unsupported video aspect ratio");

        const rawScenes = Array.isArray(draft.scenes) ? draft.scenes : [];
        if ((!rawScenes.length && !draft.enableOutro) || !rawScenes.every((s) => s && typeof s === "object")) {
            return badRequest("No valid timeline scenes to export");
        }
        if (rawScenes.length > 25) return badRequest("Timeline exceeds maximum 25 scenes per export");
        const scenes = materializeVisibleExportScenes(rawScenes);
        const expectedSceneCount = scenes.length;

        const pinnedMaster = await resolveAndPinCachedVideo(draft.videoUrl);
        if (!pinnedMaster) return badRequest("Master video must be uploaded to the studio first.");
        releasePins.push(pinnedMaster.unpin);
        const masterPath = pinnedMaster.path;

        const pinnedScenePathsByUrl = new Map<string, string>();
        for (let i = 0; i < scenes.length; i++) {
            const s = scenes[i]!;
            const rawCustomBlob = formData.get(`sceneMedia_${i}`);
            const hasUploadBlob = rawCustomBlob instanceof Blob && rawCustomBlob.size > 0;
            if (hasUploadBlob || s.mediaType === "image") continue;
            const effMedia = resolveEffectiveSceneMedia(scenes, s);
            if (!effMedia.mediaUrl?.startsWith("/api/video/ingest") || effMedia.mediaUrl === draft.videoUrl) continue;
            if (pinnedScenePathsByUrl.has(effMedia.mediaUrl)) continue;
            const pinnedScene = await resolveAndPinCachedVideo(effMedia.mediaUrl);
            if (!pinnedScene) {
                return badRequest(`Custom scene video for scene ${i + 1} is missing from studio cache — please re-upload or relink it.`);
            }
            releasePins.push(pinnedScene.unpin);
            pinnedScenePathsByUrl.set(effMedia.mediaUrl, pinnedScene.path);
        }

        const parseOverlayFieldMap = (
            fieldName: string,
            blobPrefix: string,
            allowNegative: boolean,
            required: boolean
        ): { ok: true; blobs: Blob[]; keyIdx: number[] } | { ok: false; error: string } => {
            const raw = formData.get(fieldName);
            if (typeof raw !== "string" || !raw.trim()) {
                return required ? { ok: false, error: `Missing or invalid ${fieldName} payload` } : { ok: true, blobs: [], keyIdx: [] };
            }
            let parsed: number[] | null = null;
            try {
                const arr = JSON.parse(raw) as unknown;
                const minVal = allowNegative ? -1 : 0;
                if (Array.isArray(arr) && arr.length === expectedSceneCount && arr.every((n) => typeof n === "number" && Number.isInteger(n) && n >= minVal)) {
                    parsed = arr as number[];
                }
            } catch { /* handled below */ }
            if (!parsed) return { ok: false, error: `${required ? "Missing or invalid" : "Invalid"} ${fieldName} payload` };

            const blobs: Blob[] = [];
            const localByClient = new Map<number, number>();
            const keyIdx: number[] = [];
            for (const uIdx of parsed) {
                if (uIdx < 0) { keyIdx.push(-1); continue; }
                let local = localByClient.get(uIdx);
                if (local === undefined) {
                    const blob = formData.get(`${blobPrefix}${uIdx}`);
                    if (!(blob instanceof Blob) || blob.size === 0) return { ok: false, error: `Missing ${blobPrefix}${uIdx}` };
                    local = blobs.length;
                    blobs.push(blob);
                    localByClient.set(uIdx, local);
                }
                keyIdx.push(local);
            }
            return { ok: true, blobs, keyIdx };
        };

        const overlayParsed = parseOverlayFieldMap("overlayMap", "overlay_u", false, true);
        if (!overlayParsed.ok) return badRequest(overlayParsed.error);
        const uniqueOverlayBlobs = overlayParsed.blobs;
        const sceneOverlayKeyIdx = overlayParsed.keyIdx;

        const headingParsed = parseOverlayFieldMap("headingOverlayMap", "headingOverlay_u", true, false);
        if (!headingParsed.ok) return badRequest(headingParsed.error);
        const uniqueHeadingBlobs = headingParsed.blobs;
        const sceneHeadingKeyIdx = headingParsed.keyIdx;

        let motionManifest: ExportMotionManifest = {};
        const manifestRaw = formData.get("motionManifest");
        if (typeof manifestRaw === "string" && manifestRaw.trim()) {
            try { motionManifest = JSON.parse(manifestRaw) as ExportMotionManifest; } catch { /* ignore malformed manifest */ }
        }

        const runExportPipeline = async (
            signal: AbortSignal,
            onProgress?: (evt: { stage: string; percent: number; speed?: string; etaSec?: number }) => void
        ): Promise<{ outPath: string; exportId: string; sizeBytes: number }> => {
            await fs.promises.mkdir(CACHE_DIR, { recursive: true });
            await assertDiskHeadroom();
            onProgress?.({ stage: "PREPARING TIMELINE & MOTION GRAPHICS...", percent: 20 });

            const probeCache = new Map<string, ReturnType<typeof probeVideoInfo>>();
            const getCachedProbe = (filePath: string) => {
                let pending = probeCache.get(filePath);
                if (!pending) { pending = probeVideoInfo(filePath, signal); probeCache.set(filePath, pending); }
                return pending;
            };
            const masterInfo = await getCachedProbe(masterPath);
            const rawMasterCrop = getActiveSourceCrop({ ...draft, sourceMediaInfo: draft.sourceMediaInfo });
            const validMasterCrop = rawMasterCrop
                && rawMasterCrop.x + rawMasterCrop.width <= masterInfo.width
                && rawMasterCrop.y + rawMasterCrop.height <= masterInfo.height
                && (rawMasterCrop.width < masterInfo.width || rawMasterCrop.height < masterInfo.height)
                ? rawMasterCrop
                : undefined;

            const { width: W, height: H } = format;
            const is45 = draft.aspectRatio === "4:5";
            const is916 = draft.aspectRatio === "9:16";
            const exportFps = resolveExportRationalFps(masterInfo.rational);
            const targetFps = exportFps.num / exportFps.den;
            const fpsRatio = rationalToFfmpegRate(exportFps);
            const gopFrames = fpsToGopFrames(exportFps, 2);
            const trackTimescale = fpsToTrackTimescale(exportFps);
            const {
                entries: sceneGrid,
                quantizedScenes,
                bounds,
                totalFrames: mainFrames,
                totalDuration: mainDuration,
                exportDraft,
            } = resolveQuantizedExportTimeline(draft, exportFps, EXPORT_MAX_SCENE_DURATION_SEC);
            const exportAudioVol = draft.isMuted ? 0 : clamp(Number.isFinite(draft.volume) ? draft.volume! : 1, 0, 1);
            const sceneSpans = getSceneMediaSpans(quantizedScenes);
            const outroFramesCheck = draft.enableOutro
                ? Math.max(1, timeToFrame(clamp(Number(draft.outroDuration) || 5, 1, MAX_OUTRO_DURATION_SEC), exportFps, "nearest"))
                : 0;
            const outroCheckDur = outroFramesCheck > 0 ? frameToTime(outroFramesCheck, exportFps) : 0;
            if (mainDuration + outroCheckDur > MAX_TIMELINE_EXPORT_SEC) {
                throw new HttpRouteError(
                    `Timeline duration exceeds maximum ${MAX_TIMELINE_EXPORT_SEC}s per export.`,
                    400,
                );
            }
            const { hasReHook, storyIdx: setupIdx, storyOffset: setupOffset } = getTimelineStructure(quantizedScenes);

            const outroBlob = formData.get("outroOverlay");
            const hasOutro = Boolean(draft.enableOutro && outroBlob instanceof Blob && outroBlob.size > 0);
            const outroFrames = hasOutro ? outroFramesCheck : 0;
            let outroDur = hasOutro ? outroCheckDur : 0;
            const outroSamples = hasOutro ? getAudioSampleCount(outroFrames, exportFps, 48_000) : 0;
            const wantsOutroAudioCarry = hasOutro && canCarryOutroAudio(exportDraft);
            let outroCarryAudioPad: string | null = null;
            let outroCarrySceneSamples = 0;
            let outroCarryPlayableSamples = 0;
            let outroCarryPlayableDur = 0;

            const args: string[] = [];
            const filters: string[] = [];
            const concatInputs: string[] = [];
            const sceneGeoms: { start: number; dur: number; srcWidth: number; srcHeight: number }[] = [];
            let inputIdx = 0;
            let hasAnyRealAudio = false;

            const attachValidatedSprite = async <T>(
                field: string,
                meta: unknown,
                validate: (m: unknown) => m is T
            ): Promise<{ inputIdx: number; meta: T } | undefined> => {
                if (!validate(meta)) return undefined;
                const raw = formData.get(field);
                if (!(raw instanceof Blob) || raw.size === 0) return undefined;
                const spritePath = await writeTempBuffer(Buffer.from(await raw.arrayBuffer()), ".png");
                const idx = inputIdx++;
                // Single PNG decode + graph-side loop avoids decoding identical PNG frames thousands of times
                args.push("-i", spritePath);
                return { inputIdx: idx, meta };
            };

            const uniqueOverlayPaths = await Promise.all(
                uniqueOverlayBlobs.map((ovBlob) => ovBlob.arrayBuffer().then((ab) => writeTempBuffer(Buffer.from(ab), ".png")))
            );

            const attachOverlayBlobs = (paths: string[], keyIdx: number[], prefix: string): (string | undefined)[] => {
                const refCounts = new Array<number>(paths.length).fill(0);
                for (const u of keyIdx) if (u >= 0) refCounts[u] = (refCounts[u] ?? 0) + 1;
                for (let u = 0; u < paths.length; u++) {
                    const count = refCounts[u] ?? 0;
                    if (count <= 0) continue;
                    const inIdx = inputIdx++;
                    args.push("-i", paths[u]!);
                    if (count === 1) {
                        filters.push(`[${inIdx}:v]scale=${W}:${H}:flags=${OV_SCALE_FLAGS},format=rgba[${prefix}_u${u}_0]`);
                    } else {
                        const splitOuts = Array.from({ length: count }, (_, k) => `[${prefix}_u${u}_${k}]`).join("");
                        filters.push(`[${inIdx}:v]scale=${W}:${H}:flags=${OV_SCALE_FLAGS},format=rgba,split=${count}${splitOuts}`);
                    }
                }
                const useCursor = new Array<number>(paths.length).fill(0);
                return keyIdx.map((u) => (u >= 0 ? `${prefix}_u${u}_${useCursor[u]!++}` : undefined));
            };

            const sceneOverlayLabels = attachOverlayBlobs(uniqueOverlayPaths, sceneOverlayKeyIdx, "ov") as string[];
            const uniqueHeadingPaths = await Promise.all(
                uniqueHeadingBlobs.map((hBlob) => hBlob.arrayBuffer().then((ab) => writeTempBuffer(Buffer.from(ab), ".png")))
            );
            const sceneHeadingOverlayLabels = attachOverlayBlobs(uniqueHeadingPaths, sceneHeadingKeyIdx, "hd");

            for (let i = 0; i < quantizedScenes.length; i++) {
                const s = quantizedScenes[i]!;
                const gridEntry = sceneGrid[i]!;
                const b = bounds[i]!;
                const dur = gridEntry.duration;
                const sceneFrames = gridEntry.durationFrames;
                const sceneSamples = getAudioSampleCount(sceneFrames, exportFps, 48_000);

                const rawCustomBlob = formData.get(`sceneMedia_${i}`);
                const customMediaBlob = rawCustomBlob instanceof Blob && rawCustomBlob.size > 0 ? rawCustomBlob : null;
                const isImage = customMediaBlob !== null && (s.mediaType === "image" || customMediaBlob.type.startsWith("image/"));
                const effMedia = resolveEffectiveSceneMedia(quantizedScenes, s);
                const cachedSceneVideo = !customMediaBlob && s.mediaType !== "image" && effMedia.mediaUrl
                    ? (pinnedScenePathsByUrl.get(effMedia.mediaUrl) ?? null)
                    : null;

                let srcPath = masterPath;
                let srcInfo = masterInfo;
                if (customMediaBlob) {
                    srcPath = await writeTempBuffer(Buffer.from(await customMediaBlob.arrayBuffer()), isImage ? resolveImageExt(customMediaBlob.type) : ".mp4");
                    const probed = await getCachedProbe(srcPath);
                    srcInfo = isImage
                        ? { width: probed.width || W, height: probed.height || H, duration: dur, hasAudio: false, rational: exportFps, fps: targetFps, isHdr: false, videoBitrate: undefined }
                        : probed;
                } else if (cachedSceneVideo) {
                    srcPath = cachedSceneVideo;
                    srcInfo = await getCachedProbe(srcPath);
                }

                if (!isImage && srcInfo.hasAudio && exportAudioVol > 0 && !s.muteAudio) hasAnyRealAudio = true;
                const sceneCrop = !isImage && srcPath === masterPath ? validMasterCrop : undefined;
                sceneGeoms.push({ start: b.start, dur, srcWidth: sceneCrop ? sceneCrop.width : srcInfo.width, srcHeight: sceneCrop ? sceneCrop.height : srcInfo.height });

                const wantsCarryFromThisScene = wantsOutroAudioCarry
                    && i === quantizedScenes.length - 1
                    && !isImage
                    && srcInfo.hasAudio
                    && exportAudioVol > 0
                    && !s.muteAudio;
                const playableOutroDur = wantsCarryFromThisScene
                    ? resolveOutroCarryPlayableDur(exportDraft, outroDur, srcInfo.duration)
                    : 0;
                const playableOutroSamples = Math.min(outroSamples, Math.max(0, Math.round(playableOutroDur * 48_000)));
                const carryOutroFromThisScene = wantsCarryFromThisScene && playableOutroSamples > 0;
                const mediaIdx = inputIdx++;
                let loopTrim = "";
                let aLoopTrim = "";
                let customLoopVideoSource: string | null = null;
                let customLoopAudioSource: string | null = null;

                if (isImage) {
                    args.push("-framerate", fpsRatio, "-loop", "1", "-t", dur.toFixed(6), "-i", srcPath);
                } else {
                    const rawStart = i === 0 || (hasReHook && i === 1) || srcPath !== masterPath
                        ? clampOffset(s.clipStartOffset, srcInfo.duration)
                        : clampOffset(wrapMediaTime(exportDraft, b.start, srcInfo.duration), srcInfo.duration);
                    const needsLoop = rawStart + dur > srcInfo.duration - LOOP_EPSILON_SEC;

                    const span = sceneSpans[i];
                    const loopStart = s.exportLoopAnchorOffset !== undefined
                        ? clampOffset(s.exportLoopAnchorOffset, srcInfo.duration)
                        : i === 0 || (hasReHook && i === 1) || srcPath !== masterPath || i < setupIdx || span?.hasExplicitOffset
                            ? clampOffset(s.clipStartOffset, srcInfo.duration)
                            : clampOffset(span ? span.loopAnchorStart : setupOffset, srcInfo.duration);
                    const firstPassDur = Math.max(LOOP_EPSILON_SEC, srcInfo.duration - rawStart);
                    const loopSpanDur = Math.max(LOOP_EPSILON_SEC, srcInfo.duration - loopStart);

                    if (needsLoop) {
                        if ((rawStart > loopStart + LOOP_EPSILON_SEC && firstPassDur < dur - LOOP_EPSILON_SEC) || (loopStart > LOOP_EPSILON_SEC && dur > firstPassDur + LOOP_EPSILON_SEC)) {
                            const passes: { start: number; dur: number; input: number }[] = [{ start: rawStart, dur: Math.min(dur, firstPassDur), input: mediaIdx }];
                            args.push("-fflags", "+genpts+discardcorrupt", "-ss", rawStart.toFixed(6), "-t", withDemuxHeadroom(rawStart, passes[0]!.dur, srcInfo.duration), "-i", srcPath);
                            let rem = dur - passes[0]!.dur;
                            while (rem > 0.005 && passes.length < 64) {
                                const take = Math.min(rem, loopSpanDur);
                                const idx = inputIdx++;
                                args.push("-fflags", "+genpts+discardcorrupt", "-ss", loopStart.toFixed(6), "-t", withDemuxHeadroom(loopStart, take, srcInfo.duration), "-i", srcPath);
                                passes.push({ start: loopStart, dur: take, input: idx });
                                rem -= take;
                            }
                            if (rem > LOOP_EPSILON_SEC) {
                                throw new Error(`Scene ${i + 1} loop span is too short for its ${dur.toFixed(1)}s duration.`);
                            }
                            customLoopVideoSource = `v_loop_src_${i}`;
                            let remainingFrames = sceneFrames;
                            const vPads = passes.map((p, k) => {
                                const isLast = k === passes.length - 1;
                                const minNeededAfter = passes.length - 1 - k;
                                const passFrames = isLast
                                    ? Math.max(1, remainingFrames)
                                    : Math.max(1, Math.min(remainingFrames - minNeededAfter, Math.round((p.dur / dur) * sceneFrames)));
                                remainingFrames -= passFrames;
                                filters.push(`[${p.input}:V]setpts=PTS-STARTPTS,fps=fps=${fpsRatio}:round=near,tpad=stop_mode=clone:stop_duration=0.25,trim=end_frame=${passFrames},setpts=PTS-STARTPTS[vt_${i}_${k}]`);
                                return `[vt_${i}_${k}]`;
                            });
                            filters.push(`${vPads.join("")}concat=n=${passes.length}:v=1:a=0[${customLoopVideoSource}]`);
                            if (shouldAllocateLoopAudioPad({ hasAudio: srcInfo.hasAudio, exportAudioVol, sceneMuted: s.muteAudio, carryOutroFromThisScene })) {
                                customLoopAudioSource = `a_loop_src_${i}`;
                                const aPads = passes.map((p, k) => {
                                    filters.push(`[${p.input}:a]asetpts=PTS-STARTPTS,apad=whole_dur=${p.dur.toFixed(6)},atrim=0:${p.dur.toFixed(6)},asetpts=PTS-STARTPTS[at_${i}_${k}]`);
                                    return `[at_${i}_${k}]`;
                                });
                                filters.push(`${aPads.join("")}concat=n=${passes.length}:v=0:a=1[${customLoopAudioSource}]`);
                            }
                        } else {
                            args.push("-fflags", "+genpts+discardcorrupt", "-stream_loop", "-1", "-i", srcPath);
                            loopTrim = `trim=start=${rawStart.toFixed(6)}:duration=${(dur + DEMUX_HEADROOM_SEC).toFixed(6)},`;
                            aLoopTrim = `atrim=start=${rawStart.toFixed(6)}:duration=${(dur + DEMUX_HEADROOM_SEC).toFixed(6)},`;
                        }
                    } else {
                        args.push("-fflags", "+genpts+discardcorrupt", "-ss", rawStart.toFixed(6), "-t", withDemuxHeadroom(rawStart, dur, srcInfo.duration), "-i", srcPath);
                    }

                    if (carryOutroFromThisScene && playableOutroSamples > 0) {
                        const audioTotalDur = dur + playableOutroDur;
                        const audioTotalSamples = sceneSamples + playableOutroSamples;
                        let carryRawLabel = "";
                        if (rawStart + audioTotalDur <= srcInfo.duration - LOOP_EPSILON_SEC) {
                            const cIdx = inputIdx++;
                            args.push("-fflags", "+genpts+discardcorrupt", "-vn", "-ss", rawStart.toFixed(6), "-t", withDemuxHeadroom(rawStart, audioTotalDur, srcInfo.duration), "-i", srcPath);
                            filters.push(`[${cIdx}:a]asetpts=PTS-STARTPTS[a_carry_raw_${i}]`);
                            carryRawLabel = `a_carry_raw_${i}`;
                        } else if (loopStart <= LOOP_EPSILON_SEC && !(rawStart > loopStart + LOOP_EPSILON_SEC && firstPassDur < audioTotalDur - LOOP_EPSILON_SEC)) {
                            const cIdx = inputIdx++;
                            args.push("-fflags", "+genpts+discardcorrupt", "-vn", "-stream_loop", "-1", "-i", srcPath);
                            filters.push(`[${cIdx}:a]atrim=start=${rawStart.toFixed(6)}:duration=${audioTotalDur.toFixed(6)},asetpts=PTS-STARTPTS[a_carry_raw_${i}]`);
                            carryRawLabel = `a_carry_raw_${i}`;
                        } else {
                            const firstAudioDur = Math.min(audioTotalDur, firstPassDur);
                            const c0Idx = inputIdx++;
                            args.push("-fflags", "+genpts+discardcorrupt", "-vn", "-ss", rawStart.toFixed(6), "-t", withDemuxHeadroom(rawStart, firstAudioDur, srcInfo.duration), "-i", srcPath);
                            const aPasses: { dur: number; input: number }[] = [{ dur: firstAudioDur, input: c0Idx }];
                            let rem = audioTotalDur - firstAudioDur;
                            while (rem > 0.005 && aPasses.length < 64) {
                                const take = Math.min(rem, loopSpanDur);
                                const cIdx = inputIdx++;
                                args.push("-fflags", "+genpts+discardcorrupt", "-vn", "-ss", loopStart.toFixed(6), "-t", withDemuxHeadroom(loopStart, take, srcInfo.duration), "-i", srcPath);
                                aPasses.push({ dur: take, input: cIdx });
                                rem -= take;
                            }
                            if (rem > LOOP_EPSILON_SEC) {
                                throw new Error(`Outro audio carry loop span is too short for ${audioTotalDur.toFixed(1)}s duration.`);
                            }
                            const aPads = aPasses.map((p, k) => {
                                filters.push(`[${p.input}:a]asetpts=PTS-STARTPTS,apad=whole_dur=${p.dur.toFixed(6)},atrim=0:${p.dur.toFixed(6)},asetpts=PTS-STARTPTS[ac_${i}_${k}]`);
                                return `[ac_${i}_${k}]`;
                            });
                            filters.push(`${aPads.join("")}concat=n=${aPasses.length}:v=0:a=1[a_carry_raw_${i}]`);
                            carryRawLabel = `a_carry_raw_${i}`;
                        }
                        filters.push(
                            `[${carryRawLabel}]aresample=48000:resampler=soxr,aformat=channel_layouts=stereo,apad=whole_len=${audioTotalSamples},atrim=end_sample=${audioTotalSamples},asetpts=PTS-STARTPTS,asplit=2[a_carry_sc_${i}][a_carry_outro]`,
                        );
                        customLoopAudioSource = `a_carry_sc_${i}`;
                        aLoopTrim = "";
                        outroCarryAudioPad = "a_carry_outro";
                        outroCarrySceneSamples = sceneSamples;
                        outroCarryPlayableSamples = playableOutroSamples;
                        outroCarryPlayableDur = playableOutroDur;
                    }
                }

                const sceneAudioEndSamples = !carryOutroFromThisScene && gridEntry.audioDuration < dur - frameDurationSec(exportFps) * 0.12
                    ? Math.min(sceneSamples, Math.max(1, Math.round(gridEntry.audioDuration * 48_000)))
                    : undefined;
                const stage = buildSceneFilterStages({
                    index: i, scenes: quantizedScenes, draft: exportDraft, start: b.start, duration: dur,
                    width: W, height: H, targetFps, rationalFps: exportFps, fpsRatio, videoInputPreNormalizedFps: Boolean(customLoopVideoSource), frameCount: sceneFrames, sampleCount: sceneSamples, audioEndSamples: sceneAudioEndSamples, is45, isImage,
                    srcWidth: srcInfo.width, srcHeight: srcInfo.height, srcCrop: sceneCrop, srcHasAudio: srcInfo.hasAudio, srcIsHdr: !isImage && srcInfo.isHdr,
                    mediaIdx, overlayLabel: sceneOverlayLabels[i]!, headingOverlayLabel: sceneHeadingOverlayLabels[i],
                    carryOutroAudio: carryOutroFromThisScene, customLoopVideoSource, customLoopAudioSource, loopTrim, aLoopTrim,
                });
                filters.push(...stage.filters);
                concatInputs.push(`${stage.vMap}${stage.aMap}`);
            }

            if (hasOutro && outroBlob instanceof Blob) {
                outroDur = frameToTime(outroFrames, exportFps);
                const outroPath = await writeTempBuffer(Buffer.from(await outroBlob.arrayBuffer()), ".png");
                const oIdx = inputIdx++;
                args.push("-i", outroPath);

                const outroMotion = buildOutroMotionFilters("v_outro_base", {
                    emblem: await attachValidatedSprite("outroEmblemSprite", motionManifest.outroEmblem, isValidEmblemMeta),
                    wordmark: await attachValidatedSprite("outroWordmarkSprite", motionManifest.outroWordmark, isValidWordmarkMeta),
                }, { fpsRatio, frameCount: outroFrames });
                const outroAudioFilter = outroCarryAudioPad && outroCarryPlayableSamples > 0
                    ? (() => {
                        const outroFadeSec = resolveOutroAudioFadeSec(exportDraft, outroCarryPlayableDur);
                        const outroFadeParts = buildAudioFadeFilters(
                            exportAudioVol, outroCarryPlayableDur, 0, outroFadeSec, "none", outroFadeSec > 0.01 ? "full" : "declick"
                        );
                        const chain = [
                            `atrim=start_sample=${outroCarrySceneSamples}:end_sample=${outroCarrySceneSamples + outroCarryPlayableSamples}`,
                            `asetpts=PTS-STARTPTS`,
                            ...outroFadeParts,
                            `apad=whole_len=${outroSamples}`,
                            `atrim=end_sample=${outroSamples}`,
                            `asetpts=PTS-STARTPTS`,
                        ].filter(Boolean).join(",");
                        return `[${outroCarryAudioPad}]${chain}[a_outro]`;
                    })()
                    : `anullsrc=r=48000:cl=stereo:d=${outroDur.toFixed(6)},atrim=end_sample=${outroSamples}[a_outro]`;
                filters.push(
                    `[${oIdx}:v]scale=${W}:${H}:flags=${OV_SCALE_FLAGS}:out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=-1:size=1:start=0,fps=fps=${fpsRatio}:round=near,trim=end_frame=${outroFrames},setpts=PTS-STARTPTS[v_outro_base]`,
                    ...outroMotion.filters,
                    `[${outroMotion.outputLabel}]fade=t=in:st=0:d=0.25:color=#000000,${OVERLAY_OUTPUT_TAIL}[v_outro]`,
                    outroAudioFilter,
                );
                concatInputs.push(`[v_outro][a_outro]`);
            }

            const segCount = concatInputs.length;
            if (segCount === 0) throw new HttpRouteError("No valid timeline segments to export", 400);
            filters.push(`${concatInputs.join("")}concat=n=${segCount}:v=1:a=1[v_cat][a_cat]`);

            const globalMotion = mainFrames > 0 ? buildGlobalMotionFilters("v_cat", {
                emblem: await attachValidatedSprite("emblemSprite", motionManifest.emblem, isValidEmblemMeta),
                wordmark: await attachValidatedSprite("wordmarkSprite", motionManifest.wordmark, isValidWordmarkMeta),
                slashes: await attachValidatedSprite("slashSprite", motionManifest.slashes, isValidSlashMeta),
                mainDuration,
                hasOutro,
                fpsRatio,
                frameCount: mainFrames,
            }) : { filters: [], outputLabel: "v_cat" };
            filters.push(...globalMotion.filters);

            let finalVideoLabel = globalMotion.outputLabel;
            let finalAudioMap = "[a_cat]";

            const totalExportDuration = Math.max(0.1, mainDuration + outroDur);

            const assContent = quantizedScenes.length > 0 && mainFrames > 0
                ? buildAssSubtitles(exportDraft, quantizedScenes, bounds, W, H, is45, is916, masterInfo.duration)
                : "";
            if (assContent) {
                const assPath = path.join(CACHE_DIR, `subs-${uid}.ass`);
                tempFiles.push(assPath);
                await fs.promises.writeFile(assPath, assContent, "utf8");
                const fontsDir = path.join(process.cwd(), "tools", "fonts");
                const fontsDirArg = (await fileExists(fontsDir)) ? `:fontsdir='${escapeFfmpegFilterPath(fontsDir)}'` : "";
                filters.push(`[${finalVideoLabel}]ass='${escapeFfmpegFilterPath(assPath)}'${fontsDirArg}[vsub]`);
                finalVideoLabel = "vsub";
            }

            if (draft.showProgressBar !== false) {
                const yExpr = is45 && draft.progressBarAnchor !== "canvas"
                    ? build45ProgressBarYExpr(exportDraft, sceneGeoms, W, H, mainDuration, hasOutro)
                    : undefined;
                const pbar = buildProgressBarFilters(finalVideoLabel, {
                    width: W,
                    height: H,
                    totalDuration: totalExportDuration,
                    targetFps,
                    fpsRatio,
                    is916,
                    yExpr,
                });
                filters.push(...pbar.filters);
                finalVideoLabel = pbar.outputLabel;
            }

            if (draft.normalizeAudio !== false && hasAnyRealAudio) {
                filters.push(buildBroadcastAudioMasterFilter("a_cat", "anorm"));
                finalAudioMap = "[anorm]";
            }

            const filterScriptPath = path.join(CACHE_DIR, `filter-${uid}.txt`);
            tempFiles.push(filterScriptPath);
            await fs.promises.writeFile(filterScriptPath, filters.join(";\n"), "utf8");

            const exportId = `export-${uid}.mp4`;
            const outPath = path.join(CACHE_DIR, exportId);
            tempFiles.push(outPath);

            const vbvCeiling = computeExportVbvCeiling(draft.sourceMediaInfo?.videoBitrate || masterInfo.videoBitrate);
            const filterScriptFlag = await getFilterComplexScriptFlag();

            onProgress?.({ stage: "WAITING FOR RENDER SLOT...", percent: 22 });
            let lastMappedPct = -1;

            await withExportSlot(async () => {
                await assertDiskHeadroom();
                onProgress?.({ stage: "ENCODING BROADCAST H.264 + 48KHZ AAC...", percent: 24 });
                return spawnExec("ffmpeg", [
                    "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", ...args,
                    filterScriptFlag, filterScriptPath,
                    "-map", `[${finalVideoLabel}]`, "-map", finalAudioMap,
                    "-map_metadata", "-1", "-dn", "-sn",
                    "-threads", getWorkerThreadCount(), "-max_muxing_queue_size", "4096",
                    "-c:v", "libx264", "-preset", "medium", "-crf", "14", "-profile:v", "high", "-level", "4.2",
                    ...(vbvCeiling ? ["-maxrate", `${vbvCeiling.maxrateKbps}k`, "-bufsize", `${vbvCeiling.bufsizeKbps}k`] : []),
                    "-g", String(gopFrames), "-keyint_min", String(gopFrames), "-sc_threshold", "0",
                    "-x264-params", "open-gop=0:scenecut=0:colorprim=bt709:transfer=bt709:colormatrix=bt709",
                    "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
                    "-fps_mode", "cfr", "-r", fpsRatio, "-video_track_timescale", String(trackTimescale),
                    "-c:a", "aac", "-b:a", "320k", "-ar", "48000", "-movflags", "+faststart", outPath,
                ], {
                    signal,
                    timeoutMs: 300_000,
                    onStdoutLine: onProgress ? createFfmpegProgressListener(totalExportDuration, {
                        maxPct: 99,
                        onEnd: () => onProgress({ stage: "FINALIZING +FASTSTART MP4...", percent: 94 }),
                        onUpdate: ({ pct, speed, etaSec }) => {
                            const mappedPct = Math.min(93, Math.round(24 + (pct / 100) * 69));
                            if (mappedPct !== lastMappedPct) {
                                lastMappedPct = mappedPct;
                                onProgress({ stage: "ENCODING BROADCAST MP4...", percent: mappedPct, speed, etaSec });
                            }
                        },
                    }) : undefined,
                });
            }, signal);

            if (signal.aborted) throw new Error("Export aborted");
            const stat = await fs.promises.stat(outPath);
            if (signal.aborted) throw new Error("Export aborted");
            return { outPath, exportId, sizeBytes: stat.size };
        };

        const detachOutputFromCleanup = (pathToKeep: string) => {
            const outIdx = tempFiles.indexOf(pathToKeep);
            if (outIdx !== -1) tempFiles.splice(outIdx, 1);
        };

        if (wantsNdjson) {
            streamedCleanupOwned = true;
            return createNdjsonResponse(request.signal, async (send, streamSignal) => {
                try {
                    const { outPath, exportId, sizeBytes } = await runExportPipeline(streamSignal, (evt) => send(evt));
                    if (!streamSignal.aborted) {
                        const sent = send({
                            stage: "DOWNLOADING BROADCAST MP4...",
                            percent: 95,
                            downloadUrl: `/api/video/export?id=${encodeURIComponent(exportId)}`,
                            sizeBytes,
                        });
                        if (sent && !streamSignal.aborted) detachOutputFromCleanup(outPath);
                    }
                } catch (err) {
                    if (!streamSignal.aborted) {
                        const msg = err instanceof Error ? err.message : "FFmpeg export failed";
                        console.error("VIDEO_EXPORT_ERROR:", msg);
                        send({ error: msg });
                    }
                } finally {
                    releaseAllPins();
                    await cleanupTemps();
                }
            });
        }

        const { outPath, sizeBytes } = await runExportPipeline(request.signal);
        if (request.signal.aborted) return new Response(null, { status: 499 });
        detachOutputFromCleanup(outPath);
        return new Response(createFileWebStream(outPath, { unlinkOnClose: true }), {
            status: 200,
            headers: { "Content-Type": "video/mp4", "Content-Length": String(sizeBytes), "Cache-Control": "no-store" },
        });
    } catch (error) {
        return handleRouteError(request, error, "VIDEO_EXPORT_ERROR", "FFmpeg export failed");
    } finally {
        if (!streamedCleanupOwned) {
            releaseAllPins();
            await cleanupTemps();
        }
    }
}
