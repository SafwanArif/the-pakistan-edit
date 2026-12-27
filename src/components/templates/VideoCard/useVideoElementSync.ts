"use client";

import { useRef, useEffect, useEffectEvent, useLayoutEffect, type SyntheticEvent } from "react";
import type { LivePlaybackClock } from "@/app/admin/utils/livePlaybackClock";
import {
    type DetectedCropRect, evaluateOutroAudioGain, findSceneSpanAtTime, getPausedFrameBias, getSceneMediaSpans, getStandbyReadyTolerance,
    resolveOutroCarryPlayableDur, resolveRationalFps, type VideoDraft, wrapMediaTime, wrapMediaToLoopAnchor, mediaTimeToTimelineTime, type PlaybackSyncProfile,
} from "@/types/news";
import { isAbortError } from "@/app/admin/utils/exportStatus";
import { computeEffectiveVolume, type AmbientCropRect, type AmbientVisibilityState } from "./videoCardGeometry";
import { clampMediaTarget, getNextCutMediaTarget, isStandbyReadyAt, preParkStandbyDeck } from "./dualDeckHelpers";
import { useAmbientCanvasPainter } from "./useAmbientCanvasPainter";
import { useCompanionAudioLock, type VideoSyncRuntimeCtx } from "./useCompanionAudioLock";
import { clearTimerRef, setDeckVisibility, useDualDeckLifecycle } from "./useDualDeckLifecycle";
import {
    MOBILE_SCRUB_THROTTLE_MS,
    createInitialAvSyncDiag,
    getCanPlayTimeoutMs,
    resolveBoundaryCut,
    resolvePlaybackSyncAction,
    resolveScrubSeekTarget,
    type AvSyncDiagSnapshot,
    type PlaybackEngineState,
} from "./avSyncHelpers";
import { formatMediaError, getFiniteDuration, safeSetMediaTime, seekMediaElement, waitForMediaEvent } from "./mediaAsyncHelpers";

interface UseVideoElementSyncOptions {
    draft: VideoDraft;
    videoSrc: string;
    hasVideoElement?: boolean;
    isMasterMedia?: boolean;
    isPlaying: boolean;
    isScrubbing: boolean;
    exactScrub?: boolean;
    isOutro?: boolean;
    outroAudioCarry?: boolean;
    playbackMode?: 'play-all' | 'loop-angle';
    playbackProfile?: PlaybackSyncProfile;
    keyframeTimes?: number[];
    currentTime: number;
    seekNonce?: number;
    useStandbyDeck?: boolean;
    effectiveMuted: boolean;
    ambientBlurActive?: boolean;
    activeCrop?: DetectedCropRect;
    ambientCrop?: AmbientCropRect;
    ambientVisibility?: AmbientVisibilityState;
    liveClock?: LivePlaybackClock;
    onTimeUpdate?: (current: number, duration: number) => void;
    onAspectDetected: (aspect: number) => void;
}

const DEFAULT_AMBIENT_CROP: AmbientCropRect = { xFrac: 0, wFrac: 1, yFrac: 0, hFrac: 1 };
const DEFAULT_AMBIENT_VISIBILITY: AmbientVisibilityState = { topVisible: false, botVisible: true };

const isMobileOrBlobCtx = (ctx: Pick<VideoSyncRuntimeCtx, 'useStandbyDeck' | 'videoSrc'>): boolean =>
    !ctx.useStandbyDeck || ctx.videoSrc.startsWith('blob:');

/**
 * Synchronises dual-deck `<video>` playback + pure-`.m4a` companion `<audio>` rail with studio timeline state
 * via a single `AbortController`-scoped 5-state engine (`idle | seeking | priming | playing | buffering`).
 */
export const useVideoElementSync = ({
    draft,
    videoSrc,
    hasVideoElement = Boolean(videoSrc),
    isMasterMedia = true,
    isPlaying,
    isScrubbing,
    exactScrub = false,
    isOutro = false,
    outroAudioCarry = false,
    playbackMode = 'play-all',
    playbackProfile = 'standard',
    keyframeTimes,
    currentTime,
    seekNonce = 0,
    useStandbyDeck = false,
    effectiveMuted,
    ambientBlurActive = false,
    activeCrop,
    ambientCrop = DEFAULT_AMBIENT_CROP,
    ambientVisibility = DEFAULT_AMBIENT_VISIBILITY,
    liveClock,
    onTimeUpdate,
    onAspectDetected,
}: UseVideoElementSyncOptions) => {
    const audioOutputRef = useRef<HTMLMediaElement | null>(null);
    const engineStateRef = useRef<PlaybackEngineState>('idle');
    const opAbortRef = useRef<AbortController | null>(null);
    const ambientRafRef = useRef<number | null>(null);
    const seekStartedAtRef = useRef<number | null>(null);
    const avDiagRef = useRef<AvSyncDiagSnapshot>(createInitialAvSyncDiag());
    const lastMobileScrubSeekAtRef = useRef(0);
    const prevPlaybackProfileRef = useRef<PlaybackSyncProfile>(playbackProfile);
    const preParkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const standbySyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingScrubTargetRef = useRef<number | null>(null);
    const pendingStandbyTargetRef = useRef<number | null>(null);
    const lastStandbyTargetRef = useRef<number | null>(null);
    const exactPlayStartRef = useRef(false);
    const lastSeekNonceRef = useRef(seekNonce);
    const wasPlayingRef = useRef(isPlaying);
    const wasScrubbingRef = useRef(isScrubbing);
    const prevVideoSrcRef = useRef(videoSrc);
    const awaitingSourceLoadRef = useRef(false);
    const isCameraGlidingRef = useRef(false);
    const isOutroTimelineRef = useRef(isOutro);
    const shouldPauseForOutro = isOutro && !outroAudioCarry;

    const ctxRef = useRef<VideoSyncRuntimeCtx>({
        draft, videoSrc, hasVideoElement, isMasterMedia, isPlaying, isScrubbing, exactScrub, isOutro: shouldPauseForOutro, outroAudioCarry, playbackMode,
        playbackProfile, effectiveMuted, useStandbyDeck, keyframeTimes,
    });
    const currentTimeRef = useRef(currentTime);
    const onTimeUpdateRef = useRef(onTimeUpdate);

    const {
        videoRef, standbyVideoRef, activeVideoRef, activeDeckRef, rVfcHandleRef, rVfcCallbackRef,
        getActiveVideo, getStandbyVideo, releaseDetachedDeck, cancelRvfc, scheduleRvfc,
        syncMountedDecks, resetDecksToPrimary, releaseAllVideoDecks,
    } = useDualDeckLifecycle(ctxRef);

    const {
        companionAudioRef, isCompanionFallback, isDecoupledActive, isAudioUnlocking,
        pauseCompanionAudio, resetForNewSource, syncDetachedAudioRef, releaseCompanionAudio,
        handleCompanionAudioError, handleCompanionAudioEnded, unlockCompanionAudio,
        syncCompanionAudioToTime, handleCompanionAudioLoadedMetadata,
        launchDecoupledAudioMaster, applyVideoFollowerTick, getRollingCompanionAudioTime,
    } = useCompanionAudioLock({
        videoSrc, ctxRef, currentTimeRef, audioOutputRef, avDiagRef, engineStateRef, getActiveVideo, releaseDetachedDeck,
    });

    const cancelDeferredAmbientPaint = () => {
        if (ambientRafRef.current !== null) {
            cancelAnimationFrame(ambientRafRef.current);
            ambientRafRef.current = null;
        }
    };

    const cancelActiveOp = () => {
        opAbortRef.current?.abort();
        opAbortRef.current = null;
        cancelDeferredAmbientPaint();
        engineStateRef.current = 'idle';
    };

    const beginOp = (): AbortSignal => {
        cancelActiveOp();
        const controller = new AbortController();
        opAbortRef.current = controller;
        return controller.signal;
    };

    const pauseAllDecks = (video: HTMLVideoElement | null, standby: HTMLVideoElement | null) => {
        if (video) {
            video.playbackRate = 1;
            if (!video.paused) video.pause();
        }
        if (standby && !standby.paused) standby.pause();
        pauseCompanionAudio();
    };

    const preParkNextCut = (deck?: HTMLVideoElement | null) => {
        const ctx = ctxRef.current;
        const standby = deck === undefined ? getStandbyVideo() : deck;
        const target = getNextCutMediaTarget(ctx.draft, currentTimeRef.current, ctx.playbackMode === 'loop-angle');
        if (standby?.seeking) {
            pendingStandbyTargetRef.current = target;
            return;
        }
        const baseTol = getStandbyReadyTolerance(resolveRationalFps(ctx.draft));
        const effectiveTol = lastStandbyTargetRef.current !== null && Math.abs(target - lastStandbyTargetRef.current) > 0.001
            ? Math.min(baseTol, 0.001)
            : baseTol;
        pendingStandbyTargetRef.current = null;
        if (standby && standby.readyState >= 1) lastStandbyTargetRef.current = target;
        preParkStandbyDeck(standby, target, effectiveTol, standby ? (getFiniteDuration(standby, ctx.draft) ?? undefined) : undefined);
    };

    /** Plays a `<video>` natively with consistent `AbortSignal` / `engineStateRef` / diagnostic error handling. */
    const playVideoDirect = async (video: HTMLVideoElement, signal: AbortSignal): Promise<boolean> => {
        video.muted = ctxRef.current.effectiveMuted;
        video.playbackRate = 1;
        try {
            await video.play();
        } catch (err: unknown) {
            if (!signal.aborted) {
                if (!isAbortError(err)) avDiagRef.current.lastError = formatMediaError(err);
                engineStateRef.current = 'idle';
            }
            return false;
        }
        if (signal.aborted) return false;
        engineStateRef.current = 'playing';
        return true;
    };

    useEffect(() => {
        const g = globalThis as { __TPE_AV_DIAG__?: AvSyncDiagSnapshot };
        const diag = avDiagRef.current;
        g.__TPE_AV_DIAG__ = diag;
        return () => { if (g.__TPE_AV_DIAG__ === diag) delete g.__TPE_AV_DIAG__; };
    }, []);

    const forcedPrimaryFallbackRef = useRef(false);
    const scrubThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Sync refs before paint so `useSmoothFramingLoop`'s `useLayoutEffect` reads fresh `audioOutputRef` & `engineStateRef`
    useLayoutEffect(() => {
        isOutroTimelineRef.current = isOutro;
        Object.assign(ctxRef.current, {
            draft, videoSrc, hasVideoElement, isMasterMedia, isPlaying, isScrubbing, exactScrub, isOutro: shouldPauseForOutro, outroAudioCarry, playbackMode,
            playbackProfile, effectiveMuted, useStandbyDeck, keyframeTimes, liveClock,
        });
        onTimeUpdateRef.current = onTimeUpdate;

        if (syncMountedDecks(useStandbyDeck)) forcedPrimaryFallbackRef.current = true;
        syncDetachedAudioRef();

        const decoupled = isDecoupledActive() && Boolean(companionAudioRef.current);
        audioOutputRef.current = decoupled ? companionAudioRef.current : (activeVideoRef.current ?? videoRef.current);
        avDiagRef.current.profile = playbackProfile;
        avDiagRef.current.companionAudioActive = decoupled;
    });

    const { ambientCropRef, ambientVisibilityRef, ambientCanvases, paintAmbientCanvas } = useAmbientCanvasPainter({
        videoSrc, ambientBlurActive, activeCrop, ambientCrop, ambientVisibility,
        ctxRef, isHeavyVideo: playbackProfile !== 'standard', getActiveVideo,
    });

    const scheduleDeferredAmbientPaint = (video: HTMLVideoElement, force = false) => {
        cancelDeferredAmbientPaint();
        ambientRafRef.current = requestAnimationFrame(() => {
            ambientRafRef.current = null;
            if (!video.isConnected || video.seeking) return;
            paintAmbientCanvas(video, force);
        });
    };

    const clearPendingTimers = () => {
        cancelActiveOp();
        clearTimerRef(preParkTimerRef);
        clearTimerRef(standbySyncTimerRef);
        clearTimerRef(scrubThrottleTimerRef);
        pendingScrubTargetRef.current = null;
        pendingStandbyTargetRef.current = null;
    };

    const onUnmountCleanup = useEffectEvent(() => {
        clearPendingTimers();
        releaseAllVideoDecks();
        releaseCompanionAudio();
    });

    // Release hardware decoders & companion audio cleanly on real unmount
    useEffect(() => () => onUnmountCleanup(), []);

    const onResetForSource = useEffectEvent(() => {
        const srcChanged = prevVideoSrcRef.current !== videoSrc;
        prevVideoSrcRef.current = videoSrc;
        clearPendingTimers();
        exactPlayStartRef.current = false;
        lastStandbyTargetRef.current = null;
        pauseAllDecks(videoRef.current, standbyVideoRef.current);
        seekStartedAtRef.current = null;
        wasPlayingRef.current = false;
        resetForNewSource();
        resetDecksToPrimary();
        if (srcChanged && Boolean(videoSrc) && ctxRef.current.hasVideoElement) {
            awaitingSourceLoadRef.current = true;
            try { videoRef.current?.load(); } catch { /* ignore detached load error */ }
            if (standbyVideoRef.current) {
                try { standbyVideoRef.current.load(); } catch { /* ignore detached standby load error */ }
            }
        } else {
            awaitingSourceLoadRef.current = false;
        }
    });

    // Reset active deck & abort in-flight ops whenever `videoSrc` changes (`A6`, `A12`, `P198`)
    useEffect(() => {
        onResetForSource();
    }, [videoSrc]);

    // Pure timing signature (excludes non-timing `shareHookText`, fixing `A8`)
    const scenesTimingKey = (draft.scenes || [])
        .map((s) => `${s.id}:${s.duration}:${s.clipStartOffset ?? ''}:${s.hookSourceSceneId ?? ''}:${s.mediaUrl ?? ''}:${s.mediaType ?? ''}:${s.hidden ? 1 : 0}`)
        .join('|');
    const prevScenesTimingKeyRef = useRef(scenesTimingKey);

    const onPreParkNextCut = useEffectEvent(() => {
        preParkNextCut();
    });

    // Keep desktop standby deck freshly pre-parked whenever Hook/Re-Hook/Story offsets or durations change
    useEffect(() => {
        clearTimerRef(standbySyncTimerRef);
        if (!useStandbyDeck || isScrubbing || isOutro) return;
        standbySyncTimerRef.current = setTimeout(() => {
            standbySyncTimerRef.current = null;
            onPreParkNextCut();
        }, 180);
        return () => clearTimerRef(standbySyncTimerRef);
    }, [useStandbyDeck, isScrubbing, isOutro, scenesTimingKey, playbackMode]);

    const onSyncAudioLevels = useEffectEvent(() => {
        const video = getActiveVideo();
        const audio = companionAudioRef.current;
        const decoupled = isDecoupledActive() && Boolean(audio);
        const ctx = ctxRef.current;
        const baseVol = computeEffectiveVolume(ctx.draft, currentTimeRef.current);
        const liveDur = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
        const outroT = ctx.liveClock ? ctx.liveClock.getTime() : currentTimeRef.current;
        const targetVol = isOutroTimelineRef.current && ctx.outroAudioCarry
            ? Math.max(0, Math.min(1, (ctx.draft.volume ?? 1) * evaluateOutroAudioGain(ctx.draft, outroT, liveDur)))
            : baseVol;
        if (video) {
            video.muted = decoupled ? true : effectiveMuted;
            video.volume = targetVol;
        }
        if (audio) {
            audio.muted = isAudioUnlocking() ? true : effectiveMuted;
            audio.volume = targetVol;
        }
        const standby = getStandbyVideo();
        if (standby) standby.muted = true;
    });

    const scenesMuteKey = (draft.scenes || []).map((s) => (s.muteAudio ? '1' : '0')).join('');

    useEffect(() => {
        onSyncAudioLevels();
    }, [effectiveMuted, draft.volume, draft.outroAudioCarry, draft.outroAudioFade, draft.outroAudioDuration, scenesMuteKey, isPlaying, playbackProfile, isCompanionFallback, hasVideoElement, videoSrc, useStandbyDeck]);

    const scheduleTrailingScrubFlush = (waitMs: number) => {
        clearTimerRef(scrubThrottleTimerRef);
        scrubThrottleTimerRef.current = setTimeout(() => {
            scrubThrottleTimerRef.current = null;
            const video = getActiveVideo();
            const pending = pendingScrubTargetRef.current;
            const ctx = ctxRef.current;
            if (!video || pending === null || !ctx.isScrubbing || ctx.isPlaying || video.readyState < 1 || video.seeking) return;
            pendingScrubTargetRef.current = null;
            const scrubTol = ctx.exactScrub ? 0.005 : 0.045;
            if (Math.abs(video.currentTime - pending) > scrubTol) {
                lastMobileScrubSeekAtRef.current = performance.now();
                safeSetMediaTime(video, pending);
            }
        }, Math.max(16, Math.ceil(waitMs)));
    };

    const refreshAmbientGlow = (e?: SyntheticEvent<HTMLVideoElement>) => {
        const video = getActiveVideo();
        const standby = getStandbyVideo();
        if (e && standby && e.currentTarget === standby && standby !== video) {
            const pendingStandby = pendingStandbyTargetRef.current;
            if (pendingStandby !== null && !standby.seeking) {
                pendingStandbyTargetRef.current = null;
                const baseTol = getStandbyReadyTolerance(resolveRationalFps(ctxRef.current.draft));
                const effectiveTol = lastStandbyTargetRef.current !== null && Math.abs(pendingStandby - lastStandbyTargetRef.current) > 0.001
                    ? Math.min(baseTol, 0.001)
                    : baseTol;
                if (standby.readyState >= 1) lastStandbyTargetRef.current = pendingStandby;
                preParkStandbyDeck(standby, pendingStandby, effectiveTol, getFiniteDuration(standby, ctxRef.current.draft) ?? undefined);
            }
            return;
        }
        if (!video || (e && e.currentTarget !== video)) return;
        const ctx = ctxRef.current;
        const isMobileOrBlob = isMobileOrBlobCtx(ctx);
        if (!(ctx.isScrubbing && isMobileOrBlob) && !(ctx.isPlaying && !ctx.isScrubbing)) {
            scheduleDeferredAmbientPaint(video, true);
        }
        const pending = pendingScrubTargetRef.current;
        if (pending !== null && video.readyState >= 1 && !ctx.isPlaying && !video.seeking && engineStateRef.current === 'idle') {
            if (ctx.isScrubbing) {
                const nowMs = performance.now();
                const shouldThrottle = isMobileOrBlob || (Boolean(ctx.exactScrub) && ctx.playbackProfile !== 'standard');
                const remaining = MOBILE_SCRUB_THROTTLE_MS - (nowMs - lastMobileScrubSeekAtRef.current);
                if (shouldThrottle && remaining > 0) {
                    scheduleTrailingScrubFlush(remaining);
                    return;
                }
                clearTimerRef(scrubThrottleTimerRef);
                pendingScrubTargetRef.current = null;
                const scrubTol = ctx.exactScrub ? 0.005 : 0.045;
                if (Math.abs(video.currentTime - pending) > scrubTol) {
                    lastMobileScrubSeekAtRef.current = nowMs;
                    safeSetMediaTime(video, pending);
                }
            } else {
                clearTimerRef(scrubThrottleTimerRef);
                pendingScrubTargetRef.current = null;
                if (Math.abs(video.currentTime - pending) > 0.001) safeSetMediaTime(video, pending);
                if (isDecoupledActive()) syncCompanionAudioToTime(pending, true);
            }
        }
    };

    const launchAndSyncMedia = async (video: HTMLVideoElement, signal: AbortSignal, timelineTime?: number, exactAudioTarget?: number) => {
        const launchedDecoupled = await launchDecoupledAudioMaster(video, signal, exactAudioTarget);
        if (signal.aborted) return;
        if (!launchedDecoupled && !(await playVideoDirect(video, signal))) return;
        scheduleDeferredAmbientPaint(video, false);
        scheduleRvfc(video);
        if (!isOutroTimelineRef.current) {
            const reportDur = ctxRef.current.isMasterMedia ? (getFiniteDuration(video, ctxRef.current.draft) ?? 0) : 0;
            onTimeUpdateRef.current?.(timelineTime ?? currentTimeRef.current, reportDur);
        }
    };

    /** Biases exact paused seeks inside frame k so MKV 1ms PTS jitter never paints frame k-1. */
    const computePausedFrameTarget = (clampedTarget: number, vDur: number, tol: number, draft: VideoDraft): number => {
        if (tol > 0.005) return clampedTarget;
        const bias = getPausedFrameBias(resolveRationalFps(draft));
        return Math.min(Math.max(0, vDur - 0.005), clampedTarget + bias);
    };

    /** Single linear `AbortSignal`-scoped seek & playback orchestrator (`A7`). */
    const seekAndSync = (video: HTMLVideoElement, targetMediaTime: number, shouldPlay: boolean, toleranceSec?: number) => {
        const vDur = getFiniteDuration(video, ctxRef.current.draft);
        if (video.readyState < 1 || vDur === null) return;

        const clampedTarget = clampMediaTarget(targetMediaTime, vDur);
        const tol = toleranceSec ?? (shouldPlay ? 0.08 : 0.045);
        const pausedTarget = !shouldPlay
            ? computePausedFrameTarget(clampedTarget, vDur, tol, ctxRef.current.draft)
            : clampedTarget;
        const needsSeek = Math.abs(video.currentTime - (shouldPlay ? clampedTarget : pausedTarget)) > tol;
        const decoupled = isDecoupledActive();

        video.playbackRate = 1;
        if (decoupled) {
            video.muted = true;
            syncCompanionAudioToTime(clampedTarget, true, Math.min(0.045, tol));
        }

        if (!shouldPlay) {
            cancelActiveOp();
            if (!video.paused) video.pause();
            if (video.seeking) pendingScrubTargetRef.current = pausedTarget;
            else {
                pendingScrubTargetRef.current = null;
                if (needsSeek) safeSetMediaTime(video, pausedTarget);
            }
            return;
        }

        const signal = beginOp();
        pendingScrubTargetRef.current = null;
        const isMobileOrBlob = isMobileOrBlobCtx(ctxRef.current);

        void (async () => {
            if (needsSeek || video.seeking) {
                engineStateRef.current = 'seeking';
                if (!video.paused) video.pause();
                seekStartedAtRef.current = performance.now();
                avDiagRef.current.lastSeekTargetSec = clampedTarget;
                await seekMediaElement(video, clampedTarget, { signal, toleranceSec: Math.min(0.045, tol), timeoutMs: 4000 });
                if (signal.aborted) return;
            } else if (decoupled && !video.paused) {
                video.pause();
            }

            engineStateRef.current = 'priming';
            if (video.readyState < 3 || video.seeking) {
                await waitForMediaEvent(video, ["canplay", "canplaythrough"], {
                    signal,
                    timeoutMs: getCanPlayTimeoutMs(isMobileOrBlob),
                    predicate: () => !video.seeking && video.readyState >= 3,
                });
                if (signal.aborted) return;
            }

            const ctx = ctxRef.current;
            if (!ctx.isPlaying || ctx.isScrubbing || ctx.isOutro) {
                engineStateRef.current = 'idle';
                return;
            }

            if (seekStartedAtRef.current !== null) {
                avDiagRef.current.lastSeekDurationMs = Math.round(performance.now() - seekStartedAtRef.current);
                avDiagRef.current.readyStateAtPlay = video.readyState;
                seekStartedAtRef.current = null;
            }

            await launchAndSyncMedia(video, signal, undefined, tol <= 0.005 ? clampedTarget : undefined);
        })();
    };

    const onHandoffPlaybackProfile = useEffectEvent((nextProfile: PlaybackSyncProfile) => {
        const prev = prevPlaybackProfileRef.current;
        prevPlaybackProfileRef.current = nextProfile;
        if (prev === nextProfile) return;
        const video = getActiveVideo();
        if (!video) return;
        const ctx = ctxRef.current;
        if (isDecoupledActive()) {
            video.muted = true;
            if (video.readyState >= 1) {
                if (ctx.isPlaying && !ctx.isScrubbing && !ctx.isOutro) seekAndSync(video, video.currentTime, true);
                else syncCompanionAudioToTime(video.currentTime, true);
            }
        } else if (prev === 'decoupled-audio-lock') {
            cancelActiveOp();
            pauseCompanionAudio();
            video.playbackRate = 1;
            video.muted = ctx.effectiveMuted;
            audioOutputRef.current = video;
            if (ctx.isPlaying && !ctx.isScrubbing && !ctx.isOutro && !video.paused) engineStateRef.current = 'playing';
        }
    });

    // Seamlessly hand off audio when `playbackProfile` switches mid-session
    useEffect(() => {
        onHandoffPlaybackProfile(playbackProfile);
    }, [playbackProfile]);

    /** Swaps instantaneously to the pre-parked desktop standby deck (0ms seek latency) or falls back to `seekAndSync`. */
    const transitionToMediaTime = (outgoing: HTMLVideoElement, targetMediaTime: number, nextTimelineTime: number) => {
        currentTimeRef.current = nextTimelineTime;
        const standby = getStandbyVideo();
        if (standby && standby !== outgoing && isStandbyReadyAt(standby, targetMediaTime, getStandbyReadyTolerance(resolveRationalFps(ctxRef.current.draft)), getFiniteDuration(standby, ctxRef.current.draft) ?? undefined)) {
            cancelActiveOp();
            standby.style.transform = outgoing.style.transform;
            setDeckVisibility(standby, true);
            setDeckVisibility(outgoing, false);
            outgoing.muted = true;
            if (!outgoing.paused) outgoing.pause();

            activeDeckRef.current = activeDeckRef.current === 0 ? 1 : 0;
            activeVideoRef.current = standby;
            lastStandbyTargetRef.current = null;

            const ctx = ctxRef.current;
            const decoupled = isDecoupledActive() && Boolean(companionAudioRef.current);
            standby.muted = decoupled ? true : ctx.effectiveMuted;
            standby.playbackRate = 1;
            standby.volume = computeEffectiveVolume(ctx.draft, nextTimelineTime);
            audioOutputRef.current = decoupled ? companionAudioRef.current : standby;

            if (ctx.isPlaying && !ctx.isScrubbing) {
                if (decoupled) {
                    void launchAndSyncMedia(standby, beginOp(), nextTimelineTime);
                } else {
                    engineStateRef.current = 'playing';
                    standby.play().catch((err: unknown) => {
                        if (!isAbortError(err) && activeVideoRef.current === standby) {
                            avDiagRef.current.lastError = formatMediaError(err);
                            engineStateRef.current = 'idle';
                        }
                    });
                    scheduleDeferredAmbientPaint(standby, false);
                    const reportDur = ctxRef.current.isMasterMedia ? (getFiniteDuration(standby, ctxRef.current.draft) ?? 0) : 0;
                    onTimeUpdateRef.current?.(nextTimelineTime, reportDur);
                }
            }

            scheduleRvfc(standby);

            clearTimerRef(preParkTimerRef);
            const schedulePrePark = () => {
                preParkTimerRef.current = null;
                if (activeVideoRef.current !== standby || !ctxRef.current.isPlaying) return;
                if (isCameraGlidingRef.current) {
                    preParkTimerRef.current = setTimeout(schedulePrePark, 500);
                    return;
                }
                preParkNextCut(outgoing);
            };
            preParkTimerRef.current = setTimeout(schedulePrePark, 220);
            return true;
        }
        seekAndSync(outgoing, targetMediaTime, ctxRef.current.isPlaying);
        return false;
    };

    const runPlaybackSync = useEffectEvent((t: number, nonce: number, playing: boolean, scrubbing: boolean, outro: boolean) => {
        const video = getActiveVideo();
        const standby = getStandbyVideo();
        const isExplicitSeek = nonce !== lastSeekNonceRef.current;
        const timingChanged = prevScenesTimingKeyRef.current !== scenesTimingKey;
        prevScenesTimingKeyRef.current = scenesTimingKey;
        lastSeekNonceRef.current = nonce;

        if (!ctxRef.current.hasVideoElement || !video) {
            if (isExplicitSeek || scrubbing || !playing) currentTimeRef.current = t;
            cancelActiveOp();
            wasPlayingRef.current = false;
            wasScrubbingRef.current = scrubbing;
            return;
        }
        if (awaitingSourceLoadRef.current) {
            currentTimeRef.current = t;
            wasPlayingRef.current = false;
            wasScrubbingRef.current = scrubbing;
            return;
        }

        const wasPlaying = wasPlayingRef.current;
        const wasScrubbing = wasScrubbingRef.current;
        wasPlayingRef.current = playing;
        wasScrubbingRef.current = scrubbing;

        const action = resolvePlaybackSyncAction({ isOutro: outro, isScrubbing: scrubbing, isPlaying: playing, wasPlaying, wasScrubbing, isExplicitSeek });

        if (action === 'outro') {
            exactPlayStartRef.current = false;
            wasPlayingRef.current = false;
            cancelActiveOp();
            clearTimerRef(preParkTimerRef);
            pendingScrubTargetRef.current = null;
            pauseAllDecks(video, standby);
            const vDur = getFiniteDuration(video, ctxRef.current.draft);
            if (video.readyState >= 1 && vDur !== null) {
                const firstStart = findSceneSpanAtTime(getSceneMediaSpans(ctxRef.current.draft.scenes || []), 0)?.mediaStart ?? 0;
                const clampedHookOffset = clampMediaTarget(firstStart, vDur);
                if (Math.abs(video.currentTime - clampedHookOffset) > 0.08) safeSetMediaTime(video, clampedHookOffset);
                if (isDecoupledActive()) syncCompanionAudioToTime(clampedHookOffset, true);
            }
            return;
        }

        if (action === 'noop') return;
        if (action === 'scrub' || action === 'pause-seek' || action === 'start-play' || isExplicitSeek || wasScrubbing) currentTimeRef.current = t;

        const vDur = getFiniteDuration(video, ctxRef.current.draft);

        // During Outro audio carry, stop cleanly once the last clip reaches its natural EOF rather than looping back to 00:00
        if (isOutroTimelineRef.current && !outro) {
            const spans = getSceneMediaSpans(ctxRef.current.draft.scenes || []);
            const scenesEnd = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY)?.end ?? 0;
            const playableDur = resolveOutroCarryPlayableDur(ctxRef.current.draft, undefined, vDur ?? undefined);
            if (t >= scenesEnd + playableDur - 0.02) {
                cancelActiveOp();
                clearTimerRef(preParkTimerRef);
                clearTimerRef(scrubThrottleTimerRef);
                pendingScrubTargetRef.current = null;
                pauseAllDecks(video, standby);
                return;
            }
        }

        if (action === 'scrub') {
            exactPlayStartRef.current = false;
            cancelActiveOp();
            clearTimerRef(preParkTimerRef);
            pauseAllDecks(video, standby);
            if (video.readyState < 1 || vDur === null) return;
            const clampedTarget = clampMediaTarget(wrapMediaTime(ctxRef.current.draft, t, vDur), vDur);
            const useKfSnap = !ctxRef.current.exactScrub && ctxRef.current.playbackProfile !== 'standard';
            const scrubTarget = clampMediaTarget(resolveScrubSeekTarget(clampedTarget, ctxRef.current.keyframeTimes, useKfSnap), vDur);
            const nowMs = performance.now();
            const shouldThrottle = isMobileOrBlobCtx(ctxRef.current) || (Boolean(ctxRef.current.exactScrub) && ctxRef.current.playbackProfile !== 'standard');
            const remainingThrottle = shouldThrottle
                ? MOBILE_SCRUB_THROTTLE_MS - (nowMs - lastMobileScrubSeekAtRef.current)
                : 0;
            const scrubTol = ctxRef.current.exactScrub ? 0.005 : 0.045;
            if (video.seeking || remainingThrottle > 0) {
                pendingScrubTargetRef.current = scrubTarget;
                if (!video.seeking && remainingThrottle > 0) scheduleTrailingScrubFlush(remainingThrottle);
            } else if (Math.abs(video.currentTime - scrubTarget) > scrubTol) {
                clearTimerRef(scrubThrottleTimerRef);
                lastMobileScrubSeekAtRef.current = nowMs;
                pendingScrubTargetRef.current = null;
                safeSetMediaTime(video, scrubTarget);
            }
            return;
        }

        if (action === 'pause-seek') {
            clearTimerRef(preParkTimerRef);
            clearTimerRef(scrubThrottleTimerRef);
            cancelActiveOp();
            pauseAllDecks(video, standby);
            if (wasScrubbing) pendingScrubTargetRef.current = null;
            if ((isExplicitSeek && !wasScrubbing) || timingChanged) exactPlayStartRef.current = true;
            if (video.readyState < 1 || vDur === null) return;
            const targetMediaTime = wrapMediaTime(ctxRef.current.draft, currentTimeRef.current, vDur);
            const clampedTarget = clampMediaTarget(targetMediaTime, vDur);
            const pauseTol = wasPlaying && !isExplicitSeek && !wasScrubbing ? 0.25 : (isExplicitSeek && !wasScrubbing ? 0.001 : 0.005);
            const pausedSeekTarget = computePausedFrameTarget(clampedTarget, vDur, pauseTol, ctxRef.current.draft);
            if (Math.abs(video.currentTime - pausedSeekTarget) > pauseTol || video.seeking) seekAndSync(video, targetMediaTime, false, pauseTol);
            else if (isDecoupledActive()) syncCompanionAudioToTime(clampedTarget, true, exactPlayStartRef.current ? 0.002 : 0.045);
            return;
        }

        if (video.readyState < 1 || vDur === null) return;

        if (action === 'start-play') {
            clearTimerRef(scrubThrottleTimerRef);
            if (wasScrubbing) pendingScrubTargetRef.current = null;
            const useExactStart = exactPlayStartRef.current;
            exactPlayStartRef.current = false;
            seekAndSync(video, wrapMediaTime(ctxRef.current.draft, currentTimeRef.current, vDur), true, useExactStart ? 0.002 : undefined);
            preParkNextCut(standby);
            return;
        }

        const targetMediaTime = wrapMediaTime(ctxRef.current.draft, t, vDur);
        const clampedTarget = clampMediaTarget(targetMediaTime, vDur);
        if (Math.abs(video.currentTime - clampedTarget) > 0.045 || video.seeking || video.paused) {
            transitionToMediaTime(video, targetMediaTime, t);
        }
    });

    // Single unified playback & seek coordinator
    useEffect(() => {
        runPlaybackSync(currentTime, seekNonce, isPlaying, isScrubbing, shouldPauseForOutro);
    }, [currentTime, seekNonce, isPlaying, isScrubbing, shouldPauseForOutro, hasVideoElement, videoSrc, scenesTimingKey]);

    const onPrimaryFallback = useEffectEvent(() => {
        if (!forcedPrimaryFallbackRef.current) return;
        forcedPrimaryFallbackRef.current = false;
        const primary = videoRef.current;
        if (!primary || !hasVideoElement || ctxRef.current.isOutro) return;
        const vDur = getFiniteDuration(primary, ctxRef.current.draft);
        if (vDur !== null && primary.readyState >= 1) {
            seekAndSync(primary, wrapMediaTime(ctxRef.current.draft, currentTimeRef.current, vDur), ctxRef.current.isPlaying && !ctxRef.current.isScrubbing);
        }
        if (ctxRef.current.isPlaying && !ctxRef.current.isScrubbing) scheduleRvfc(primary);
    });

    // Recover immediately if `useStandbyDeck` flips `true -> false` while deck 1 was actively playing
    useEffect(() => {
        onPrimaryFallback();
    }, [useStandbyDeck, hasVideoElement]);

    const syncTimelineTick = (video: HTMLVideoElement, mediaTime: number) => {
        const ctx = ctxRef.current;
        if (awaitingSourceLoadRef.current || !Number.isFinite(mediaTime) || !onTimeUpdateRef.current || ctx.isOutro || isOutroTimelineRef.current || engineStateRef.current !== 'playing' || video.seeking || video.paused) return;
        const activeDraft = ctx.draft;
        const activeTime = currentTimeRef.current;
        const cut = resolveBoundaryCut(activeDraft, activeTime, mediaTime, ctx.playbackMode === 'loop-angle');
        const vDur = getFiniteDuration(video, activeDraft);

        if (cut?.kind === 'transition') {
            if (cut.sourceSwitch) {
                cancelActiveOp();
                pauseAllDecks(video, getStandbyVideo());
                currentTimeRef.current = cut.nextTimelineTime;
                onTimeUpdateRef.current(cut.nextTimelineTime, 0);
                return;
            }
            currentTimeRef.current = cut.nextTimelineTime;
            transitionToMediaTime(video, cut.targetMediaTime, cut.nextTimelineTime);
            return;
        }
        if (cut?.kind === 'realign') {
            seekAndSync(video, cut.targetMediaTime, ctx.isPlaying);
            return;
        }
        const nextTimelineTime = mediaTimeToTimelineTime(activeDraft, mediaTime, activeTime, vDur ?? undefined);
        currentTimeRef.current = nextTimelineTime;
        paintAmbientCanvas(video);
        onTimeUpdateRef.current(nextTimelineTime, ctx.isMasterMedia ? (vDur ?? 0) : 0);
    };

    const onRvfcFrame = useEffectEvent((mediaTime: number) => {
        rVfcHandleRef.current = null;
        const cur = getActiveVideo();
        if (!cur) return;
        if (engineStateRef.current === 'playing' && !ctxRef.current.isScrubbing && ctxRef.current.isPlaying && !cur.seeking && !cur.paused) {
            syncTimelineTick(cur, applyVideoFollowerTick(cur, mediaTime));
        }
        if (!rVfcHandleRef.current) scheduleRvfc(getActiveVideo());
    });

    const onAttachRvfc = useEffectEvent((cb: VideoFrameRequestCallback, activePlaying: boolean, activeScrubbing: boolean) => {
        const video = getActiveVideo();
        if (!video) {
            rVfcCallbackRef.current = null;
            return false;
        }
        rVfcCallbackRef.current = cb;
        if (activePlaying && !activeScrubbing) scheduleRvfc(video);
        return true;
    });

    const onDetachRvfc = useEffectEvent(() => {
        rVfcCallbackRef.current = null;
        cancelRvfc();
    });

    useEffect(() => {
        let isMounted = true;
        if (!onAttachRvfc((_now, metadata) => {
            if (isMounted) onRvfcFrame(metadata.mediaTime);
        }, isPlaying, isScrubbing)) return;
        return () => {
            isMounted = false;
            onDetachRvfc();
        };
    }, [isPlaying, isScrubbing, hasVideoElement, videoSrc]);

    const handleLoadedMetadata = (e?: SyntheticEvent<HTMLVideoElement>) => {
        const video = getActiveVideo();
        if (!video || (e && e.currentTarget !== video)) return;
        awaitingSourceLoadRef.current = false;
        if (video.videoWidth && video.videoHeight) onAspectDetected(video.videoWidth / video.videoHeight);
        const ctx = ctxRef.current;
        const vDur = getFiniteDuration(video, ctx.draft);
        if (vDur === null) return;
        const clampedTarget = clampMediaTarget(wrapMediaTime(ctx.draft, currentTimeRef.current, vDur), vDur);
        if (isDecoupledActive()) {
            video.muted = true;
            syncCompanionAudioToTime(clampedTarget, !ctx.isPlaying);
        }
        if (ctx.isPlaying && !ctx.isScrubbing && !ctx.isOutro) {
            wasPlayingRef.current = true;
            seekAndSync(video, clampedTarget, true);
            scheduleRvfc(video);
        } else {
            if (Math.abs(video.currentTime - clampedTarget) > 0.005) safeSetMediaTime(video, clampedTarget);
            if (!isOutroTimelineRef.current && ctx.isMasterMedia) onTimeUpdateRef.current?.(currentTimeRef.current, vDur);
        }
        preParkNextCut();
    };

    const handleStandbyLoadedMetadata = (e?: SyntheticEvent<HTMLVideoElement>) => {
        const el = e?.currentTarget ?? standbyVideoRef.current;
        if (!el) return;
        if (el === getActiveVideo()) { handleLoadedMetadata(e); return; }
        setDeckVisibility(el, false);
        preParkNextCut(el);
    };

    const handleTimeUpdate = (e?: SyntheticEvent<HTMLVideoElement>) => {
        const video = getActiveVideo();
        const ctx = ctxRef.current;
        if (!video || (e && e.currentTarget !== video) || ctx.isScrubbing || !ctx.isPlaying || typeof video.requestVideoFrameCallback === 'function') return;
        syncTimelineTick(video, getRollingCompanionAudioTime() ?? video.currentTime);
    };

    const handleEnded = (e?: SyntheticEvent<HTMLVideoElement>) => {
        const video = getActiveVideo();
        if (!video || (e && e.currentTarget !== video) || ctxRef.current.isOutro) return;
        if (isOutroTimelineRef.current) {
            // Never loop audio or rewind the Outro timer when the carrying clip naturally finishes mid-Outro
            cancelActiveOp();
            pauseAllDecks(video, getStandbyVideo());
            return;
        }
        const curSpan = findSceneSpanAtTime(getSceneMediaSpans(ctxRef.current.draft.scenes || []), currentTimeRef.current);
        const rawTarget = curSpan ? curSpan.loopAnchorStart : 0;
        const vDur = getFiniteDuration(video, ctxRef.current.draft);
        const target = vDur !== null ? wrapMediaToLoopAnchor(rawTarget, vDur, 0) : rawTarget;
        const safeTarget = vDur !== null && target >= vDur - 0.05 ? 0 : target;
        seekAndSync(video, safeTarget, ctxRef.current.isPlaying);
    };

    const handleOutroAwareCompanionAudioEnded = () => {
        handleCompanionAudioEnded();
        if (isOutroTimelineRef.current) {
            cancelActiveOp();
            pauseAllDecks(getActiveVideo(), getStandbyVideo());
        }
    };

    const paintAmbientOnGlide = () => {
        const v = getActiveVideo();
        if (v && !v.seeking) paintAmbientCanvas(v, false);
    };

    const handleMediaError = (e?: SyntheticEvent<HTMLVideoElement>) => {
        const video = getActiveVideo();
        if (!video || (e && e.currentTarget !== video)) return;
        awaitingSourceLoadRef.current = false;
        cancelActiveOp();
    };

    return {
        videoRef, standbyVideoRef, companionAudioRef, activeVideoRef, audioOutputRef,
        engineStateRef, currentTimeRef, ambientCropRef, ambientVisibilityRef, isCameraGlidingRef,
        ambientCanvases, isCompanionFallback, unlockCompanionAudio,
        handleCompanionAudioError, handleCompanionAudioEnded: handleOutroAwareCompanionAudioEnded, handleCompanionAudioLoadedMetadata,
        refreshAmbientGlow, paintAmbientOnGlide, handleLoadedMetadata, handleStandbyLoadedMetadata, handleTimeUpdate, handleEnded, handleMediaError,
    };
};
