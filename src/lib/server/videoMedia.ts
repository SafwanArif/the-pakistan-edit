import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { clamp, type DetectedCropRect, type SourceMediaInfo, type TranscribeLanguageMode } from "@/types/news";
import { extractIngestMediaId } from "@/utils/idUtils";
import { parseRationalFps } from "@/utils/mediaClock";

export const CACHE_DIR = path.join(process.cwd(), ".next", "cache", "tpe-videos");
export const SAFE_MEDIA_ID_RE = /^media-[a-zA-Z0-9_-]+\.mp4$/;
export const SAFE_EXPORT_ID_RE = /^export-\d+-[a-f0-9]{8}\.mp4$/;
export const AUDIO_SIDECAR_SUFFIX = ".tpe-audio.m4a";
export const PREVIEW_PROXY_SUFFIX = ".tpe-preview.mp4";
const STALE_EXPORT_TEMP_RE = /^(exp|subs|filter|export|audio|raw)-/;
const MAX_LINE_BUF_CHARS = 65_536;
const DEFAULT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;

/** Creates a JSON NextResponse with `Cache-Control: no-store` for private API payloads & errors. */
export const jsonNoStore = (body: unknown, status = 200): NextResponse =>
    NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Error carrying an explicit HTTP status code for local media routes. */
export class HttpRouteError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}
interface VideoMediaGlobalState {
    lastSweepAt: number;
    filterScriptFlagPromise: Promise<"-/filter_complex" | "-filter_complex_script"> | null;
    pinnedMediaCounts: Map<string, number>;
    pendingMediaDeletes: Map<string, () => Promise<void>>;
    exportQueueTail: Promise<void>;
}

const g = globalThis as typeof globalThis & { __tpeVideoMediaState?: VideoMediaGlobalState };
const mediaState: VideoMediaGlobalState = (g.__tpeVideoMediaState ??= {
    lastSweepAt: 0,
    filterScriptFlagPromise: null,
    pinnedMediaCounts: new Map<string, number>(),
    pendingMediaDeletes: new Map<string, () => Promise<void>>(),
    exportQueueTail: Promise.resolve(),
});

const toMediaKey = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    const base = path.basename(raw);
    return SAFE_MEDIA_ID_RE.test(base) ? base : null;
};

/** Returns true while any active ingest, export, or transcription holds a pin on `baseName`. */
export const isMediaPinned = (baseName: string): boolean => (mediaState.pinnedMediaCounts.get(path.basename(baseName)) ?? 0) > 0;

/** Ref-counts cached `media-*.mp4` files so `pruneCacheDir` / `DELETE` never evict in-use inputs. */
export const pinCachedMedia = (paths: Iterable<string | null | undefined>): (() => void) => {
    const keys = new Set<string>();
    for (const p of paths) {
        const key = toMediaKey(p);
        if (key) keys.add(key);
    }
    for (const key of keys) mediaState.pinnedMediaCounts.set(key, (mediaState.pinnedMediaCounts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        for (const key of keys) {
            const next = (mediaState.pinnedMediaCounts.get(key) ?? 1) - 1;
            if (next <= 0) {
                mediaState.pinnedMediaCounts.delete(key);
                const deferred = mediaState.pendingMediaDeletes.get(key);
                if (deferred) {
                    mediaState.pendingMediaDeletes.delete(key);
                    void deferred().catch(() => {});
                }
            } else {
                mediaState.pinnedMediaCounts.set(key, next);
            }
        }
    };
};

/** Deletes cached media immediately if unpinned, or defers deletion until the last active pin releases. */
export const requestMediaDelete = async (baseName: string, unlinkFn: (name: string) => Promise<void>): Promise<void> => {
    const key = path.basename(baseName);
    if (isMediaPinned(key)) {
        mediaState.pendingMediaDeletes.set(key, () => unlinkFn(key));
        return;
    }
    await unlinkFn(key);
};

/**
 * Resolves the active FFmpeg filtergraph-from-file flag (`-/filter_complex` on FFmpeg 7.1+/8.x,
 * `-filter_complex_script` on older FFmpeg builds) so Windows 32KB CreateProcess safety works everywhere.
 */
export const getFilterComplexScriptFlag = (): Promise<"-/filter_complex" | "-filter_complex_script"> => {
    if (!mediaState.filterScriptFlagPromise) {
        mediaState.filterScriptFlagPromise = spawnExec("ffmpeg", ["-h", "long"], { timeoutMs: 5000 })
            .then(({ stdout, stderr }) =>
                `${stdout}\n${stderr}`.includes("-filter_complex_script") ? ("-filter_complex_script" as const) : ("-/filter_complex" as const)
            )
            .catch(() => {
                mediaState.filterScriptFlagPromise = null;
                return "-/filter_complex" as const;
            });
    }
    return mediaState.filterScriptFlagPromise;
};

/** Blocks serverless runtimes (501) and already-aborted requests (499) before heavy local media work. */
export const guardLocalMediaRoute = (request: Request, serverlessMessage: string): Response | null => {
    if (process.env.VERCEL === "1") return jsonNoStore({ error: serverlessMessage }, 501);
    if (request.signal.aborted) return new Response(null, { status: 499 });
    return null;
};

/** Uniform terminal error response for local media routes (499 on abort, explicit HttpRouteError status, or 500). */
export const handleRouteError = (request: Request, error: unknown, logTag: string, fallbackMessage: string): Response => {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    const status = error instanceof HttpRouteError ? error.status : 500;
    const message = error instanceof Error ? error.message : fallbackMessage;
    console.error(`${logTag}:`, message);
    return jsonNoStore({ error: message }, status);
};

const resolveExistingSidecar = async (sidecarPath: string): Promise<{ path: string; size: number } | null> => {
    const stat = await fs.promises.stat(sidecarPath).catch(() => null);
    return stat?.isFile() && stat.size > 0 ? { path: sidecarPath, size: stat.size } : null;
};

/** Returns a verified non-empty `.tpe-audio.m4a` sidecar path & size for `mp4Path`, or `null` if absent. */
export const resolveAudioSidecar = (mp4Path: string): Promise<{ path: string; size: number } | null> =>
    resolveExistingSidecar(`${mp4Path}${AUDIO_SIDECAR_SUFFIX}`);

/** Returns a verified non-empty 1s-GOP `.tpe-preview.mp4` scrub proxy path & size for `mp4Path`, or `null`. */
export const resolvePreviewProxy = (mp4Path: string): Promise<{ path: string; size: number } | null> =>
    resolveExistingSidecar(`${mp4Path}${PREVIEW_PROXY_SUFFIX}`);

/** Parses FFmpeg `-progress pipe:1` stdout lines into deduplicated progress, speed, and ETA callbacks. */
export const createFfmpegProgressListener = (
    durationSec: number,
    opts: {
        maxPct?: number;
        onUpdate: (info: { pct: number; outSec: number; speed?: string; etaSec?: number }) => void;
        onEnd?: () => void;
    }
): ((line: string) => void) => {
    let lastPct = -1;
    let latestSpeed = "";
    let latestOutSec = 0;
    const maxPct = opts.maxPct ?? 99;
    return (line: string) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("speed=")) {
            const sp = trimmed.slice(6).trim();
            if (sp && sp !== "N/A") latestSpeed = sp;
        } else if (trimmed === "progress=end") {
            opts.onEnd?.();
        } else {
            const pct = parseFfmpegProgressPercent(trimmed, durationSec, maxPct);
            if (pct === null) return;
            if (trimmed.startsWith("out_time_us=")) {
                const us = Number(trimmed.slice(12));
                if (Number.isFinite(us) && us > 0) latestOutSec = us / 1_000_000;
            }
            if (pct === lastPct) return;
            lastPct = pct;
            const speedNum = Number.parseFloat(latestSpeed);
            const etaSec = Number.isFinite(speedNum) && speedNum > 0.05 && durationSec > latestOutSec
                ? Math.max(1, Math.round((durationSec - latestOutSec) / speedNum))
                : undefined;
            opts.onUpdate({ pct, outSec: latestOutSec, speed: latestSpeed || undefined, etaSec });
        }
    };
};

/** Returns a safe multi-core worker thread count leaving 2 threads free for UI & OS responsiveness. */
export const getWorkerThreadCount = (): string => String(Math.max(2, os.cpus().length - 2));

const toFiniteNumber = (raw?: string | number, fallback = 0): number => {
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
};

const toPositiveInt = (raw?: string | number): number | undefined => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
};

/** Creates a cancellation-safe NDJSON streaming Response propagating `request.signal` and `ReadableStream.cancel()`. */
export const createNdjsonResponse = (
    requestSignal: AbortSignal | undefined,
    run: (send: (payload: Record<string, unknown>) => boolean, signal: AbortSignal) => Promise<void>
): Response => {
    const enc = new TextEncoder();
    const streamAc = new AbortController();
    const signal = requestSignal ? AbortSignal.any([requestSignal, streamAc.signal]) : streamAc.signal;
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            const send = (payload: Record<string, unknown>): boolean => {
                if (signal.aborted) return false;
                try {
                    controller.enqueue(enc.encode(`${JSON.stringify(payload)}\n`));
                    return true;
                } catch {
                    streamAc.abort();
                    return false;
                }
            };
            try {
                await run(send, signal);
            } finally {
                try { controller.close(); } catch { /* stream closed */ }
            }
        },
        cancel() {
            streamAc.abort();
        },
    });
    return new Response(stream, {
        headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        },
    });
};

/** Classifies sorted frame PTS values as CFR vs VFR using a 2ms tolerance around the median frame interval. */
export const classifyFrameTimestamps = (frameTimes: number[]): { cfr: boolean; medianInterval: number } => {
    if (frameTimes.length < 3) {
        const rawDt = frameTimes.length === 2 ? frameTimes[1]! - frameTimes[0]! : 1 / 30;
        return { cfr: true, medianInterval: Number.isFinite(rawDt) && rawDt > 0 ? Math.max(0.001, rawDt) : 1 / 30 };
    }
    const intervals: number[] = [];
    for (let i = 1; i < frameTimes.length; i++) {
        const dt = frameTimes[i]! - frameTimes[i - 1]!;
        if (Number.isFinite(dt) && dt > 0) intervals.push(dt);
    }
    if (!intervals.length) return { cfr: true, medianInterval: 1 / 30 };
    const sorted = [...intervals].sort((a, b) => a - b);
    const medianInterval = sorted[sorted.length >> 1]!;
    let outliers = 0;
    for (let i = 0; i < intervals.length; i++) if (Math.abs(intervals[i]! - medianInterval) > 0.002) outliers++;
    // Allow 1% outlier tolerance (at least 1 outlier) for long streams so 2 dropped frames don't mark 10-min CFR as VFR
    const allowedOutliers = Math.max(1, Math.floor(intervals.length * 0.01));
    return { cfr: outliers <= allowedOutliers, medianInterval };
};

/** Computes an H.264 Level 4.2 VBV ceiling (`maxrate` / `bufsize` in kbps) paired with `crf 14`. */
export const computeExportVbvCeiling = (sourceVideoBitrateBps?: number): { maxrateKbps: number; bufsizeKbps: number } | null => {
    if (!sourceVideoBitrateBps || !Number.isFinite(sourceVideoBitrateBps) || sourceVideoBitrateBps <= 0) return null;
    const maxrateKbps = clamp(Math.round((sourceVideoBitrateBps / 1000) * 1.5), 16_000, 50_000);
    return { maxrateKbps, bufsizeKbps: maxrateKbps * 2 };
};

/** Non-blocking TTL sweeper removing orphaned export temp files older than `ttlMs` (never touches `media-*.mp4`). */
export const sweepStaleExportFiles = async (ttlMs = 2 * 60 * 60 * 1000): Promise<void> => {
    const now = Date.now();
    if (now - mediaState.lastSweepAt < 15 * 60 * 1000) return;
    mediaState.lastSweepAt = now;
    try {
        const entries = await fs.promises.readdir(CACHE_DIR);
        await Promise.all(entries.map(async (name) => {
            if (!STALE_EXPORT_TEMP_RE.test(name)) return;
            const full = path.join(CACHE_DIR, name);
            try {
                const st = await fs.promises.stat(full);
                if (st.isFile() && now - st.mtimeMs > ttlMs) await fs.promises.unlink(full);
            } catch { /* already removed or locked */ }
        }));
    } catch { /* cache dir not yet initialized */ }
};

/** Serializes heavy FFmpeg/Whisper tasks (concurrency = 1) while honouring AbortSignal while queued. */
export const withExportSlot = async <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) throw new Error("Export aborted before starting");
    const prev = mediaState.exportQueueTail;
    const { promise: nextTail, resolve: release } = Promise.withResolvers<void>();
    mediaState.exportQueueTail = nextTail;
    let acquired = false;
    try {
        await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) { reject(new Error("Export aborted while queued")); return; }
            const onAbort = () => reject(new Error("Export aborted while queued"));
            signal?.addEventListener("abort", onAbort, { once: true });
            void prev.then(() => { signal?.removeEventListener("abort", onAbort); resolve(); });
        });
        acquired = true;
        if (signal?.aborted) throw new Error("Export aborted before starting");
        return await task();
    } finally {
        if (acquired) release();
        else void prev.then(release, release);
    }
};

/** Ensures at least `minFreeBytes` (default 500MB) are available in `CACHE_DIR` before spawning FFmpeg. */
export const assertDiskHeadroom = async (minFreeBytes = 500 * 1024 * 1024): Promise<void> => {
    try {
        const stats = await fs.promises.statfs(CACHE_DIR);
        const freeBytes = Number(stats.bavail) * Number(stats.bsize);
        if (Number.isFinite(freeBytes) && freeBytes < minFreeBytes) {
            throw new Error(`Insufficient scratch disk space (${Math.round(freeBytes / (1024 * 1024))} MB free; need at least ${Math.round(minFreeBytes / (1024 * 1024))} MB).`);
        }
    } catch (err) {
        if (err instanceof Error && err.message.startsWith("Insufficient scratch disk space")) throw err;
    }
};

/** Parses an FFmpeg `-progress pipe:1` `out_time_us=` line into a clamped percentage `[0..maxPct]`. */
export const parseFfmpegProgressPercent = (line: string, durationSec: number, maxPct = 100): number | null => {
    if (durationSec <= 0 || !Number.isFinite(durationSec)) return null;
    const trimmed = line.trim();
    if (!trimmed.startsWith("out_time_us=")) return null;
    const us = Number(trimmed.slice(12));
    return Number.isFinite(us) && us >= 0 ? clamp(Math.round((us / 1_000_000 / durationSec) * 100), 0, maxPct) : null;
};

/** Parses live progress (0–100) from whisper.cpp `-pp` stderr lines or `[start --> end]` stdout lines (relative to `startOffsetSec` for multi-window chunks). */
export const parseWhisperProgressLine = (line: string, durationSec = 0, startOffsetSec = 0): number | null => {
    const ppMatch = /progress\s*=\s*(\d{1,3})\s*%/i.exec(line);
    if (ppMatch) return clamp(Number(ppMatch[1]), 0, 100);
    if (durationSec > 0 && Number.isFinite(durationSec)) {
        const tsMatch = /-->\s*(\d{2}):(\d{2}):(\d{2})[.,](\d{3})/.exec(line);
        if (tsMatch) {
            const endSec = Number(tsMatch[1]) * 3600 + Number(tsMatch[2]) * 60 + Number(tsMatch[3]) + Number(tsMatch[4]) / 1000;
            const relSec = Math.max(0, endSec - Math.max(0, startOffsetSec));
            if (Number.isFinite(endSec) && endSec >= 0) return clamp(Math.round((relSec / durationSec) * 100), 0, 99);
        }
    }
    return null;
};

interface SpawnExecOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxStdoutBytes?: number;
    onStdoutLine?: (line: string) => void;
    onStdoutBuffer?: (chunk: Buffer) => void;
    onStderrLine?: (line: string) => void;
}

const createLineSplitter = (onLine: (line: string) => void, splitRe: RegExp, skipEmpty: boolean) => {
    let buf = "";
    return {
        push(chunk: string) {
            buf += chunk;
            const lines = buf.split(splitRe);
            buf = lines.pop() ?? "";
            if (buf.length > MAX_LINE_BUF_CHARS) buf = buf.slice(-4096);
            for (const line of lines) if (!skipEmpty || line.trim()) onLine(line);
        },
        flush() {
            if (buf && (!skipEmpty || buf.trim())) onLine(buf);
            buf = "";
        },
    };
};

/** Spawns a native media CLI (`ffmpeg`, `ffprobe`, `whisper-cli`) with timeout and AbortSignal cleanup. */
export const spawnExec = (
    bin: string,
    args: string[],
    options: SpawnExecOptions = {}
): Promise<{ stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
        if (options.signal?.aborted) { reject(new Error(`${bin} aborted`)); return; }

        const child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        if (!options.onStdoutBuffer) child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        let stdout = "";
        let stderr = "";
        let settled = false;
        let killReason: string | null = null;
        let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
        let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            if (forceKillTimer) { clearTimeout(forceKillTimer); forceKillTimer = null; }
            if (closeFallbackTimer) { clearTimeout(closeFallbackTimer); closeFallbackTimer = null; }
            options.signal?.removeEventListener("abort", onAbort);
        };

        const finishReject = (err: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };

        const killChild = (reason: string) => {
            if (settled || killReason !== null) return;
            killReason = reason;
            if (timer) clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            try { child.kill("SIGTERM"); } catch { /* exited */ }
            forceKillTimer = setTimeout(() => {
                try { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); } catch { /* exited */ }
            }, 3000);
            forceKillTimer.unref();
            // Safety fallback in case close never fires after SIGKILL (ensures promise still settles)
            closeFallbackTimer = setTimeout(() => finishReject(new Error(reason)), 3500);
            closeFallbackTimer.unref();
            if (child.exitCode !== null || child.signalCode !== null) finishReject(new Error(reason));
        };

        const onAbort = () => killChild(`${bin} aborted by client`);
        options.signal?.addEventListener("abort", onAbort, { once: true });

        const timer = options.timeoutMs !== undefined && options.timeoutMs > 0
            ? setTimeout(() => killChild(`${bin} timed out after ${Math.round(options.timeoutMs! / 1000)}s`), options.timeoutMs)
            : null;

        const outSplitter = options.onStdoutLine ? createLineSplitter(options.onStdoutLine, /\r?\n/, false) : null;
        const errSplitter = options.onStderrLine ? createLineSplitter(options.onStderrLine, /[\r\n]+/, true) : null;
        const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
        let stdoutBytes = 0;

        child.stdout.on("data", (chunk: Buffer | string) => {
            if (settled || killReason !== null) return;
            try {
                if (options.onStdoutBuffer) {
                    options.onStdoutBuffer(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
                    return;
                }
                const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
                if (outSplitter) {
                    outSplitter.push(text);
                    return;
                }
                stdoutBytes += Buffer.byteLength(text, "utf8");
                if (stdoutBytes > maxStdoutBytes) {
                    killChild(`${bin} stdout exceeded ${Math.round(maxStdoutBytes / (1024 * 1024))}MB limit`);
                    return;
                }
                stdout += text;
            } catch (err) {
                killChild(err instanceof Error ? err.message : "Stream callback error");
            }
        });
        child.stderr.on("data", (text: string) => {
            if (settled || killReason !== null) return;
            stderr = (stderr + text).slice(-4096);
            try {
                errSplitter?.push(text);
            } catch (err) {
                killChild(err instanceof Error ? err.message : "Stream callback error");
            }
        });
        child.on("error", (err) => finishReject(killReason ? new Error(killReason) : err));
        child.on("close", (code, sig) => {
            if (settled) return;
            if (killReason !== null) { finishReject(new Error(killReason)); return; }
            try {
                outSplitter?.flush();
                errSplitter?.flush();
            } catch (err) {
                finishReject(err instanceof Error ? err : new Error("Stream callback error"));
                return;
            }
            settled = true;
            cleanup();
            if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(stderr.trim() || `${bin} exited with ${sig ? `signal ${sig}` : `code ${code}`}`));
        });
    });

/** Non-blocking existence check (supports both files and directories like `tools/fonts`). */
export const fileExists = async (filePath: string): Promise<boolean> => {
    try { await fs.promises.access(filePath, fs.constants.F_OK); return true; } catch { return false; }
};

/** Atomically pins a cached `media-*.mp4` BEFORE stat verification to eliminate TOCTOU eviction races. */
export const resolveAndPinCachedVideo = async (
    rawUrl?: string
): Promise<{ path: string; unpin: () => void } | null> => {
    if (!rawUrl) return null;
    try {
        const id = extractIngestMediaId(rawUrl) || "";
        if (!SAFE_MEDIA_ID_RE.test(id)) return null;
        const base = path.basename(id);
        const unpin = pinCachedMedia([base]);
        const full = path.join(CACHE_DIR, base);
        const st = await fs.promises.stat(full).catch(() => null);
        if (!st?.isFile()) {
            unpin();
            return null;
        }
        return { path: full, unpin };
    } catch {
        return null;
    }
};

/** Cancellation-safe Web ReadableStream around `fs.createReadStream` preventing `ERR_INVALID_STATE` on aborted seeks. */
export const createFileWebStream = (
    filePath: string,
    options: { start?: number; end?: number; unlinkOnClose?: boolean } = {}
): ReadableStream<Uint8Array> => {
    let unlinked = false;
    let closed = false;
    const cleanupFile = () => {
        if (options.unlinkOnClose && !unlinked) {
            unlinked = true;
            void fs.promises.unlink(filePath).catch(() => {});
        }
    };
    const streamOpts = options.start !== undefined && options.end !== undefined
        ? { start: options.start, end: options.end, highWaterMark: 256 * 1024 }
        : { highWaterMark: 256 * 1024 };
    const nodeStream = fs.createReadStream(filePath, streamOpts);
    nodeStream.once("close", cleanupFile);

    return new ReadableStream<Uint8Array>({
        start(controller) {
            nodeStream.on("data", (chunk: Buffer | string) => {
                if (closed) return;
                const bytes = typeof chunk === "string"
                    ? Buffer.from(chunk)
                    : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                try {
                    controller.enqueue(bytes);
                } catch {
                    closed = true;
                    nodeStream.destroy();
                    return;
                }
                if ((controller.desiredSize ?? 0) <= 0) nodeStream.pause();
            });
            nodeStream.once("end", () => {
                if (closed) return;
                closed = true;
                try { controller.close(); } catch { /* already closed */ }
            });
            nodeStream.once("error", (err) => {
                if (closed) return;
                closed = true;
                try { controller.error(err); } catch { /* already closed */ }
            });
        },
        pull() {
            if (!closed && !nodeStream.destroyed) nodeStream.resume();
        },
        cancel() {
            closed = true;
            nodeStream.removeAllListeners("data");
            nodeStream.removeAllListeners("end");
            nodeStream.removeAllListeners("error");
            nodeStream.on("error", () => {});
            nodeStream.destroy();
            if (nodeStream.closed) cleanupFile();
        },
    });
};

export interface ProbedMediaFile {
    probeOk: boolean;
    probeError?: string;
    durationSec: number;
    startTime: number;
    videoStartTime?: number;
    audioStartTime?: number;
    hasVideo: boolean;
    hasAudio: boolean;
    copyAudio: boolean;
    mediaInfo: SourceMediaInfo;
}

/** Canonical single-pass `ffprobe` media inspector shared by ingest, export, and transcribe routes. */
export const probeMediaFile = async (
    filePath: string,
    options: { fileSize?: number; signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<ProbedMediaFile> => {
    const fallbackMedia: SourceMediaInfo = {
        width: 1920, height: 1080, exactFps: 30, nominalFps: 30, fpsNum: 30, fpsDen: 1, hasAudio: false, isHdr: false,
        fileSize: options.fileSize && options.fileSize > 0 ? options.fileSize : undefined,
    };
    try {
        const { stdout } = await spawnExec("ffprobe", [
            "-v", "error", "-show_entries",
            "format=duration,start_time,bit_rate,size:stream=codec_type,codec_name,width,height,pix_fmt,color_transfer,bit_rate,initial_padding,r_frame_rate,avg_frame_rate,sample_rate,channels,start_time,duration:stream_disposition=attached_pic:stream_tags=rotate:stream_side_data=rotation",
            "-of", "json", filePath,
        ], { signal: options.signal, timeoutMs: options.timeoutMs ?? 30_000 });
        const parsed = JSON.parse(stdout) as {
            format?: { duration?: string; start_time?: string; bit_rate?: string; size?: string };
            streams?: {
                codec_type?: string; codec_name?: string; width?: number; height?: number;
                pix_fmt?: string; color_transfer?: string; bit_rate?: string; initial_padding?: number;
                r_frame_rate?: string; avg_frame_rate?: string; sample_rate?: string; channels?: number;
                start_time?: string; duration?: string; disposition?: { attached_pic?: number };
                tags?: { rotate?: string }; side_data_list?: { rotation?: number | string }[];
            }[];
        };

        const durationSec = Math.max(0, toFiniteNumber(parsed.format?.duration));
        const startTime = toFiniteNumber(parsed.format?.start_time);
        const videoStream = parsed.streams?.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1)
            ?? parsed.streams?.find((s) => s.codec_type === "video");
        const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");
        const hasAudio = Boolean(audioStream);
        const videoStartTime = toFiniteNumber(videoStream?.start_time);
        const audioStartTime = toFiniteNumber(audioStream?.start_time);
        const streamStartDeltaSec = hasAudio
            ? Math.round((audioStartTime - videoStartTime) * 10000) / 10000
            : 0;
        const videoDur = toFiniteNumber(videoStream?.duration);
        const audioDur = toFiniteNumber(audioStream?.duration);
        const avDurationDeltaSec = hasAudio && videoDur > 0 && audioDur > 0
            ? Math.round((audioDur - videoDur) * 1000) / 1000
            : 0;
        const { exactFps, nominalFps, fpsNum, fpsDen } = parseRationalFps(videoStream?.avg_frame_rate, videoStream?.r_frame_rate);

        const codedW = toPositiveInt(videoStream?.width) ?? 1920;
        const codedH = toPositiveInt(videoStream?.height) ?? 1080;
        const sideRot = videoStream?.side_data_list?.find((sd) => sd.rotation !== undefined)?.rotation;
        const rawRot = toFiniteNumber(sideRot ?? videoStream?.tags?.rotate);
        const isQuarterTurn = Math.abs(Math.round(rawRot)) % 180 === 90;
        const colorTransfer = (videoStream?.color_transfer || "").toLowerCase() || undefined;
        const isHdr = colorTransfer === "arib-std-b67" || colorTransfer === "smpte2084";

        const formatBitrate = toPositiveInt(parsed.format?.bit_rate);
        const audioBitrate = toPositiveInt(audioStream?.bit_rate);
        const videoBitrate = toPositiveInt(videoStream?.bit_rate)
            ?? (formatBitrate && audioBitrate && formatBitrate > audioBitrate ? formatBitrate - audioBitrate : formatBitrate);

        const mediaInfo: SourceMediaInfo = {
            width: isQuarterTurn ? codedH : codedW,
            height: isQuarterTurn ? codedW : codedH,
            exactFps, nominalFps, fpsNum, fpsDen,
            videoCodec: videoStream?.codec_name,
            audioCodec: audioStream?.codec_name,
            hasAudio, videoBitrate, isHdr,
            audioChannels: toPositiveInt(audioStream?.channels),
            audioDelaySec: Math.abs(streamStartDeltaSec) > 0.005 ? streamStartDeltaSec : undefined,
            avDurationDeltaSec: Math.abs(avDurationDeltaSec) > 0.05 ? avDurationDeltaSec : undefined,
            fileSize: toPositiveInt(parsed.format?.size) ?? (options.fileSize && options.fileSize > 0 ? options.fileSize : undefined),
        };

        const initialPadding = toFiniteNumber(audioStream?.initial_padding);
        const copyAudio = !audioStream
            ? true
            : (startTime < -0.05 || Math.abs(streamStartDeltaSec) > 0.03 || Math.abs(avDurationDeltaSec) > 0.25
                ? false
                : (audioStream.codec_name === "aac" && initialPadding <= 2048));

        return { probeOk: true, durationSec, startTime, videoStartTime, audioStartTime, hasVideo: Boolean(videoStream), hasAudio, copyAudio, mediaInfo };
    } catch (err) {
        if (options.signal?.aborted) throw err;
        return {
            probeOk: false,
            probeError: err instanceof Error ? err.message : "ffprobe failed",
            durationSec: 0,
            startTime: 0,
            hasVideo: false,
            hasAudio: false,
            copyAudio: false,
            mediaInfo: fallbackMedia,
        };
    }
};

const probeStreamPreroll = async (filePath: string, streamSpecifier: "v:0" | "a:0", signal?: AbortSignal): Promise<boolean> => {
    let found = false;
    try {
        await spawnExec("ffprobe", [
            "-v", "error", "-select_streams", streamSpecifier, "-read_intervals", "%+#2",
            "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", filePath,
        ], {
            signal,
            timeoutMs: 10_000,
            onStdoutLine: (line) => {
                const commaIdx = line.indexOf(",");
                if (commaIdx <= 0) return;
                const pts = Number(line.slice(0, commaIdx));
                const flags = line.slice(commaIdx + 1);
                if (flags.includes("D") || (Number.isFinite(pts) && pts < -0.05)) found = true;
            },
        });
    } catch (err) {
        if (signal?.aborted) throw err;
    }
    return found;
};

/** Inspects the opening packets of `v:0` and `a:0` in an MP4/MOV/M4V for edit-list discard (`D`) or negative PTS (`<-0.05s`). */
export const probeMp4EditListPreroll = async (
    filePath: string,
    signal?: AbortSignal
): Promise<{ hasVideoPreroll: boolean; hasAudioPreroll: boolean }> => {
    const [hasVideoPreroll, hasAudioPreroll] = await Promise.all([
        probeStreamPreroll(filePath, "v:0", signal),
        probeStreamPreroll(filePath, "a:0", signal),
    ]);
    return { hasVideoPreroll, hasAudioPreroll };
};

export interface IngestFfmpegArgsOptions {
    inputPath: string;
    outputPath: string;
    sidecarPath?: string;
    stripEditList: boolean;
    syncAudioFilter?: boolean;
    trimStartSec?: number;
    isMkv: boolean;
    startTime: number;
    canCopyVideo: boolean;
    rawVideoCodec: string;
    isHdr?: boolean;
    copyAudio: boolean;
    inlineAudioSidecar: boolean;
    audioChannels?: number;
}

export const INGEST_HDR_TONEMAP_VF = "zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p";
const HDR_TONEMAP_BT709_ARGS = ["-vf", INGEST_HDR_TONEMAP_VF, "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"] as const;

/** Builds deterministic FFmpeg remux/transcode arguments for ingested `.mp4`, `.mov`, `.webm`, `.mkv`, and `.m4v` files. */
export const buildIngestFfmpegArgs = (opts: IngestFfmpegArgsOptions): string[] => {
    // Only apply make_zero on non-MP4 streams; MP4/MOV rely on edit-list pre-roll coordinates until decoded cleanly.
    const zeroAnchorArgs = opts.isMkv || (!opts.stripEditList && (opts.startTime < 0 || opts.startTime > 0.005))
        ? ["-avoid_negative_ts", "make_zero"]
        : [];
    const outputSeekArgs = opts.trimStartSec !== undefined && Number.isFinite(opts.trimStartSec) && opts.trimStartSec > 0.03
        ? ["-ss", opts.trimStartSec.toFixed(6)]
        : [];
    return [
        "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
        "-i", opts.inputPath,
        ...outputSeekArgs,
        "-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn",
        ...(opts.canCopyVideo
            ? ["-c:v", "copy", ...(opts.rawVideoCodec === "hevc" ? ["-tag:v", "hvc1"] : [])]
            : [
                ...(opts.isHdr ? HDR_TONEMAP_BT709_ARGS : []),
                "-c:v", "libx264", "-crf", "14", "-preset", "fast", "-pix_fmt", "yuv420p",
            ]),
        ...(opts.copyAudio
            ? ["-c:a", "copy"]
            : [
                ...(opts.syncAudioFilter ? ["-af", "aresample=async=1:first_pts=0"] : []),
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                ...(opts.audioChannels && opts.audioChannels > 2 ? ["-ac", "2"] : []),
            ]),
        ...zeroAnchorArgs,
        "-movflags", "+faststart", opts.outputPath,
        ...(opts.inlineAudioSidecar && opts.sidecarPath
            ? ["-map", "0:a:0", "-vn", "-sn", "-dn", "-c:a", "copy", ...zeroAnchorArgs, "-movflags", "+faststart", opts.sidecarPath]
            : []),
    ];
};

/** Builds software `libx264` 1s-GOP zero-B-frame `fastdecode` args for long-GOP scrub proxies (export always uses raw master). */
export const buildPreviewProxyFfmpegArgs = (
    inputPath: string,
    outputPath: string,
    fps: number,
    hasAudio: boolean,
    isHdr = false
): string[] => {
    const gop = clamp(Math.round(Number.isFinite(fps) && fps > 0 ? fps : 30), 12, 120);
    return [
        "-y", "-hide_banner", "-loglevel", "error", "-nostats",
        "-i", inputPath, "-map", "0:V:0",
        ...(hasAudio ? ["-map", "0:a:0?", "-c:a", "copy"] : ["-an"]),
        "-sn", "-dn",
        ...(isHdr ? HDR_TONEMAP_BT709_ARGS : []),
        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "fastdecode",
        "-crf", "23", "-pix_fmt", "yuv420p",
        "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0", "-bf", "0",
        "-fps_mode", "passthrough",
        "-movflags", "+faststart",
        outputPath,
    ];
};

const CROPDETECT_LINE_RE = /\bcrop=(\d+):(\d+):(-?\d+):(-?\d+)\b/g;

/** Parses all FFmpeg `cropdetect` boxes (`crop=w:h:x:y`) from stderr/log lines, dropping malformed or negative rects. */
export const parseCropdetectBoxes = (output: string): DetectedCropRect[] => {
    const boxes: DetectedCropRect[] = [];
    for (const m of output.matchAll(CROPDETECT_LINE_RE)) {
        const width = Number(m[1]);
        const height = Number(m[2]);
        const x = Number(m[3]);
        const y = Number(m[4]);
        if (
            Number.isSafeInteger(width) && Number.isSafeInteger(height) &&
            Number.isSafeInteger(x) && Number.isSafeInteger(y) &&
            width > 0 && height > 0 && x >= 0 && y >= 0
        ) {
            boxes.push({ x, y, width, height });
        }
    }
    return boxes;
};

/**
 * Resolves baked-in symmetric letterbox/pillarbox black bars from multi-point `cropdetect` samples.
 * Unions across valid non-blank frames so bright content edges win, snaps to even `2n` coords,
 * rejects dark-sky/side false positives via per-axis symmetry checks, and ignores noise (`< 4%`).
 */
export const resolveDetectedLetterboxCrop = (
    boxes: readonly DetectedCropRect[],
    srcWidth: number,
    srcHeight: number
): DetectedCropRect | undefined => {
    if (!Number.isFinite(srcWidth) || !Number.isFinite(srcHeight) || srcWidth < 128 || srcHeight < 128) return undefined;
    const valid = boxes.filter((b) => b.width >= 32 && b.height >= 32);
    if (!valid.length) return undefined;

    let minX = srcWidth;
    let minY = srcHeight;
    let maxX = 0;
    let maxY = 0;
    for (const b of valid) {
        if (b.x < minX) minX = b.x;
        if (b.y < minY) minY = b.y;
        const r = Math.min(srcWidth, b.x + b.width);
        const bot = Math.min(srcHeight, b.y + b.height);
        if (r > maxX) maxX = r;
        if (bot > maxY) maxY = bot;
    }
    minX = clamp(minX, 0, srcWidth);
    minY = clamp(minY, 0, srcHeight);

    const evenSrcW = srcWidth - (srcWidth % 2);
    const evenSrcH = srcHeight - (srcHeight % 2);
    let x = minX - (minX % 2);
    let y = minY - (minY % 2);
    const right = Math.min(evenSrcW, maxX + (maxX % 2));
    const bottom = Math.min(evenSrcH, maxY + (maxY % 2));
    let w = right - x;
    let h = bottom - y;

    const vTol = Math.max(24, Math.round(srcHeight * 0.06));
    const bottomPad = srcHeight - (y + h);
    if (y === 0 || bottomPad <= 0 || Math.abs(y - bottomPad) > vTol) {
        y = 0;
        h = evenSrcH;
    }

    const hTol = Math.max(24, Math.round(srcWidth * 0.06));
    const rightPad = srcWidth - (x + w);
    if (x === 0 || rightPad <= 0 || Math.abs(x - rightPad) > hTol) {
        x = 0;
        w = evenSrcW;
    }

    const wCutRatio = (srcWidth - w) / srcWidth;
    const hCutRatio = (srcHeight - h) / srcHeight;
    if (wCutRatio < 0.04 && hCutRatio < 0.04) return undefined;
    if (w < Math.max(64, srcWidth * 0.45) || h < Math.max(64, srcHeight * 0.45)) return undefined;

    return { x, y, width: w, height: h };
};

export interface SpeechWindow {
    start: number;
    end: number;
}

const SILENCE_START_RE = /silence_start:\s*(-?\d+(?:\.\d+)?)/;
const SILENCE_END_RE = /silence_end:\s*(-?\d+(?:\.\d+)?)/;
const roundSecMs = (n: number): number => Math.round(n * 1000) / 1000;

/** Parses FFmpeg `silencedetect` stderr lines into clamped, sorted silence intervals. */
export const parseFfmpegSilences = (stderr: string, totalDurationSec: number): SpeechWindow[] => {
    if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0 || !stderr) return [];
    const out: SpeechWindow[] = [];
    let openStart: number | null = null;
    for (const line of stderr.split(/\r?\n/)) {
        const startMatch = SILENCE_START_RE.exec(line);
        if (startMatch) {
            const raw = Number(startMatch[1]);
            if (Number.isFinite(raw)) openStart = clamp(raw, 0, totalDurationSec);
        }
        const endMatch = SILENCE_END_RE.exec(line);
        if (endMatch) {
            const rawEnd = Number(endMatch[1]);
            if (Number.isFinite(rawEnd)) {
                const start = openStart ?? 0;
                const end = clamp(rawEnd, 0, totalDurationSec);
                if (end > start + 0.001) out.push({ start: roundSecMs(start), end: roundSecMs(end) });
            }
            openStart = null;
        }
    }
    if (openStart !== null && totalDurationSec > openStart + 0.001) {
        out.push({ start: roundSecMs(openStart), end: roundSecMs(totalDurationSec) });
    }
    return out.sort((a, b) => a.start - b.start);
};

/**
 * Inverts speech-band silence intervals into <= 24s speech windows for Whisper so long
 * non-speech gaps never trigger 30s decoder-window timing drift. Falls back to `[0, total]` on quiet clips.
 */
export const buildSpeechChunksFromSilence = (
    silences: readonly SpeechWindow[],
    totalDurationSec: number,
    opts?: { maxChunkSec?: number; hardSplitSilenceSec?: number; padSec?: number; minSpeechSec?: number }
): SpeechWindow[] => {
    if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) return [];
    const maxChunkSec = opts?.maxChunkSec ?? 24;
    const hardSplitSilenceSec = opts?.hardSplitSilenceSec ?? 1.6;
    const padSec = opts?.padSec ?? 0.25;
    const minSpeechSec = opts?.minSpeechSec ?? 0.15;

    const mergedSilences: SpeechWindow[] = [];
    const sortedSilences = silences
        .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
        .map((s) => ({ start: clamp(s.start, 0, totalDurationSec), end: clamp(s.end, 0, totalDurationSec) }))
        .filter((s) => s.end > s.start)
        .sort((a, b) => a.start - b.start);
    for (const s of sortedSilences) {
        const prev = mergedSilences[mergedSilences.length - 1];
        if (prev && s.start <= prev.end + 0.01) prev.end = Math.max(prev.end, s.end);
        else mergedSilences.push({ ...s });
    }

    const rawSpeech: SpeechWindow[] = [];
    let cursor = 0;
    for (const s of mergedSilences) {
        if (s.start - cursor >= minSpeechSec) rawSpeech.push({ start: cursor, end: s.start });
        cursor = Math.max(cursor, s.end);
    }
    if (totalDurationSec - cursor >= minSpeechSec) rawSpeech.push({ start: cursor, end: totalDurationSec });
    if (rawSpeech.length === 0) return [{ start: 0, end: roundSecMs(totalDurationSec) }];
    if (
        rawSpeech.length === 1
        && rawSpeech[0]!.start < 1.2
        && totalDurationSec - rawSpeech[0]!.end < 1.2
        && totalDurationSec <= 28
    ) {
        return [{ start: 0, end: roundSecMs(totalDurationSec) }];
    }

    const splitSpeech: SpeechWindow[] = [];
    for (const sp of rawSpeech) {
        const spanDur = sp.end - sp.start;
        if (spanDur <= maxChunkSec) {
            splitSpeech.push(sp);
        } else {
            const parts = Math.ceil(spanDur / maxChunkSec);
            const partDur = spanDur / parts;
            for (let k = 0; k < parts; k++) {
                splitSpeech.push({
                    start: sp.start + k * partDur,
                    end: k === parts - 1 ? sp.end : sp.start + (k + 1) * partDur,
                });
            }
        }
    }

    const grouped: SpeechWindow[] = [{ ...splitSpeech[0]! }];
    for (let i = 1; i < splitSpeech.length; i++) {
        const sp = splitSpeech[i]!;
        const cur = grouped[grouped.length - 1]!;
        const gap = sp.start - cur.end;
        if (gap >= hardSplitSilenceSec || sp.end - cur.start > maxChunkSec) {
            grouped.push({ ...sp });
        } else {
            cur.end = sp.end;
        }
    }

    const padded = grouped.map((w) => ({
        start: Math.max(0, w.start - padSec),
        end: Math.min(totalDurationSec, w.end + padSec),
    }));
    for (let i = 1; i < padded.length; i++) {
        const prev = padded[i - 1]!;
        const cur = padded[i]!;
        if (prev.end > cur.start) {
            const mid = (prev.end + cur.start) / 2;
            prev.end = mid;
            cur.start = mid;
        }
    }
    if (
        padded.length === 1
        && padded[0]!.start < 1.2
        && totalDurationSec - padded[0]!.end < 1.2
        && totalDurationSec <= 28
    ) {
        return [{ start: 0, end: roundSecMs(totalDurationSec) }];
    }
    return padded.map((w) => ({ start: roundSecMs(w.start), end: roundSecMs(w.end) }));
};

/** Ordered preference list of local Whisper GGML models (best accuracy/speed first). */
export const WHISPER_MODEL_PRIORITY = [
    "ggml-large-v3-turbo.bin",
    "ggml-large-v3-turbo-q8_0.bin",
    "ggml-large-v3-turbo-q5_0.bin",
    "ggml-medium.bin",
    "ggml-small.bin",
    "ggml-base.bin",
    "ggml-tiny.bin",
] as const;

/** Ordered preference list of local Whisper GGML models for English (fast full-precision fp16 `small` first). */
export const WHISPER_ENGLISH_MODEL_PRIORITY = [
    "ggml-small.bin",
    "ggml-medium.bin",
    "ggml-large-v3-turbo.bin",
    "ggml-large-v3-turbo-q8_0.bin",
    "ggml-large-v3-turbo-q5_0.bin",
    "ggml-base.bin",
    "ggml-tiny.bin",
] as const;

/** Picks the highest-priority installed Whisper model filename for the requested language (`small` for `en`, `large-v3-turbo` for `ur`). */
export const selectWhisperModelFilename = (
    availableFiles: readonly string[],
    mode: TranscribeLanguageMode = "ur"
): string | null => {
    const byLower = new Map<string, string>();
    for (const f of availableFiles) byLower.set(path.basename(f).toLowerCase(), f);
    const priority = mode === "en" ? WHISPER_ENGLISH_MODEL_PRIORITY : WHISPER_MODEL_PRIORITY;
    for (const mod of priority) {
        const hit = byLower.get(mod.toLowerCase());
        if (hit) return hit;
    }
    return null;
};

/** Builds whisper-cli language/context flags (`-mc 0` stops decoder loops in Urdu; avoids non-ASCII `--prompt` argv corruption on Windows). */
export const buildWhisperLanguageFlags = (mode: TranscribeLanguageMode): string[] =>
    mode === "ur" ? ["-l", "ur", "-mc", "0"] : ["-l", "en"];

/** Maps a Whisper GGML model filename to its native `-dtw` token-alignment preset (`null` if unknown). */
export const resolveWhisperDtwPreset = (modelFilename: string): string | null => {
    const base = path.basename(modelFilename).toLowerCase();
    if (base.includes("large-v3-turbo")) return "large.v3.turbo";
    if (base.includes("large-v3")) return "large.v3";
    if (base.includes("large-v2")) return "large.v2";
    if (base.includes("large-v1")) return "large.v1";
    if (base.includes("medium.en")) return "medium.en";
    if (base.includes("medium")) return "medium";
    if (base.includes("small.en")) return "small.en";
    if (base.includes("small")) return "small";
    if (base.includes("base.en")) return "base.en";
    if (base.includes("base")) return "base";
    if (base.includes("tiny.en")) return "tiny.en";
    if (base.includes("tiny")) return "tiny";
    return null;
};

/** Enforces a hard streaming byte ceiling even when an upstream response omits Content-Length. */
export const createByteLimitTransform = (maxBytes: number): TransformStream<Uint8Array, Uint8Array> => {
    let seen = 0;
    return new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            seen += chunk.byteLength;
            if (seen > maxBytes) { controller.error(new Error(`Asset exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`)); return; }
            controller.enqueue(chunk);
        },
    });
};
