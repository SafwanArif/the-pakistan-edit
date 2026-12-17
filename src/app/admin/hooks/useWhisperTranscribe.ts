"use client";

import { useEffect, useRef, useState } from "react";
import {
    createSecondarySubtitleTrackFromPrimary, getSceneRoleLabel, type SubtitleSegment, type SubtitleTrackId, type VideoDraft,
} from "@/types/news";
import { consumeNdjsonStream } from "../utils/ndjsonStream";
import { useLatestRef } from "./useTimelinePrimitives";

export interface WhisperTranscribeController {
    isTranscribing: boolean;
    progress: { stage: string; percent: number } | null;
    elapsedSec: number;
    errorMsg: string | null;
    generation: number;
    startTranscribe: (targetTrack?: SubtitleTrackId, targetSceneId?: string | null) => void;
    cancelTranscribe: () => void;
}

/**
 * Monitor-scoped local Whisper transcription controller.
 * Lives above `SubtitleEditorTray` so closing the drawer or editing scenes/headlines never aborts an active run.
 */
export function useWhisperTranscribe(
    draft: VideoDraft,
    onChange: (next: VideoDraft) => void
): WhisperTranscribeController {
    const [isTranscribing, setIsTranscribing] = useState(false);
    const [progress, setProgress] = useState<{ stage: string; percent: number } | null>(null);
    const [elapsedSec, setElapsedSec] = useState(0);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [generation, setGeneration] = useState(0);

    const [prevVideoUrl, setPrevVideoUrl] = useState(draft.videoUrl);
    const abortRef = useRef<AbortController | null>(null);
    const latestRef = useLatestRef({ draft, onChange, isTranscribing });

    if (prevVideoUrl !== draft.videoUrl) {
        setPrevVideoUrl(draft.videoUrl);
        setIsTranscribing(false);
        setProgress(null);
        setElapsedSec(0);
        setErrorMsg(null);
    }

    const resetRunState = () => {
        abortRef.current?.abort();
        abortRef.current = null;
        setIsTranscribing(false);
        setProgress(null);
        setElapsedSec(0);
    };

    useEffect(() => () => {
        abortRef.current?.abort();
        abortRef.current = null;
    }, [draft.videoUrl]);

    useEffect(() => {
        if (!isTranscribing) return;
        const startedAt = Date.now();
        const timer = setInterval(() => {
            setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
        }, 500);
        return () => clearInterval(timer);
    }, [isTranscribing]);

    const startTranscribe = (targetTrack: SubtitleTrackId = "primary", targetSceneId?: string | null) => {
        const { draft: curDraft, isTranscribing: busy } = latestRef.current;
        const scenes = curDraft.scenes || [];
        const targetSceneIdx = targetSceneId ? scenes.findIndex((s) => s.id === targetSceneId) : -1;
        const targetScene = targetSceneIdx >= 0 ? scenes[targetSceneIdx] : undefined;
        const requestedVideoUrl = targetScene ? targetScene.mediaUrl : curDraft.videoUrl;
        if (!requestedVideoUrl || busy || abortRef.current) return;

        const scopePrefix = targetScene
            ? `${String(targetSceneIdx + 1).padStart(2, "0")}. ${getSceneRoleLabel(scenes, targetSceneIdx)} · `
            : "";

        const controller = new AbortController();
        abortRef.current = controller;
        setElapsedSec(0);
        setIsTranscribing(true);
        setProgress({ stage: `${scopePrefix}STARTING WHISPER ENGINE...`, percent: 2 });
        setErrorMsg(null);

        void (async () => {
            try {
                const res = await fetch("/api/video/transcribe", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "Accept": "application/x-ndjson" },
                    body: JSON.stringify({ videoUrl: requestedVideoUrl }),
                    signal: controller.signal,
                });
                if (!res.ok) {
                    const errData = await res.json().catch(() => ({})) as { error?: string };
                    throw new Error(errData.error || `Transcription failed (${res.status})`);
                }
                let finalSegments: SubtitleSegment[] | null = null;
                await consumeNdjsonStream<{ stage?: string; percent?: number; segments?: SubtitleSegment[]; error?: string }>(
                    res,
                    (evt) => {
                        if (controller.signal.aborted) return;
                        if (evt.error) throw new Error(evt.error);
                        if (evt.stage) {
                            setProgress((prev) => ({
                                stage: `${scopePrefix}${evt.stage!}`,
                                percent: typeof evt.percent === "number" ? evt.percent : (prev?.percent ?? 0),
                            }));
                        }
                        if (evt.segments) finalSegments = evt.segments;
                    },
                    controller.signal
                );
                if (controller.signal.aborted) return;
                if (finalSegments === null) throw new Error("Transcription ended without subtitle output.");
                const resolvedSegments: SubtitleSegment[] = finalSegments;

                const { draft: latestDraft, onChange: commit } = latestRef.current;
                if (controller.signal.aborted) return;
                setGeneration((g) => g + 1);
                if (targetSceneId) {
                    const liveScenes = latestDraft.scenes || [];
                    const liveIdx = liveScenes.findIndex((s) => s.id === targetSceneId);
                    const liveScene = liveIdx >= 0 ? liveScenes[liveIdx] : undefined;
                    if (!liveScene || liveScene.mediaUrl !== requestedVideoUrl) return;
                    const updatedScene = { ...liveScene };
                    if (updatedScene.showSubtitles === false) delete updatedScene.showSubtitles;
                    if (targetTrack === "secondary") {
                        updatedScene.secondarySubtitles = resolvedSegments;
                    } else {
                        updatedScene.subtitles = resolvedSegments;
                    }
                    const nextScenes = [...liveScenes];
                    nextScenes[liveIdx] = updatedScene;
                    const nextSec = targetTrack === "secondary"
                        ? (latestDraft.secondarySubtitles
                            ? { ...latestDraft.secondarySubtitles, enabled: true }
                            : { ...createSecondarySubtitleTrackFromPrimary(latestDraft, []), hideOnMaster: true })
                        : latestDraft.secondarySubtitles;
                    commit({
                        ...latestDraft,
                        scenes: nextScenes,
                        ...(targetTrack === "secondary" && nextSec ? { secondarySubtitles: nextSec } : { showSubtitles: true }),
                    });
                } else {
                    if (latestDraft.videoUrl !== requestedVideoUrl) return;
                    if (targetTrack === "secondary") {
                        const nextSec = latestDraft.secondarySubtitles
                            ? { ...latestDraft.secondarySubtitles, enabled: true, subtitles: resolvedSegments }
                            : createSecondarySubtitleTrackFromPrimary(latestDraft, resolvedSegments);
                        commit({ ...latestDraft, secondarySubtitles: nextSec });
                    } else {
                        commit({ ...latestDraft, subtitles: resolvedSegments, showSubtitles: true });
                    }
                }
                if (resolvedSegments.length === 0) setErrorMsg("No speech detected in audio track.");
            } catch (err) {
                if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
                setErrorMsg(err instanceof Error ? err.message : "Transcription failed");
            } finally {
                if (abortRef.current === controller) resetRunState();
            }
        })();
    };

    return { isTranscribing, progress, elapsedSec, errorMsg, generation, startTranscribe, cancelTranscribe: resetRunState };
}
