import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SubtitleSegment } from "@/types/news";
import { rechunkWhisperTranscript, type WhisperJsonSegment } from "@/utils/subtitleEditorial";
import {
    assertDiskHeadroom, buildSpeechChunksFromSilence, CACHE_DIR, createFfmpegProgressListener, createNdjsonResponse,
    getWorkerThreadCount, guardLocalMediaRoute, handleRouteError, HttpRouteError, jsonNoStore, parseFfmpegSilences,
    parseWhisperProgressLine, pinCachedMedia, probeMediaFile, resolveAudioSidecar, resolveCachedVideoPath,
    resolveWhisperDtwPreset, spawnExec, sweepStaleExportFiles, withExportSlot, type SpeechWindow,
} from "@/lib/server/videoMedia";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const WHISPER_DIR = path.join(process.cwd(), "tools", "whisper");
const WHISPER_BINS = ["whisper-cli.exe", "main.exe", "whisper-cli", "main"] as const;
const WHISPER_MODELS = [
    "ggml-large-v3-turbo.bin",
    "ggml-large-v3-turbo-q8_0.bin",
    "ggml-large-v3-turbo-q5_0.bin",
    "ggml-medium.bin",
    "ggml-small.bin",
    "ggml-base.bin",
    "ggml-tiny.bin",
] as const;
const isNonEmptyFile = async (targetPath: string): Promise<boolean> => {
    const st = await fs.promises.stat(targetPath).catch(() => null);
    return Boolean(st?.isFile() && st.size > 0);
};

const findWhisperSetup = async (): Promise<{ bin: string; model: string; modelLabel: string; dtwPreset: string | null; vadModelPath?: string } | null> => {
    const dirEntries = await fs.promises.readdir(WHISPER_DIR).catch(() => [] as string[]);
    const vadName = dirEntries.find((n) => /^ggml-silero.*\.bin$/i.test(n));
    const vadCandidate = vadName ? path.join(WHISPER_DIR, vadName) : undefined;
    const vadModelPath = vadCandidate && await isNonEmptyFile(vadCandidate) ? vadCandidate : undefined;

    for (const exe of WHISPER_BINS) {
        const binPath = path.join(WHISPER_DIR, exe);
        if (!await isNonEmptyFile(binPath)) continue;
        for (const mod of WHISPER_MODELS) {
            const modPath = path.join(WHISPER_DIR, mod);
            if (await isNonEmptyFile(modPath)) {
                return {
                    bin: binPath,
                    model: modPath,
                    modelLabel: mod.replace(/^ggml-/, "").replace(/\.bin$/, "").toUpperCase(),
                    dtwPreset: resolveWhisperDtwPreset(mod),
                    ...(vadModelPath ? { vadModelPath } : {}),
                };
            }
        }
    }
    return null;
};

interface WhisperCppJson {
    transcription?: WhisperJsonSegment[];
}

const runTranscriptionPipeline = async (
    videoPath: string,
    whisper: { bin: string; model: string; modelLabel: string; dtwPreset: string | null; vadModelPath?: string },
    onProgress?: (stage: string, percent: number) => void,
    signal?: AbortSignal
): Promise<SubtitleSegment[]> => {
    await fs.promises.mkdir(CACHE_DIR, { recursive: true });
    await assertDiskHeadroom();
    const uid = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const wavPath = path.join(CACHE_DIR, `audio-${uid}.wav`);
    const jsonPrefix = path.join(CACHE_DIR, `subs-${uid}`);
    const chunkJsonPaths = new Set<string>([`${jsonPrefix}.json`]);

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
            const baseWhisperFlags = ["-m", whisper.model, "-f", wavPath, "-t", getWorkerThreadCount(), "-l", "auto", "-sns", "-pp", ...dtwFlags, "-ojf"];

            let allItems: WhisperJsonSegment[] = [];
            if (whisper.vadModelPath) {
                onProgress?.(`LOADING WHISPER ${whisper.modelLabel} + VAD...`, 26);
                let maxWhisperPct = -1;
                const handleWhisperLine = (line: string) => {
                    if (!onProgress) return;
                    const pct = parseWhisperProgressLine(line, wavDurationSec);
                    if (pct !== null && pct > maxWhisperPct) {
                        maxWhisperPct = pct;
                        onProgress(`TRANSCRIBING SPEECH (${pct}%)...`, Math.min(96, 28 + Math.round(pct * 0.68)));
                    }
                };
                await spawnExec(whisper.bin, [
                    ...baseWhisperFlags, "--vad", "-vm", whisper.vadModelPath, "-of", jsonPrefix,
                ], { signal, timeoutMs: 300_000, onStdoutLine: handleWhisperLine, onStderrLine: handleWhisperLine });
                const parsed = JSON.parse(await fs.promises.readFile(`${jsonPrefix}.json`, "utf8")) as WhisperCppJson;
                allItems = Array.isArray(parsed.transcription) ? parsed.transcription : [];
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
                const chunks: SpeechWindow[] = buildSpeechChunksFromSilence(silences, wavDurationSec);
                const totalChunkSec = Math.max(0.1, chunks.reduce((sum, c) => sum + Math.max(0.1, c.end - c.start), 0));
                let completedChunkSec = 0;
                let maxOverallPct = -1;

                onProgress?.(`LOADING WHISPER ${whisper.modelLabel}${chunks.length > 1 ? ` (${chunks.length} WINDOWS)` : ""}...`, 28);
                for (let ci = 0; ci < chunks.length; ci++) {
                    const chunk = chunks[ci]!;
                    const chunkDur = Math.max(0.2, chunk.end - chunk.start);
                    const startMs = Math.round(chunk.start * 1000);
                    const durMs = Math.max(200, Math.round(chunkDur * 1000));
                    const chunkPrefix = chunks.length === 1 ? jsonPrefix : `${jsonPrefix}-c${ci}`;
                    const chunkJsonPath = `${chunkPrefix}.json`;
                    chunkJsonPaths.add(chunkJsonPath);

                    let chunkPct = 0;
                    const handleChunkLine = (line: string) => {
                        if (!onProgress) return;
                        const pct = parseWhisperProgressLine(line, chunkDur);
                        if (pct === null || pct < chunkPct) return;
                        chunkPct = pct;
                        const overallFrac = (completedChunkSec + (pct / 100) * chunkDur) / totalChunkSec;
                        const overallPct = Math.min(99, Math.round(overallFrac * 100));
                        if (overallPct > maxOverallPct) {
                            maxOverallPct = overallPct;
                            onProgress(`TRANSCRIBING SPEECH (${overallPct}%)...`, Math.min(96, 28 + Math.round(overallFrac * 68)));
                        }
                    };

                    const chunkArgs = [
                        ...baseWhisperFlags,
                        ...(chunks.length > 1 || startMs > 0 ? ["-ot", String(startMs), "-d", String(durMs)] : []),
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
                        if (Number.isFinite(fromSec) && fromSec <= chunk.end + 1.0) allItems.push(item);
                    }
                    completedChunkSec += chunkDur;
                }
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

    try {
        let body: unknown;
        try { body = await request.json(); } catch { return jsonNoStore({ error: "Invalid JSON request body." }, 400); }
        const rawVideoUrl = body && typeof body === "object" && "videoUrl" in body && typeof (body as { videoUrl?: unknown }).videoUrl === "string"
            ? (body as { videoUrl: string }).videoUrl
            : undefined;
        const videoPath = await resolveCachedVideoPath(rawVideoUrl);
        if (!videoPath) return jsonNoStore({ error: "Transcribe requires an ingested studio video on disk." }, 400);

        const whisper = await findWhisperSetup();
        if (!whisper) {
            return jsonNoStore({ error: "Local Whisper not installed yet. Place whisper-cli.exe and ggml-small.bin inside tools/whisper/." }, 422);
        }

        if (request.headers.get("accept")?.includes("application/x-ndjson")) {
            return createNdjsonResponse(request.signal, async (send, streamSignal) => {
                try {
                    const segments = await runTranscriptionPipeline(videoPath, whisper, (stage, percent) => send({ stage, percent }), streamSignal);
                    send({ stage: "SUBTITLES READY", percent: 100, segments });
                } catch (err) {
                    if (!streamSignal.aborted) {
                        const msg = err instanceof Error ? err.message : "Transcription failed";
                        console.error("VIDEO_TRANSCRIBE_ERROR:", msg);
                        send({ error: msg });
                    }
                }
            });
        }

        return jsonNoStore({ segments: await runTranscriptionPipeline(videoPath, whisper, undefined, request.signal) });
    } catch (error) {
        return handleRouteError(request, error, "VIDEO_TRANSCRIBE_ERROR", "Transcription failed");
    }
}
