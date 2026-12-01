import { NextResponse } from "next/server";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { VideoDraft } from "@/types/news";
import { clamp, getSceneBoundaries, getSceneMediaSpans, getTimelineStructure, wrapMediaTime } from "@/types/news";
import { VIDEO_FORMAT_CONFIGS } from "@/config/omnichannel";
import {
    assertDiskHeadroom, CACHE_DIR, computeExportVbvCeiling, createFileWebStream,
    createNdjsonResponse, fileExists, getFilterComplexScriptFlag, getWorkerThreadCount, parseFfmpegProgressPercent,
    probeMediaFile, resolveCachedVideoPath, spawnExec, sweepStaleExportFiles, withExportSlot,
} from "@/lib/server/videoMedia";
import { buildAssSubtitles, escapeFfmpegFilterPath } from "@/lib/server/ffmpegFilters";
import { build45ProgressBarYExpr, buildGlobalMotionFilters, buildOutroMotionFilters, buildProgressBarFilters, buildSceneFilterStages, OV_SCALE_FLAGS } from "@/lib/server/ffmpegSceneGraph";
import type { EmblemSpriteMeta, ExportMotionManifest, SlashMotionMeta, SpriteTrackMeta, WordmarkSpriteMeta } from "@/app/admin/utils/exportMotionSprites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const SAFE_EXPORT_ID_RE = /^export-\d+-[a-f0-9]{8}\.mp4$/;

const badRequest = (error: string) => NextResponse.json({ error }, { status: 400 });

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
    return Boolean(s && typeof s === "object" && Number.isFinite(s.x) && Number.isFinite(s.y) && (s.cellW ?? 0) >= 2 && (s.cellH ?? 0) >= 2 && (s.cols ?? 0) >= 1 && (s.frameCount ?? 0) >= 1 && (s.fps ?? 0) >= 1);
};
const isValidEmblemMeta = (m: unknown): m is EmblemSpriteMeta => isValidSprite(m) && (m as EmblemSpriteMeta).cueDuration > 0 && Array.isArray((m as EmblemSpriteMeta).cues);
const isValidWordmarkMeta = (m: unknown): m is WordmarkSpriteMeta => isValidSprite(m) && Number.isFinite((m as WordmarkSpriteMeta).restIndex) && Array.isArray((m as WordmarkSpriteMeta).sheenCues);
const isValidSlashMeta = (m: unknown): m is SlashMotionMeta => {
    const s = m as Partial<SlashMotionMeta> | null | undefined;
    return Boolean(s && typeof s === "object" && Number.isFinite(s.x1) && Number.isFinite(s.y1) && Number.isFinite(s.x2) && Number.isFinite(s.y2) && (s.w ?? 0) >= 2 && (s.h ?? 0) >= 2);
};

/** Streams a completed broadcast MP4 once and unlinks it on stream close (`unlinkOnClose: true`). */
export async function GET(request: Request) {
    if (process.env.VERCEL === "1") return NextResponse.json({ error: "Server export unavailable on serverless." }, { status: 501 });
    const id = new URL(request.url).searchParams.get("id") || "";
    if (!SAFE_EXPORT_ID_RE.test(id)) return badRequest("Invalid export id");
    const filePath = path.join(CACHE_DIR, path.basename(id));
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat?.isFile()) return NextResponse.json({ error: "Export file not found or already downloaded" }, { status: 404 });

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
    if (process.env.VERCEL === "1") {
        return NextResponse.json(
            { error: "Server-side FFmpeg MP4 export is unavailable on serverless deployments. Use PNG Overlays (.ZIP) or run the studio locally." },
            { status: 501 }
        );
    }
    if (request.signal.aborted) return new Response(null, { status: 499 });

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
        const formData = await request.formData();
        const draftRaw = formData.get("draft");
        if (typeof draftRaw !== "string") return badRequest("Missing draft payload");

        let draft: VideoDraft;
        try { draft = JSON.parse(draftRaw) as VideoDraft; } catch { return badRequest("Invalid draft JSON payload"); }
        if (!draft || typeof draft !== "object") return badRequest("Invalid draft payload");

        const format = VIDEO_FORMAT_CONFIGS[draft.aspectRatio];
        if (!format) return badRequest("Unsupported video aspect ratio");

        const scenes = Array.isArray(draft.scenes) ? draft.scenes : [];
        if (!scenes.length || !scenes.every((s) => s && typeof s === "object")) return badRequest("No valid timeline scenes to export");
        if (scenes.length > 25) return badRequest("Timeline exceeds maximum 25 scenes per export");

        const masterPath = await resolveCachedVideoPath(draft.videoUrl);
        if (!masterPath) return badRequest("Master video must be uploaded to the studio first.");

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

            const { width: W, height: H } = format;
            const is45 = draft.aspectRatio === "4:5";
            const is916 = draft.aspectRatio === "9:16";
            const targetFps = masterInfo.fps || 30;
            const quantizedScenes = scenes.map((s) => ({
                ...s,
                duration: Math.max(1, Math.round(clamp(Number(s.duration) || 5, 0.5, 180) * targetFps)) / targetFps,
            }));
            const exportDraft: VideoDraft = { ...draft, scenes: quantizedScenes };
            const exportAudioVol = draft.isMuted ? 0 : clamp(Number.isFinite(draft.volume) ? draft.volume! : 1, 0, 1);
            const bounds = getSceneBoundaries(quantizedScenes);
            const sceneSpans = getSceneMediaSpans(quantizedScenes);
            const mainDuration = bounds.length > 0 ? bounds[bounds.length - 1]!.end : 0;
            const { hasReHook, storyIdx: setupIdx, storyOffset: setupOffset } = getTimelineStructure(quantizedScenes);

            const args: string[] = [];
            const filters: string[] = [];
            const concatInputs: string[] = [];
            const sceneGeoms: { start: number; dur: number; srcWidth: number; srcHeight: number }[] = [];
            let inputIdx = 0;
            let hasAnyRealAudio = false;

            const attachLoopedSprite = async (field: string, durSec: number): Promise<number | null> => {
                const raw = formData.get(field);
                if (!(raw instanceof Blob) || raw.size === 0) return null;
                const spritePath = await writeTempBuffer(Buffer.from(await raw.arrayBuffer()), ".png");
                const idx = inputIdx++;
                args.push("-loop", "1", "-framerate", String(targetFps), "-t", Math.max(0.05, durSec).toFixed(3), "-i", spritePath);
                return idx;
            };

            // Resolve unique scene overlays once (client sends deduplicated `overlay_u*` + `overlayMap`; falls back to legacy `overlay_*`)
            const uniqueOverlayPaths: string[] = [];
            const sceneOverlayKeyIdx: number[] = [];
            const rawOverlayMap = formData.get("overlayMap");
            let parsedOverlayMap: number[] | null = null;
            if (typeof rawOverlayMap === "string" && rawOverlayMap.trim()) {
                try {
                    const arr = JSON.parse(rawOverlayMap) as unknown;
                    if (Array.isArray(arr) && arr.length === quantizedScenes.length && arr.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)) {
                        parsedOverlayMap = arr as number[];
                    }
                } catch { /* fall back to per-scene overlays */ }
            }

            if (parsedOverlayMap) {
                const localIdxByClientIdx = new Map<number, number>();
                for (let i = 0; i < parsedOverlayMap.length; i++) {
                    const uIdx = parsedOverlayMap[i]!;
                    let localIdx = localIdxByClientIdx.get(uIdx);
                    if (localIdx === undefined) {
                        const ovBlob = formData.get(`overlay_u${uIdx}`);
                        if (!(ovBlob instanceof Blob) || ovBlob.size === 0) throw new Error(`Missing overlay_u${uIdx}`);
                        const p = await writeTempBuffer(Buffer.from(await ovBlob.arrayBuffer()), ".png");
                        localIdx = uniqueOverlayPaths.length;
                        uniqueOverlayPaths.push(p);
                        localIdxByClientIdx.set(uIdx, localIdx);
                    }
                    sceneOverlayKeyIdx.push(localIdx);
                }
            } else {
                const idxByHash = new Map<string, number>();
                for (let i = 0; i < quantizedScenes.length; i++) {
                    const ovBlob = formData.get(`overlay_${i}`);
                    if (!(ovBlob instanceof Blob) || ovBlob.size === 0) throw new Error(`Missing overlay_${i}`);
                    const buf = Buffer.from(await ovBlob.arrayBuffer());
                    const hash = crypto.createHash("sha1").update(buf).digest("hex");
                    let localIdx = idxByHash.get(hash);
                    if (localIdx === undefined) {
                        const p = await writeTempBuffer(buf, ".png");
                        localIdx = uniqueOverlayPaths.length;
                        uniqueOverlayPaths.push(p);
                        idxByHash.set(hash, localIdx);
                    }
                    sceneOverlayKeyIdx.push(localIdx);
                }
            }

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
                const isImage = s.mediaType === "image" && customMediaBlob !== null;
                const cachedSceneVideo = !customMediaBlob && s.mediaType !== "image" ? await resolveCachedVideoPath(s.mediaUrl) : null;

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
                sceneGeoms.push({ start: b.start, dur, srcWidth: srcInfo.width, srcHeight: srcInfo.height });

                const mediaIdx = inputIdx++;
                let loopTrim = "";
                let aLoopTrim = "";
                let customLoopVideoSource: string | null = null;
                let customLoopAudioSource: string | null = null;

                if (isImage) {
                    args.push("-framerate", String(targetFps), "-loop", "1", "-t", dur.toFixed(3), "-i", srcPath);
                } else {
                    const rawStart = i === 0 || (hasReHook && i === 1) || srcPath !== masterPath
                        ? clampOffset(s.clipStartOffset, srcInfo.duration)
                        : clampOffset(wrapMediaTime(exportDraft, b.start, srcInfo.duration), srcInfo.duration);
                    const needsLoop = rawStart + dur > srcInfo.duration - 0.1;

                    if (needsLoop) {
                        const hasExplicitOffset = typeof s.clipStartOffset === "number" && Number.isFinite(s.clipStartOffset) && s.clipStartOffset >= 0;
                        const spanAnchor = sceneSpans[i]?.loopAnchorStart;
                        const loopStart = i === 0 || (hasReHook && i === 1) || srcPath !== masterPath || i < setupIdx || hasExplicitOffset
                            ? clampOffset(s.clipStartOffset, srcInfo.duration)
                            : clampOffset(spanAnchor !== undefined ? spanAnchor : setupOffset, srcInfo.duration);
                        const firstPassDur = Math.max(0.1, srcInfo.duration - rawStart);

                        if (rawStart > loopStart + 0.05 && firstPassDur < dur - 0.05) {
                            const remDur = dur - firstPassDur;
                            const loopIdx = inputIdx++;
                            args.push("-fflags", "+genpts+discardcorrupt", "-ss", rawStart.toFixed(3), "-t", firstPassDur.toFixed(3), "-i", srcPath);
                            args.push("-fflags", "+genpts+discardcorrupt", "-stream_loop", "-1", "-i", srcPath);

                            customLoopVideoSource = `v_loop_src_${i}`;
                            filters.push(
                                `[${mediaIdx}:v]setpts=PTS-STARTPTS[vt1_${i}]`,
                                `[${loopIdx}:v]trim=start=${loopStart.toFixed(3)}:duration=${remDur.toFixed(3)},setpts=PTS-STARTPTS[vt2_${i}]`,
                                `[vt1_${i}][vt2_${i}]concat=n=2:v=1:a=0[${customLoopVideoSource}]`,
                            );
                            if (srcInfo.hasAudio && exportAudioVol > 0) {
                                customLoopAudioSource = `a_loop_src_${i}`;
                                filters.push(
                                    `[${mediaIdx}:a]asetpts=PTS-STARTPTS,apad=whole_dur=${firstPassDur.toFixed(3)},atrim=0:${firstPassDur.toFixed(3)}[at1_${i}]`,
                                    `[${loopIdx}:a]atrim=start=${loopStart.toFixed(3)}:duration=${remDur.toFixed(3)},asetpts=PTS-STARTPTS[at2_${i}]`,
                                    `[at1_${i}][at2_${i}]concat=n=2:v=0:a=1[${customLoopAudioSource}]`,
                                );
                            }
                        } else {
                            args.push("-fflags", "+genpts+discardcorrupt", "-stream_loop", "-1", "-i", srcPath);
                            loopTrim = `trim=start=${rawStart.toFixed(3)}:duration=${dur.toFixed(3)},`;
                            aLoopTrim = `atrim=start=${rawStart.toFixed(3)}:duration=${dur.toFixed(3)},`;
                        }
                    } else {
                        args.push("-fflags", "+genpts+discardcorrupt", "-ss", rawStart.toFixed(3), "-t", dur.toFixed(3), "-i", srcPath);
                    }
                }

                const stage = buildSceneFilterStages({
                    index: i, scenes: quantizedScenes, draft: exportDraft, start: b.start, duration: dur,
                    width: W, height: H, targetFps, is45, isImage,
                    srcWidth: srcInfo.width, srcHeight: srcInfo.height, srcHasAudio: srcInfo.hasAudio, srcIsHdr: !isImage && srcInfo.isHdr,
                    mediaIdx, overlayLabel: sceneOverlayLabels[i], customLoopVideoSource, customLoopAudioSource, loopTrim, aLoopTrim,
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

                const outroEmblemIdx = isValidEmblemMeta(motionManifest.outroEmblem) ? await attachLoopedSprite("outroEmblemSprite", outroDur) : null;
                const outroWordmarkIdx = isValidWordmarkMeta(motionManifest.outroWordmark) ? await attachLoopedSprite("outroWordmarkSprite", outroDur) : null;

                filters.push(
                    `[${oIdx}:v]scale=${W}:${H}:flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=-1:size=1:start=0,fps=${targetFps},trim=duration=${outroDur.toFixed(3)}[v_outro_base]`,
                );
                const outroMotion = buildOutroMotionFilters("v_outro_base", {
                    emblem: outroEmblemIdx !== null && isValidEmblemMeta(motionManifest.outroEmblem) ? { inputIdx: outroEmblemIdx, meta: motionManifest.outroEmblem } : undefined,
                    wordmark: outroWordmarkIdx !== null && isValidWordmarkMeta(motionManifest.outroWordmark) ? { inputIdx: outroWordmarkIdx, meta: motionManifest.outroWordmark } : undefined,
                });
                filters.push(
                    ...outroMotion.filters,
                    `[${outroMotion.outputLabel}]fade=t=in:st=0:d=0.25:color=#000000,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,settb=1/90000[v_outro]`,
                    `anullsrc=r=48000:cl=stereo:d=${outroDur.toFixed(3)}[a_outro]`,
                );
                concatInputs.push(`[v_outro][a_outro]`);
            }

            const segCount = concatInputs.length;
            filters.push(`${concatInputs.join("")}concat=n=${segCount}:v=1:a=1[v_cat][a_cat]`);

            const emblemIdx = isValidEmblemMeta(motionManifest.emblem) ? await attachLoopedSprite("emblemSprite", mainDuration) : null;
            const wordmarkIdx = isValidWordmarkMeta(motionManifest.wordmark) ? await attachLoopedSprite("wordmarkSprite", mainDuration) : null;
            const slashIdx = isValidSlashMeta(motionManifest.slashes) ? await attachLoopedSprite("slashSprite", mainDuration) : null;

            const globalMotion = buildGlobalMotionFilters("v_cat", {
                emblem: emblemIdx !== null && isValidEmblemMeta(motionManifest.emblem) ? { inputIdx: emblemIdx, meta: motionManifest.emblem } : undefined,
                wordmark: wordmarkIdx !== null && isValidWordmarkMeta(motionManifest.wordmark) ? { inputIdx: wordmarkIdx, meta: motionManifest.wordmark } : undefined,
                slashes: slashIdx !== null && isValidSlashMeta(motionManifest.slashes) ? { inputIdx: slashIdx, meta: motionManifest.slashes } : undefined,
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
                filters.push(`[a_cat]alimiter=limit=0.841:attack=5:release=50,loudnorm=I=-14:TP=-1.5:LRA=11:linear=true,aresample=48000[anorm]`);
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
            let lastPct = -1;
            let latestSpeed = "";
            let latestOutSec = 0;

            await withExportSlot(() => {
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
                    onStdoutLine: onProgress ? (line) => {
                        const trimmed = line.trim();
                        if (trimmed.startsWith("speed=")) {
                            const sp = trimmed.slice(6).trim();
                            if (sp && sp !== "N/A") latestSpeed = sp;
                        } else if (trimmed === "progress=end") {
                            onProgress({ stage: "FINALIZING +FASTSTART MP4...", percent: 94 });
                        } else {
                            const rawPct = parseFfmpegProgressPercent(trimmed, totalExportDuration, 99);
                            if (rawPct !== null) {
                                if (trimmed.startsWith("out_time_us=")) {
                                    const us = Number(trimmed.slice(12));
                                    if (Number.isFinite(us) && us > 0) latestOutSec = us / 1_000_000;
                                }
                                const mappedPct = Math.min(93, Math.round(24 + (rawPct / 100) * 69));
                                if (mappedPct !== lastPct) {
                                    lastPct = mappedPct;
                                    const speedNum = Number.parseFloat(latestSpeed);
                                    const etaSec = Number.isFinite(speedNum) && speedNum > 0.05
                                        ? Math.max(1, Math.round((totalExportDuration - latestOutSec) / speedNum))
                                        : undefined;
                                    onProgress({
                                        stage: "ENCODING BROADCAST MP4...",
                                        percent: mappedPct,
                                        speed: latestSpeed || undefined,
                                        etaSec,
                                    });
                                }
                            }
                        }
                    } : undefined,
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
        if (request.signal.aborted) return new Response(null, { status: 499 });
        const message = error instanceof Error ? error.message : "FFmpeg export failed";
        console.error("VIDEO_EXPORT_ERROR:", message);
        return NextResponse.json({ error: message }, { status: 500 });
    } finally {
        if (!streamedCleanupOwned) await cleanupTemps();
    }
}
