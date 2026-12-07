import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SubtitleSegment } from "@/types/news";
import { rechunkWhisperTranscript, type WhisperJsonSegment } from "@/utils/subtitleEditorial";
import {
    assertDiskHeadroom, CACHE_DIR, createFfmpegProgressListener, createNdjsonResponse,
    getWorkerThreadCount, guardLocalMediaRoute, handleRouteError, HttpRouteError, jsonNoStore, parseWhisperProgressLine,
    pinCachedMedia, probeMediaFile, resolveAudioSidecar, resolveCachedVideoPath, spawnExec, sweepStaleExportFiles, withExportSlot,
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

const findWhisperSetup = async (): Promise<{ bin: string; model: string; modelLabel: string } | null> => {
    for (const exe of WHISPER_BINS) {
        const binPath = path.join(WHISPER_DIR, exe);
        if (!await isNonEmptyFile(binPath)) continue;
        for (const mod of WHISPER_MODELS) {
            const modPath = path.join(WHISPER_DIR, mod);
            if (await isNonEmptyFile(modPath)) {
                return { bin: binPath, model: modPath, modelLabel: mod.replace(/^ggml-/, "").replace(/\.bin$/, "").toUpperCase() };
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
    whisper: { bin: string; model: string; modelLabel: string },
    onProgress?: (stage: string, percent: number) => void,
    signal?: AbortSignal
): Promise<SubtitleSegment[]> => {
    await fs.promises.mkdir(CACHE_DIR, { recursive: true });
    await assertDiskHeadroom();
    const uid = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const wavPath = path.join(CACHE_DIR, `audio-${uid}.wav`);
    const jsonPrefix = path.join(CACHE_DIR, `subs-${uid}`);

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
                "-i", audioSourcePath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath,
            ], {
                signal,
                timeoutMs: 120_000,
                onStdoutLine: onProgress && durationSec > 0 ? createFfmpegProgressListener(durationSec, {
                    maxPct: 100,
                    onUpdate: ({ pct }) => onProgress(`EXTRACTING 16KHZ MONO AUDIO (${pct}%)...`, 10 + Math.round(pct * 0.15)),
                }) : undefined,
            });

            onProgress?.(`LOADING WHISPER ${whisper.modelLabel} MODEL...`, 26);
            let maxWhisperPct = -1;
            const handleWhisperLine = (line: string) => {
                if (!onProgress) return;
                const pct = parseWhisperProgressLine(line, durationSec);
                if (pct !== null && pct > maxWhisperPct) {
                    maxWhisperPct = pct;
                    onProgress(`TRANSCRIBING SPEECH (${pct}%)...`, Math.min(96, 28 + Math.round(pct * 0.68)));
                }
            };

            await spawnExec(whisper.bin, [
                "-m", whisper.model, "-f", wavPath, "-t", getWorkerThreadCount(), "-l", "auto", "-sns", "-pp", "-ojf", "-of", jsonPrefix,
            ], { signal, timeoutMs: 300_000, onStdoutLine: handleWhisperLine, onStderrLine: handleWhisperLine });

            onProgress?.("BUILDING SUBTITLE TIMELINE...", 98);
            const parsed = JSON.parse(await fs.promises.readFile(`${jsonPrefix}.json`, "utf8")) as WhisperCppJson;
            const items = Array.isArray(parsed.transcription) ? parsed.transcription : [];
            return rechunkWhisperTranscript(items);
        }, signal);
    } finally {
        unpin();
        await Promise.all([
            fs.promises.unlink(wavPath).catch(() => {}),
            fs.promises.unlink(`${jsonPrefix}.json`).catch(() => {}),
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
