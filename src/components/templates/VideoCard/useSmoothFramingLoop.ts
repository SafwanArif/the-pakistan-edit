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
    getDefaultVideoFraming,
    getSceneMediaSpans,
    getTotalVideoDuration,
    getVideoHeadingOffsetY,
    getVideoHeadingPreset,
    getVideoHeadingScrim,
    is45LetterboxZoom,
    isSharedReHookScene,
    mediaTimeToTimelineTime,
    resolveEffectiveHeadingScene,
    resolveSceneHeadingTiming,
    type VideoFraming,
} from "@/types/news";
import { interpolateKeyframeInto } from "@/utils/videoTimeline";
import type { LivePlaybackClock } from "@/app/admin/utils/livePlaybackClock";
import { hasOutroCarryReachedEof, type PlaybackEngineState } from "./avSyncHelpers";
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
    playbackMode?: 'play-all' | 'loop-angle';
    currentTime: number;
    sceneStart: number;
    sceneDuration: number;
    mediaNaturalAspect: number;
    dimensions: { width: number; height: number };
    pausedFramingOverride?: VideoFraming;
    liveTimelineTimeRef: React.RefObject<number>;
    ambientCropRef: React.RefObject<AmbientCropRect>;
    ambientVisibilityRef: React.RefObject<AmbientVisibilityState>;
    isCameraGlidingRef?: React.RefObject<boolean>;
    videoRef: React.RefObject<HTMLVideoElement | null>;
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
    onAmbientGlideFrame?: (force?: boolean) => void;
    onSyntheticTick?: (time: number) => void;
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
 * Single visual compositor & 120Hz master `rAF` clock for `VideoCardInteractive`.
 * Runs the exact same imperative `applyVisualFrame` in `useLayoutEffect` (paused/scrubbing)
 * and at display VSync (playing), eliminating dual-path React inline-style diffing and dual rAF loops.
 */
export const useSmoothFramingLoop = (opts: SmoothFramingLoopOptions) => {
    const optsRef = useRef(opts);
    useLayoutEffect(() => { optsRef.current = opts; });

    const cacheRef = useRef({
        lastMediaEl: null as HTMLElement | null,
        lastIs45: opts.is45,
        lastPanX: NaN,
        lastTopY: NaN,
        lastScale: NaN,
        topWrap: { el: null, y: NaN, vis: "" } as AmbientWrapCache,
        botWrap: { el: null, y: NaN, vis: "" } as AmbientWrapCache,
        lastTopScrimEl: null as HTMLDivElement | null,
        lastTopScrimVis: "",
        lastHeadingScrimEl: null as HTMLDivElement | null,
        lastHeadingScrimVis: "",
        lastHeadingScrimActive: null as boolean | null,
        lastHeadingEl: null as HTMLDivElement | null,
        lastHeadingOp: NaN,
        lastHeadingY: NaN,
        lastHeadingVis: "",
        headingOut: { opacity: 1, translateY: 0, visible: true } as MutableHeadingPresence,
        lastFade: NaN,
        lastFadeVis: "",
        lastBarScaleX: NaN,
        lastBarWrapEl: null as HTMLDivElement | null,
        lastBarY: NaN,
        lastAudioEl: null as HTMLMediaElement | null,
        lastWrittenVol: NaN,
        lastAspect: NaN,
        lastHasActiveCrop: Boolean(opts.hasActiveCrop),
        lastClipPath: null as string | null,
        staticFramingApplied: false,
        transitionOut: { fade: 0, audioGain: 1 },
        frameOut: { zoom: 100, posX: 50, posY: 100, panY: 50 },
        layout45Out: { H_cont: 0, effScale: 1, containerH: 0, panX: 0, topY: 0, mediaY: 0, botInset: 0 } as Frame45Layout,
        fullBleedOut: { coverW: 0, coverH: 0, finalScale: 1, panX: 0, panY: 0 } as FullBleedLayout,
    });

    const applyVisualFrame = (liveT: number, isPlayingTick: boolean) => {
        const o = optsRef.current;
        const c = cacheRef.current;
        const video = o.videoRef.current;
        const rawTotal = getTotalVideoDuration(o.draft);
        const totalDur = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 1;
        const defaultFraming = getDefaultVideoFraming(o.draft, o.draft.aspectRatio);

        // 1. Progress Bar & Wordmark Wipe
        const bar = o.progressBarRef.current;
        if (bar) {
            const nextScaleX = clamp(liveT / totalDur, 0, 1);
            if (!bar.style.transform || Number.isNaN(c.lastBarScaleX) || Math.abs(nextScaleX - c.lastBarScaleX) > 0.0002) {
                c.lastBarScaleX = nextScaleX;
                bar.style.transform = `scaleX(${nextScaleX})`;
            }
        }
        if (isPlayingTick) o.logoWordmarkDriveRef?.current?.(liveT);

        const syncProgressWrapY = (y: number) => {
            const wrap = o.progressWrapRef?.current;
            if (wrap && (wrap !== c.lastBarWrapEl || !wrap.style.transform || Number.isNaN(c.lastBarY) || Math.abs(y - c.lastBarY) > 0.05)) {
                c.lastBarWrapEl = wrap;
                c.lastBarY = y;
                wrap.style.transform = `translate3d(0, ${y}px, 0)`;
            }
        };
        const syncTopScrimVis = (visible: boolean) => {
            const el = o.topScrimRef?.current;
            if (!el) return;
            const nextVis = visible ? "visible" : "hidden";
            if (el !== c.lastTopScrimEl || nextVis !== c.lastTopScrimVis || !el.style.visibility) {
                c.lastTopScrimEl = el;
                c.lastTopScrimVis = nextVis;
                el.style.visibility = nextVis;
            }
        };
        const syncHeadingScrimVis = (visible: boolean) => {
            const el = o.headingScrimRef?.current;
            if (el) {
                const nextVis = visible ? "visible" : "hidden";
                if (el !== c.lastHeadingScrimEl || nextVis !== c.lastHeadingScrimVis || !el.style.visibility) {
                    c.lastHeadingScrimEl = el;
                    c.lastHeadingScrimVis = nextVis;
                    el.style.visibility = nextVis;
                }
            }
            const hEl = o.headingLayerRef?.current;
            if (hEl && (visible !== c.lastHeadingScrimActive || hEl !== c.lastHeadingEl)) {
                c.lastHeadingScrimActive = visible;
                if (visible) hEl.setAttribute("data-scrim-active", "true");
                else hEl.removeAttribute("data-scrim-active");
            }
        };
        const syncAudioVolume = (gain: number) => {
            if (!isPlayingTick || !video || o.isImage || video.muted) return;
            const nextVol = clamp((o.draft.volume ?? 1) * gain, 0, 1);
            if (video !== c.lastAudioEl || Number.isNaN(c.lastWrittenVol) || Math.abs(c.lastWrittenVol - nextVol) > 0.015 || (nextVol === 1 && c.lastWrittenVol < 0.999) || (nextVol === 0 && c.lastWrittenVol > 0.001)) {
                c.lastAudioEl = video;
                c.lastWrittenVol = nextVol;
                video.volume = nextVol;
            }
        };

        if (o.isOutro) {
            if (isPlayingTick && video && !o.isImage && canCarryOutroAudio(o.draft)) {
                const liveDur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
                if (hasOutroCarryReachedEof(o.draft, liveT, liveDur)) {
                    if (!video.paused) video.pause();
                } else {
                    syncAudioVolume(evaluateOutroAudioGain(o.draft, liveT, liveDur));
                }
            }
            const hEl = o.headingLayerRef?.current;
            if (hEl) {
                hEl.style.setProperty("opacity", "0");
                hEl.style.setProperty("visibility", "hidden");
                c.lastHeadingEl = hEl;
                c.lastHeadingOp = 0;
                c.lastHeadingVis = "hidden";
            }
            c.lastFade = NaN;
            c.lastFadeVis = "";
            c.lastMediaEl = null;
            c.lastClipPath = null;
            c.lastHeadingScrimEl = null;
            if (o.clipWrapperRef.current?.style.clipPath) o.clipWrapperRef.current.style.clipPath = "";
            c.staticFramingApplied = false;
            syncProgressWrapY(computeProgressBarY(o.is916, o.is45, true, o.dimensions.height));
            if (o.isCameraGlidingRef) o.isCameraGlidingRef.current = false;
            return;
        }

        // 2. Cosine Fade Overlay & Audio Breath-Dip
        const { fade, audioGain } = evaluateSceneTransitionInto(o.draft, liveT, c.transitionOut);
        const fadeEl = o.fadeOverlayRef.current;
        const nextFade = fade > 0.0005 ? fade : 0;
        if (fadeEl) {
            const fadeVis = nextFade > 0 ? "visible" : (isPlayingTick ? "visible" : "hidden");
            if (!fadeEl.style.opacity || Number.isNaN(c.lastFade) || (nextFade === 0) !== (c.lastFade === 0) || Math.abs(nextFade - c.lastFade) > 0.0005) {
                c.lastFade = nextFade;
                fadeEl.style.opacity = String(nextFade);
            }
            if (fadeVis !== c.lastFadeVis || !fadeEl.style.visibility) {
                c.lastFadeVis = fadeVis;
                fadeEl.style.visibility = fadeVis;
            }
        }
        syncAudioVolume(audioGain);

        // 2.5 Per-Scene Heading & Subheading Editorial Lift / Dissolve / Cut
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
                c.headingOut.opacity = 0;
                c.headingOut.translateY = 0;
                c.headingOut.visible = false;
            } else {
                const hTiming = resolveSceneHeadingTiming(sp ? resolveEffectiveHeadingScene(o.draft.scenes, sp.idx) : liveScene);
                evaluateHeadingPresenceInto(hTiming, sp ? liveT - sp.start : 0, c.headingOut);
            }
            const visStr = c.headingOut.visible ? "visible" : "hidden";
            const isNewH = hEl !== c.lastHeadingEl;
            if (
                isNewH || !hEl.style.opacity || Number.isNaN(c.lastHeadingOp) || Math.abs(c.headingOut.opacity - c.lastHeadingOp) > 0.001
                || (c.headingOut.opacity === 0 && c.lastHeadingOp > 0) || (c.headingOut.opacity === 1 && c.lastHeadingOp < 1)
            ) {
                c.lastHeadingOp = c.headingOut.opacity;
                hEl.style.setProperty("opacity", String(c.headingOut.opacity));
            }
            if (isNewH || !hEl.style.transform || Number.isNaN(c.lastHeadingY) || Math.abs(c.headingOut.translateY - c.lastHeadingY) > 0.02) {
                c.lastHeadingY = c.headingOut.translateY;
                hEl.style.setProperty("transform", `translate3d(0, ${c.headingOut.translateY}px, 0)`);
            }
            if (isNewH || !hEl.style.visibility || visStr !== c.lastHeadingVis) {
                c.lastHeadingVis = visStr;
                hEl.style.setProperty("visibility", visStr);
            }
            c.lastHeadingEl = hEl;
        }

        const hasKeyframes = Boolean(o.draft.keyframes?.length);
        const f = (!isPlayingTick && o.pausedFramingOverride)
            ? o.pausedFramingOverride
            : (hasKeyframes ? interpolateKeyframeInto(o.draft.keyframes, liveT, defaultFraming, c.frameOut) : defaultFraming);

        if (isPlayingTick) {
            o.liveClock?.emit(liveT, f.zoom, f.posX, f.posY, is45LetterboxZoom(o.is45 ? "4:5" : "9:16", f.zoom), f.panY);
        }
        if (isPlayingTick && video && !o.isImage && video.seeking && video.style.transform) return;

        // 3. Camera Zoom / Pan X / Pos Y, 4:5 Clip-Path, Ambient GPU translate3d & Ken Burns
        const mediaEl = o.isImage ? o.imageRef.current : video;
        if (o.is45 !== c.lastIs45 || o.mediaNaturalAspect !== c.lastAspect || Boolean(o.hasActiveCrop) !== c.lastHasActiveCrop) {
            c.lastIs45 = o.is45;
            c.lastAspect = o.mediaNaturalAspect;
            c.lastHasActiveCrop = Boolean(o.hasActiveCrop);
            c.lastMediaEl = null;
            c.lastClipPath = null;
            c.lastHeadingScrimEl = null;
            c.staticFramingApplied = false;
            c.topWrap.el = null;
            c.botWrap.el = null;
            if ((!o.is45 || (!o.isImage && !o.hasActiveCrop)) && o.clipWrapperRef.current) {
                o.clipWrapperRef.current.style.clipPath = "";
            }
        }

        const barWrapReady = !o.progressWrapRef?.current || Boolean(o.progressWrapRef.current.style.transform);
        const headingScrimReady = !o.is45 || !o.headingScrimRef?.current || o.headingScrimRef.current === c.lastHeadingScrimEl;
        if (isPlayingTick && mediaEl && !hasKeyframes && !o.isImage && c.staticFramingApplied && mediaEl === c.lastMediaEl && mediaEl.style.transform && barWrapReady && headingScrimReady) {
            if (o.isCameraGlidingRef) o.isCameraGlidingRef.current = false;
            return;
        }

        const syncMediaTransform = (panX: number, mediaY: number, scale: number): boolean => {
            if (!mediaEl) return false;
            if (o.isCameraGlidingRef && isPlayingTick) {
                o.isCameraGlidingRef.current = !Number.isNaN(c.lastScale) && (
                    Math.abs(panX - c.lastPanX) > 0.05 || Math.abs(mediaY - c.lastTopY) > 0.05 || Math.abs(scale - c.lastScale) > 0.0002
                );
            }
            const moved = mediaEl !== c.lastMediaEl || !mediaEl.style.transform || Number.isNaN(c.lastPanX)
                || Math.abs(panX - c.lastPanX) > 0.001 || Math.abs(mediaY - c.lastTopY) > 0.001 || Math.abs(scale - c.lastScale) > 0.00001;
            if (moved) {
                c.lastMediaEl = mediaEl; c.lastPanX = panX; c.lastTopY = mediaY; c.lastScale = scale;
                mediaEl.style.transform = `translate3d(${panX}px, ${mediaY}px, 0) scale(${scale})`;
            }
            return moved;
        };

        const kenBurnsMul = computeKenBurnsMul(o.isImage, liveT, o.sceneStart, o.sceneDuration);

        if (o.is45) {
            const { H_cont, effScale, containerH, panX, topY, mediaY, botInset } =
                compute45FrameLayout(o.dimensions, o.mediaNaturalAspect, f, kenBurnsMul, c.layout45Out);
            const blurEnabled = o.draft.enableAmbientBlur !== false;
            const topVisible = blurEnabled && topY > 2;
            const botVisible = blurEnabled && topY + containerH < o.dimensions.height - 2;

            o.ambientVisibilityRef.current.topVisible = topVisible;
            o.ambientVisibilityRef.current.botVisible = botVisible;
            if (topVisible || botVisible) computeAmbientCropInto(o.dimensions, H_cont, containerH, effScale, panX, o.ambientCropRef.current, f.panY);

            const transformMoved = syncMediaTransform(panX, mediaY, effScale);
            if (o.isImage && blurEnabled && o.bgBlurImgRef.current && (transformMoved || !o.bgBlurImgRef.current.style.transform)) {
                o.bgBlurImgRef.current.style.transform = `translate3d(${panX}px, 0, 0) scale(${effScale * 2.16})`;
            }
            if ((o.isImage || o.hasActiveCrop) && o.clipWrapperRef.current) {
                const nextClip = topY > 0.5 || botInset > 0.5 ? `inset(${topY}px 0 ${botInset}px 0)` : "";
                const curClip = o.clipWrapperRef.current.style.clipPath;
                const hasActiveInlineClip = Boolean(curClip && curClip !== "none");
                if (nextClip !== c.lastClipPath || (nextClip ? !hasActiveInlineClip : hasActiveInlineClip)) {
                    c.lastClipPath = nextClip;
                    o.clipWrapperRef.current.style.clipPath = nextClip;
                }
            }
            if (!blurEnabled) {
                c.topWrap.el = null; c.botWrap.el = null;
            } else {
                syncAmbientWrap(c.topWrap, o.topAmbientWrapRef.current, topY + 4 - o.dimensions.height, topVisible);
                syncAmbientWrap(c.botWrap, o.botAmbientWrapRef.current, Math.max(0, topY + containerH - 4), botVisible);
                if (!o.isImage && (transformMoved || !isPlayingTick) && (topVisible || botVisible) && video && !video.seeking) {
                    o.onAmbientGlideFrame?.(!isPlayingTick);
                }
            }
            const scrimMode = getVideoHeadingScrim(o.draft);
            const scrimState = resolve45ScrimState(
                true, blurEnabled, scrimMode,
                getVideoHeadingPreset(o.draft, o.draft.aspectRatio),
                getVideoHeadingOffsetY(o.draft, o.draft.aspectRatio),
                topY, botInset
            );
            syncTopScrimVis(scrimState.topScrimHidden);
            syncHeadingScrimVis(scrimMode !== "off" && !scrimState.headingScrimHidden);
            syncProgressWrapY(computeProgressBarY(false, true, false, o.dimensions.height, topY, containerH, o.draft.progressBarAnchor === "canvas"));
        } else {
            syncProgressWrapY(computeProgressBarY(o.is916, false, false, o.dimensions.height));
            syncTopScrimVis(true);
            syncHeadingScrimVis(getVideoHeadingScrim(o.draft) !== "off");
            const { finalScale, panX, panY } = computeFullBleedLayout(o.dimensions, o.mediaNaturalAspect, f, kenBurnsMul, c.fullBleedOut);
            syncMediaTransform(panX, panY, finalScale);
        }
        if (isPlayingTick && !hasKeyframes && !o.isImage && mediaEl) c.staticFramingApplied = true;
    };

    const { isPlaying, isScrubbing } = opts;

    // Paused & scrubbing path: run the exact same imperative visual frame synchronously before paint
    useLayoutEffect(() => {
        if (isPlaying && !isScrubbing) return;
        cacheRef.current.staticFramingApplied = false;
        applyVisualFrame(safeFiniteTime(optsRef.current.currentTime), false);
    });

    // Playing path: single 120Hz master rAF loop driving both video PLL and synthetic Photo/Outro/no-video timelines
    useLayoutEffect(() => {
        if (!isPlaying || isScrubbing) return;

        let rafId = 0;
        let smoothedDt = 1 / 120;
        let lastMediaTime = optsRef.current.videoRef.current?.currentTime ?? -1;
        let lastSeenPropTime = safeFiniteTime(optsRef.current.currentTime);
        let latestMappedTime = safeFiniteTime(optsRef.current.liveTimelineTimeRef.current, lastSeenPropTime);
        let lastPerfNow = performance.now();
        let smoothedDrift = 0;
        let lastLiveT = latestMappedTime;
        let lastVideoEl: HTMLVideoElement | null = optsRef.current.videoRef.current;
        let lastVideoSrc = optsRef.current.videoRef.current?.currentSrc ?? "";
        let deckSwapPerfNow = -1000;
        let awaitingFirstTickAfterSwap = false;
        let swapPhaseOffset = 0;
        let cachedDraft: VideoDraft | null = null;
        let cachedRatio: VideoDraft["aspectRatio"] | null = null;
        let cachedTotalDur = 1;
        cacheRef.current.staticFramingApplied = false;

        const tick = (now: number) => {
            const o = optsRef.current;
            const video = o.videoRef.current;
            if (o.draft !== cachedDraft || o.draft.aspectRatio !== cachedRatio) {
                cachedDraft = o.draft;
                cachedRatio = o.draft.aspectRatio;
                const rawTotal = getTotalVideoDuration(o.draft);
                cachedTotalDur = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 1;
                cacheRef.current.staticFramingApplied = false;
            }
            const totalDur = cachedTotalDur;
            const rawDt = clamp((now - lastPerfNow) / 1000, 0, 0.05);
            if (rawDt >= 0.003 && rawDt <= 0.025) smoothedDt = smoothedDt * 0.8 + rawDt * 0.2;
            const dt = Math.abs(rawDt - smoothedDt) < 0.0025 ? smoothedDt : rawDt;
            lastPerfNow = now;

            const propTime = safeFiniteTime(o.currentTime, lastSeenPropTime);
            const propChanged = propTime !== lastSeenPropTime;
            if (propChanged) lastSeenPropTime = propTime;

            const engineState = o.engineStateRef?.current;
            const engineRolling = !engineState || engineState === 'playing';
            const isSyntheticClock = o.isOutro || o.isImage || !video;
            let liveT: number;

            if (isSyntheticClock) {
                if (propChanged && Math.abs(propTime - lastLiveT) > 0.08) {
                    latestMappedTime = propTime;
                    liveT = propTime;
                } else {
                    const next = lastLiveT + rawDt;
                    if (o.playbackMode === 'loop-angle') {
                        const sp = findSceneSpanAtTime(getSceneMediaSpans(o.draft.scenes || []), lastLiveT);
                        liveT = sp && next >= sp.end ? sp.start : (next >= totalDur ? 0 : next);
                    } else {
                        liveT = next >= totalDur ? 0 : next;
                    }
                    latestMappedTime = liveT;
                }
                o.liveTimelineTimeRef.current = liveT;
                o.onSyntheticTick?.(liveT);
            } else if (!engineRolling || video.seeking) {
                latestMappedTime = safeFiniteTime(o.liveTimelineTimeRef.current, lastLiveT);
                liveT = latestMappedTime;
            } else {
                const curSrc = video.currentSrc || "";
                if (video !== lastVideoEl || curSrc !== lastVideoSrc) {
                    lastVideoEl = video;
                    lastVideoSrc = curSrc;
                    lastMediaTime = video.currentTime;
                    deckSwapPerfNow = now;
                    smoothedDrift = 0;
                    latestMappedTime = safeFiniteTime(o.liveTimelineTimeRef.current, lastLiveT);
                    if (Math.abs(latestMappedTime - lastLiveT) >= 0.25) lastLiveT = latestMappedTime;
                    awaitingFirstTickAfterSwap = true;
                    swapPhaseOffset = 0;
                }
                if (video.readyState >= 2) {
                    const mt = video.currentTime;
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
                if (video.paused && !inSwapGrace || video.readyState < 2) {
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
            applyVisualFrame(liveT, true);
            rafId = requestAnimationFrame(tick);
        };

        tick(performance.now());
        rafId = requestAnimationFrame(tick);
        return () => {
            cancelAnimationFrame(rafId);
            if (optsRef.current.isCameraGlidingRef) optsRef.current.isCameraGlidingRef.current = false;
        };
    }, [isPlaying, isScrubbing]);
};
