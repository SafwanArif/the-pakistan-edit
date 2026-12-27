"use client";

import { useEffect, useRef, useState } from "react";
import {
    applyUrduDefaultsIfTransitioned, createSecondarySubtitleTrackFromPrimary, getSceneRoleLabel,
    type SubtitleSegment, type SubtitleTrackId, type TranscribeLanguageMode, type VideoDraft,
} from "@/types/news";
import { isAbortError } from "../utils/exportStatus";
import { consumeNdjsonStream } from "../utils/ndjsonStream";
import { useLatestRef } from "./useTimelinePrimitives";

interface StartTranscribeOptions {
    language?: TranscribeLanguageMode;
    excludeRanges?: { start: number; end: number }[];
}

export interface WhisperTranscribeController {
    isTranscribing: boolean;
    progress: { stage: string; percent: number } | null;
    elapsedSec: number;
    errorMsg: string | null;
    noticeMsg: string | null;
    generation: number;
    startTranscribe: (targetTrack?: SubtitleTrackId, targetSceneId?: string | null, options?: StartTranscribeOptions) => void;
    cancelTranscribe: () => void;
}

const executeTranscribeRequest = async (opts: {
    requestBody: Record<string, unknown>;
    controller: AbortController;
    scopePrefix: string;
    onProgress: (stage: string, percent?: number) => void;
}): Promise<{ ok: true; segments: SubtitleSegment[] } | { ok: false; aborted: boolean; error: string }> => {
    const { requestBody, controller, scopePrefix, onProgress } = opts;
    try {
        const res = await fetch("/api/video/transcribe", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/x-ndjson" },
            body: JSON.stringify(requestBody),
            signal: controller.signal,
        });
        if (!res.ok) {
            const errData = await res.json().catch(() => ({})) as { error?: string };
            return { ok: false, aborted: controller.signal.aborted, error: errData.error || `Transcription failed (${res.status})` };
        }
        let finalSegments: SubtitleSegment[] | null = null;
        await consumeNdjsonStream<{ stage?: string; percent?: number; segments?: SubtitleSegment[]; error?: string }>(
            res,
            (evt) => {
                if (controller.signal.aborted) return;
                if (evt.error) throw new Error(evt.error);
                if (evt.stage) onProgress(`${scopePrefix}${evt.stage}`, typeof evt.percent === "number" ? evt.percent : undefined);
                if (evt.segments) finalSegments = evt.segments;
            },
            controller.signal
        );
        if (controller.signal.aborted) return { ok: false, aborted: true, error: "" };
        if (finalSegments === null) return { ok: false, aborted: false, error: "Transcription ended without subtitle output." };
        return { ok: true, segments: finalSegments };
    } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) return { ok: false, aborted: true, error: "" };
        return { ok: false, aborted: false, error: err instanceof Error ? err.message : "Transcription failed" };
    }
};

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
    const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
    const [generation, setGeneration] = useState(0);

    const activeRunRef = useRef<{ controller: AbortController; sceneId: string | null; url: string } | null>(null);
    const latestRef = useLatestRef({ draft, onChange });

    const resetRunState = () => {
        const active = activeRunRef.current;
        activeRunRef.current = null;
        active?.controller.abort();
        setIsTranscribing(false);
        setProgress(null);
        setElapsedSec(0);
    };

    useEffect(() => {
        const active = activeRunRef.current;
        if (!active || active.controller.signal.aborted) return;
        const liveUrl = active.sceneId
            ? (draft.scenes || []).find((s) => s.id === active.sceneId)?.mediaUrl ?? ""
            : draft.videoUrl;
        if (liveUrl !== active.url) {
            active.controller.abort();
        }
    }, [draft.videoUrl, draft.scenes]);

    useEffect(() => () => {
        const active = activeRunRef.current;
        activeRunRef.current = null;
        active?.controller.abort();
    }, []);

    useEffect(() => {
        if (!isTranscribing) return;
        const startedAt = Date.now();
        const timer = setInterval(() => {
            setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
        }, 500);
        return () => clearInterval(timer);
    }, [isTranscribing]);

    const startTranscribe = (
        targetTrack: SubtitleTrackId = "primary",
        targetSceneId?: string | null,
        options?: StartTranscribeOptions
    ) => {
        const { draft: curDraft } = latestRef.current;
        const scenes = curDraft.scenes || [];
        const targetSceneIdx = targetSceneId ? scenes.findIndex((s) => s.id === targetSceneId) : -1;
        const targetScene = targetSceneIdx >= 0 ? scenes[targetSceneIdx] : undefined;
        const requestedVideoUrl = targetScene ? targetScene.mediaUrl : curDraft.videoUrl;
        if (!requestedVideoUrl || (activeRunRef.current && !activeRunRef.current.controller.signal.aborted)) return;

        const language: TranscribeLanguageMode = options?.language ?? "en";
        const excludeRanges = options?.excludeRanges?.length ? options.excludeRanges : undefined;
        const requestBody: { videoUrl: string; language: TranscribeLanguageMode; excludeRanges?: { start: number; end: number }[] } = {
            videoUrl: requestedVideoUrl,
            language,
            ...(excludeRanges ? { excludeRanges } : {}),
        };

        const scopePrefix = targetScene
            ? `${getSceneRoleLabel(scenes, targetSceneIdx)} · `
            : "";

        const controller = new AbortController();
        activeRunRef.current = { controller, sceneId: targetScene ? targetScene.id : null, url: requestedVideoUrl };
        setElapsedSec(0);
        setIsTranscribing(true);
        setProgress({ stage: `${scopePrefix}STARTING WHISPER ENGINE...`, percent: 2 });
        setErrorMsg(null);
        setNoticeMsg(null);

        void executeTranscribeRequest({
            requestBody,
            controller,
            scopePrefix,
            onProgress: (stage, percent) => setProgress((prev) => ({ stage, percent: percent ?? (prev?.percent ?? 0) })),
        }).then((outcome) => {
            if (!outcome.ok) {
                if (!outcome.aborted) setErrorMsg(outcome.error);
            } else if (!controller.signal.aborted) {
                const resolvedSegments = outcome.segments;
                const { draft: latestDraft, onChange: commit } = latestRef.current;
                if (resolvedSegments.length === 0 && excludeRanges) {
                    setNoticeMsg("No speech detected outside CC 1 timestamps.");
                } else if (targetSceneId) {
                    const liveScenes = latestDraft.scenes || [];
                    const liveIdx = liveScenes.findIndex((s) => s.id === targetSceneId);
                    const liveScene = liveIdx >= 0 ? liveScenes[liveIdx] : undefined;
                    if (liveScene && liveScene.mediaUrl === requestedVideoUrl) {
                        const prevSubs = targetTrack === "secondary" ? liveScene.secondarySubtitles : liveScene.subtitles;
                        const updatedScene = { ...liveScene };
                        if (targetTrack === "secondary") {
                            if (updatedScene.showSubtitles === false) delete updatedScene.showSubtitles;
                            updatedScene.secondarySubtitles = resolvedSegments;
                        } else {
                            if (latestDraft.showSubtitles === false) updatedScene.showSubtitles = true;
                            else if (updatedScene.showSubtitles === false) delete updatedScene.showSubtitles;
                            updatedScene.subtitles = resolvedSegments;
                        }
                        const nextScenes = [...liveScenes];
                        nextScenes[liveIdx] = updatedScene;
                        const nextSec = targetTrack === "secondary"
                            ? (latestDraft.secondarySubtitles
                                ? { ...latestDraft.secondarySubtitles, enabled: true }
                                : { ...createSecondarySubtitleTrackFromPrimary(latestDraft, []), hideOnMaster: true })
                            : latestDraft.secondarySubtitles;
                        setGeneration((g) => g + 1);
                        const nextDraft: VideoDraft = {
                            ...latestDraft,
                            scenes: nextScenes,
                            ...(targetTrack === "secondary" && nextSec ? { secondarySubtitles: nextSec } : {}),
                        };
                        commit(applyUrduDefaultsIfTransitioned(nextDraft, targetTrack, prevSubs, resolvedSegments));
                        if (!excludeRanges && resolvedSegments.length === 0) setErrorMsg("No speech detected in audio track.");
                    }
                } else if (latestDraft.videoUrl === requestedVideoUrl) {
                    setGeneration((g) => g + 1);
                    if (targetTrack === "secondary") {
                        const prevSubs = latestDraft.secondarySubtitles?.subtitles;
                        const nextSec = latestDraft.secondarySubtitles
                            ? { ...latestDraft.secondarySubtitles, enabled: true, hideOnMaster: undefined, subtitles: resolvedSegments }
                            : createSecondarySubtitleTrackFromPrimary(latestDraft, resolvedSegments);
                        commit(applyUrduDefaultsIfTransitioned({ ...latestDraft, secondarySubtitles: nextSec }, targetTrack, prevSubs, resolvedSegments));
                    } else {
                        const prevSubs = latestDraft.subtitles;
                        commit(applyUrduDefaultsIfTransitioned({ ...latestDraft, subtitles: resolvedSegments, showSubtitles: true }, targetTrack, prevSubs, resolvedSegments));
                    }
                    if (!excludeRanges && resolvedSegments.length === 0) setErrorMsg("No speech detected in audio track.");
                }
            }
            if (!activeRunRef.current || activeRunRef.current.controller === controller) {
                activeRunRef.current = null;
                setIsTranscribing(false);
                setProgress(null);
                setElapsedSec(0);
                if (controller.signal.aborted) {
                    setErrorMsg(null);
                    setNoticeMsg(null);
                }
            }
        });
    };

    return { isTranscribing, progress, elapsedSec, errorMsg, noticeMsg, generation, startTranscribe, cancelTranscribe: resetRunState };
}
