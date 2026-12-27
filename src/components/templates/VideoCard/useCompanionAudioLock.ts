"use client";

import { useRef, useState, type RefObject } from "react";
import { wrapMediaTime, type PlaybackSyncProfile, type VideoDraft } from "@/types/news";
import type { LivePlaybackClock } from "@/app/admin/utils/livePlaybackClock";
import { isAbortError } from "@/app/admin/utils/exportStatus";
import { clampMediaTarget } from "./dualDeckHelpers";
import { computeEffectiveVolume } from "./videoCardGeometry";
import {
    AUDIO_MASTER_GRACE_MS,
    VIDEO_FOLLOW_RATE_INTERVAL_MS,
    VIDEO_FOLLOW_SNAP_COOLDOWN_MS,
    computeVideoToAudioClockAdjustment,
    type AvSyncDiagSnapshot,
    type PlaybackEngineState,
} from "./avSyncHelpers";
import {
    formatMediaError,
    safeSetMediaTime,
    seekMediaElement,
    waitForMediaEvent,
    waitForNextVideoFrame,
} from "./mediaAsyncHelpers";

export interface VideoSyncRuntimeCtx {
    draft: VideoDraft;
    videoSrc: string;
    hasVideoElement: boolean;
    isMasterMedia: boolean;
    isPlaying: boolean;
    isScrubbing: boolean;
    exactScrub?: boolean;
    isOutro: boolean;
    outroAudioCarry?: boolean;
    playbackMode: 'play-all' | 'loop-angle';
    playbackProfile: PlaybackSyncProfile;
    effectiveMuted: boolean;
    useStandbyDeck: boolean;
    keyframeTimes?: number[];
    liveClock?: LivePlaybackClock;
}

interface UseCompanionAudioLockOptions {
    videoSrc: string;
    ctxRef: RefObject<VideoSyncRuntimeCtx>;
    currentTimeRef: RefObject<number>;
    audioOutputRef: RefObject<HTMLMediaElement | null>;
    avDiagRef: RefObject<AvSyncDiagSnapshot>;
    engineStateRef: RefObject<PlaybackEngineState>;
    getActiveVideo: () => HTMLVideoElement | null;
    releaseDetachedDeck: (el: HTMLMediaElement | null) => void;
}

const getSafeDuration = (el: HTMLMediaElement | null, fallback?: HTMLMediaElement | null, draft?: VideoDraft): number => {
    if (el && Number.isFinite(el.duration) && el.duration > 0.05) return el.duration;
    if (fallback && Number.isFinite(fallback.duration) && fallback.duration > 0.05) return fallback.duration;
    const draftDur = draft?.videoDuration ?? draft?.sourceFrameIndex?.duration;
    if (draftDur !== undefined && Number.isFinite(draftDur) && draftDur > 0.05) return draftDur;
    return 10;
};

const snapAudioToTime = (audio: HTMLAudioElement, video: HTMLVideoElement, targetSec: number, resetVideoRate = true, draft?: VideoDraft): void => {
    if (resetVideoRate) video.playbackRate = 1;
    safeSetMediaTime(audio, clampMediaTarget(targetSec, getSafeDuration(audio, video, draft)));
};

/**
 * Owns the decoupled pure-`.m4a` companion `<audio>` rail & `AbortSignal`-scoped Video-Follower Lock:
 * per-element gesture unlock (`A1`/`A12`), painted-frame launch (`A2`/`A3`/`A11`), and single `engineStateRef` (`A4`).
 */
export const useCompanionAudioLock = ({
    videoSrc, ctxRef, currentTimeRef, audioOutputRef, avDiagRef, engineStateRef, getActiveVideo, releaseDetachedDeck,
}: UseCompanionAudioLockOptions) => {
    const [failedVideoSrc, setFailedVideoSrc] = useState<string | null>(null);
    const isCompanionFallback = failedVideoSrc === videoSrc;

    const companionAudioRef = useRef<HTMLAudioElement>(null);
    const lastCompanionAudioElRef = useRef<HTMLAudioElement | null>(null);
    const unlockedAudioElsRef = useRef(new WeakSet<HTMLAudioElement>());
    const unlockPromiseRef = useRef<Promise<void> | null>(null);
    const companionAudioFailedRef = useRef(false);
    const audioMasterStartedAtRef = useRef(0);
    const lastVideoRateAdjustAtRef = useRef(0);
    const lastAudioSnapAtRef = useRef(0);
    const consecutiveSnapFramesRef = useRef(0);
    const monitorHighDriftCountRef = useRef(0);

    const resetDriftTrackers = () => {
        audioMasterStartedAtRef.current = 0;
        consecutiveSnapFramesRef.current = 0;
        monitorHighDriftCountRef.current = 0;
    };

    const isDecoupledActive = () =>
        ctxRef.current.playbackProfile === 'decoupled-audio-lock' && !companionAudioFailedRef.current;
    const isAudioUnlocking = () => unlockPromiseRef.current !== null;

    const pauseCompanionAudio = () => {
        const audio = companionAudioRef.current;
        if (audio) {
            if (unlockPromiseRef.current) audio.muted = true;
            else if (!audio.paused) audio.pause();
        }
        resetDriftTrackers();
    };

    const resetForNewSource = () => {
        companionAudioFailedRef.current = false;
        setFailedVideoSrc(null);
        unlockPromiseRef.current = null;
        lastVideoRateAdjustAtRef.current = 0;
        lastAudioSnapAtRef.current = 0;
        resetDriftTrackers();
        avDiagRef.current.companionAudioFallback = false;
        avDiagRef.current.videoBufferingPauses = 0;
        avDiagRef.current.audioSnaps = 0;
        avDiagRef.current.lastError = null;
    };

    const syncDetachedAudioRef = () => {
        const prev = lastCompanionAudioElRef.current;
        lastCompanionAudioElRef.current = companionAudioRef.current;
        if (prev && prev !== companionAudioRef.current) releaseDetachedDeck(prev);
    };

    const releaseCompanionAudio = () => {
        releaseDetachedDeck(lastCompanionAudioElRef.current);
    };

    const fallbackToNativeVideoAudio = (permanent = true) => {
        if (permanent) {
            companionAudioFailedRef.current = true;
            setFailedVideoSrc(ctxRef.current.videoSrc);
        }
        resetDriftTrackers();
        const audio = companionAudioRef.current;
        if (audio) {
            try { audio.pause(); audio.playbackRate = 1; } catch { /* ignore detached audio teardown error */ }
        }
        const video = getActiveVideo();
        if (video) {
            const ctx = ctxRef.current;
            video.playbackRate = 1;
            video.muted = ctx.effectiveMuted;
            video.volume = computeEffectiveVolume(ctx.draft, currentTimeRef.current);
            audioOutputRef.current = video;
            if (engineStateRef.current === 'buffering' && !video.paused && ctx.isPlaying && !ctx.isScrubbing && !ctx.isOutro) {
                engineStateRef.current = 'playing';
            }
        }
        avDiagRef.current.companionAudioActive = false;
        avDiagRef.current.companionAudioFallback = permanent;
    };

    const fallbackOnAudioPlayError = (err: unknown) => {
        avDiagRef.current.lastError = formatMediaError(err);
        fallbackToNativeVideoAudio(!(err instanceof DOMException && err.name === 'NotAllowedError'));
    };

    const handleCompanionAudioError = () => {
        avDiagRef.current.lastError = 'CompanionAudioMediaError';
        fallbackToNativeVideoAudio(true);
    };

    /** Gracefully handles shorter audio tracks reaching EOF slightly before `<video>` (`A15`). */
    const handleCompanionAudioEnded = resetDriftTrackers;

    /** Synchronously primes `<audio>` (strictly muted) inside Play/Scrub-release gestures. */
    const unlockCompanionAudio = () => {
        if (!isDecoupledActive()) return;
        const audio = companionAudioRef.current;
        if (!audio || unlockedAudioElsRef.current.has(audio) || unlockPromiseRef.current) return;
        audio.muted = true;
        const p = audio.play().then(() => {
            unlockedAudioElsRef.current.add(audio);
            if (unlockPromiseRef.current === p) audio.pause();
        }).catch(() => { /* real launch falls back to native audio if blocked */ }).finally(() => {
            if (unlockPromiseRef.current === p) unlockPromiseRef.current = null;
        });
        unlockPromiseRef.current = p;
    };

    const getCtxDuration = (el: HTMLMediaElement | null, fallback?: HTMLMediaElement | null): number =>
        getSafeDuration(el, fallback, ctxRef.current.draft);

    const syncCompanionAudioToTime = (targetMediaTime: number, shouldPause: boolean, toleranceSec = 0.045) => {
        const audio = companionAudioRef.current;
        if (!audio || !isDecoupledActive()) return;
        if (shouldPause) {
            resetDriftTrackers();
            if (unlockPromiseRef.current) { audio.muted = true; return; }
            if (!audio.paused) audio.pause();
        }
        audio.playbackRate = 1;
        if (audio.readyState >= 1) {
            const clamped = clampMediaTarget(targetMediaTime, getCtxDuration(audio, getActiveVideo()));
            if (Math.abs(audio.currentTime - clamped) > toleranceSec) safeSetMediaTime(audio, clamped);
        }
    };

    const handleCompanionAudioLoadedMetadata = () => {
        const audio = companionAudioRef.current;
        if (!audio || !isDecoupledActive() || engineStateRef.current === 'playing' || engineStateRef.current === 'priming') return;
        syncCompanionAudioToTime(wrapMediaTime(ctxRef.current.draft, currentTimeRef.current, getCtxDuration(getActiveVideo(), audio)), true);
    };

    /** Signal-scoped buffering & drift monitor: auto-cleans on `signal.abort` (`A2`, `A4`). */
    const attachMonitor = (video: HTMLVideoElement, audio: HTMLAudioElement, signal: AbortSignal) => {
        if (signal.aborted) return;
        const timer = setInterval(() => {
            const ctx = ctxRef.current;
            if (signal.aborted || !ctx.isPlaying || ctx.isScrubbing || ctx.isOutro || !isDecoupledActive()) {
                clearInterval(timer);
                return;
            }
            if (video.readyState < 3 && !video.seeking && engineStateRef.current === 'playing') {
                engineStateRef.current = 'buffering';
                avDiagRef.current.videoBufferingPauses += 1;
                if (!audio.paused) audio.pause();
                return;
            }
            if (engineStateRef.current === 'buffering' && video.readyState >= 3 && !video.seeking && !video.paused) {
                const audioDur = getCtxDuration(audio, video);
                if (audio.ended && video.currentTime >= audioDur - 0.08) {
                    engineStateRef.current = 'playing';
                    return;
                }
                const target = clampMediaTarget(video.currentTime, audioDur);
                if (audio.readyState >= 1 && Math.abs(audio.currentTime - target) > 0.045) safeSetMediaTime(audio, target);
                audioMasterStartedAtRef.current = performance.now();
                engineStateRef.current = 'playing';
                audio.play().catch((err: unknown) => { if (!signal.aborted && !isAbortError(err)) fallbackOnAudioPlayError(err); });
                return;
            }
            if (
                engineStateRef.current === 'playing' && !video.paused && !video.seeking && !audio.paused && !audio.seeking &&
                video.readyState >= 3 && audio.readyState >= 1 && audioMasterStartedAtRef.current > 0 &&
                performance.now() - audioMasterStartedAtRef.current >= AUDIO_MASTER_GRACE_MS
            ) {
                const drift = video.currentTime - audio.currentTime;
                avDiagRef.current.lastAudioDriftMs = Math.round(drift * 1000);
                if (Math.abs(drift) > 0.5) {
                    monitorHighDriftCountRef.current += 1;
                    if (monitorHighDriftCountRef.current >= 2 && performance.now() - lastAudioSnapAtRef.current >= VIDEO_FOLLOW_SNAP_COOLDOWN_MS) {
                        monitorHighDriftCountRef.current = 0;
                        lastAudioSnapAtRef.current = performance.now();
                        avDiagRef.current.audioSnaps += 1;
                        snapAudioToTime(audio, video, video.currentTime);
                    }
                } else {
                    monitorHighDriftCountRef.current = 0;
                }
            }
        }, 250);
        signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    };

    /** Linear, `AbortSignal`-scoped Video-First Painted-Frame Launch (`A1`, `A2`, `A3`, `A11`). */
    const launchDecoupledAudioMaster = async (video: HTMLVideoElement, signal: AbortSignal, exactTargetMediaTime?: number): Promise<boolean> => {
        const audio = companionAudioRef.current;
        if (!isDecoupledActive() || !audio) return false;

        const stopIfInactive = (): boolean => {
            const liveCtx = ctxRef.current;
            if (!liveCtx.isPlaying || liveCtx.isScrubbing || (liveCtx.isOutro && !liveCtx.outroAudioCarry)) {
                if (!video.paused) video.pause();
                if (!audio.paused) audio.pause();
                if (!signal.aborted) engineStateRef.current = 'idle';
                return true;
            }
            return signal.aborted;
        };

        const waitStep = async (promise: Promise<unknown>): Promise<boolean> => {
            await promise;
            return !stopIfInactive();
        };

        engineStateRef.current = 'priming';
        video.muted = true;
        video.playbackRate = 1;
        audio.playbackRate = 1;
        audio.volume = computeEffectiveVolume(ctxRef.current.draft, currentTimeRef.current);

        if (unlockPromiseRef.current && !(await waitStep(unlockPromiseRef.current))) return true;
        if (!isDecoupledActive()) return false;
        if (audio.readyState < 1 && !(await waitStep(waitForMediaEvent(audio, ["loadedmetadata", "canplay", "error"], { signal, timeoutMs: 2500, predicate: () => audio.readyState >= 1 || !isDecoupledActive() })))) return true;
        if (!isDecoupledActive()) return false;
        if (!audio.paused) audio.pause();
        if (audio.readyState >= 1) {
            const initialTarget = clampMediaTarget(exactTargetMediaTime ?? video.currentTime, getSafeDuration(audio, video, ctxRef.current.draft));
            if (!(await waitStep(seekMediaElement(audio, initialTarget, { signal, toleranceSec: exactTargetMediaTime !== undefined ? 0.002 : 0.045, timeoutMs: 2000 })))) return true;
        }
        if (!isDecoupledActive()) return false;
        if (audio.readyState < 3 && !(await waitStep(waitForMediaEvent(audio, ["canplay", "canplaythrough", "error"], { signal, timeoutMs: 2000, predicate: () => (!audio.seeking && audio.readyState >= 3) || !isDecoupledActive() })))) return true;
        if (!isDecoupledActive()) return false;

        // Audio-First Synchronized Launch: wake the OS/browser audio output sink BEFORE rolling muted <video>
        // so audio cold-start latency never lets <video> race 150-400ms ahead on blob: scrub/hook seeks.
        if (!video.paused) video.pause();
        if (video.readyState < 3 && !(await waitStep(waitForMediaEvent(video, ["canplay", "canplaythrough"], { signal, timeoutMs: 2500, predicate: () => !video.seeking && video.readyState >= 3 })))) return true;

        if (stopIfInactive()) return true;
        audio.muted = ctxRef.current.effectiveMuted;
        lastVideoRateAdjustAtRef.current = 0;
        resetDriftTrackers();
        audioOutputRef.current = audio;
        avDiagRef.current.companionAudioActive = true;
        avDiagRef.current.audioReadyStateAtPlay = audio.readyState;
        avDiagRef.current.lastError = null;

        try {
            await audio.play();
        } catch (err: unknown) {
            if (signal.aborted || isAbortError(err)) { stopIfInactive(); return true; }
            fallbackOnAudioPlayError(err);
            return false; // Let caller launch native muxed <video> audio cleanly
        }
        if (stopIfInactive()) return true;

        unlockedAudioElsRef.current.add(audio);
        if (audio.readyState < 3 && !(await waitStep(waitForMediaEvent(audio, ["playing", "canplay"], { signal, timeoutMs: 600, predicate: () => !audio.paused && audio.readyState >= 3 })))) return true;
        // Align paused <video> if audio ticked past cold-start before launching muted <video>
        const liveAudioPos = clampMediaTarget(audio.currentTime, getSafeDuration(video, audio, ctxRef.current.draft));
        if (video.readyState >= 1 && Math.abs(video.currentTime - liveAudioPos) > 0.045) {
            if (!(await waitStep(seekMediaElement(video, liveAudioPos, { signal, toleranceSec: 0.04, timeoutMs: 1200 })))) return true;
        }

        try {
            await video.play();
        } catch (err: unknown) {
            if (!audio.paused) audio.pause();
            if (!signal.aborted) {
                if (!isAbortError(err)) {
                    fallbackOnAudioPlayError(err);
                    return false;
                }
                engineStateRef.current = 'idle';
            }
            return true;
        }
        if (stopIfInactive()) return true;

        // Confirm first painted frame and trim any initial video decode lag cleanly
        const paintedTime = await waitForNextVideoFrame(video, { signal, timeoutMs: 1200 });
        if (stopIfInactive()) return true;
        if (paintedTime !== null && !audio.paused && !audio.seeking && Math.abs(paintedTime - audio.currentTime) > 0.25) {
            snapAudioToTime(audio, video, paintedTime, false, ctxRef.current.draft);
        }

        audioMasterStartedAtRef.current = performance.now();
        engineStateRef.current = 'playing';
        attachMonitor(video, audio, signal);
        return true;
    };

    /** Video-Follower Lock tick inside `rVFC`: pulls muted video rate under 500ms drift, fast-relocks `.m4a` above 500ms. */
    const applyVideoFollowerTick = (video: HTMLVideoElement, frameMediaTime: number): number => {
        const safeFrameTime = Number.isFinite(frameMediaTime) ? frameMediaTime : video.currentTime;
        const audio = companionAudioRef.current;
        const decoupled = isDecoupledActive();
        const audioRolling = Boolean(decoupled && engineStateRef.current === 'playing' && audio && audio.readyState >= 1 && !audio.paused && !audio.seeking);
        if (decoupled && audio && video.readyState >= 2 && engineStateRef.current === 'playing') {
            video.muted = true;
            const frameTime = clampMediaTarget(safeFrameTime, getSafeDuration(video, audio, ctxRef.current.draft));
            const nowMs = performance.now();
            if (audioRolling && audioMasterStartedAtRef.current > 0 && nowMs - audioMasterStartedAtRef.current >= AUDIO_MASTER_GRACE_MS) {
                const adj = computeVideoToAudioClockAdjustment(frameTime, audio.currentTime);
                avDiagRef.current.lastAudioDriftMs = Math.round(adj.driftSec * 1000);
                if (adj.mode === 'snap-audio') {
                    consecutiveSnapFramesRef.current += 1;
                    if (consecutiveSnapFramesRef.current >= 3 && nowMs - lastAudioSnapAtRef.current >= VIDEO_FOLLOW_SNAP_COOLDOWN_MS && adj.targetAudioTime !== undefined) {
                        consecutiveSnapFramesRef.current = 0;
                        lastAudioSnapAtRef.current = nowMs;
                        avDiagRef.current.audioSnaps += 1;
                        snapAudioToTime(audio, video, adj.targetAudioTime, true, ctxRef.current.draft);
                    }
                } else {
                    consecutiveSnapFramesRef.current = 0;
                    if (nowMs - lastVideoRateAdjustAtRef.current >= VIDEO_FOLLOW_RATE_INTERVAL_MS && Math.abs(video.playbackRate - adj.videoPlaybackRate) > 0.004) {
                        lastVideoRateAdjustAtRef.current = nowMs;
                        video.playbackRate = adj.videoPlaybackRate;
                    }
                }
            }
        }
        return audioRolling && audio ? audio.currentTime : safeFrameTime;
    };

    const getRollingCompanionAudioTime = (): number | null => {
        const audio = companionAudioRef.current;
        return isDecoupledActive() && engineStateRef.current === 'playing' && audio && audio.readyState >= 1 && !audio.paused && !audio.seeking
            ? audio.currentTime : null;
    };

    return {
        companionAudioRef, isCompanionFallback, isDecoupledActive, isAudioUnlocking,
        pauseCompanionAudio, resetForNewSource, syncDetachedAudioRef, releaseCompanionAudio,
        handleCompanionAudioError, handleCompanionAudioEnded, unlockCompanionAudio,
        syncCompanionAudioToTime, handleCompanionAudioLoadedMetadata,
        launchDecoupledAudioMaster, applyVideoFollowerTick, getRollingCompanionAudioTime,
    };
};
