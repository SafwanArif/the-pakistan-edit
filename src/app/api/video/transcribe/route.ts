import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SubtitleSegment } from "@/types/news";
import {
    normalizeTranscribeLanguageMode,
    type TranscribeLanguageMode,
} from "@/utils/subtitleEditorial";
import {
    computeUncoveredSubtitleWindows, rechunkWhisperTranscript,
    type TimeRange, type WhisperJsonSegment,
} from "@/lib/server/whisperRechunk";
import {
    assertDiskHeadroom, buildSpeechChunksFromSilence, buildWhisperLanguageFlags, CACHE_DIR, createByteLimitTransform, createFfmpegProgressListener,
    createNdjsonResponse, getWorkerThreadCount, guardLocalMediaRoute, handleRouteError, HttpRouteError, jsonNoStore,
    parseFfmpegSilences, parseWhisperProgressLine, pinCachedMedia, probeMediaFile, resolveAndPinCachedVideo, resolveAudioSidecar,
    resolveWhisperDtwPreset, selectWhisperModelFilename, spawnExec, sweepStaleExportFiles,
    WHISPER_MODEL_PRIORITY, withExportSlot, type SpeechWindow,
} from "@/lib/server/videoMedia";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const WHISPER_DIR = path.join(process.cwd(), "tools", "whisper");
const WHISPER_BINS = ["whisper-cli.exe", "main.exe", "whisper-cli", "main"] as const;
const MAX_EXCLUDE_RANGES = 2000;
const MAX_TRANSCRIBE_BODY_BYTES = 1024 * 1024;
const LANGUAGE_LABELS: Record<TranscribeLanguageMode, string> = {
    en: "ENGLISH",
    ur: "URDU",
};

const isNonEmptyFile = async (targetPath: string): Promise<boolean> => {
    const st = await fs.promises.stat(targetPath).catch(() => null);
    return Boolean(st?.isFile() && st.size > 0);
};

interface WhisperSetup {
    bin: string;
    model: string;
    modelLabel: string;
    dtwPreset: string | null;
}

const findWhisperSetup = async (language: TranscribeLanguageMode): Promise<WhisperSetup | null> => {
    const entries = await fs.promises.readdir(WHISPER_DIR).catch(() => null);
    if (!entries?.length) return null;
    const presentSet = new Set(entries);
    let binPath: string | null = null;
    for (const exe of WHISPER_BINS) {
        if (!presentSet.has(exe)) continue;
        const candidate = path.join(WHISPER_DIR, exe);
        if (await isNonEmptyFile(candidate)) { binPath = candidate; break; }
    }
    if (!binPath) return null;

    const candidateModels = WHISPER_MODEL_PRIORITY.filter((m) => presentSet.has(m));
    const modelChecks = await Promise.all(candidateModels.map(async (m): Promise<string | null> => ((await isNonEmptyFile(path.join(WHISPER_DIR, m))) ? m : null)));
    const presentModels = modelChecks.filter((m): m is string => m !== null);
    const selected = selectWhisperModelFilename(presentModels, language);
    if (!selected) return null;
    return {
        bin: binPath,
        model: path.join(WHISPER_DIR, selected),
        modelLabel: selected.replace(/^ggml-/, "").replace(/\.bin$/, "").toUpperCase(),
        dtwPreset: resolveWhisperDtwPreset(selected),
    };
};

interface WhisperCppJson {
    transcription?: WhisperJsonSegment[];
}

const sanitizeExcludeRanges = (raw: unknown): TimeRange[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    const out: TimeRange[] = [];
    for (const item of raw) {
        if (out.length >= MAX_EXCLUDE_RANGES) break;
        if (!item || typeof item !== "object") continue;
        const start = Number((item as { start?: unknown }).start);
        const end = Number((item as { end?: unknown }).end);
        if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
            out.push({ start, end });
        }
    }
    return out;
};

const runTranscriptionPipeline = async (
    videoPath: string,
    whisper: WhisperSetup,
    opts: { language: TranscribeLanguageMode; excludeRanges?: TimeRange[] },
    onProgress?: (stage: string, percent: number) => void,
    signal?: AbortSignal
): Promise<SubtitleSegment[]> => {
    await fs.promises.mkdir(CACHE_DIR, { recursive: true });
    await assertDiskHeadroom();
    const uid = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const wavPath = path.join(CACHE_DIR, `audio-${uid}.wav`);
    const jsonPrefix = path.join(CACHE_DIR, `subs-${uid}`);
    const chunkJsonPaths = new Set<string>([`${jsonPrefix}.json`]);
    const isGapFill = opts.excludeRanges !== undefined;
    const langTag = LANGUAGE_LABELS[opts.language];

    const unpin = pinCachedMedia([videoPath]);
    try {
        // Reuse the pre-extracted `.tpe-audio.m4a` sidecar from ingest when available to avoid demuxing the full MP4
        let audioSourcePath = (await resolveAudioSidecar(videoPath))?.path ?? videoPath;

        onProgress?.("PROBING AUDIO TRACK...", 5);
        let probe = await probeMediaFile(audioSourcePath, { signal, timeoutMs: 15_000 });
        if ((!probe.probeOk || !probe.hasAudio) && audioSourcePath !== videoPath) {
            audioSourcePath = videoPath;
            probe = await probeMediaFile(videoPath, { signal, timeoutMs: 15_000 });
        }
        if (!probe.probeOk) {
            throw new HttpRouteError(probe.probeError ? `Unable to inspect video audio: ${probe.probeError}` : "Unable to inspect video audio.", 422);
        }
        const { durationSec, hasAudio } = probe;
        if (!hasAudio) throw new HttpRouteError("This video has no audio track to transcribe.", 422);

        onProgress?.("WAITING FOR RENDER SLOT...", 8);
        return await withExportSlot(async () => {
            await assertDiskHeadroom();
            onProgress?.("DECODING 16KHZ MONO AUDIO...", 10);
            await spawnExec("ffmpeg", [
                "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
                "-i", audioSourcePath, "-vn", "-af", "asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath,
            ], {
                signal,
                timeoutMs: 120_000,
                onStdoutLine: onProgress && durationSec > 0 ? createFfmpegProgressListener(durationSec, {
                    maxPct: 100,
                    onUpdate: ({ pct }) => onProgress(`EXTRACTING 16KHZ MONO AUDIO (${pct}%)...`, 10 + Math.round(pct * 0.14)),
                }) : undefined,
            });

            const wavStat = await fs.promises.stat(wavPath).catch(() => null);
            const wavDurationSec = wavStat && wavStat.size > 44
                ? Math.max(0.2, (wavStat.size - 44) / 32_000)
                : Math.max(0.2, durationSec);
            const dtwFlags = whisper.dtwPreset ? ["-nfa", "-dtw", whisper.dtwPreset] : [];
            const langFlags = buildWhisperLanguageFlags(opts.language);
            const baseWhisperFlags = ["-m", whisper.model, "-f", wavPath, "-t", getWorkerThreadCount(), ...langFlags, "-sns", "-pp", ...dtwFlags, "-ojf"];
            const maxWindowSec = 24;

            const allItems: WhisperJsonSegment[] = [];
            let chunks: SpeechWindow[];
            if (isGapFill) {
                chunks = computeUncoveredSubtitleWindows(opts.excludeRanges!, wavDurationSec, { minGapSec: 1.0, maxWindowSec });
                if (chunks.length === 0) {
                    onProgress?.("NO UNCOVERED GAPS FOUND", 100);
                    return [];
                }
            } else {
                onProgress?.("DETECTING SPEECH WINDOWS...", 26);
                let silenceStderr = "";
                try {
                    await spawnExec("ffmpeg", [
                        "-hide_banner", "-loglevel", "info", "-nostats",
                        "-i", wavPath, "-af", "highpass=f=200,lowpass=f=3400,silencedetect=noise=-30dB:d=0.6",
                        "-f", "null", "-",
                    ], {
                        signal,
                        timeoutMs: 30_000,
                        onStderrLine: (line) => { if (line.includes("silence_")) silenceStderr += `${line}\n`; },
                    });
                } catch (err) {
                    if (signal?.aborted) throw err;
                }
                const silences = parseFfmpegSilences(silenceStderr, wavDurationSec);
                chunks = buildSpeechChunksFromSilence(silences, wavDurationSec);
            }

            const totalChunkSec = Math.max(0.1, chunks.reduce((sum, c) => sum + Math.max(0.1, c.end - c.start), 0));
            let completedChunkSec = 0;
            let maxOverallPct = -1;
            const modePrefix = isGapFill ? "FILLING GAPS" : "TRANSCRIBING";

            onProgress?.(`LOADING WHISPER ${whisper.modelLabel} [${langTag}]${chunks.length > 1 ? ` (${chunks.length} WINDOWS)` : ""}...`, 28);
            for (let ci = 0; ci < chunks.length; ci++) {
                const chunk = chunks[ci]!;
                const chunkDur = Math.max(0.2, chunk.end - chunk.start);
                const startMs = Math.round(chunk.start * 1000);
                const durMs = Math.max(200, Math.round(chunkDur * 1000));
                const chunkPrefix = chunks.length === 1 ? jsonPrefix : `${jsonPrefix}-c${ci}`;
                const chunkJsonPath = `${chunkPrefix}.json`;
                chunkJsonPaths.add(chunkJsonPath);

                const windowTimeFlags = chunks.length > 1 || startMs > 0 ? ["-ot", String(startMs), "-d", String(durMs)] : [];

                let chunkPct = 0;
                const handleChunkLine = (line: string) => {
                    if (!onProgress) return;
                    const pct = parseWhisperProgressLine(line, chunkDur, chunk.start);
                    if (pct === null || pct < chunkPct) return;
                    chunkPct = pct;
                    const overallFrac = (completedChunkSec + (pct / 100) * chunkDur) / totalChunkSec;
                    const overallPct = Math.min(99, Math.round(overallFrac * 100));
                    if (overallPct > maxOverallPct) {
                        maxOverallPct = overallPct;
                        onProgress(`${modePrefix} [${langTag}] (${overallPct}%)...`, Math.min(96, 28 + Math.round(overallFrac * 68)));
                    }
                };

                const chunkArgs = [
                    ...baseWhisperFlags,
                    ...windowTimeFlags,
                    "-of", chunkPrefix,
                ];
                await spawnExec(whisper.bin, chunkArgs, {
                    signal,
                    timeoutMs: 300_000,
                    onStdoutLine: handleChunkLine,
                    onStderrLine: handleChunkLine,
                });

                const parsed = JSON.parse(await fs.promises.readFile(chunkJsonPath, "utf8")) as WhisperCppJson;
                const chunkItems = Array.isArray(parsed.transcription) ? parsed.transcription : [];
                for (const item of chunkItems) {
                    const fromSec = Number(item.offsets?.from) / 1000;
                    const nextStart = chunks[ci + 1]?.start;
                    const maxSec = isGapFill ? chunk.end + 0.15 : (nextStart !== undefined ? nextStart - 0.02 : chunk.end + 0.5);
                    const insideWindow = Number.isFinite(fromSec) && fromSec >= chunk.start - 0.15 && fromSec <= maxSec;
                    if (insideWindow) allItems.push(item);
                }
                completedChunkSec += chunkDur;
            }

            onProgress?.("BUILDING SUBTITLE TIMELINE...", 98);
            return rechunkWhisperTranscript(allItems);
        }, signal);
    } finally {
        unpin();
        await Promise.all([
            fs.promises.unlink(wavPath).catch(() => {}),
            ...Array.from(chunkJsonPaths, (p) => fs.promises.unlink(p).catch(() => {})),
        ]);
    }
};

export async function POST(request: Request) {
    const blocked = guardLocalMediaRoute(request, "Local Whisper transcription is unavailable on serverless deployments. Run the studio locally to auto-generate subtitles.");
    if (blocked) return blocked;

    void sweepStaleExportFiles();

    let pinOwnedByStream = false;
    let releasePin: (() => void) | null = null;
    try {
        const contentLength = Number(request.headers.get("content-length") || 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_TRANSCRIBE_BODY_BYTES) {
            return jsonNoStore({ error: "Transcribe payload exceeds 1MB limit." }, 413);
        }
        let rawBody: string;
        try {
            const limited = request.body
                ? new Response(request.body.pipeThrough(createByteLimitTransform(MAX_TRANSCRIBE_BODY_BYTES)))
                : request;
            rawBody = await limited.text();
        } catch (err) {
            if (err instanceof Error && /exceeded|limit/i.test(err.message)) {
                return jsonNoStore({ error: "Transcribe payload exceeds 1MB limit." }, 413);
            }
            return jsonNoStore({ error: "Invalid JSON request body." }, 400);
        }
        if (Buffer.byteLength(rawBody, "utf8") > MAX_TRANSCRIBE_BODY_BYTES) {
            return jsonNoStore({ error: "Transcribe payload exceeds 1MB limit." }, 413);
        }
        let body: unknown;
        try { body = JSON.parse(rawBody); } catch { return jsonNoStore({ error: "Invalid JSON request body." }, 400); }
        const bodyObj = body && typeof body === "object" ? body as { videoUrl?: unknown; language?: unknown; excludeRanges?: unknown } : {};
        const rawVideoUrl = typeof bodyObj.videoUrl === "string" ? bodyObj.videoUrl : undefined;
        const language = normalizeTranscribeLanguageMode(bodyObj.language);
        const excludeRanges = sanitizeExcludeRanges(bodyObj.excludeRanges);
        const pinned = await resolveAndPinCachedVideo(rawVideoUrl);
        if (!pinned) return jsonNoStore({ error: "Transcribe requires an ingested studio video on disk." }, 400);
        releasePin = pinned.unpin;
        const videoPath = pinned.path;

        const whisper = await findWhisperSetup(language);
        if (!whisper) {
            return jsonNoStore({
                error: "Local Whisper not installed yet. Place whisper-cli.exe and a GGML model inside tools/whisper/.",
            }, 422);
        }
        const pipelineOpts = excludeRanges !== undefined ? { language, excludeRanges } : { language };

        if (request.headers.get("accept")?.includes("application/x-ndjson")) {
            pinOwnedByStream = true;
            const streamReleasePin = releasePin;
            return createNdjsonResponse(request.signal, async (send, streamSignal) => {
                try {
                    const segments = await runTranscriptionPipeline(videoPath, whisper, pipelineOpts, (stage, percent) => send({ stage, percent }), streamSignal);
                    send({ stage: "SUBTITLES READY", percent: 100, segments });
                } catch (err) {
                    if (!streamSignal.aborted) {
                        const msg = err instanceof Error ? err.message : "Transcription failed";
                        console.error("VIDEO_TRANSCRIBE_ERROR:", msg);
                        send({ error: msg });
                    }
                } finally {
                    streamReleasePin();
                }
            });
        }

        return jsonNoStore({ segments: await runTranscriptionPipeline(videoPath, whisper, pipelineOpts, undefined, request.signal) });
    } catch (error) {
        return handleRouteError(request, error, "VIDEO_TRANSCRIBE_ERROR", "Transcription failed");
    } finally {
        if (!pinOwnedByStream) releasePin?.();
    }
}
