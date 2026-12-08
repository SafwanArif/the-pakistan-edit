import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { VideoDraft } from "@/types/news";
import { clamp, getActiveSourceCrop, getSceneBoundaries, getSceneMediaSpans, getTimelineStructure, wrapMediaTime } from "@/types/news";
import { VIDEO_FORMAT_CONFIGS } from "@/config/omnichannel";
import {
    assertDiskHeadroom, CACHE_DIR, computeExportVbvCeiling, createFfmpegProgressListener, createFileWebStream,
    createNdjsonResponse, fileExists, getFilterComplexScriptFlag, getWorkerThreadCount, guardLocalMediaRoute,
    handleRouteError, HttpRouteError, jsonNoStore, pinCachedMedia, probeMediaFile, resolveCachedVideoPath, SAFE_EXPORT_ID_RE,
    spawnExec, sweepStaleExportFiles, withExportSlot,
} from "@/lib/server/videoMedia";
import { buildAssSubtitles, buildBroadcastAudioMasterFilter, escapeFfmpegFilterPath } from "@/lib/server/ffmpegFilters";
import { build45ProgressBarYExpr, buildGlobalMotionFilters, buildOutroMotionFilters, buildProgressBarFilters, buildSceneFilterStages, OV_SCALE_FLAGS, OVERLAY_OUTPUT_TAIL } from "@/lib/server/ffmpegSceneGraph";
import type { EmblemSpriteMeta, ExportMotionManifest, SlashMotionMeta, SpriteTrackMeta, WordmarkSpriteMeta } from "@/app/admin/utils/exportMotionSprites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_EXPORT_UPLOAD_BYTES = 550 * 1024 * 1024;
const MAX_TIMELINE_EXPORT_SEC = 600;
const badRequest = (error: string) => jsonNoStore({ error }, 400);

const probeVideoInfo = async (filePath: string, signal?: AbortSignal) => {
    const { durationSec, hasAudio, mediaInfo } = await probeMediaFile(filePath, { signal });
    return {
        width: mediaInfo.width, height: mediaInfo.height, duration: durationSec || 60,
        hasAudio, fps: mediaInfo.nominalFps, isHdr: mediaInfo.isHdr, videoBitrate: mediaInfo.videoBitrate,
    };
};

const resolveImageExt = (mime: string): string =>
    mime === "image/jpeg" || mime === "image/jpg" ? ".jpg" : mime === "image/webp" ? ".webp" : ".png";

const clampOffset = (raw: number | undefined, maxDur: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.min(n, Math.max(0, maxDur - 0.1)) : 0;
};

const isValidSprite = (m: unknown): m is SpriteTrackMeta => {
    const s = m as Partial<SpriteTrackMeta> | null | undefined;
    return Boolean(
        s && typeof s === "object"
        && Number.isFinite(s.x) && Number.isFinite(s.y)
        && Number.isFinite(s.cellW) && (s.cellW ?? 0) >= 2 && (s.cellW ?? 0) <= 8192
        && Number.isFinite(s.cellH) && (s.cellH ?? 0) >= 2 && (s.cellH ?? 0) <= 8192
        && Number.isInteger(s.cols) && (s.cols ?? 0) >= 1 && (s.cols ?? 0) <= 4096
        && Number.isInteger(s.frameCount) && (s.frameCount ?? 0) >= 1 && (s.frameCount ?? 0) <= 4096
        && Number.isFinite(s.fps) && (s.fps ?? 0) >= 1 && (s.fps ?? 0) <= 120
    );
};
const isValidCueList = (cues: unknown): cues is number[] =>
    Array.isArray(cues) && cues.length <= 64 && cues.every((c) => typeof c === "number" && Number.isFinite(c) && c >= 0);
const isValidEmblemMeta = (m: unknown): m is EmblemSpriteMeta => {
    const e = m as Partial<EmblemSpriteMeta> | null | undefined;
    return isValidSprite(m) && Boolean(e && typeof e.cueDuration === "number" && Number.isFinite(e.cueDuration) && e.cueDuration > 0 && e.cueDuration <= 30 && isValidCueList(e.cues));
};
const isValidWordmarkMeta = (m: unknown): m is WordmarkSpriteMeta => {
    const w = m as Partial<WordmarkSpriteMeta> | null | undefined;
    return isValidSprite(m) && Boolean(
        w && typeof w.restIndex === "number" && Number.isInteger(w.restIndex) && w.restIndex >= 0
        && typeof w.wipeFrames === "number" && Number.isInteger(w.wipeFrames) && w.wipeFrames >= 0
        && typeof w.sheenFrames === "number" && Number.isInteger(w.sheenFrames) && w.sheenFrames >= 0
        && typeof w.sheenDuration === "number" && Number.isFinite(w.sheenDuration) && w.sheenDuration >= 0 && w.sheenDuration <= 30
        && isValidCueList(w.sheenCues)
        && (w.rtlSheenCues === undefined || isValidCueList(w.rtlSheenCues))
    );
};
const isValidSlashMeta = (m: unknown): m is SlashMotionMeta => {
    const s = m as Partial<SlashMotionMeta> | null | undefined;
    return Boolean(
        s && typeof s === "object"
        && Number.isFinite(s.x1) && Number.isFinite(s.y1)
        && Number.isFinite(s.x2) && Number.isFinite(s.y2)
        && Number.isFinite(s.w) && (s.w ?? 0) >= 2 && (s.w ?? 0) <= 8192
        && Number.isFinite(s.h) && (s.h ?? 0) >= 2 && (s.h ?? 0) <= 8192
    );
};

/** Streams a completed broadcast MP4 once and unlinks it on stream close (`unlinkOnClose: true`). */
export async function GET(request: Request) {
    const blocked = guardLocalMediaRoute(request, "Server export unavailable on serverless.");
    if (blocked) return blocked;
    const id = new URL(request.url).searchParams.get("id") || "";
    if (!SAFE_EXPORT_ID_RE.test(id)) return badRequest("Invalid export id");
    const filePath = path.join(CACHE_DIR, path.basename(id));
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat?.isFile()) return jsonNoStore({ error: "Export file not found or already downloaded" }, 404);

    return new Response(createFileWebStream(filePath, { unlinkOnClose: true }), {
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

        let draft: VideoDraft;
        try { draft = JSON.parse(draftRaw) as VideoDraft; } catch { return badRequest("Invalid draft JSON payload"); }
        if (!draft || typeof draft !== "object") return badRequest("Invalid draft payload");

        const format = typeof draft.aspectRatio === "string" && Object.hasOwn(VIDEO_FORMAT_CONFIGS, draft.aspectRatio)
            ? VIDEO_FORMAT_CONFIGS[draft.aspectRatio]
            : undefined;
        if (!format) return badRequest("Unsupported video aspect ratio");

        const scenes = Array.isArray(draft.scenes) ? draft.scenes : [];
        if (!scenes.length || !scenes.every((s) => s && typeof s === "object")) return badRequest("No valid timeline scenes to export");
        if (scenes.length > 25) return badRequest("Timeline exceeds maximum 25 scenes per export");

        const masterPath = await resolveCachedVideoPath(draft.videoUrl);
        if (!masterPath) return badRequest("Master video must be uploaded to the studio first.");

        const rawOverlayMap = formData.get("overlayMap");
        let parsedOverlayMap: number[] | null = null;
        if (typeof rawOverlayMap === "string" && rawOverlayMap.trim()) {
            try {
                const arr = JSON.parse(rawOverlayMap) as unknown;
                if (Array.isArray(arr) && arr.length === scenes.length && arr.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)) {
                    parsedOverlayMap = arr as number[];
                }
            } catch { /* handled below */ }
        }
        if (!parsedOverlayMap) return badRequest("Missing or invalid overlayMap payload");

        const uniqueOverlayBlobs: Blob[] = [];
        const localIdxByClientIdx = new Map<number, number>();
        const sceneOverlayKeyIdx: number[] = [];
        for (const uIdx of parsedOverlayMap) {
            let localIdx = localIdxByClientIdx.get(uIdx);
            if (localIdx === undefined) {
                const ovBlob = formData.get(`overlay_u${uIdx}`);
                if (!(ovBlob instanceof Blob) || ovBlob.size === 0) return badRequest(`Missing overlay_u${uIdx}`);
                localIdx = uniqueOverlayBlobs.length;
                uniqueOverlayBlobs.push(ovBlob);
                localIdxByClientIdx.set(uIdx, localIdx);
            }
            sceneOverlayKeyIdx.push(localIdx);
        }

        let motionManifest: ExportMotionManifest = {};
        const manifestRaw = formData.get("motionManifest");
        if (typeof manifestRaw === "string" && manifestRaw.trim()) {
            try { motionManifest = JSON.parse(manifestRaw) as ExportMotionManifest; } catch { /* ignore malformed manifest */ }
        }

        const runExportPipeline = async (
            signal: AbortSignal,
            onProgress?: (evt: { stage: string; percent: number; speed?: string; etaSec?: number }) => void
        ): Promise<{ outPath: string; exportId: string; sizeBytes: number }> => {
            const releasePins: Array<() => void> = [pinCachedMedia([masterPath])];
            try {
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
            const targetFps = masterInfo.fps || 30;
            const sceneMaxDur = Math.max(180, Math.min(MAX_TIMELINE_EXPORT_SEC, Math.ceil(masterInfo.duration) + 10));
            const quantizedScenes = scenes.map((s) => ({
                ...s,
                duration: Math.max(1, Math.round(clamp(Number(s.duration) || 5, 0.5, sceneMaxDur) * targetFps)) / targetFps,
            }));
            const exportDraft: VideoDraft = { ...draft, scenes: quantizedScenes };
            const exportAudioVol = draft.isMuted ? 0 : clamp(Number.isFinite(draft.volume) ? draft.volume! : 1, 0, 1);
            const bounds = getSceneBoundaries(quantizedScenes);
            const sceneSpans = getSceneMediaSpans(quantizedScenes);
            const mainDuration = bounds.length > 0 ? bounds[bounds.length - 1]!.end : 0;
            const outroCheckDur = draft.enableOutro ? clamp(Number(draft.outroDuration) || 5, 1, 15) : 0;
            if (mainDuration + outroCheckDur > MAX_TIMELINE_EXPORT_SEC) {
                throw new HttpRouteError(
                    `Timeline duration exceeds maximum ${MAX_TIMELINE_EXPORT_SEC}s per export.`,
                    400,
                );
            }
            const { hasReHook, storyIdx: setupIdx, storyOffset: setupOffset } = getTimelineStructure(quantizedScenes);

            const args: string[] = [];
            const filters: string[] = [];
            const concatInputs: string[] = [];
            const sceneGeoms: { start: number; dur: number; srcWidth: number; srcHeight: number }[] = [];
            let inputIdx = 0;
            let hasAnyRealAudio = false;

            const attachValidatedSprite = async <T>(
                field: string,
                meta: unknown,
                validate: (m: unknown) => m is T,
                durSec: number
            ): Promise<{ inputIdx: number; meta: T } | undefined> => {
                if (!validate(meta)) return undefined;
                const raw = formData.get(field);
                if (!(raw instanceof Blob) || raw.size === 0) return undefined;
                const spritePath = await writeTempBuffer(Buffer.from(await raw.arrayBuffer()), ".png");
                const idx = inputIdx++;
                args.push("-loop", "1", "-framerate", String(targetFps), "-t", Math.max(0.05, durSec).toFixed(6), "-i", spritePath);
                return { inputIdx: idx, meta };
            };

            const uniqueOverlayPaths = await Promise.all(
                uniqueOverlayBlobs.map((ovBlob) => ovBlob.arrayBuffer().then((ab) => writeTempBuffer(Buffer.from(ab), ".png")))
            );

            // Attach & scale each unique overlay PNG once, splitting only when shared across multiple scenes
            const overlayRefCounts = new Array<number>(uniqueOverlayPaths.length).fill(0);
            for (const u of sceneOverlayKeyIdx) overlayRefCounts[u] = (overlayRefCounts[u] ?? 0) + 1;
            for (let u = 0; u < uniqueOverlayPaths.length; u++) {
                const count = overlayRefCounts[u] ?? 0;
                if (count <= 0) continue;
                const ovInIdx = inputIdx++;
                args.push("-i", uniqueOverlayPaths[u]!);
                if (count === 1) {
                    filters.push(`[${ovInIdx}:v]scale=${W}:${H}:flags=${OV_SCALE_FLAGS},format=rgba[ov_u${u}_0]`);
                } else {
                    const splitOuts = Array.from({ length: count }, (_, k) => `[ov_u${u}_${k}]`).join("");
                    filters.push(`[${ovInIdx}:v]scale=${W}:${H}:flags=${OV_SCALE_FLAGS},format=rgba,split=${count}${splitOuts}`);
                }
            }
            const overlayUseCursor = new Array<number>(uniqueOverlayPaths.length).fill(0);
            const sceneOverlayLabels = sceneOverlayKeyIdx.map((u) => `ov_u${u}_${overlayUseCursor[u]!++}`);

            for (let i = 0; i < quantizedScenes.length; i++) {
                const s = quantizedScenes[i]!;
                const b = bounds[i]!;
                const dur = s.duration;

                const rawCustomBlob = formData.get(`sceneMedia_${i}`);
                const customMediaBlob = rawCustomBlob instanceof Blob && rawCustomBlob.size > 0 ? rawCustomBlob : null;
                const isImage = customMediaBlob !== null && (s.mediaType === "image" || customMediaBlob.type.startsWith("image/"));
                const cachedSceneVideo = !customMediaBlob && s.mediaType !== "image" ? await resolveCachedVideoPath(s.mediaUrl) : null;
                if (cachedSceneVideo) releasePins.push(pinCachedMedia([cachedSceneVideo]));

                let srcPath = masterPath;
                let srcInfo = masterInfo;
                if (customMediaBlob) {
                    srcPath = await writeTempBuffer(Buffer.from(await customMediaBlob.arrayBuffer()), isImage ? resolveImageExt(customMediaBlob.type) : ".mp4");
                    const probed = await getCachedProbe(srcPath);
                    srcInfo = isImage
                        ? { width: probed.width || W, height: probed.height || H, duration: dur, hasAudio: false, fps: targetFps, isHdr: false, videoBitrate: undefined }
                        : probed;
                } else if (cachedSceneVideo) {
                    srcPath = cachedSceneVideo;
                    srcInfo = await getCachedProbe(srcPath);
                }

                if (!isImage && srcInfo.hasAudio && exportAudioVol > 0) hasAnyRealAudio = true;
                const sceneCrop = !isImage && srcPath === masterPath ? validMasterCrop : undefined;
                sceneGeoms.push({ start: b.start, dur, srcWidth: sceneCrop ? sceneCrop.width : srcInfo.width, srcHeight: sceneCrop ? sceneCrop.height : srcInfo.height });

                const mediaIdx = inputIdx++;
                let loopTrim = "";
                let aLoopTrim = "";
                let customLoopVideoSource: string | null = null;
                let customLoopAudioSource: string | null = null;

                if (isImage) {
                    args.push("-framerate", String(targetFps), "-loop", "1", "-t", dur.toFixed(6), "-i", srcPath);
                } else {
                    const rawStart = i === 0 || (hasReHook && i === 1) || srcPath !== masterPath
                        ? clampOffset(s.clipStartOffset, srcInfo.duration)
                        : clampOffset(wrapMediaTime(exportDraft, b.start, srcInfo.duration), srcInfo.duration);
                    const needsLoop = rawStart + dur > srcInfo.duration - 0.1;

                    if (needsLoop) {
                        const span = sceneSpans[i];
                        const loopStart = i === 0 || (hasReHook && i === 1) || srcPath !== masterPath || i < setupIdx || span?.hasExplicitOffset
                            ? clampOffset(s.clipStartOffset, srcInfo.duration)
                            : clampOffset(span ? span.loopAnchorStart : setupOffset, srcInfo.duration);
                        const firstPassDur = Math.max(0.1, srcInfo.duration - rawStart);
                        const loopSpanDur = Math.max(0.1, srcInfo.duration - loopStart);

                        if ((rawStart > loopStart + 0.05 && firstPassDur < dur - 0.05) || (loopStart > 0.05 && dur > firstPassDur + 0.05)) {
                            const passes: { start: number; dur: number; input: number }[] = [{ start: rawStart, dur: Math.min(dur, firstPassDur), input: mediaIdx }];
                            args.push("-fflags", "+genpts+discardcorrupt", "-ss", rawStart.toFixed(6), "-t", passes[0]!.dur.toFixed(6), "-i", srcPath);
                            let rem = dur - passes[0]!.dur;
                            while (rem > 0.005 && passes.length < 64) {
                                const take = Math.min(rem, loopSpanDur);
                                const idx = inputIdx++;
                                args.push("-fflags", "+genpts+discardcorrupt", "-ss", loopStart.toFixed(6), "-t", take.toFixed(6), "-i", srcPath);
                                passes.push({ start: loopStart, dur: take, input: idx });
                                rem -= take;
                            }
                            if (rem > 0.05) {
                                throw new Error(`Scene ${i + 1} loop span is too short for its ${dur.toFixed(1)}s duration.`);
                            }
                            customLoopVideoSource = `v_loop_src_${i}`;
                            const vPads = passes.map((p, k) => {
                                filters.push(`[${p.input}:V]fps=${targetFps},setpts=PTS-STARTPTS,trim=duration=${p.dur.toFixed(6)}[vt_${i}_${k}]`);
                                return `[vt_${i}_${k}]`;
                            });
                            filters.push(`${vPads.join("")}concat=n=${passes.length}:v=1:a=0[${customLoopVideoSource}]`);
                            if (srcInfo.hasAudio && exportAudioVol > 0) {
                                customLoopAudioSource = `a_loop_src_${i}`;
                                const aPads = passes.map((p, k) => {
                                    filters.push(`[${p.input}:a]asetpts=PTS-STARTPTS,apad=whole_dur=${p.dur.toFixed(6)},atrim=0:${p.dur.toFixed(6)}[at_${i}_${k}]`);
                                    return `[at_${i}_${k}]`;
                                });
                                filters.push(`${aPads.join("")}concat=n=${passes.length}:v=0:a=1[${customLoopAudioSource}]`);
                            }
                        } else {
                            args.push("-fflags", "+genpts+discardcorrupt", "-stream_loop", "-1", "-i", srcPath);
                            loopTrim = `trim=start=${rawStart.toFixed(6)}:duration=${dur.toFixed(6)},`;
                            aLoopTrim = `atrim=start=${rawStart.toFixed(6)}:duration=${dur.toFixed(6)},`;
                        }
                    } else {
                        args.push("-fflags", "+genpts+discardcorrupt", "-ss", rawStart.toFixed(6), "-t", dur.toFixed(6), "-i", srcPath);
                    }
                }

                const stage = buildSceneFilterStages({
                    index: i, scenes: quantizedScenes, draft: exportDraft, start: b.start, duration: dur,
                    width: W, height: H, targetFps, is45, isImage,
                    srcWidth: srcInfo.width, srcHeight: srcInfo.height, srcCrop: sceneCrop, srcHasAudio: srcInfo.hasAudio, srcIsHdr: !isImage && srcInfo.isHdr,
                    mediaIdx, overlayLabel: sceneOverlayLabels[i]!, customLoopVideoSource, customLoopAudioSource, loopTrim, aLoopTrim,
                });
                filters.push(...stage.filters);
                concatInputs.push(`${stage.vMap}${stage.aMap}`);
            }

            let outroDur = 0;
            const outroBlob = formData.get("outroOverlay");
            const hasOutro = Boolean(draft.enableOutro && outroBlob instanceof Blob && outroBlob.size > 0);
            if (hasOutro && outroBlob instanceof Blob) {
                outroDur = Math.max(1, Math.round(clamp(Number(draft.outroDuration) || 5, 1, 15) * targetFps)) / targetFps;
                const outroPath = await writeTempBuffer(Buffer.from(await outroBlob.arrayBuffer()), ".png");
                const oIdx = inputIdx++;
                args.push("-i", outroPath);

                const outroMotion = buildOutroMotionFilters("v_outro_base", {
                    emblem: await attachValidatedSprite("outroEmblemSprite", motionManifest.outroEmblem, isValidEmblemMeta, outroDur),
                    wordmark: await attachValidatedSprite("outroWordmarkSprite", motionManifest.outroWordmark, isValidWordmarkMeta, outroDur),
                });
                filters.push(
                    `[${oIdx}:v]scale=${W}:${H}:flags=${OV_SCALE_FLAGS}:out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=-1:size=1:start=0,fps=${targetFps},trim=duration=${outroDur.toFixed(6)}[v_outro_base]`,
                    ...outroMotion.filters,
                    `[${outroMotion.outputLabel}]fade=t=in:st=0:d=0.25:color=#000000,${OVERLAY_OUTPUT_TAIL}[v_outro]`,
                    `anullsrc=r=48000:cl=stereo:d=${outroDur.toFixed(6)}[a_outro]`,
                );
                concatInputs.push(`[v_outro][a_outro]`);
            }

            const segCount = concatInputs.length;
            filters.push(`${concatInputs.join("")}concat=n=${segCount}:v=1:a=1[v_cat][a_cat]`);

            const globalMotion = buildGlobalMotionFilters("v_cat", {
                emblem: await attachValidatedSprite("emblemSprite", motionManifest.emblem, isValidEmblemMeta, mainDuration),
                wordmark: await attachValidatedSprite("wordmarkSprite", motionManifest.wordmark, isValidWordmarkMeta, mainDuration),
                slashes: await attachValidatedSprite("slashSprite", motionManifest.slashes, isValidSlashMeta, mainDuration),
                mainDuration,
                hasOutro,
            });
            filters.push(...globalMotion.filters);

            let finalVideoLabel = globalMotion.outputLabel;
            let finalAudioMap = "[a_cat]";

            const totalExportDuration = Math.max(0.1, mainDuration + outroDur);

            const assContent = buildAssSubtitles(exportDraft, quantizedScenes, bounds, W, H, is45, is916, masterInfo.duration);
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
                    "-g", String(targetFps * 2), "-keyint_min", String(targetFps * 2), "-sc_threshold", "0",
                    "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
                    "-r", String(targetFps), "-c:a", "aac", "-b:a", "320k", "-ar", "48000", "-movflags", "+faststart", outPath,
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
            } finally {
                for (const release of releasePins) release();
            }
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
                        send({
                            stage: "DOWNLOADING BROADCAST MP4...",
                            percent: 95,
                            downloadUrl: `/api/video/export?id=${encodeURIComponent(exportId)}`,
                            sizeBytes,
                        });
                        if (!streamSignal.aborted) detachOutputFromCleanup(outPath);
                    }
                } catch (err) {
                    if (!streamSignal.aborted) {
                        const msg = err instanceof Error ? err.message : "FFmpeg export failed";
                        console.error("VIDEO_EXPORT_ERROR:", msg);
                        send({ error: msg });
                    }
                } finally {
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
        if (!streamedCleanupOwned) await cleanupTemps();
    }
}
