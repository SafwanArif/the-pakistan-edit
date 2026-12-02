"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
    clamp,
    findSubtitleAtMediaTime,
    getActiveSceneAtTime,
    getSceneBoundaries,
    getTimelineStructure,
    getTotalVideoDuration,
    shouldShowSceneSubtitles,
    wrapMediaTime,
    type VideoDraft,
} from "@/types/news";
import { createLivePlaybackClock } from "../utils/livePlaybackClock";

type VideoPlaybackMode = "play-all" | "loop-angle";

const resolveActiveSubtitleId = (
    draft: VideoDraft,
    timelineTime: number,
    sceneState: ReturnType<typeof getActiveSceneAtTime>
): string => {
    if (sceneState.isOutro || !draft.subtitles?.length || !shouldShowSceneSubtitles(sceneState.scene, draft.showSubtitles !== false)) {
        return "";
    }
    return findSubtitleAtMediaTime(draft.subtitles, wrapMediaTime(draft, timelineTime, draft.videoDuration || 0))?.id ?? "";
};

interface UseVideoPlaybackClockOptions {
    videoDraft: VideoDraft;
    videoDraftRef: RefObject<VideoDraft>;
    onPersistDuration: (mediaDuration: number) => void;
}

/**
 * Isolated 120Hz Video Studio transport & playback clock hook.
 * Drives `liveClock` directly at 120Hz for Photo/Outro/no-video timelines and filters native
 * `<video>` ticks into discrete root React state transitions (scene, subtitle, intro, or jump).
 */
export function useVideoPlaybackClock({
    videoDraft,
    videoDraftRef,
    onPersistDuration,
}: UseVideoPlaybackClockOptions) {
    const [liveClock] = useState(() => createLivePlaybackClock(0));
    const [isPlaying, setIsPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [seekNonce, setSeekNonce] = useState(0);
    const [playbackMode, setPlaybackModeState] = useState<VideoPlaybackMode>("play-all");

    const totalDuration = getTotalVideoDuration(videoDraft);
    const activeSceneState = getActiveSceneAtTime(videoDraft, currentTime);
    const isOutroActive = activeSceneState.isOutro;
    const activeSceneIsImage = !isOutroActive && activeSceneState.scene?.mediaType === "image";

    const sceneBoundsRef = useRef(getSceneBoundaries(videoDraft.scenes));
    const rVfcAnchorRef = useRef<{ time: number; perfNow: number } | null>(null);
    const lockedLoopSceneIdRef = useRef<string | null>(null);
    const lastDiscreteKeyRef = useRef("");
    const currentTimeRef = useRef(currentTime);
    const lastSyncedSeekNonceRef = useRef(seekNonce);
    const isPlayingRef = useRef(isPlaying);
    const playbackModeRef = useRef(playbackMode);
    const totalDurationRef = useRef(totalDuration);

    const [prevTotalDuration, setPrevTotalDuration] = useState(totalDuration);
    if (totalDuration !== prevTotalDuration) {
        setPrevTotalDuration(totalDuration);
        if (totalDuration <= 0 && currentTime > 0) {
            setCurrentTime(0);
            setSeekNonce((n) => n + 1);
        } else if (totalDuration > 0 && currentTime > totalDuration + 0.01) {
            setCurrentTime(Math.max(0, totalDuration - 0.05));
            setSeekNonce((n) => n + 1);
        }
    }

    useLayoutEffect(() => {
        sceneBoundsRef.current = getSceneBoundaries(videoDraft.scenes);
        isPlayingRef.current = isPlaying;
        playbackModeRef.current = playbackMode;
        totalDurationRef.current = totalDuration;
        currentTimeRef.current = currentTime;
        if (seekNonce !== lastSyncedSeekNonceRef.current) {
            lastSyncedSeekNonceRef.current = seekNonce;
            rVfcAnchorRef.current = { time: currentTime, perfNow: performance.now() };
            liveClock.emit(currentTime);
        }
    });

    const lockLoopSceneAt = useCallback((t: number) => {
        const active = sceneBoundsRef.current.find((b) => t >= b.start && t < b.end);
        lockedLoopSceneIdRef.current = active?.id ?? null;
    }, []);

    const resolveLockedLoopBound = useCallback((t: number) => {
        const lockedId = lockedLoopSceneIdRef.current;
        const active = (lockedId ? sceneBoundsRef.current.find((b) => b.id === lockedId) : undefined)
            ?? sceneBoundsRef.current.find((b) => t >= b.start && t < b.end);
        if (active && lockedId === null) lockedLoopSceneIdRef.current = active.id;
        return active;
    }, []);

    useLayoutEffect(() => {
        currentTimeRef.current = currentTime;
        if (seekNonce !== lastSyncedSeekNonceRef.current) {
            lastSyncedSeekNonceRef.current = seekNonce;
            rVfcAnchorRef.current = { time: currentTime, perfNow: performance.now() };
            liveClock.emit(currentTime);
        }
    }, [currentTime, seekNonce, liveClock]);

    const resetPlaybackState = useCallback(() => {
        isPlayingRef.current = false;
        currentTimeRef.current = 0;
        rVfcAnchorRef.current = null;
        lockedLoopSceneIdRef.current = null;
        lastDiscreteKeyRef.current = "";
        liveClock.emit(0);
        setIsPlaying(false);
        setCurrentTime(0);
        setSeekNonce((n) => n + 1);
    }, [liveClock]);

    const setPlaybackMode = useCallback((next: VideoPlaybackMode | ((prev: VideoPlaybackMode) => VideoPlaybackMode)) => {
        lockedLoopSceneIdRef.current = null;
        setPlaybackModeState(next);
    }, []);

    // Synthetic 120Hz clock ONLY when no native <video> is driving playback (no video, Photo scene, or Outro).
    // During native video playback, `useSmoothFramingLoop` is the single 120Hz rAF PLL emitting directly to `liveClock`.
    useEffect(() => {
        if (!isPlaying) {
            rVfcAnchorRef.current = null;
            return;
        }
        if (videoDraft.videoUrl && !isOutroActive && !activeSceneIsImage) return;

        let animId = 0;
        let lastNow = performance.now();
        const initTime = currentTimeRef.current;
        const initScene = getActiveSceneAtTime(videoDraftRef.current, initTime);
        let lastSceneIdx = initScene.sceneIndex;
        let lastSubId = resolveActiveSubtitleId(videoDraftRef.current, initTime, initScene);

        const tick = (now: number) => {
            const dt = clamp((now - lastNow) / 1000, 0, 0.05);
            lastNow = now;
            const prev = currentTimeRef.current;
            const next = prev + dt;
            const curTotal = totalDurationRef.current;
            let resolved = next;
            let wrapped = false;

            if (playbackModeRef.current === "loop-angle") {
                const active = resolveLockedLoopBound(prev);
                if (active && next >= active.end) {
                    resolved = active.start;
                    wrapped = true;
                } else if (curTotal > 0 && next >= curTotal) {
                    const lastEnd = sceneBoundsRef.current[sceneBoundsRef.current.length - 1]?.end ?? 0;
                    resolved = !active && lastEnd > 0 && prev >= lastEnd ? lastEnd : 0;
                    wrapped = true;
                }
            } else if (curTotal > 0 && next >= curTotal) {
                resolved = 0;
                wrapped = true;
            }

            currentTimeRef.current = resolved;
            // On active Photo scenes, useSmoothFramingLoop emits the unified { time, zoom, posX, posY } frame once per VSync
            if (activeSceneIsImage && !isOutroActive) liveClock.setTime(resolved);
            else liveClock.emit(resolved);

            const curDraft = videoDraftRef.current;
            const nextScene = getActiveSceneAtTime(curDraft, resolved);
            const nextSubId = resolveActiveSubtitleId(curDraft, resolved, nextScene);
            if (wrapped || nextScene.sceneIndex !== lastSceneIdx || nextSubId !== lastSubId) {
                lastSceneIdx = nextScene.sceneIndex;
                lastSubId = nextSubId;
                if (wrapped) {
                    rVfcAnchorRef.current = { time: resolved, perfNow: performance.now() };
                    setSeekNonce((n) => n + 1);
                }
                setCurrentTime(resolved);
            }
            animId = requestAnimationFrame(tick);
        };

        animId = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(animId);
    }, [isPlaying, videoDraft.videoUrl, isOutroActive, activeSceneIsImage, liveClock, resolveLockedLoopBound, videoDraftRef]);

    const togglePlay = useCallback(() => {
        const wasPlaying = isPlayingRef.current;
        if (wasPlaying) {
            const rawPaused = liveClock.getTime();
            const exactPausedTime = Number.isFinite(rawPaused) ? Math.max(0, rawPaused) : currentTimeRef.current;
            currentTimeRef.current = exactPausedTime;
            setCurrentTime(exactPausedTime);
            lockedLoopSceneIdRef.current = null;
        } else if (playbackModeRef.current === "loop-angle") {
            lockLoopSceneAt(currentTimeRef.current);
        }
        isPlayingRef.current = !wasPlaying;
        setIsPlaying(!wasPlaying);
    }, [liveClock, lockLoopSceneAt]);

    const seekTo = useCallback((time: number) => {
        const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
        rVfcAnchorRef.current = { time: safeTime, perfNow: performance.now() };
        currentTimeRef.current = safeTime;
        if (playbackModeRef.current === "loop-angle") lockLoopSceneAt(safeTime);
        else lockedLoopSceneIdRef.current = null;
        liveClock.emit(safeTime);
        setCurrentTime(safeTime);
        setSeekNonce((n) => n + 1);
    }, [liveClock, lockLoopSceneAt]);

    const syncTimeFromVideo = useCallback((mediaTime: number, mediaDuration?: number) => {
        if (!Number.isFinite(mediaTime)) return;
        const safeTime = Math.max(0, mediaTime);
        const curTotal = totalDurationRef.current;

        if (playbackModeRef.current === "loop-angle") {
            const active = resolveLockedLoopBound(currentTimeRef.current);
            const { hasReHook, preStoryDur, hookOffset, storyOffset } = getTimelineStructure(videoDraftRef.current.scenes || []);
            // Hook/Re-Hook wraps with custom jumps are owned exclusively by `syncTimelineTick` (0.022s cut) to prevent double-seeks
            const ownedByVideoSync = Boolean(active && active.start < preStoryDur && (hasReHook || hookOffset > 0 || storyOffset > 0));
            if (active && !ownedByVideoSync && safeTime >= active.end - 0.04) {
                seekTo(active.start);
                return;
            }
        }
        if (curTotal > 0 && safeTime >= curTotal) {
            seekTo(0);
            return;
        }

        const now = performance.now();
        const prevAnchor = rVfcAnchorRef.current;
        // Widen elapsed clamp to 1.0s so a single 350ms 4K decode hiccup doesn't trigger `isJump` root re-renders (`A17`)
        const expectedT = prevAnchor
            ? prevAnchor.time + clamp((now - prevAnchor.perfNow) / 1000, 0, 1.0)
            : currentTimeRef.current;
        const isJump = Math.abs(safeTime - expectedT) >= 0.35;
        rVfcAnchorRef.current = { time: safeTime, perfNow: now };
        currentTimeRef.current = safeTime;

        const curDraft = videoDraftRef.current;
        const sceneState = getActiveSceneAtTime(curDraft, safeTime);
        const activeSubId = resolveActiveSubtitleId(curDraft, safeTime, sceneState);
        const discreteKey = `${sceneState.sceneIndex}:${sceneState.isOutro ? 1 : 0}:${activeSubId}:${safeTime < 1.8 ? 1 : 0}`;

        if (isJump || discreteKey !== lastDiscreteKeyRef.current) {
            lastDiscreteKeyRef.current = discreteKey;
            setCurrentTime(safeTime);
        }

        if (mediaDuration !== undefined && Number.isFinite(mediaDuration) && mediaDuration > 0) {
            if (!curDraft.videoDuration || Math.abs(curDraft.videoDuration - mediaDuration) > 1.5) {
                onPersistDuration(mediaDuration);
            }
        }
    }, [onPersistDuration, resolveLockedLoopBound, seekTo, videoDraftRef]);

    return {
        isPlaying,
        togglePlay,
        playbackMode,
        setPlaybackMode,
        currentTime,
        liveClock,
        seekNonce,
        seekTo,
        syncTimeFromVideo,
        resetPlaybackState,
    };
}
