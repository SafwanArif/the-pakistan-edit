"use client";

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
    clamp,
    findSubtitleAtMediaTime,
    getActiveSceneAtTime,
    getBoundaryCutLookahead,
    getMasterClipDuration,
    getSceneBoundaries,
    getSceneLocalMediaTime,
    getTotalVideoDuration,
    isCustomVideoScene,
    resolveEffectiveSceneMedia,
    resolveHookLinkedScene,
    resolveRationalFps,
    shouldShowSceneSubtitles,
    wrapMediaTime,
    type VideoDraft,
} from "@/types/news";
import { isPlaybackOwnedByVideoSync } from "@/components/templates/VideoCard/avSyncHelpers";
import { createLivePlaybackClock } from "../utils/livePlaybackClock";

type VideoPlaybackMode = "play-all" | "loop-angle";

const resolveActiveSubtitleId = (
    draft: VideoDraft,
    timelineTime: number,
    sceneState: ReturnType<typeof getActiveSceneAtTime>,
    bounds?: ReturnType<typeof getSceneBoundaries>
): string => {
    if (sceneState.isOutro) return "";
    const sc = sceneState.scene;
    const customVid = isCustomVideoScene(sc);
    const linkedCustom = !customVid ? resolveHookLinkedScene(draft.scenes, sc) : undefined;
    const customSubSource = customVid ? sc : linkedCustom;
    const cc1Subs = customSubSource ? (customSubSource.subtitles || []) : (draft.subtitles || []);
    const cc2Subs = customSubSource ? (customSubSource.secondarySubtitles || []) : (draft.secondarySubtitles?.subtitles || []);
    const show1 = cc1Subs.length > 0 && shouldShowSceneSubtitles(sc, draft.showSubtitles !== false, draft.scenes);
    const show2 = Boolean(cc2Subs.length > 0 && draft.secondarySubtitles && shouldShowSceneSubtitles(sc, draft.secondarySubtitles.enabled !== false, draft.scenes));
    if (!show1 && !show2) return "";

    const sceneBounds = bounds ?? getSceneBoundaries(draft.scenes);
    const mediaTime = customSubSource && sc
        ? getSceneLocalMediaTime({ ...sc, mediaDuration: customSubSource.mediaDuration }, timelineTime, sceneBounds[sceneState.sceneIndex]?.start ?? 0)
        : wrapMediaTime(draft, timelineTime, getMasterClipDuration(draft));
    const id1 = show1 ? (findSubtitleAtMediaTime(cc1Subs, mediaTime)?.id ?? "") : "";
    const id2 = show2 ? (findSubtitleAtMediaTime(cc2Subs, mediaTime)?.id ?? "") : "";
    return `${id1}|${id2}`;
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
    const activeSceneHasVideo = Boolean(
        !isOutroActive
        && !activeSceneIsImage
        && (resolveEffectiveSceneMedia(videoDraft.scenes, activeSceneState.scene).mediaUrl || videoDraft.videoUrl)
    );

    const sceneBoundsRef = useRef(getSceneBoundaries(videoDraft.scenes));
    const playbackAnchorRef = useRef<{ time: number; perfNow: number } | null>(null);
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
    }, [videoDraft.scenes]);

    useLayoutEffect(() => {
        isPlayingRef.current = isPlaying;
        playbackModeRef.current = playbackMode;
        totalDurationRef.current = totalDuration;
        if (seekNonce !== lastSyncedSeekNonceRef.current) {
            lastSyncedSeekNonceRef.current = seekNonce;
            currentTimeRef.current = currentTime;
            playbackAnchorRef.current = { time: currentTime, perfNow: performance.now() };
            liveClock.emit(currentTime);
        } else if (!isPlaying) {
            currentTimeRef.current = currentTime;
        }
    });

    const lockLoopSceneAt = (t: number) => {
        const freshBounds = getSceneBoundaries(videoDraftRef.current.scenes);
        sceneBoundsRef.current = freshBounds;
        const active = freshBounds.find((b) => !b.hidden && t >= b.start && t < b.end);
        lockedLoopSceneIdRef.current = active?.id ?? null;
    };

    const resolveLockedLoopBound = (t: number) => {
        const isValidBound = (b: { hidden?: boolean; start: number; end: number }) => !b.hidden && b.end > b.start;
        const lockedId = lockedLoopSceneIdRef.current;
        let active = lockedId ? sceneBoundsRef.current.find((b) => b.id === lockedId && isValidBound(b)) : undefined;
        if (!active) {
            if (lockedId !== null) lockedLoopSceneIdRef.current = null;
            active = sceneBoundsRef.current.find((b) => isValidBound(b) && t >= b.start && t < b.end);
            if (active) lockedLoopSceneIdRef.current = active.id;
        }
        return active;
    };

    const resetPlaybackState = () => {
        isPlayingRef.current = false;
        currentTimeRef.current = 0;
        playbackAnchorRef.current = null;
        lockedLoopSceneIdRef.current = null;
        lastDiscreteKeyRef.current = "";
        liveClock.emit(0);
        setIsPlaying(false);
        setCurrentTime(0);
        setSeekNonce((n) => n + 1);
    };

    const setPlaybackMode = (next: VideoPlaybackMode | ((prev: VideoPlaybackMode) => VideoPlaybackMode)) => {
        lockedLoopSceneIdRef.current = null;
        setPlaybackModeState(next);
    };

    const onResolveLockedLoopBound = useEffectEvent(resolveLockedLoopBound);

    // Synthetic 120Hz clock ONLY when no native <video> is driving playback (no video, Photo scene, or Outro).
    // During native video playback, `useSmoothFramingLoop` is the single 120Hz rAF PLL emitting directly to `liveClock`.
    useEffect(() => {
        if (!isPlaying) {
            playbackAnchorRef.current = null;
            return;
        }
        if (activeSceneHasVideo) return;

        let animId = 0;
        let lastNow = performance.now();
        const initTime = currentTimeRef.current;
        const initScene = getActiveSceneAtTime(videoDraftRef.current, initTime);
        let lastSceneIdx = initScene.sceneIndex;
        let lastSubId = resolveActiveSubtitleId(videoDraftRef.current, initTime, initScene, sceneBoundsRef.current);

        const tick = (now: number) => {
            const dt = clamp((now - lastNow) / 1000, 0, 0.05);
            lastNow = now;
            const prev = currentTimeRef.current;
            const next = prev + dt;
            const curTotal = totalDurationRef.current;
            let resolved = next;
            let wrapped = false;

            if (playbackModeRef.current === "loop-angle") {
                const active = onResolveLockedLoopBound(prev);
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
            const nextSubId = resolveActiveSubtitleId(curDraft, resolved, nextScene, sceneBoundsRef.current);
            if (wrapped || nextScene.sceneIndex !== lastSceneIdx || nextSubId !== lastSubId) {
                lastSceneIdx = nextScene.sceneIndex;
                lastSubId = nextSubId;
                if (wrapped) {
                    playbackAnchorRef.current = { time: resolved, perfNow: performance.now() };
                    setSeekNonce((n) => n + 1);
                }
                setCurrentTime(resolved);
            }
            animId = requestAnimationFrame(tick);
        };

        animId = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(animId);
    }, [isPlaying, activeSceneHasVideo, isOutroActive, activeSceneIsImage, liveClock, videoDraftRef]);

    const pause = () => {
        if (!isPlayingRef.current) return;
        const rawPaused = liveClock.getTime();
        const exactPausedTime = Number.isFinite(rawPaused) ? Math.max(0, rawPaused) : currentTimeRef.current;
        currentTimeRef.current = exactPausedTime;
        setCurrentTime(exactPausedTime);
        lockedLoopSceneIdRef.current = null;
        isPlayingRef.current = false;
        setIsPlaying(false);
    };

    const play = () => {
        if (isPlayingRef.current) return;
        if (playbackModeRef.current === "loop-angle") {
            lockLoopSceneAt(currentTimeRef.current);
        }
        isPlayingRef.current = true;
        setIsPlaying(true);
    };

    const togglePlay = () => {
        if (isPlayingRef.current) pause();
        else play();
    };

    const seekTo = (time: number) => {
        const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
        playbackAnchorRef.current = { time: safeTime, perfNow: performance.now() };
        currentTimeRef.current = safeTime;
        if (playbackModeRef.current === "loop-angle") lockLoopSceneAt(safeTime);
        else lockedLoopSceneIdRef.current = null;
        liveClock.emit(safeTime);
        setCurrentTime(safeTime);
        setSeekNonce((n) => n + 1);
    };

    const syncTimeFromVideo = (mediaTime: number, mediaDuration?: number) => {
        if (!Number.isFinite(mediaTime)) return;
        const safeTime = Math.max(0, mediaTime);
        const curTotal = totalDurationRef.current;

        if (playbackModeRef.current === "loop-angle") {
            const active = resolveLockedLoopBound(currentTimeRef.current);
            const ownedByVideoSync = Boolean(active && isPlaybackOwnedByVideoSync(videoDraftRef.current, active.start, true));
            const lookahead = getBoundaryCutLookahead(resolveRationalFps(videoDraftRef.current));
            if (active && !ownedByVideoSync && safeTime >= active.end - lookahead) {
                seekTo(active.start);
                return;
            }
        }
        if (curTotal > 0 && safeTime >= curTotal) {
            seekTo(0);
            return;
        }

        const now = performance.now();
        const prevAnchor = playbackAnchorRef.current;
        // Widen elapsed clamp to 1.0s so a single 350ms 4K decode hiccup doesn't trigger `isJump` root re-renders (`A17`)
        const expectedT = prevAnchor
            ? prevAnchor.time + clamp((now - prevAnchor.perfNow) / 1000, 0, 1.0)
            : currentTimeRef.current;
        const isJump = Math.abs(safeTime - expectedT) >= 0.35;
        playbackAnchorRef.current = { time: safeTime, perfNow: now };
        currentTimeRef.current = safeTime;

        const curDraft = videoDraftRef.current;
        const sceneState = getActiveSceneAtTime(curDraft, safeTime);
        const activeSubId = resolveActiveSubtitleId(curDraft, safeTime, sceneState, sceneBoundsRef.current);
        const discreteKey = `${sceneState.sceneIndex}:${sceneState.isOutro ? 1 : 0}:${activeSubId}:${safeTime < 1.8 ? 1 : 0}`;

        if (isJump || discreteKey !== lastDiscreteKeyRef.current) {
            lastDiscreteKeyRef.current = discreteKey;
            setCurrentTime(safeTime);
        }

        const isCustomActive = Boolean(resolveEffectiveSceneMedia(curDraft.scenes, sceneState.scene).mediaUrl);
        if (!isCustomActive && mediaDuration !== undefined && Number.isFinite(mediaDuration) && mediaDuration > 0) {
            if (!curDraft.videoDuration || Math.abs(curDraft.videoDuration - mediaDuration) > 1.5) {
                onPersistDuration(mediaDuration);
            }
        }
    };

    return {
        isPlaying,
        play,
        pause,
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
