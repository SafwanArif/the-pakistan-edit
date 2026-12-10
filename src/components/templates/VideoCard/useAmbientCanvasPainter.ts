"use client";

import { useRef, useEffect, useEffectEvent, useLayoutEffect, type RefObject } from "react";
import { clamp, type DetectedCropRect } from "@/types/news";
import type { AmbientCropRect, AmbientVisibilityState } from "./videoCardGeometry";
import type { VideoSyncRuntimeCtx } from "./useCompanionAudioLock";

const ctxCache = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
const flippedCtxCache = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();

const get2dCtx = (canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null => {
    if (!canvas) return null;
    const cached = ctxCache.get(canvas);
    if (cached) return cached;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true }) ?? canvas.getContext('2d', { alpha: false });
    if (ctx) ctxCache.set(canvas, ctx);
    return ctx;
};

/** Returns a cached 2D context pre-configured with a permanent vertical mirror transform (avoids per-frame save/restore). */
const getFlipped2dCtx = (canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null => {
    if (!canvas) return null;
    const cached = flippedCtxCache.get(canvas);
    if (cached) return cached;
    const ctx = get2dCtx(canvas);
    if (ctx) {
        ctx.setTransform(1, 0, 0, -1, 0, canvas.height);
        flippedCtxCache.set(canvas, ctx);
    }
    return ctx;
};

const paintTieredStack = (
    video: HTMLVideoElement,
    near: HTMLCanvasElement | null,
    mid: HTMLCanvasElement | null,
    far: HTMLCanvasElement | null,
    sx: number, sy: number, sw: number, sh: number,
    paintMid: boolean, paintFar: boolean
): void => {
    const nearCtx = getFlipped2dCtx(near);
    if (!near || !nearCtx) return;
    nearCtx.drawImage(video, sx, sy, sw, sh, 0, 0, near.width, near.height);
    if (paintMid) get2dCtx(mid)?.drawImage(near, 0, 0);
    if (paintFar) get2dCtx(far)?.drawImage(near, 0, 0);
};

interface AmbientCanvasRefs {
    far: RefObject<HTMLCanvasElement | null>;
    mid: RefObject<HTMLCanvasElement | null>;
    near: RefObject<HTMLCanvasElement | null>;
    topFar: RefObject<HTMLCanvasElement | null>;
    topMid: RefObject<HTMLCanvasElement | null>;
    topNear: RefObject<HTMLCanvasElement | null>;
}

interface UseAmbientCanvasPainterOptions {
    videoSrc: string;
    ambientBlurActive: boolean;
    activeCrop?: DetectedCropRect;
    ambientCrop: AmbientCropRect;
    ambientVisibility: AmbientVisibilityState;
    ctxRef: RefObject<VideoSyncRuntimeCtx>;
    isCameraGlidingRef: RefObject<boolean>;
    isHeavyVideo?: boolean;
    getActiveVideo: () => HTMLVideoElement | null;
}

/**
 * Manages the 3–6 GPU-accelerated 384×180 4:5 ambient blur `<canvas>` elements with cached 2D contexts.
 * Paints every decoded video frame 1:1 on desktop standard streams (zero beat-aliasing), with light throttling only on heavy mobile/blob streams.
 */
export const useAmbientCanvasPainter = ({
    videoSrc, ambientBlurActive, activeCrop, ambientCrop, ambientVisibility,
    ctxRef, isCameraGlidingRef, isHeavyVideo = false, getActiveVideo,
}: UseAmbientCanvasPainterOptions) => {
    void isCameraGlidingRef;
    const far = useRef<HTMLCanvasElement>(null);
    const mid = useRef<HTMLCanvasElement>(null);
    const near = useRef<HTMLCanvasElement>(null);
    const topFar = useRef<HTMLCanvasElement>(null);
    const topMid = useRef<HTMLCanvasElement>(null);
    const topNear = useRef<HTMLCanvasElement>(null);
    const ambientCanvases: AmbientCanvasRefs = { far, mid, near, topFar, topMid, topNear };
    const mountedCanvasesRef = useRef<Set<HTMLCanvasElement>>(new Set());

    const lastAmbientPaintRef = useRef(0);
    const ambientTickCountRef = useRef(0);
    const lastPaintedVideoTimeRef = useRef(-1);
    const lastPaintedCropRef = useRef({ xFrac: -1, wFrac: -1, yFrac: -1, hFrac: -1 });
    const paintedTopRef = useRef(false);
    const paintedBotRef = useRef(false);
    const prevBlurActiveRef = useRef(ambientBlurActive);
    const configRef = useRef<{ ambientBlurActive: boolean; isHeavyVideo: boolean; activeCrop?: DetectedCropRect }>({
        ambientBlurActive,
        isHeavyVideo,
        activeCrop,
    });
    const ambientCropRef = useRef<AmbientCropRect>({ ...ambientCrop });
    const ambientVisibilityRef = useRef<AmbientVisibilityState>({ ...ambientVisibility });

    useLayoutEffect(() => {
        configRef.current.ambientBlurActive = ambientBlurActive;
        configRef.current.isHeavyVideo = isHeavyVideo;
        configRef.current.activeCrop = activeCrop;
        const mounted = mountedCanvasesRef.current;
        for (const ref of Object.values(ambientCanvases)) {
            if (ref.current) mounted.add(ref.current);
        }
        for (const c of mounted) {
            if (!c.isConnected) {
                c.width = 0;
                c.height = 0;
                mounted.delete(c);
            }
        }
    });

    // Release Canvas2D GPU backing textures immediately on real unmount (React 19 detaches refs before passive cleanup)
    useEffect(() => {
        const mounted = mountedCanvasesRef.current;
        return () => {
            for (const c of mounted) {
                if (!c.isConnected) { c.width = 0; c.height = 0; }
            }
            mounted.clear();
        };
    }, []);

    // Clear ambient reflection canvases and reset paint cache whenever the video source is cleared or replaced
    useEffect(() => {
        lastPaintedVideoTimeRef.current = -1;
        lastPaintedCropRef.current = { xFrac: -1, wFrac: -1, yFrac: -1, hFrac: -1 };
        lastAmbientPaintRef.current = 0;
        ambientTickCountRef.current = 0;
        paintedTopRef.current = false;
        paintedBotRef.current = false;
        if (!ambientBlurActive) return;
        for (const ref of [far, mid, near, topFar, topMid, topNear]) {
            const c = ref.current;
            const ctx = get2dCtx(c);
            if (c && ctx) ctx.clearRect(0, 0, c.width, c.height);
        }
    }, [videoSrc, ambientBlurActive]);

    const paintAmbientCanvas = (video: HTMLVideoElement, force = false) => {
        if (!configRef.current.ambientBlurActive || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        const { topVisible, botVisible } = ambientVisibilityRef.current;
        if (!topVisible) paintedTopRef.current = false;
        if (!botVisible) paintedBotRef.current = false;
        if (!topVisible && !botVisible) return;

        // First frame after a hidden top/bottom stack becomes visible bypasses throttle & paints all 3 tiers (zero black flash)
        const needTopReveal = topVisible && !paintedTopRef.current;
        const needBotReveal = botVisible && !paintedBotRef.current;
        const urgent = force || needTopReveal || needBotReveal;

        const cropNow = ambientCropRef.current;
        const lastCrop = lastPaintedCropRef.current;
        const cropChanged = Math.abs(cropNow.xFrac - lastCrop.xFrac) > 0.0005
            || Math.abs(cropNow.wFrac - lastCrop.wFrac) > 0.0005
            || Math.abs(cropNow.yFrac - lastCrop.yFrac) > 0.0005
            || Math.abs(cropNow.hFrac - lastCrop.hFrac) > 0.0005;

        if (!urgent && !cropChanged && Math.abs(video.currentTime - lastPaintedVideoTimeRef.current) < 0.001) return;
        const now = performance.now();
        const heavy = configRef.current.isHeavyVideo;
        const minInterval = heavy ? 30 : 0;
        if (!urgent && !cropChanged && minInterval > 0 && now - lastAmbientPaintRef.current < minInterval) return;
        lastAmbientPaintRef.current = now;
        lastPaintedVideoTimeRef.current = video.currentTime;
        lastCrop.xFrac = cropNow.xFrac;
        lastCrop.wFrac = cropNow.wFrac;
        lastCrop.yFrac = cropNow.yFrac;
        lastCrop.hFrac = cropNow.hFrac;
        const tick = ++ambientTickCountRef.current;
        const paintMid = true;
        const paintFar = !heavy || force || (tick % 2 === 0);

        try {
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            const crop = configRef.current.activeCrop;
            const hasCrop = Boolean(crop && crop.x + crop.width <= vw && crop.y + crop.height <= vh);
            const baseX = hasCrop ? clamp(crop!.x, 0, Math.max(0, vw - 1)) : 0;
            const baseY = hasCrop ? clamp(crop!.y, 0, Math.max(0, vh - 1)) : 0;
            const baseW = hasCrop ? clamp(crop!.width, 1, Math.max(1, vw - baseX)) : vw;
            const baseH = hasCrop ? clamp(crop!.height, 1, Math.max(1, vh - baseY)) : vh;
            const { xFrac, wFrac, yFrac, hFrac } = ambientCropRef.current;
            const sx = clamp(baseX + baseW * xFrac, baseX, Math.max(baseX, baseX + baseW - 1));
            const sw = clamp(baseW * wFrac, 1, Math.max(1, baseX + baseW - sx));
            const visY = clamp(baseY + baseH * yFrac, baseY, Math.max(baseY, baseY + baseH - 1));
            const visH = clamp(baseH * hFrac, 1, Math.max(1, baseY + baseH - visY));

            if (botVisible) {
                const botSrcY = visY + visH * 0.55;
                paintTieredStack(video, near.current, mid.current, far.current, sx, botSrcY, sw, Math.max(1, visY + visH - botSrcY), paintMid || needBotReveal, paintFar || needBotReveal);
                paintedBotRef.current = true;
            }
            if (topVisible) {
                paintTieredStack(video, topNear.current, topMid.current, topFar.current, sx, visY, sw, Math.max(1, visH * 0.45), paintMid || needTopReveal, paintFar || needTopReveal);
                paintedTopRef.current = true;
            }
        } catch { /* ignore cross-origin canvas taint */ }
    };

    // Repaint ambient canvases immediately whenever framing, blur toggle, or cached source changes while paused/scrubbing
    const { xFrac, wFrac, yFrac, hFrac } = ambientCrop;
    const { topVisible, botVisible } = ambientVisibility;
    const onPaintPausedAmbient = useEffectEvent(() => {
        const prevActive = prevBlurActiveRef.current;
        prevBlurActiveRef.current = ambientBlurActive;
        if (!ambientBlurActive || (!topVisible && !botVisible)) return;
        const { isPlaying, isScrubbing } = ctxRef.current;
        if (isPlaying && !isScrubbing && prevActive === ambientBlurActive) return;
        if (!isPlaying || isScrubbing) {
            const c = ambientCropRef.current;
            c.xFrac = xFrac; c.wFrac = wFrac; c.yFrac = yFrac; c.hFrac = hFrac;
            const v = ambientVisibilityRef.current;
            v.topVisible = topVisible; v.botVisible = botVisible;
        }
        const video = getActiveVideo();
        if (video) paintAmbientCanvas(video, true);
    });

    const activeCropKey = activeCrop ? `${activeCrop.x}:${activeCrop.y}:${activeCrop.width}:${activeCrop.height}` : "";
    useEffect(() => {
        onPaintPausedAmbient();
    }, [videoSrc, ambientBlurActive, xFrac, wFrac, yFrac, hFrac, topVisible, botVisible, activeCropKey]);

    return { ambientCropRef, ambientVisibilityRef, ambientCanvases, paintAmbientCanvas };
};
