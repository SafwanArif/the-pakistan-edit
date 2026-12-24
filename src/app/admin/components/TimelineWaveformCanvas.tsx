"use client";

import React, { useEffect, useEffectEvent, useRef, useState } from "react";

interface TimelineWaveformCanvasProps {
    peaks?: readonly number[];
    waveformKey: string;
    sampleBars: (barCount: number) => Float32Array;
    color: string;
    className?: string;
}

const BAR_STEP_PX = 3;
const BAR_WIDTH_PX = 1.5;

/** Lightweight GPU-inert waveform canvas; redraws only on peaks/scene-layout/resize changes (never on 120Hz playhead ticks). */
export const TimelineWaveformCanvas: React.FC<TimelineWaveformCanvasProps> = React.memo(({
    peaks,
    waveformKey,
    sampleBars,
    color,
    className = "tpe-waveform-canvas",
}) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const hasPeaks = Boolean(peaks && peaks.length > 0);
    const [size, setSize] = useState<{ w: number; h: number; dpr: number }>({ w: 0, h: 0, dpr: 1 });
    const runSample = useEffectEvent(sampleBars);

    useEffect(() => {
        if (!hasPeaks) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        let rafId: number | null = null;
        const measure = () => {
            rafId = null;
            const w = Math.round(canvas.clientWidth);
            const h = Math.round(canvas.clientHeight);
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            setSize((prev) => (prev.w === w && prev.h === h && prev.dpr === dpr ? prev : { w, h, dpr }));
        };
        const scheduleMeasure = () => {
            if (rafId !== null) return;
            rafId = requestAnimationFrame(measure);
        };
        measure();
        const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleMeasure) : null;
        observer?.observe(canvas);
        return () => {
            if (rafId !== null) cancelAnimationFrame(rafId);
            observer?.disconnect();
            canvas.width = 0;
            canvas.height = 0;
        };
    }, [hasPeaks]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || size.w <= 0 || size.h <= 0) return;
        const dpr = size.dpr;
        const pxW = Math.round(size.w * dpr);
        const pxH = Math.round(size.h * dpr);
        if (canvas.width !== pxW || canvas.height !== pxH) {
            canvas.width = pxW;
            canvas.height = pxH;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, pxW, pxH);
        if (!peaks?.length) return;

        const barCount = Math.max(1, Math.floor(size.w / BAR_STEP_PX));
        const bars = runSample(barCount);
        if (!bars.length) return;

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.fillStyle = color;
        const maxBarH = Math.max(2, size.h - 2);
        const midY = size.h * 0.5;
        const n = Math.min(barCount, bars.length);
        for (let i = 0; i < n; i++) {
            const amp = bars[i] ?? 0;
            const h = Math.max(1.5, amp * maxBarH);
            const x = i * BAR_STEP_PX + (BAR_STEP_PX - BAR_WIDTH_PX) * 0.5;
            ctx.fillRect(x, midY - h * 0.5, BAR_WIDTH_PX, h);
        }
        ctx.restore();
    }, [peaks, waveformKey, color, size.w, size.h, size.dpr]);

    if (!hasPeaks) return null;
    return <canvas ref={canvasRef} aria-hidden="true" className={className} />;
}, (prev, next) =>
    prev.peaks === next.peaks
    && prev.waveformKey === next.waveformKey
    && prev.color === next.color
    && prev.className === next.className
);
TimelineWaveformCanvas.displayName = "TimelineWaveformCanvas";
