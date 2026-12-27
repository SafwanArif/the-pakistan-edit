import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SubtitleSegment } from "@/types/news";
import {
    normalizeTranscribeLanguageMode,
    type TranscribeLanguageMode,
} from "@/utils/subtitleEditorial";
import { rechunkWhisperTranscript, type WhisperJsonSegment } from "@/lib/server/whisperRechunk";
import {
    assertDiskHeadroom, buildWhisperLanguageFlags, CACHE_DIR, createByteLimitTransform, createFfmpegProgressListener,
    createNdjsonResponse, getWorkerThreadCount, guardLocalMediaRoute, handleRouteError, HttpRouteError, jsonNoStore,
    parseWhisperProgressLine, pinCachedMedia, probeMediaFile, resolveAndPinCachedVideo, resolveAudioSidecar,
    resolveWhisperDtwPreset, selectWhisperModelFilename, spawnExec, sweepStaleExportFiles,
    WHISPER_MODEL_PRIORITY, withExportSlot,
} from "@/lib/server/videoMedia";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const WHISPER_DIR = path.join(process.cwd(), "tools", "whisper");
const WHISPER_BINS = ["whisper-cli.exe", "main.exe", "whisper-cli", "main"] as const;
const SILERO_VAD_MODEL = "ggml-silero-v5.1.2.bin";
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
    vadModel: string | null;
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
    const vadPath = presentSet.has(SILERO_VAD_MODEL) ? path.join(WHISPER_DIR, SILERO_VAD_MODEL) : null;
    const vadModel = vadPath && await isNonEmptyFile(vadPath) ? vadPath : null;
    return {
        bin: binPath,
        model: path.join(WHISPER_DIR, selected),
        modelLabel: selected.replace(/^ggml-/, "").replace(/\.bin$/, "").toUpperCase(),
        dtwPreset: resolveWhisperDtwPreset(selected),
        vadModel,
    };
};

interface WhisperCppJson {
    transcription?: WhisperJsonSegment[];
}

const runTranscriptionPipeline = async (
    videoPath: string,
    whisper: WhisperSetup,
    opts: { language: TranscribeLanguageMode },
    onProgress?: (stage: string, percent: number) => void,
    signal?: AbortSignal
): Promise<SubtitleSegment[]> => {
    await fs.promises.mkdir(CACHE_DIR, { recursive: true });
    await assertDiskHeadroom();
    const uid = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const wavPath = path.join(CACHE_DIR, `audio-${uid}.wav`);
    const jsonPrefix = path.join(CACHE_DIR, `subs-${uid}`);
    const chunkJsonPaths = new Set<string>([`${jsonPrefix}.json`]);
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
            const vadFlags = whisper.vadModel
                ? ["--vad", "-vm", whisper.vadModel, "-vt", "0.50", "-vspd", "150", "-vsd", "600", "-vmsd", "24", "-vp", "250"]
                : [];
            const langFlags = buildWhisperLanguageFlags(opts.language);
            const whisperArgs = [
                "-m", whisper.model, "-f", wavPath, "-t", getWorkerThreadCount(),
                ...langFlags, "-sns", "-pp", ...dtwFlags, ...vadFlags, "-ojf", "-of", jsonPrefix,
            ];
            let maxPct = -1;
            const handleProgressLine = (line: string) => {
                if (!onProgress) return;
                const pct = parseWhisperProgressLine(line, wavDurationSec, 0);
                if (pct === null || pct <= maxPct) return;
                maxPct = pct;
                onProgress(`TRANSCRIBING [${langTag}] (${Math.min(99, pct)}%)...`, Math.min(96, 26 + Math.round((pct / 100) * 70)));
            };

            onProgress?.(`LOADING WHISPER ${whisper.modelLabel} [${langTag}]${whisper.vadModel ? " + SILERO VAD" : ""}...`, 26);
            await spawnExec(whisper.bin, whisperArgs, {
                signal,
                timeoutMs: 300_000,
                onStdoutLine: handleProgressLine,
                onStderrLine: handleProgressLine,
            });

            const parsed = JSON.parse(await fs.promises.readFile(`${jsonPrefix}.json`, "utf8")) as WhisperCppJson;
            const allItems = Array.isArray(parsed.transcription) ? parsed.transcription : [];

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
        const bodyObj = body && typeof body === "object" ? body as { videoUrl?: unknown; language?: unknown } : {};
        const rawVideoUrl = typeof bodyObj.videoUrl === "string" ? bodyObj.videoUrl : undefined;
        const language = normalizeTranscribeLanguageMode(bodyObj.language);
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
        const pipelineOpts = { language };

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
