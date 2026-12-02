"use client";

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { isPrimaryPointer, safeReleasePointerCapture, safeSetPointerCapture } from "../utils/domUtils";
import type { LivePlaybackClock, LivePlaybackFrame } from "../utils/livePlaybackClock";

/** Schedules a single-slot `requestAnimationFrame` that automatically cancels prior frames and on unmount. */
export function useSafeRaf(): (cb: () => void) => void {
    const rafRef = useRef<number | null>(null);
    useEffect(() => () => {
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
    }, []);
    return useCallback((cb: () => void) => {
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => {
            rafRef.current = null;
            cb();
        });
    }, []);
}

/** Keeps a mutable ref synchronized with the latest render value for stable event callbacks. */
export function useLatestRef<T>(value: T): RefObject<T> {
    const ref = useRef(value);
    useLayoutEffect(() => {
        ref.current = value;
    });
    return ref;
}

/**
 * Drives imperative 120Hz DOM updates from `liveClock` (0 React renders) and synchronously
 * restores the live frame after any React commit during playback so elements never snap back.
 */
export function useLiveClockEffect(
    active: boolean,
    liveClock: LivePlaybackClock | undefined,
    onFrame: (frame: LivePlaybackFrame) => void,
    onStop?: () => void
) {
    const handleFrame = useEffectEvent(onFrame);
    const handleStop = useEffectEvent(() => { onStop?.(); });

    useLayoutEffect(() => {
        if (!active || !liveClock) return;
        handleFrame(liveClock.getFrame());
    });

    useEffect(() => {
        if (!active || !liveClock) return;
        handleFrame(liveClock.getFrame());
        const unsub = liveClock.subscribe((frame) => handleFrame(frame));
        return () => {
            unsub();
            handleStop();
        };
    }, [active, liveClock]);
}

export interface TimelineTrackSample {
    pct: number;
    time: number;
}

interface UseTimelineTrackScrubOptions {
    trackRef: RefObject<HTMLDivElement | null>;
    computeSample: (clientX: number, rect: DOMRect) => TimelineTrackSample | null;
    getFallbackTime: () => number;
    canStart?: () => boolean;
    onStart?: () => void;
    onMove: (sample: TimelineTrackSample) => void;
    onEnd: (finalTime: number, pointerType?: string) => void;
    onHoverMove?: (sample: TimelineTrackSample) => void;
    onHoverLeave?: () => void;
}

/** Shared pointer-captured timeline scrubbing controller (`setPointerCapture`, cancel/lost-capture, unmount flush). */
export function useTimelineTrackScrub({
    trackRef, computeSample, getFallbackTime, canStart, onStart, onMove, onEnd, onHoverMove, onHoverLeave,
}: UseTimelineTrackScrubOptions) {
    const [isDragging, setIsDragging] = useState(false);
    const isDraggingRef = useRef(false);
    const activePointerIdRef = useRef<number | null>(null);
    const dragRectRef = useRef<DOMRect | null>(null);
    const lastTimeRef = useRef<number | null>(null);

    const flushUnmount = useEffectEvent(() => {
        if (!isDraggingRef.current) return;
        isDraggingRef.current = false;
        activePointerIdRef.current = null;
        dragRectRef.current = null;
        const finalTime = lastTimeRef.current ?? getFallbackTime();
        lastTimeRef.current = null;
        onEnd(finalTime);
    });

    useEffect(() => () => flushUnmount(), []);

    const sampleAt = (clientX: number): TimelineTrackSample | null => {
        const rect = dragRectRef.current ?? trackRef.current?.getBoundingClientRect();
        return rect ? computeSample(clientX, rect) : null;
    };

    const finishDrag = (finalTime: number, pointerType?: string) => {
        activePointerIdRef.current = null;
        dragRectRef.current = null;
        lastTimeRef.current = null;
        setIsDragging(false);
        onEnd(finalTime, pointerType);
    };

    const cancelDrag = (pointerId?: number) => {
        if (!isDraggingRef.current) return;
        if (pointerId !== undefined && activePointerIdRef.current !== null && pointerId !== activePointerIdRef.current) return;
        isDraggingRef.current = false;
        onHoverLeave?.();
        finishDrag(lastTimeRef.current ?? getFallbackTime());
    };

    return {
        isDragging,
        handlers: {
            onPointerEnter: onHoverMove ? () => { dragRectRef.current = trackRef.current?.getBoundingClientRect() ?? null; } : undefined,
            onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
                if (!isPrimaryPointer(e) || isDraggingRef.current || (canStart && !canStart())) return;
                safeSetPointerCapture(e.currentTarget, e.pointerId);
                activePointerIdRef.current = e.pointerId;
                dragRectRef.current = trackRef.current?.getBoundingClientRect() ?? null;
                lastTimeRef.current = null;
                isDraggingRef.current = true;
                setIsDragging(true);
                onStart?.();
                const sample = sampleAt(e.clientX);
                if (sample) {
                    lastTimeRef.current = sample.time;
                    onMove(sample);
                    onHoverMove?.(sample);
                }
            },
            onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
                if (isDraggingRef.current) {
                    if (e.pointerId !== activePointerIdRef.current) return;
                    const sample = sampleAt(e.clientX);
                    if (!sample) return;
                    onHoverMove?.(sample);
                    if (sample.time !== lastTimeRef.current) {
                        lastTimeRef.current = sample.time;
                        onMove(sample);
                    }
                    return;
                }
                if (onHoverMove && e.pointerType === "mouse" && (!canStart || canStart())) {
                    const sample = sampleAt(e.clientX);
                    if (sample) onHoverMove(sample);
                }
            },
            onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
                if (!isDraggingRef.current || e.pointerId !== activePointerIdRef.current) return;
                isDraggingRef.current = false;
                safeReleasePointerCapture(e.currentTarget, e.pointerId);
                const sample = sampleAt(e.clientX);
                if (e.pointerType !== "mouse") onHoverLeave?.();
                finishDrag(sample?.time ?? lastTimeRef.current ?? getFallbackTime(), e.pointerType);
            },
            onPointerCancel: (e: PointerEvent<HTMLDivElement>) => cancelDrag(e.pointerId),
            onLostPointerCapture: () => cancelDrag(),
            onMouseLeave: onHoverLeave ? () => {
                if (!isDraggingRef.current && (!canStart || canStart())) {
                    dragRectRef.current = null;
                    onHoverLeave();
                }
            } : undefined,
        },
    };
}
