"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SubtitleSegment, VideoDraft } from "@/types/news";
import { consumeNdjsonStream } from "../utils/ndjsonStream";

export interface WhisperTranscribeController {
    isTranscribing: boolean;
    progress: { stage: string; percent: number } | null;
    elapsedSec: number;
    errorMsg: string | null;
    generation: number;
    startTranscribe: () => void;
    cancelTranscribe: () => void;
}

/**
 * Monitor-scoped local Whisper transcription controller.
 * Lives above `SubtitleEditorTray` so closing the drawer or editing scenes/headlines never aborts an active run.
 */
export function useWhisperTranscribe(
    draft: VideoDraft,
    onChange: (next: VideoDraft) => void,
    onCompletedForUrl?: (videoUrl: string) => void
): WhisperTranscribeController {
    const [isTranscribing, setIsTranscribing] = useState(false);
    const [progress, setProgress] = useState<{ stage: string; percent: number } | null>(null);
    const [elapsedSec, setElapsedSec] = useState(0);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [generation, setGeneration] = useState(0);

    const abortRef = useRef<AbortController | null>(null);
    const prevVideoUrlRef = useRef(draft.videoUrl);
    const latestRef = useRef({ draft, onChange, onCompletedForUrl, isTranscribing });
    useLayoutEffect(() => {
        latestRef.current = { draft, onChange, onCompletedForUrl, isTranscribing };
    });

    const cancelTranscribe = useCallback(() => {
        abortRef.current?.abort();
        abortRef.current = null;
        setIsTranscribing(false);
        setProgress(null);
        setElapsedSec(0);
    }, []);

    useEffect(() => () => {
        abortRef.current?.abort();
        abortRef.current = null;
    }, []);

    // Abort & cleanly reset all transcription state whenever the active video changes
    useEffect(() => {
        if (prevVideoUrlRef.current === draft.videoUrl) return;
        prevVideoUrlRef.current = draft.videoUrl;
        abortRef.current?.abort();
        abortRef.current = null;
        setIsTranscribing(false);
        setProgress(null);
        setElapsedSec(0);
        setErrorMsg(null);
    }, [draft.videoUrl]);

    useEffect(() => {
        if (!isTranscribing) return;
        const startedAt = Date.now();
        const timer = setInterval(() => {
            setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
        }, 500);
        return () => clearInterval(timer);
    }, [isTranscribing]);

    const startTranscribe = useCallback(() => {
        const { draft: curDraft, isTranscribing: busy } = latestRef.current;
        const requestedVideoUrl = curDraft.videoUrl;
        if (!requestedVideoUrl || busy || abortRef.current) return;

        const controller = new AbortController();
        abortRef.current = controller;
        setElapsedSec(0);
        setIsTranscribing(true);
        setProgress({ stage: "STARTING WHISPER ENGINE...", percent: 2 });
        setErrorMsg(null);

        void (async () => {
            try {
                const res = await fetch("/api/video/transcribe", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "Accept": "application/x-ndjson" },
                    body: JSON.stringify({ videoUrl: requestedVideoUrl }),
                    signal: controller.signal,
                });
                const contentType = res.headers.get("content-type") || "";
                if (!res.ok) {
                    const errData = await res.json().catch(() => ({})) as { error?: string };
                    throw new Error(errData.error || `Transcription failed (${res.status})`);
                }

                let resolvedSegments: SubtitleSegment[] = [];
                if (contentType.includes("application/x-ndjson") && res.body) {
                    let finalSegments: SubtitleSegment[] | null = null;
                    await consumeNdjsonStream<{ stage?: string; percent?: number; segments?: SubtitleSegment[]; error?: string }>(
                        res,
                        (evt) => {
                            if (controller.signal.aborted) return;
                            if (evt.error) throw new Error(evt.error);
                            if (evt.stage) {
                                setProgress((prev) => ({
                                    stage: evt.stage!,
                                    percent: typeof evt.percent === "number" ? evt.percent : (prev?.percent ?? 0),
                                }));
                            }
                            if (evt.segments) finalSegments = evt.segments;
                        },
                        controller.signal
                    );
                    if (controller.signal.aborted) return;
                    if (finalSegments === null) throw new Error("Transcription ended without subtitle output.");
                    resolvedSegments = finalSegments;
                } else {
                    const data = await res.json() as { segments?: SubtitleSegment[]; error?: string };
                    if (controller.signal.aborted) return;
                    if (data.error) throw new Error(data.error);
                    resolvedSegments = data.segments || [];
                }

                const { draft: latestDraft, onChange: commit, onCompletedForUrl: notifyDone } = latestRef.current;
                if (controller.signal.aborted || latestDraft.videoUrl !== requestedVideoUrl) return;
                notifyDone?.(requestedVideoUrl);
                setGeneration((g) => g + 1);
                commit({ ...latestDraft, subtitles: resolvedSegments, showSubtitles: true });
                if (resolvedSegments.length === 0) setErrorMsg("No speech detected in audio track.");
            } catch (err) {
                if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
                setErrorMsg(err instanceof Error ? err.message : "Transcription failed");
            } finally {
                if (abortRef.current === controller) {
                    abortRef.current = null;
                    setIsTranscribing(false);
                    setProgress(null);
                    setElapsedSec(0);
                }
            }
        })();
    }, []);

    return useMemo(
        () => ({ isTranscribing, progress, elapsedSec, errorMsg, generation, startTranscribe, cancelTranscribe }),
        [isTranscribing, progress, elapsedSec, errorMsg, generation, startTranscribe, cancelTranscribe]
    );
}
