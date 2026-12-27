"use client";

import { useLayoutEffect, useRef } from "react";
import {
    type MutableHeadingPresence,
    type VideoDraft,
    canCarryOutroAudio,
    clamp,
    evaluateHeadingPresenceInto,
    evaluateOutroAudioGain,
    evaluateSceneTransitionInto,
    findSceneSpanAtTime,
    getSceneMediaSpans,
    getTotalVideoDuration,
    getDefaultVideoFraming,
    getSceneBoundaries,
    getVideoHeadingOffsetY,
    getVideoHeadingPreset,
    getVideoHeadingScrim,
    is45LetterboxZoom,
    isSharedReHookScene,
    mediaTimeToTimelineTime,
    resolveEffectiveHeadingScene,
    resolveOutroCarryPlayableDur,
    resolveSceneHeadingTiming,
    type VideoFraming,
} from "@/types/news";
import { interpolateKeyframeInto } from "@/utils/videoTimeline";
import type { LivePlaybackClock } from "@/app/admin/utils/livePlaybackClock";
import type { PlaybackEngineState } from "./avSyncHelpers";
import {
    compute45FrameLayout,
    computeAmbientCropInto,
    computeFullBleedLayout,
    computeKenBurnsMul,
    computeProgressBarY,
    resolve45ScrimState,
    type AmbientCropRect,
    type AmbientVisibilityState,
    type Frame45Layout,
    type FullBleedLayout,
} from "./videoCardGeometry";

interface SmoothFramingLoopOptions {
    draft: VideoDraft;
    activeSceneId?: string;
    is45: boolean;
    is916: boolean;
    isImage: boolean;
    hasActiveCrop?: boolean;
    isPlaying: boolean;
    isScrubbing: boolean;
    isOutro: boolean;
    currentTime: number;
    sceneStart: number;
    sceneDuration: number;
    mediaNaturalAspect: number;
    dimensions: { width: number; height: number };
    liveTimelineTimeRef: React.RefObject<number>;
    ambientCropRef: React.RefObject<AmbientCropRect>;
    ambientVisibilityRef: React.RefObject<AmbientVisibilityState>;
    isCameraGlidingRef?: React.RefObject<boolean>;
    videoRef: React.RefObject<HTMLVideoElement | null>;
    audioOutputRef?: React.RefObject<HTMLMediaElement | null>;
    engineStateRef?: React.RefObject<PlaybackEngineState>;
    imageRef: React.RefObject<HTMLImageElement | null>;
    bgBlurImgRef: React.RefObject<HTMLImageElement | null>;
    clipWrapperRef: React.RefObject<HTMLDivElement | null>;
    progressWrapRef?: React.RefObject<HTMLDivElement | null>;
    progressBarRef: React.RefObject<HTMLDivElement | null>;
    fadeOverlayRef: React.RefObject<HTMLDivElement | null>;
    topAmbientWrapRef: React.RefObject<HTMLDivElement | null>;
    botAmbientWrapRef: React.RefObject<HTMLDivElement | null>;
    topScrimRef?: React.RefObject<HTMLDivElement | null>;
    headingScrimRef?: React.RefObject<HTMLDivElement | null>;
    headingLayerRef?: React.RefObject<HTMLDivElement | null>;
    logoWordmarkDriveRef?: React.RefObject<((elapsedSec: number) => void) | null>;
    liveClock?: LivePlaybackClock;
    onAmbientGlideFrame?: () => void;
}

interface AmbientWrapCache { el: HTMLDivElement | null; y: number; vis: string; }

const safeFiniteTime = (val: number | undefined, fallback = 0): number =>
    val !== undefined && Number.isFinite(val) ? Math.max(0, val) : fallback;

const syncAmbientWrap = (cache: AmbientWrapCache, el: HTMLDivElement | null, wrapY: number, visible: boolean): void => {
    if (!el) return;
    const vis = visible ? "visible" : "hidden";
    const isNew = el !== cache.el || (visible && !el.style.transform);
    if (visible && (isNew || Number.isNaN(cache.y) || Math.abs(wrapY - cache.y) > 0.001)) {
        cache.y = wrapY;
        el.style.transform = `translate3d(0, ${wrapY}px, 0)`;
    }
    if (isNew || vis !== cache.vis) {
        cache.vis = vis;
        el.style.visibility = vis;
        el.style.contentVisibility = vis;
        el.style.willChange = visible ? "transform" : "auto";
    }
    cache.el = el;
};

/**
 * Drives GPU-composited camera glides (zoom, pan X, pos Y), 4:5 clip-path, ambient translate3d,
 * 9:16/16:9 GPU pan, Photo Ken Burns, cosine fade overlay, 120Hz audio breath-dip, and progress bar
 * at full display VSync (120Hz/144Hz+) with zero React re-renders and zero layout reflows.
 */
export const useSmoothFramingLoop = (opts: SmoothFramingLoopOptions) => {
    const optsRef = useRef(opts);
    // Sync before the rAF useLayoutEffect below so frame 0 never reads stale paused opts
    useLayoutEffect(() => { optsRef.current = opts; });

    const { isPlaying, isScrubbing } = opts;

    useLayoutEffect(() => {
        if (!isPlaying || isScrubbing) return;

        let rafId = 0;
        let smoothedDt = 1 / 120;
        let lastMediaTime = optsRef.current.audioOutputRef?.current?.currentTime ?? optsRef.current.videoRef.current?.currentTime ?? -1;
        let lastSeenPropTime = safeFiniteTime(optsRef.current.currentTime);
        let latestMappedTime = safeFiniteTime(optsRef.current.liveTimelineTimeRef.current, lastSeenPropTime);
        let lastPerfNow = performance.now();
        let smoothedDrift = 0;
        let lastLiveT = latestMappedTime;
        let lastVideoEl: HTMLVideoElement | null = optsRef.current.videoRef.current;
        let lastVideoSrc = optsRef.current.videoRef.current?.currentSrc ?? "";
        let lastClockEl: HTMLMediaElement | null = optsRef.current.audioOutputRef?.current ?? optsRef.current.videoRef.current;
        let deckSwapPerfNow = -1000;
        let awaitingFirstTickAfterSwap = false;
        let swapPhaseOffset = 0;
        let lastMediaEl: HTMLElement | null = null;
        let lastIs45 = optsRef.current.is45;
        let lastPanX = NaN;
        let lastTopY = NaN;
        let lastScale = NaN;
        const topWrapCache: AmbientWrapCache = { el: null, y: NaN, vis: "" };
        const botWrapCache: AmbientWrapCache = { el: null, y: NaN, vis: "" };
        let lastTopScrimEl: HTMLDivElement | null = null;
        let lastTopScrimVis = "";
        let lastHeadingScrimEl: HTMLDivElement | null = null;
        let lastHeadingScrimVis = "";
        let lastHeadingScrimActive: boolean | null = null;
        let lastHeadingEl: HTMLDivElement | null = null;
        let lastHeadingOp = NaN;
        let lastHeadingY = NaN;
        let lastHeadingVis = "";
        const headingOut: MutableHeadingPresence = { opacity: 1, translateY: 0, visible: true };
        let lastFade = NaN;
        let lastBarScaleX = NaN;
        let lastBarWrapEl: HTMLDivElement | null = null;
        let lastBarY = NaN;
        let lastAudioEl: HTMLMediaElement | null = null;
        let lastWrittenVol = NaN;
        let cachedDraft: VideoDraft | null = null;
        let cachedRatio: VideoDraft["aspectRatio"] | null = null;
        let cachedTotalDur = 1;
        let cachedDefaultFraming: VideoFraming = { zoom: 100, posX: 50, posY: 100 };
        let lastAspect = NaN;
        let lastHasActiveCrop = Boolean(optsRef.current.hasActiveCrop);
        let lastClipPath: string | null = null;
        let staticFramingApplied = false;
        const transitionOut = { fade: 0, audioGain: 1 };
        const frameOut = { zoom: 100, posX: 50, posY: 100, panY: 50 };
        const layout45Out: Frame45Layout = { H_cont: 0, effScale: 1, containerH: 0, panX: 0, topY: 0, mediaY: 0, botInset: 0 };
        const fullBleedOut: FullBleedLayout = { coverW: 0, coverH: 0, finalScale: 1, panX: 0, panY: 0 };

        // Hoisted out of applyFrame to avoid per-frame closure allocations at 120Hz
        const syncProgressWrapY = (wrap: HTMLDivElement | null | undefined, y: number) => {
            if (wrap && (wrap !== lastBarWrapEl || !wrap.style.transform || Number.isNaN(lastBarY) || Math.abs(y - lastBarY) > 0.05)) {
                lastBarWrapEl = wrap;
                lastBarY = y;
                wrap.style.transform = `translate3d(0, ${y}px, 0)`;
            }
        };
        const syncTopScrimVis = (topScrimEl: HTMLDivElement | null | undefined, visible: boolean) => {
            if (!topScrimEl) return;
            const nextVis = visible ? "visible" : "hidden";
            if (topScrimEl !== lastTopScrimEl || nextVis !== lastTopScrimVis || !topScrimEl.style.visibility) {
                lastTopScrimEl = topScrimEl;
                lastTopScrimVis = nextVis;
                topScrimEl.style.visibility = nextVis;
            }
        };
        const syncHeadingScrimVis = (
            headingScrimEl: HTMLDivElement | null | undefined,
            headingLayerEl: HTMLDivElement | null | undefined,
            visible: boolean
        ) => {
            if (headingScrimEl) {
                const nextVis = visible ? "visible" : "hidden";
                if (headingScrimEl !== lastHeadingScrimEl || nextVis !== lastHeadingScrimVis || !headingScrimEl.style.visibility) {
                    lastHeadingScrimEl = headingScrimEl;
                    lastHeadingScrimVis = nextVis;
                    headingScrimEl.style.visibility = nextVis;
                }
            }
            if (headingLayerEl && (visible !== lastHeadingScrimActive || headingLayerEl !== lastHeadingEl)) {
                lastHeadingScrimActive = visible;
                if (visible) headingLayerEl.setAttribute("data-scrim-active", "true");
                else headingLayerEl.removeAttribute("data-scrim-active");
            }
        };
        const syncMediaTransform = (
            mediaEl: HTMLElement,
            panX: number,
            mediaY: number,
            scale: number,
            glidingRef?: React.RefObject<boolean>
        ): boolean => {
            if (glidingRef) {
                glidingRef.current = !Number.isNaN(lastScale) && (
                    Math.abs(panX - lastPanX) > 0.05 || Math.abs(mediaY - lastTopY) > 0.05 || Math.abs(scale - lastScale) > 0.0002
                );
            }
            const moved = mediaEl !== lastMediaEl || !mediaEl.style.transform || Number.isNaN(lastPanX)
                || Math.abs(panX - lastPanX) > 0.001 || Math.abs(mediaY - lastTopY) > 0.001 || Math.abs(scale - lastScale) > 0.00001;
            if (moved) {
                lastMediaEl = mediaEl; lastPanX = panX; lastTopY = mediaY; lastScale = scale;
                mediaEl.style.transform = `translate3d(${panX}px, ${mediaY}px, 0) scale(${scale})`;
            }
            return moved;
        };

        const applyFrame = (now: number) => {
            const o = optsRef.current;
            const video = o.videoRef.current;
            if (o.draft !== cachedDraft || o.draft.aspectRatio !== cachedRatio) {
                cachedDraft = o.draft;
                cachedRatio = o.draft.aspectRatio;
                const rawTotal = getTotalVideoDuration(o.draft);
                cachedTotalDur = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 1;
                cachedDefaultFraming = getDefaultVideoFraming(o.draft, o.draft.aspectRatio);
                staticFramingApplied = false;
            }
            const totalDur = cachedTotalDur;
            const rawDt = clamp((now - lastPerfNow) / 1000, 0, 0.05);
            if (rawDt >= 0.003 && rawDt <= 0.025) smoothedDt = smoothedDt * 0.8 + rawDt * 0.2;
            const dt = Math.abs(rawDt - smoothedDt) < 0.0025 ? smoothedDt : rawDt;
            lastPerfNow = now;
            let liveT: number;

            const propTime = safeFiniteTime(o.currentTime, lastSeenPropTime);
            const propChanged = propTime !== lastSeenPropTime;
            if (propChanged) lastSeenPropTime = propTime;

            const engineState = o.engineStateRef?.current;
            const engineRolling = !engineState || engineState === 'playing';
            const audioOut = o.audioOutputRef?.current;
            const useAudioMaster = Boolean(engineRolling && audioOut && audioOut !== video && audioOut.readyState >= 1 && !audioOut.paused && !audioOut.seeking);
            const clockEl: HTMLMediaElement | null = useAudioMaster ? audioOut! : video;
            const isSyntheticClock = o.isOutro || o.isImage || !video;

            if (isSyntheticClock) {
                // useVideoPlaybackClock is the authoritative synthetic clock on Photo/Outro/no-video timelines
                if (o.liveClock) {
                    liveT = clamp(o.liveClock.getTime(), 0, totalDur);
                    latestMappedTime = liveT;
                } else if (propChanged && Math.abs(propTime - lastLiveT) > 0.08) {
                    latestMappedTime = propTime;
                    liveT = propTime;
                } else {
                    liveT = clamp(lastLiveT + dt, 0, totalDur);
                }
            } else if (!engineRolling || (video.seeking && !useAudioMaster)) {
                latestMappedTime = safeFiniteTime(o.liveTimelineTimeRef.current, lastLiveT);
                liveT = latestMappedTime;
            } else {
                const curSrc = video.currentSrc || "";
                if (video !== lastVideoEl || curSrc !== lastVideoSrc) {
                    lastVideoEl = video;
                    lastVideoSrc = curSrc;
                    lastMediaTime = clockEl?.currentTime ?? video.currentTime;
                    deckSwapPerfNow = now;
                    smoothedDrift = 0;
                    latestMappedTime = safeFiniteTime(o.liveTimelineTimeRef.current, lastLiveT);
                    if (Math.abs(latestMappedTime - lastLiveT) >= 0.25) lastLiveT = latestMappedTime;
                    awaitingFirstTickAfterSwap = true;
                    swapPhaseOffset = 0;
                }
                if (clockEl !== lastClockEl) {
                    lastClockEl = clockEl;
                    lastMediaTime = clockEl?.currentTime ?? -1;
                    smoothedDrift = 0;
                }
                const minReadyState = useAudioMaster ? 1 : 2;
                if (clockEl && clockEl.readyState >= minReadyState) {
                    const mt = clockEl.currentTime;
                    if (Number.isFinite(mt) && (lastMediaTime < 0 || Math.abs(mt - lastMediaTime) > 0.0005)) {
                        const liveClipDur = Number.isFinite(video.duration) && video.duration > 1 ? video.duration : undefined;
                        const mapped = mediaTimeToTimelineTime(o.draft, mt, safeFiniteTime(o.liveTimelineTimeRef.current, lastLiveT), liveClipDur);
                        if (Number.isFinite(mapped)) latestMappedTime = mapped;
                        lastMediaTime = mt;
                        if (awaitingFirstTickAfterSwap) {
                            awaitingFirstTickAfterSwap = false;
                            smoothedDrift = 0;
                            swapPhaseOffset = clamp(lastLiveT - latestMappedTime, -0.22, 0.22);
                        }
                    }
                }
                const inSwapGrace = awaitingFirstTickAfterSwap && (now - deckSwapPerfNow < 240);
                if (!clockEl || (clockEl.paused && !inSwapGrace) || clockEl.readyState < minReadyState) {
                    liveT = lastLiveT;
                } else if (inSwapGrace) {
                    liveT = clamp(lastLiveT + dt, 0, totalDur);
                } else {
                    if (awaitingFirstTickAfterSwap) awaitingFirstTickAfterSwap = false;
                    swapPhaseOffset *= Math.exp(-dt * 1.4);
                    const rawDrift = (latestMappedTime + swapPhaseOffset) - lastLiveT;
                    if (Math.abs(rawDrift) >= 0.45) {
                        liveT = clamp(latestMappedTime, 0, totalDur);
                        smoothedDrift = 0;
                        swapPhaseOffset = 0;
                    } else {
                        smoothedDrift += (rawDrift - smoothedDrift) * Math.min(1, dt * 3.0);
                        const effectiveDrift = Math.abs(smoothedDrift) < 0.025 ? 0 : smoothedDrift;
                        liveT = clamp(lastLiveT + dt * (effectiveDrift === 0 ? 1 : clamp(1 + effectiveDrift * 0.25, 0.99, 1.01)), 0, totalDur);
                    }
                }
            }

            liveT = safeFiniteTime(liveT, lastLiveT);
            lastLiveT = liveT;

            // 1. Native-VSync Progress Bar & Video-Locked Logo Wordmark Wipe
            const bar = o.progressBarRef.current;
            if (bar) {
                const nextScaleX = clamp(liveT / totalDur, 0, 1);
                if (Number.isNaN(lastBarScaleX) || Math.abs(nextScaleX - lastBarScaleX) > 0.0002) {
                    lastBarScaleX = nextScaleX;
                    bar.style.transform = `scaleX(${nextScaleX})`;
                }
            }
            o.logoWordmarkDriveRef?.current?.(liveT);

            if (o.isOutro) {
                const audioEl = o.audioOutputRef?.current ?? video;
                if (audioEl && !o.isImage && canCarryOutroAudio(o.draft)) {
                    const liveDur = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
                    const scenesEnd = getSceneBoundaries(o.draft.scenes).at(-1)?.end ?? 0;
                    const playableDur = resolveOutroCarryPlayableDur(o.draft, undefined, liveDur);
                    if (liveT >= scenesEnd + playableDur - 0.02) {
                        if (!audioEl.paused) audioEl.pause();
                        if (video && video !== audioEl && !video.paused) video.pause();
                    } else if (!audioEl.muted) {
                        const nextVol = clamp((o.draft.volume ?? 1) * evaluateOutroAudioGain(o.draft, liveT, liveDur), 0, 1);
                        if (audioEl !== lastAudioEl || Number.isNaN(lastWrittenVol) || Math.abs(lastWrittenVol - nextVol) > 0.015 || (nextVol === 1 && lastWrittenVol < 0.999) || (nextVol === 0 && lastWrittenVol > 0.001)) {
                            lastAudioEl = audioEl;
                            lastWrittenVol = nextVol;
                            audioEl.volume = nextVol;
                        }
                    }
                }
                lastFade = NaN;
                lastHeadingEl = null;
                lastHeadingOp = NaN;
                lastHeadingY = NaN;
                lastHeadingVis = "";
                lastMediaEl = null;
                lastClipPath = null;
                lastHeadingScrimEl = null;
                if (o.clipWrapperRef.current?.style.clipPath) o.clipWrapperRef.current.style.clipPath = "";
                staticFramingApplied = false;
                syncProgressWrapY(o.progressWrapRef?.current, computeProgressBarY(o.is916, o.is45, true, o.dimensions.height));
                if (o.isCameraGlidingRef) o.isCameraGlidingRef.current = false;
                return;
            }

            // 2. Native-VSync Cosine Fade Overlay & 120Hz Audio Breath-Dip (zero-alloc)
            const { fade, audioGain } = evaluateSceneTransitionInto(o.draft, liveT, transitionOut);
            const fadeEl = o.fadeOverlayRef.current;
            const nextFade = fade > 0.0005 ? fade : 0;
            if (fadeEl && (!fadeEl.style.opacity || Number.isNaN(lastFade) || (nextFade === 0) !== (lastFade === 0) || Math.abs(nextFade - lastFade) > 0.0005)) {
                lastFade = nextFade;
                fadeEl.style.opacity = String(nextFade);
            }
            const audioEl = o.audioOutputRef?.current ?? video;
            if (audioEl && !o.isImage && !audioEl.muted) {
                const nextVol = clamp((o.draft.volume ?? 1) * audioGain, 0, 1);
                if (audioEl !== lastAudioEl || Number.isNaN(lastWrittenVol) || Math.abs(lastWrittenVol - nextVol) > 0.015 || (nextVol === 1 && lastWrittenVol < 0.999) || (nextVol === 0 && lastWrittenVol > 0.001)) {
                    lastAudioEl = audioEl;
                    lastWrittenVol = nextVol;
                    audioEl.volume = nextVol;
                }
            }

            // 2.5 Native-VSync Per-Scene Heading & Subheading Editorial Lift / Dissolve / Cut
            const hEl = o.headingLayerRef?.current;
            if (hEl) {
                const spans = getSceneMediaSpans(o.draft.scenes || []);
                const sp = findSceneSpanAtTime(spans, liveT);
                const liveScene = sp ? o.draft.scenes?.[sp.idx] : undefined;
                const isSharedTransition = Boolean(
                    sp && (
                        (o.activeSceneId === o.draft.scenes?.[0]?.id && isSharedReHookScene(o.draft.scenes, sp.idx))
                        || (o.activeSceneId === o.draft.scenes?.[1]?.id && sp.idx === 0 && isSharedReHookScene(o.draft.scenes, 1))
                    )
                );
                if (liveScene && o.activeSceneId && liveScene.id !== o.activeSceneId && !isSharedTransition) {
                    headingOut.opacity = 0;
                    headingOut.translateY = 0;
                    headingOut.visible = false;
                } else {
                    const hTiming = resolveSceneHeadingTiming(sp ? resolveEffectiveHeadingScene(o.draft.scenes, sp.idx) : liveScene);
                    evaluateHeadingPresenceInto(hTiming, sp ? liveT - sp.start : 0, headingOut);
                }
                const visStr = headingOut.visible ? "visible" : "hidden";
                const isNewH = hEl !== lastHeadingEl;
                if (
                    isNewH || !hEl.style.opacity || Number.isNaN(lastHeadingOp) || Math.abs(headingOut.opacity - lastHeadingOp) > 0.001
                    || (headingOut.opacity === 0 && lastHeadingOp > 0) || (headingOut.opacity === 1 && lastHeadingOp < 1)
                ) {
                    lastHeadingOp = headingOut.opacity;
                    hEl.style.opacity = String(headingOut.opacity);
                }
                if (isNewH || !hEl.style.transform || Number.isNaN(lastHeadingY) || Math.abs(headingOut.translateY - lastHeadingY) > 0.02) {
                    lastHeadingY = headingOut.translateY;
                    hEl.style.transform = `translate3d(0, ${headingOut.translateY}px, 0)`;
                }
                if (isNewH || !hEl.style.visibility || visStr !== lastHeadingVis) {
                    lastHeadingVis = visStr;
                    hEl.style.visibility = visStr;
                }
                lastHeadingEl = hEl;
            }

            const hasKeyframes = Boolean(o.draft.keyframes?.length);
            const f = hasKeyframes ? interpolateKeyframeInto(o.draft.keyframes, liveT, cachedDefaultFraming, frameOut) : cachedDefaultFraming;
            // Single authoritative liveClock dispatch per VSync (no-video timelines already emit in useVideoPlaybackClock)
            if (video || o.isImage) {
                o.liveClock?.emit(liveT, f.zoom, f.posX, f.posY, is45LetterboxZoom(o.is45 ? "4:5" : "9:16", f.zoom), f.panY);
            }
            if (video && !o.isImage && video.seeking && video.style.transform) return;

            // 3. Native-VSync Camera Zoom / Pan X / Pos Y, 4:5 Clip-Path, Ambient GPU translate3d & Ken Burns
            const mediaEl = o.isImage ? o.imageRef.current : video;
            if (!mediaEl) return;

            if (o.is45 !== lastIs45 || o.mediaNaturalAspect !== lastAspect || Boolean(o.hasActiveCrop) !== lastHasActiveCrop) {
                lastIs45 = o.is45;
                lastAspect = o.mediaNaturalAspect;
                lastHasActiveCrop = Boolean(o.hasActiveCrop);
                lastMediaEl = null;
                lastClipPath = null;
                lastHeadingScrimEl = null;
                staticFramingApplied = false;
                topWrapCache.el = null;
                botWrapCache.el = null;
                if ((!o.is45 || (!o.isImage && !o.hasActiveCrop)) && o.clipWrapperRef.current) {
                    o.clipWrapperRef.current.style.clipPath = "";
                }
            }

            // Skip redundant 120Hz framing geometry math when static video framing is already applied to this element
            const barWrapReady = !o.progressWrapRef?.current || Boolean(o.progressWrapRef.current.style.transform);
            const headingScrimReady = !o.is45 || !o.headingScrimRef?.current || o.headingScrimRef.current === lastHeadingScrimEl;
            if (!hasKeyframes && !o.isImage && staticFramingApplied && mediaEl === lastMediaEl && mediaEl.style.transform && barWrapReady && headingScrimReady) {
                if (o.isCameraGlidingRef) o.isCameraGlidingRef.current = false;
                return;
            }

            const kenBurnsMul = computeKenBurnsMul(o.isImage, liveT, o.sceneStart, o.sceneDuration);

            if (o.is45) {
                const { H_cont, effScale, containerH, panX, topY, mediaY, botInset } =
                    compute45FrameLayout(o.dimensions, o.mediaNaturalAspect, f, kenBurnsMul, layout45Out);
                const blurEnabled = o.draft.enableAmbientBlur !== false;
                const topVisible = blurEnabled && topY > 2;
                const botVisible = blurEnabled && topY + containerH < o.dimensions.height - 2;

                o.ambientVisibilityRef.current.topVisible = topVisible;
                o.ambientVisibilityRef.current.botVisible = botVisible;
                if (topVisible || botVisible) computeAmbientCropInto(o.dimensions, H_cont, containerH, effScale, panX, o.ambientCropRef.current, f.panY);

                const transformMoved = syncMediaTransform(mediaEl, panX, mediaY, effScale, o.isCameraGlidingRef);
                if (o.isImage && blurEnabled && o.bgBlurImgRef.current && (transformMoved || !o.bgBlurImgRef.current.style.transform)) {
                    o.bgBlurImgRef.current.style.transform = `translate3d(${panX}px, 0, 0) scale(${effScale * 2.16})`;
                }
                if ((o.isImage || o.hasActiveCrop) && o.clipWrapperRef.current) {
                    const nextClip = topY > 0.5 || botInset > 0.5 ? `inset(${topY}px 0 ${botInset}px 0)` : "";
                    const curClip = o.clipWrapperRef.current.style.clipPath;
                    const hasActiveInlineClip = Boolean(curClip && curClip !== "none");
                    if (nextClip !== lastClipPath || (nextClip ? !hasActiveInlineClip : hasActiveInlineClip)) {
                        lastClipPath = nextClip;
                        o.clipWrapperRef.current.style.clipPath = nextClip;
                    }
                }
                if (!blurEnabled) {
                    topWrapCache.el = null; botWrapCache.el = null;
                } else {
                    syncAmbientWrap(topWrapCache, o.topAmbientWrapRef.current, topY + 4 - o.dimensions.height, topVisible);
                    syncAmbientWrap(botWrapCache, o.botAmbientWrapRef.current, Math.max(0, topY + containerH - 4), botVisible);
                    if (!o.isImage && transformMoved && (topVisible || botVisible) && video && !video.seeking) {
                        o.onAmbientGlideFrame?.();
                    }
                }
                const scrimMode = getVideoHeadingScrim(o.draft);
                const scrimState = resolve45ScrimState(
                    true,
                    blurEnabled,
                    scrimMode,
                    getVideoHeadingPreset(o.draft, o.draft.aspectRatio),
                    getVideoHeadingOffsetY(o.draft, o.draft.aspectRatio),
                    topY,
                    botInset
                );
                syncTopScrimVis(o.topScrimRef?.current, scrimState.topScrimHidden);
                syncHeadingScrimVis(o.headingScrimRef?.current, o.headingLayerRef?.current, scrimMode !== "off" && !scrimState.headingScrimHidden);
                syncProgressWrapY(o.progressWrapRef?.current, computeProgressBarY(false, true, false, o.dimensions.height, topY, containerH, o.draft.progressBarAnchor === "canvas"));
            } else {
                syncProgressWrapY(o.progressWrapRef?.current, computeProgressBarY(o.is916, false, false, o.dimensions.height));
                syncTopScrimVis(o.topScrimRef?.current, true);
                syncHeadingScrimVis(o.headingScrimRef?.current, o.headingLayerRef?.current, getVideoHeadingScrim(o.draft) !== "off");
                const { finalScale, panX, panY } = computeFullBleedLayout(o.dimensions, o.mediaNaturalAspect, f, kenBurnsMul, fullBleedOut);
                syncMediaTransform(mediaEl, panX, panY, finalScale, o.isCameraGlidingRef);
            }
            if (!hasKeyframes && !o.isImage) staticFramingApplied = true;
        };

        const tick = (now: number) => {
            applyFrame(now);
            rafId = requestAnimationFrame(tick);
        };

        applyFrame(performance.now());
        rafId = requestAnimationFrame(tick);
        return () => {
            cancelAnimationFrame(rafId);
            if (optsRef.current.isCameraGlidingRef) optsRef.current.isCameraGlidingRef.current = false;
        };
    }, [isPlaying, isScrubbing]);
};
