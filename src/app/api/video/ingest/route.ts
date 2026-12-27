import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
    assertDiskHeadroom, AUDIO_SIDECAR_SUFFIX, buildIngestFfmpegArgs, buildPreviewProxyFfmpegArgs, CACHE_DIR, classifyFrameTimestamps, createFfmpegProgressListener,
    createFileWebStream, createNdjsonResponse, guardLocalMediaRoute, handleRouteError, HttpRouteError, isMediaPinned, jsonNoStore, parseCropdetectBoxes,
    pinCachedMedia, PREVIEW_PROXY_SUFFIX, probeMediaFile, requestMediaDelete, resolveDetectedLetterboxCrop, resolvePreviewProxy, SAFE_MEDIA_ID_RE, spawnExec, toFiniteNumber, toPositiveInt, withExportSlot,
} from "@/lib/server/videoMedia";
import { LONG_GOP_PROXY_THRESHOLD_SEC, type DetectedCropRect, type SourceFrameIndex, type SourceMediaInfo } from "@/types/news";
import { extractIngestMediaId } from "@/utils/idUtils";
import { parseRationalFps } from "@/utils/mediaClock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_CACHED_VIDEOS = 32;
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const STALE_TEMP_AGE_MS = 2 * 60 * 60 * 1000;
const FRAME_LOG_SUFFIX = ".tpe-frame-index.json";
const IMMUTABLE_CACHE_CONTROL = "private, max-age=31536000, immutable";
const MP4_COPYABLE_VIDEO_CODECS = new Set(["h264", "hevc", "vp9", "av1", "mpeg4"]);

const formatMediaEtag = (filePath: string, totalSize: number): string =>
    `"${path.basename(filePath)}-${totalSize}"`;

const matchesIfNoneMatch = (headerVal: string | null, etag: string): boolean => {
    if (!headerVal) return false;
    return headerVal.split(",").some((tag) => {
        const clean = tag.trim().replace(/^W\//, "");
        return clean === "*" || clean === etag;
    });
};

const unlinkMediaWithSidecars = async (baseName: string): Promise<void> => {
    const basePath = path.join(CACHE_DIR, path.basename(baseName));
    await Promise.all([
        fs.promises.unlink(basePath).catch(() => {}),
        fs.promises.unlink(`${basePath}${FRAME_LOG_SUFFIX}`).catch(() => {}),
        fs.promises.unlink(`${basePath}${AUDIO_SIDECAR_SUFFIX}`).catch(() => {}),
        fs.promises.unlink(`${basePath}${PREVIEW_PROXY_SUFFIX}`).catch(() => {}),
    ]);
};

const buildMediaHeaders = (
    contentType: string,
    contentLength: number,
    etag: string,
    range?: { start: number; end: number; totalSize: number }
): Record<string, string> => ({
    ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${range.totalSize}` } : {}),
    "Accept-Ranges": "bytes",
    "Content-Length": String(contentLength),
    "Content-Type": contentType,
    "ETag": etag,
    "Cache-Control": IMMUTABLE_CACHE_CONTROL,
});

const computeGopStats = (frameIndex: SourceFrameIndex | null, durationSec: number): Pick<SourceMediaInfo, "maxGopSec" | "isVfr"> => {
    if (!frameIndex?.keyframes.length) return {};
    const fps = frameIndex.fps > 0 ? frameIndex.fps : frameIndex.nominalFps;
    const times: number[] = [];
    for (const idx of frameIndex.keyframes) {
        const t = !frameIndex.cfr && frameIndex.pts[idx] !== undefined ? frameIndex.pts[idx]! : (fps > 0 ? idx / fps : NaN);
        if (Number.isFinite(t) && (times.length === 0 || t > times[times.length - 1]!)) times.push(t);
    }
    if (!times.length) return { isVfr: !frameIndex.cfr };
    let maxGap = 0;
    for (let i = 1; i < times.length; i++) {
        const gap = times[i]! - times[i - 1]!;
        if (gap > maxGap) maxGap = gap;
    }
    const tailGap = durationSec > times[times.length - 1]! ? durationSec - times[times.length - 1]! : 0;
    return {
        maxGopSec: Math.round((times.length >= 2 ? Math.max(maxGap, tailGap) : durationSec) * 1000) / 1000,
        isVfr: !frameIndex.cfr,
    };
};

const WAVEFORM_SAMPLE_RATE = 2000;
const WAVEFORM_DEFAULT_BINS = 480;

/** Extracts normalized mono peak amplitudes (`0..1`) via streaming 2kHz Float32 PCM pipe without buffering full audio. */
const extractAudioWaveformPeaks = async (
    mp4Path: string,
    durationSec: number,
    signal?: AbortSignal,
    bins = WAVEFORM_DEFAULT_BINS
): Promise<number[] | undefined> => {
    const targetBins = Math.max(16, Math.trunc(bins));
    const fixedBins = durationSec > 0 && Number.isFinite(durationSec);
    const fixedArr = fixedBins ? new Float32Array(targetBins) : null;
    const samplesPerBin = fixedBins ? Math.max(1, (durationSec * WAVEFORM_SAMPLE_RATE) / targetBins) : 100;
    const blockPeaks: number[] = [];
    let blockPeak = 0;
    let blockSamples = 0;
    let sampleIdx = 0;
    let carry: Buffer = Buffer.alloc(0);

    try {
        await spawnExec("ffmpeg", [
            "-v", "error", "-i", mp4Path, "-vn", "-sn", "-dn",
            "-ac", "1", "-ar", String(WAVEFORM_SAMPLE_RATE), "-f", "f32le", "pipe:1",
        ], {
            signal,
            timeoutMs: 20_000,
            onStdoutBuffer: (chunk) => {
                const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
                const alignedLen = buf.length - (buf.length % 4);
                carry = alignedLen < buf.length ? Buffer.from(buf.subarray(alignedLen)) : Buffer.alloc(0);
                if (alignedLen <= 0) return;
                const view = new DataView(buf.buffer, buf.byteOffset, alignedLen);
                for (let off = 0; off < alignedLen; off += 4) {
                    const sample = view.getFloat32(off, true);
                    const abs = Number.isFinite(sample) ? Math.abs(sample) : 0;
                    if (fixedArr) {
                        const binIdx = Math.min(targetBins - 1, Math.floor(sampleIdx / samplesPerBin));
                        if (abs > fixedArr[binIdx]!) fixedArr[binIdx] = abs;
                        sampleIdx++;
                    } else {
                        if (abs > blockPeak) blockPeak = abs;
                        blockSamples++;
                        if (blockSamples >= samplesPerBin) {
                            blockPeaks.push(blockPeak);
                            blockPeak = 0;
                            blockSamples = 0;
                        }
                    }
                }
            },
        });
    } catch (err) {
        if (signal?.aborted) throw err;
        return undefined;
    }

    if (!fixedArr && blockSamples > 0) blockPeaks.push(blockPeak);

    const rawBins = fixedArr
        ? fixedArr
        : (() => {
            if (!blockPeaks.length) return null;
            const out = new Float32Array(targetBins);
            for (let b = 0; b < targetBins; b++) {
                const start = Math.floor((b / targetBins) * blockPeaks.length);
                const end = Math.max(start + 1, Math.floor(((b + 1) / targetBins) * blockPeaks.length));
                let peak = 0;
                for (let j = start; j < end; j++) if ((blockPeaks[j] ?? 0) > peak) peak = blockPeaks[j]!;
                out[b] = peak;
            }
            return out;
        })();

    if (!rawBins) return undefined;
    let maxPeak = 0;
    for (let i = 0; i < rawBins.length; i++) if (rawBins[i]! > maxPeak) maxPeak = rawBins[i]!;
    if (maxPeak <= 1e-6) return undefined;

    const peaks = new Array<number>(rawBins.length);
    for (let i = 0; i < rawBins.length; i++) peaks[i] = Math.round((rawBins[i]! / maxPeak) * 1000) / 1000;
    return peaks;
};

const extractPreviewProxy = async (mp4Path: string, fps: number, hasAudio: boolean, isHdr = false, signal?: AbortSignal): Promise<boolean> => {
    if (await resolvePreviewProxy(mp4Path)) return true;
    const proxyPath = `${mp4Path}${PREVIEW_PROXY_SUFFIX}`;
    const tmpPath = `${proxyPath}.tmp-${crypto.randomUUID()}.mp4`;
    try {
        await spawnExec("ffmpeg", buildPreviewProxyFfmpegArgs(mp4Path, tmpPath, fps, hasAudio, isHdr), { signal, timeoutMs: 120_000 });
        await fs.promises.rename(tmpPath, proxyPath);
        return true;
    } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        if (signal?.aborted) throw err;
        return false;
    }
};

/** Single-pass `ffprobe` reading final container/stream metadata AND video packet PTS/keyframe index. */
const probeOutputMetadataAndFrames = async (
    inputPath: string, mediaUrl: string, fallbackMedia: SourceMediaInfo, fallbackDur: number, signal?: AbortSignal
): Promise<{ frameIndex: SourceFrameIndex | null; mediaInfo: SourceMediaInfo; durationSec: number }> => {
    const entries: { pts: number; isKey: boolean }[] = [];
    let durationSec = fallbackDur;
    let mediaInfo: SourceMediaInfo = fallbackMedia;
    let fmtLine = "";
    let stLine = "";

    const flushCompactLine = (line: string) => {
        if (line.startsWith("packet|")) {
            let ptsStr = "";
            let flags = "";
            for (const part of line.split("|")) {
                if (part.startsWith("pts_time=")) ptsStr = part.slice(9);
                else if (part.startsWith("flags=")) flags = part.slice(6);
            }
            if (!flags.includes("D")) {
                const pts = Number(ptsStr);
                if (Number.isFinite(pts)) entries.push({ pts, isKey: flags.includes("K") });
            }
        } else if (line.startsWith("format|") && !fmtLine) {
            fmtLine = line;
        } else if (line.startsWith("stream|") && !stLine) {
            stLine = line;
        }
    };

    try {
        await spawnExec("ffprobe", [
            "-v", "error", "-show_entries",
            "format=duration,bit_rate,size:stream=codec_type,codec_name,width,height,color_transfer,bit_rate,r_frame_rate,avg_frame_rate,channels:stream_disposition=attached_pic:stream_tags=rotate:stream_side_data=rotation:packet=pts_time,flags",
            "-select_streams", "v:0",
            "-of", "compact=p=1", inputPath,
        ], { signal, timeoutMs: 60_000, onStdoutLine: flushCompactLine });

        const parseCompactFields = (line: string): Record<string, string> => {
            const out: Record<string, string> = {};
            for (const part of line.split("|").slice(1)) {
                const eq = part.indexOf("=");
                if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
            }
            return out;
        };
        if (fmtLine) {
            const f = parseCompactFields(fmtLine);
            const d = Math.max(0, toFiniteNumber(f.duration));
            if (d > 0) durationSec = d;
            const sz = toPositiveInt(f.size);
            if (sz) mediaInfo = { ...mediaInfo, fileSize: sz };
        }
        if (stLine) {
            const s = parseCompactFields(stLine);
            const { exactFps, nominalFps, fpsNum, fpsDen } = parseRationalFps(s.avg_frame_rate, s.r_frame_rate);
            const codedW = toPositiveInt(s.width) ?? mediaInfo.width;
            const codedH = toPositiveInt(s.height) ?? mediaInfo.height;
            const rawRot = toFiniteNumber(s["side_data_list_rotation"] ?? s["tag:rotate"]);
            const isQuarterTurn = Math.abs(Math.round(rawRot)) % 180 === 90;
            const colorTransfer = (s.color_transfer || "").toLowerCase();
            mediaInfo = {
                ...mediaInfo,
                width: isQuarterTurn ? codedH : codedW,
                height: isQuarterTurn ? codedW : codedH,
                exactFps, nominalFps, fpsNum, fpsDen,
                videoCodec: s.codec_name || mediaInfo.videoCodec,
                isHdr: colorTransfer === "arib-std-b67" || colorTransfer === "smpte2084",
                videoBitrate: toPositiveInt(s.bit_rate) ?? mediaInfo.videoBitrate,
            };
        }

        entries.sort((a, b) => a.pts - b.pts);
        if (!entries.length) return { frameIndex: null, mediaInfo, durationSec };

        const startTime = entries[0]!.pts;
        const frameTimes = entries.map((item) => Math.max(0, Math.round((item.pts - startTime) * 1_000_000) / 1_000_000));
        const { cfr, medianInterval } = classifyFrameTimestamps(frameTimes);
        const keyframes: number[] = [];
        for (let i = 0; i < entries.length; i++) if (entries[i]!.isKey) keyframes.push(i);

        return {
            mediaInfo,
            durationSec,
            frameIndex: {
                mediaUrl, fps: mediaInfo.exactFps, nominalFps: mediaInfo.nominalFps,
                ...(mediaInfo.fpsNum && mediaInfo.fpsDen ? { fpsNum: mediaInfo.fpsNum, fpsDen: mediaInfo.fpsDen } : {}),
                startTime,
                duration: frameTimes.at(-1)! + (medianInterval || 1 / mediaInfo.exactFps),
                frameCount: frameTimes.length, cfr, keyframes, pts: cfr ? [] : frameTimes,
            },
        };
    } catch (err) {
        if (signal?.aborted) throw err;
        return { frameIndex: null, mediaInfo, durationSec };
    }
};

const persistFrameIndexSidecar = async (mediaName: string, mediaUrl: string, frameIndex: SourceFrameIndex | null): Promise<string | undefined> => {
    if (!frameIndex) return undefined;
    const frameLogName = `${mediaName}${FRAME_LOG_SUFFIX}`;
    await fs.promises.writeFile(path.join(CACHE_DIR, frameLogName), JSON.stringify({ ...frameIndex, mediaUrl }), "utf8");
    return `/api/video/ingest?frameIndex=${encodeURIComponent(frameLogName)}`;
};

const CROPDETECT_SAMPLE_RATIOS = [0.12, 0.27, 0.42, 0.57, 0.72, 0.86] as const;

/** Single-process FFmpeg `cropdetect` probing evenly spaced frames to detect symmetric baked-in black bars. */
const detectBlackBars = async (
    mp4Path: string,
    durationSec: number,
    srcWidth: number,
    srcHeight: number,
    signal?: AbortSignal
): Promise<DetectedCropRect | undefined> => {
    if (srcWidth < 128 || srcHeight < 128) return undefined;
    const sampleTimes = durationSec > 0.5
        ? CROPDETECT_SAMPLE_RATIOS.map((r) => Math.max(0, Math.round(durationSec * r * 1000) / 1000))
        : [0];
    const boxes: DetectedCropRect[] = [];
    const inputs: string[] = [];
    const filterParts: string[] = [];
    const concatPads: string[] = [];
    for (let i = 0; i < sampleTimes.length; i++) {
        inputs.push("-ss", String(sampleTimes[i]), "-i", mp4Path);
        filterParts.push(`[${i}:v]trim=end_frame=3,setpts=PTS-STARTPTS[cv${i}]`);
        concatPads.push(`[cv${i}]`);
    }
    const filter = `${filterParts.join(";")};${concatPads.join("")}concat=n=${sampleTimes.length}:v=1:a=0,cropdetect=limit=24:round=2:reset=0:skip=0`;
    try {
        await spawnExec("ffmpeg", [
            "-hide_banner", "-loglevel", "info", "-nostats",
            ...inputs, "-an", "-sn", "-dn", "-filter_complex", filter, "-f", "null", "-",
        ], {
            signal,
            timeoutMs: 12_000,
            onStderrLine: (line) => {
                const parsed = parseCropdetectBoxes(line);
                if (parsed.length) boxes.push(...parsed);
            },
        });
    } catch (err) {
        if (signal?.aborted) throw err;
    }
    return resolveDetectedLetterboxCrop(boxes, srcWidth, srcHeight);
};

/** Remuxes copyable codecs bit-for-bit (`-c:v copy`) or software-transcodes incompatible codecs (`vp8`, `prores`, etc.) to BT.709 H.264 MP4. */
const runLosslessVideoIngest = async (
    inputPath: string, outputPath: string, fileSize: number, stripEditList: boolean, isMkv: boolean,
    onStage?: (stage: string) => void, signal?: AbortSignal
) => {
    onStage?.("PROBING STREAMS & CODECS (FFPROBE)...");
    const {
        probeOk, probeError, hasVideo, copyAudio, durationSec, startTime, videoStartTime, audioStartTime,
        hasVideoPreroll = false, hasAudioPreroll = false, mediaInfo: rawMediaInfo,
    } = await probeMediaFile(inputPath, { fileSize, signal, checkPreroll: stripEditList });
    if (!probeOk || !hasVideo) {
        throw new HttpRouteError(
            !probeOk ? (probeError || "Uploaded file could not be probed as a valid video") : "Uploaded file has no readable video stream",
            422
        );
    }
    const rawVideoCodec = (rawMediaInfo.videoCodec || "").toLowerCase();
    const videoEmptyEditDelay = stripEditList && rawMediaInfo.hasAudio && (videoStartTime ?? 0) > (audioStartTime ?? 0) + 0.03
        ? (videoStartTime ?? 0)
        : 0;
    const needsVideoEditListBake = stripEditList && (hasVideoPreroll || videoEmptyEditDelay > 0.03);
    const canCopyVideo = !needsVideoEditListBake && (!rawVideoCodec || MP4_COPYABLE_VIDEO_CODECS.has(rawVideoCodec));
    const effectiveCopyAudio = copyAudio && !needsVideoEditListBake && !hasAudioPreroll;
    const preserveEditListSync = Boolean(rawMediaInfo.audioDelaySec && Math.abs(rawMediaInfo.audioDelaySec) > 0.03);
    const syncAudioFilter = !effectiveCopyAudio && Boolean(rawMediaInfo.hasAudio)
        && (stripEditList || hasAudioPreroll || needsVideoEditListBake || preserveEditListSync);
    const trimStartSec = videoEmptyEditDelay > 0.03 ? videoEmptyEditDelay : undefined;

    let stageLabel = needsVideoEditListBake
        ? "NORMALIZING MP4 EDIT-LIST A/V SYNC (H.264 + AAC)"
        : !canCopyVideo
            ? `TRANSCODING ${rawVideoCodec.toUpperCase()} TO H.264 MP4`
            : effectiveCopyAudio
                ? "AAC AUDIO DETECTED — LOSSLESS STREAM COPY (+FASTSTART)"
                : "RE-ENCODING AUDIO TO 48KHZ AAC & MOVING MOOV ATOM";
    onStage?.(`${stageLabel}... 0%`);

    const sidecarPath = `${outputPath}${AUDIO_SIDECAR_SUFFIX}`;
    const inlineAudioSidecar = Boolean(rawMediaInfo.hasAudio);
    const primaryArgs = buildIngestFfmpegArgs({
        inputPath, outputPath, sidecarPath, stripEditList, syncAudioFilter, trimStartSec, isMkv, startTime,
        canCopyVideo, rawVideoCodec, isHdr: rawMediaInfo.isHdr, copyAudio: effectiveCopyAudio, inlineAudioSidecar, audioChannels: rawMediaInfo.audioChannels,
    });
    const runEncode = (args: string[], copyMode: boolean) => spawnExec("ffmpeg", args, {
        signal,
        timeoutMs: copyMode ? 180_000 : 300_000,
        onStdoutLine: onStage ? createFfmpegProgressListener(durationSec, {
            maxPct: 99,
            onEnd: () => onStage("FINALIZING MOOV ATOM (+FASTSTART)... 99%"),
            onUpdate: ({ pct, speed }) => onStage(`${stageLabel}... ${pct}%${speed ? ` (${speed})` : ""}`),
        }) : undefined,
    });

    let didTranscodeVideo = !canCopyVideo;
    if (canCopyVideo) {
        try {
            await runEncode(primaryArgs, true);
        } catch (err) {
            if (signal?.aborted) throw err;
            await Promise.all([
                fs.promises.unlink(outputPath).catch(() => {}),
                fs.promises.unlink(sidecarPath).catch(() => {}),
            ]);
            console.warn("INGEST_STREAM_COPY_FALLBACK:", err instanceof Error ? err.message : err);
            stageLabel = "STREAM COPY REJECTED — TRANSCODING TO H.264 MP4";
            onStage?.(`${stageLabel}... 0%`);
            didTranscodeVideo = true;
            const fallbackArgs = buildIngestFfmpegArgs({
                inputPath, outputPath, sidecarPath, stripEditList, syncAudioFilter: Boolean(rawMediaInfo.hasAudio), trimStartSec, isMkv, startTime,
                canCopyVideo: false, rawVideoCodec, isHdr: rawMediaInfo.isHdr, copyAudio: false, inlineAudioSidecar, audioChannels: rawMediaInfo.audioChannels,
            });
            await withExportSlot(() => runEncode(fallbackArgs, false), signal);
        }
    } else {
        await withExportSlot(() => runEncode(primaryArgs, false), signal);
    }

    onStage?.("INDEXING SOURCE FRAMES & WAVEFORM...");
    const [{ frameIndex, mediaInfo, durationSec: probedDurationSec }, audioPeaks, detectedCrop] = await Promise.all([
        probeOutputMetadataAndFrames(outputPath, "", rawMediaInfo, durationSec, signal),
        rawMediaInfo.hasAudio ? extractAudioWaveformPeaks(outputPath, durationSec, signal) : Promise.resolve(undefined),
        detectBlackBars(outputPath, durationSec, rawMediaInfo.width, rawMediaInfo.height, signal),
    ]);
    const enrichedFrameIndex = frameIndex && audioPeaks?.length ? { ...frameIndex, audioPeaks } : frameIndex;
    const resolvedDuration = probedDurationSec > 0 ? probedDurationSec : (enrichedFrameIndex?.duration ?? 0);
    const gopStats = computeGopStats(enrichedFrameIndex, resolvedDuration);
    let hasPreviewProxy = false;
    if ((gopStats.maxGopSec ?? 0) > LONG_GOP_PROXY_THRESHOLD_SEC) {
        onStage?.("BUILDING FAST-SCRUB PREVIEW (1S GOP)...");
        hasPreviewProxy = await withExportSlot(() => extractPreviewProxy(outputPath, mediaInfo.nominalFps, Boolean(mediaInfo.hasAudio), Boolean(mediaInfo.isHdr), signal), signal);
    }
    return {
        fps: mediaInfo.exactFps,
        duration: resolvedDuration,
        frameIndex: enrichedFrameIndex,
        mediaInfo: {
            ...mediaInfo,
            ...(didTranscodeVideo ? { videoCodec: "h264" } : {}),
            ...(mediaInfo.hasAudio && (!effectiveCopyAudio || didTranscodeVideo) ? { audioCodec: "aac" } : {}),
            ...gopStats,
            ...(hasPreviewProxy ? { hasPreviewProxy: true } : {}),
            moovBeforeMdat: true,
            detectedCrop,
        },
    };
};

/** Keeps `.next/cache/tpe-videos` bounded to the newest clips and removes stale/orphaned files. */
const pruneCacheDir = async (keepFilename: string): Promise<void> => {
    try {
        const entries = await fs.promises.readdir(CACHE_DIR, { withFileTypes: true });
        const keepNames = new Set([keepFilename, `${keepFilename}${FRAME_LOG_SUFFIX}`, `${keepFilename}${AUDIO_SIDECAR_SUFFIX}`, `${keepFilename}${PREVIEW_PROXY_SUFFIX}`]);
        const now = Date.now();
        const mediaFiles: { name: string; mtimeMs: number }[] = [];
        const sidecarFiles: { name: string; suffix: string }[] = [];
        const staleTemps: string[] = [];

        await Promise.all(entries.map(async (entry) => {
            if (!entry.isFile() || keepNames.has(entry.name)) return;
            if (entry.name.endsWith(FRAME_LOG_SUFFIX)) { sidecarFiles.push({ name: entry.name, suffix: FRAME_LOG_SUFFIX }); return; }
            if (entry.name.endsWith(AUDIO_SIDECAR_SUFFIX)) { sidecarFiles.push({ name: entry.name, suffix: AUDIO_SIDECAR_SUFFIX }); return; }
            if (entry.name.endsWith(PREVIEW_PROXY_SUFFIX)) { sidecarFiles.push({ name: entry.name, suffix: PREVIEW_PROXY_SUFFIX }); return; }
            const fullPath = path.join(CACHE_DIR, entry.name);
            const stat = await fs.promises.stat(fullPath).catch(() => null);
            if (!stat) return;
            if (!SAFE_MEDIA_ID_RE.test(entry.name)) { if (now - stat.mtimeMs > STALE_TEMP_AGE_MS) staleTemps.push(fullPath); return; }
            mediaFiles.push({ name: entry.name, mtimeMs: stat.mtimeMs });
        }));

        mediaFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
        const keptMediaNames = new Set([keepFilename]);
        const evictable: { name: string; mtimeMs: number }[] = [];
        for (const m of mediaFiles) {
            if (isMediaPinned(m.name) || keptMediaNames.size < MAX_CACHED_VIDEOS) keptMediaNames.add(m.name);
            else evictable.push(m);
        }
        await Promise.all([
            ...staleTemps.map((p) => fs.promises.unlink(p).catch(() => {})),
            ...evictable.map((stale) => unlinkMediaWithSidecars(stale.name)),
            ...sidecarFiles
                .filter((s) => {
                    const base = s.name.slice(0, -s.suffix.length);
                    return !keptMediaNames.has(base) && !isMediaPinned(base);
                })
                .map((s) => fs.promises.unlink(path.join(CACHE_DIR, s.name)).catch(() => {})),
        ]);
    } catch { /* non-fatal cache pruning */ }
};

/** Parses an HTTP Range header (`bytes=start-end` | `bytes=-suffix`) against total file size. */
const parseByteRange = (rangeHeader: string, totalSize: number): { start: number; end: number } | null => {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match || totalSize <= 0) return null;
    const [, rawStart, rawEnd] = match;
    let start: number;
    let end: number;
    if (rawStart === "" && rawEnd !== "") {
        const suffix = Number(rawEnd);
        if (!Number.isFinite(suffix) || suffix <= 0) return null;
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
    } else if (rawStart !== "") {
        start = Number(rawStart);
        end = rawEnd !== "" ? Math.min(Number(rawEnd), totalSize - 1) : totalSize - 1;
    } else {
        return null;
    }
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && end < totalSize ? { start, end } : null;
};

const resolveMediaFile = async (request: Request): Promise<{ filePath: string; totalSize: number; contentType: string } | Response> => {
    const id = extractIngestMediaId(request.url) || "";
    if (!SAFE_MEDIA_ID_RE.test(id)) return jsonNoStore({ error: "Invalid video id" }, 400);
    const url = new URL(request.url);
    const basePath = path.join(CACHE_DIR, path.basename(id));
    if (url.searchParams.get("track") === "preview") {
        const proxy = await resolvePreviewProxy(basePath);
        if (proxy) return { filePath: proxy.path, totalSize: proxy.size, contentType: "video/mp4" };
    }
    const stat = await fs.promises.stat(basePath).catch(() => null);
    return stat?.isFile() ? { filePath: basePath, totalSize: stat.size, contentType: "video/mp4" } : jsonNoStore({ error: "Video not found" }, 404);
};

const finalizeIngestedMedia = async (
    rawInputPath: string, outPath: string, mediaName: string, fileSize: number,
    stripEditList: boolean, isMkv: boolean, onStage: ((stage: string) => void) | undefined, signal: AbortSignal | undefined
) => {
    const unpin = pinCachedMedia([mediaName]);
    try {
        const metadata = await runLosslessVideoIngest(rawInputPath, outPath, fileSize, stripEditList, isMkv, onStage, signal);
        if (signal?.aborted) throw new Error("Video ingest aborted");
        const mediaUrl = `/api/video/ingest?id=${encodeURIComponent(mediaName)}`;
        const frameIndexUrl = await persistFrameIndexSidecar(mediaName, mediaUrl, metadata.frameIndex);
        if (signal?.aborted) throw new Error("Video ingest aborted");
        void pruneCacheDir(mediaName);
        return { url: mediaUrl, fps: metadata.fps, duration: metadata.duration, frameIndexUrl: frameIndexUrl || "", mediaInfo: metadata.mediaInfo };
    } finally {
        unpin();
    }
};

/** Stores uploaded video with lossless `-c:v copy` + smart AAC sync for HTTP 206 streaming. */
export async function POST(request: Request) {
    const blocked = guardLocalMediaRoute(request, "Server video ingest is unavailable on serverless deployments.");
    if (blocked) return blocked;

    const contentLength = Number(request.headers.get("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES + 1024 * 1024) {
        return jsonNoStore({ error: "Video exceeds 500MB upload limit" }, 413);
    }

    let rawPath: string | null = null;
    let mediaName: string | null = null;

    try {
        let formData: FormData;
        try { formData = await request.formData(); } catch { return jsonNoStore({ error: "Invalid multipart upload form data" }, 400); }
        const file = formData.get("file");
        if (!(file instanceof Blob) || file.size === 0) return jsonNoStore({ error: "Missing or empty video file in form data" }, 400);
        if (file.size > MAX_UPLOAD_BYTES) return jsonNoStore({ error: "Video exceeds 500MB upload limit" }, 413);

        await fs.promises.mkdir(CACHE_DIR, { recursive: true });
        await assertDiskHeadroom(Math.max(500 * 1024 * 1024, file.size * 2 + 64 * 1024 * 1024));
        const uid = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        const rawName = file instanceof File ? file.name : "upload.mp4";
        const safeExt = /\.(mp4|mov|webm|mkv|m4v)$/i.exec(rawName)?.[0].toLowerCase() ?? ".mp4";
        rawPath = path.join(CACHE_DIR, `raw-${uid}${safeExt}`);
        mediaName = `media-${uid}.mp4`;
        const outPath = path.join(CACHE_DIR, mediaName);

        if (typeof file.stream === "function") {
            await pipeline(Readable.fromWeb(file.stream() as Parameters<typeof Readable.fromWeb>[0]), fs.createWriteStream(rawPath), { signal: request.signal });
        } else {
            await fs.promises.writeFile(rawPath, Buffer.from(await file.arrayBuffer()));
        }

        const stripEditList = safeExt === ".mp4" || safeExt === ".mov" || safeExt === ".m4v";
        const isMkv = safeExt === ".mkv";
        if (request.headers.get("accept")?.includes("application/x-ndjson")) {
            const streamRawPath = rawPath;
            const streamMediaName = mediaName;
            rawPath = null;
            mediaName = null;
            return createNdjsonResponse(request.signal, async (send, streamSignal) => {
                try {
                    send({ stage: "SAVING RAW STREAM TO STUDIO CACHE..." });
                    const payload = await finalizeIngestedMedia(streamRawPath, outPath, streamMediaName, file.size, stripEditList, isMkv, (stage) => send({ stage }), streamSignal);
                    send({ stage: "SYNCING MONITOR METADATA...", ...payload });
                } catch (err) {
                    await unlinkMediaWithSidecars(streamMediaName);
                    if (!streamSignal.aborted) {
                        const msg = err instanceof Error ? err.message : "Video ingest failed";
                        console.error("VIDEO_INGEST_ERROR:", msg);
                        send({ error: msg });
                    }
                } finally {
                    await fs.promises.unlink(streamRawPath).catch(() => {});
                }
            });
        }

        return jsonNoStore(await finalizeIngestedMedia(rawPath, outPath, mediaName, file.size, stripEditList, isMkv, undefined, request.signal));
    } catch (error) {
        if (mediaName) await unlinkMediaWithSidecars(mediaName);
        return handleRouteError(request, error, "VIDEO_INGEST_ERROR", "Video ingest failed");
    } finally {
        if (rawPath) await fs.promises.unlink(rawPath).catch(() => {});
    }
}

const serveFrameIndexRequest = async (request: Request, frameIndexName: string, headOnly: boolean): Promise<Response> => {
    const mediaId = frameIndexName.endsWith(FRAME_LOG_SUFFIX) ? frameIndexName.slice(0, -FRAME_LOG_SUFFIX.length) : "";
    if (!SAFE_MEDIA_ID_RE.test(mediaId)) return jsonNoStore({ error: "Invalid frame index name" }, 400);
    const fullPath = path.join(CACHE_DIR, path.basename(frameIndexName));
    if (headOnly) {
        const stat = await fs.promises.stat(fullPath).catch(() => null);
        if (!stat?.isFile()) return jsonNoStore({ error: "Frame index not found" }, 404);
        const etag = formatMediaEtag(fullPath, stat.size);
        if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return new Response(null, { status: 304, headers: { "ETag": etag, "Cache-Control": IMMUTABLE_CACHE_CONTROL } });
        }
        return new Response(null, {
            status: 200,
            headers: {
                "Content-Type": "application/json",
                "Content-Length": String(stat.size),
                "ETag": etag,
                "Cache-Control": IMMUTABLE_CACHE_CONTROL,
            },
        });
    }
    try {
        const buf = await fs.promises.readFile(fullPath);
        const etag = formatMediaEtag(fullPath, buf.byteLength);
        if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
            return new Response(null, { status: 304, headers: { "ETag": etag, "Cache-Control": IMMUTABLE_CACHE_CONTROL } });
        }
        return new Response(buf, {
            headers: {
                "Content-Type": "application/json",
                "Content-Length": String(buf.byteLength),
                "ETag": etag,
                "Cache-Control": IMMUTABLE_CACHE_CONTROL,
            },
        });
    } catch {
        return jsonNoStore({ error: "Frame index not found" }, 404);
    }
};

/** Handles metadata preflight probes without allocating a file stream. */
export async function HEAD(request: Request) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    const frameIndexName = new URL(request.url).searchParams.get("frameIndex") || "";
    if (frameIndexName) return serveFrameIndexRequest(request, frameIndexName, true);
    const resolved = await resolveMediaFile(request);
    if (resolved instanceof Response) return resolved;
    const etag = formatMediaEtag(resolved.filePath, resolved.totalSize);
    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
        return new Response(null, { status: 304, headers: { "ETag": etag, "Cache-Control": IMMUTABLE_CACHE_CONTROL } });
    }
    return new Response(null, { status: 200, headers: buildMediaHeaders(resolved.contentType, resolved.totalSize, etag) });
}

/** Streams stored studio videos with cancellation-safe HTTP 206 Partial Content byte ranges. */
export async function GET(request: Request) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    const reqUrl = new URL(request.url);
    const frameIndexName = reqUrl.searchParams.get("frameIndex") || "";
    if (frameIndexName) return serveFrameIndexRequest(request, frameIndexName, false);

    const resolved = await resolveMediaFile(request);
    if (resolved instanceof Response) return resolved;
    const { filePath, totalSize, contentType } = resolved;
    const etag = formatMediaEtag(filePath, totalSize);
    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
        return new Response(null, { status: 304, headers: { "ETag": etag, "Cache-Control": IMMUTABLE_CACHE_CONTROL } });
    }

    const rangeHeader = request.headers.get("range");
    const ifRange = request.headers.get("if-range")?.trim();
    const ifRangeMatches = !ifRange || ifRange.replace(/^W\//, "") === etag;
    if (rangeHeader && !rangeHeader.includes(",") && ifRangeMatches) {
        const range = parseByteRange(rangeHeader, totalSize);
        if (!range) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${totalSize}`, "ETag": etag } });
        return new Response(createFileWebStream(filePath, range), { status: 206, headers: buildMediaHeaders(contentType, range.end - range.start + 1, etag, { ...range, totalSize }) });
    }
    return new Response(createFileWebStream(filePath), { status: 200, headers: buildMediaHeaders(contentType, totalSize, etag) });
}

/** Immediately removes a cached studio video and its frame-index & audio sidecars on explicit clear/reset. */
export async function DELETE(request: Request) {
    const id = extractIngestMediaId(request.url) || "";
    if (!SAFE_MEDIA_ID_RE.test(id)) return jsonNoStore({ error: "Invalid video id" }, 400);
    await requestMediaDelete(id, unlinkMediaWithSidecars);
    return new Response(null, { status: 204 });
}
