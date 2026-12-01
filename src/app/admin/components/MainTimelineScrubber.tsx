"use client";

import React, { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { VideoKeyframe, BodyMediaSlice, formatTimecode, clamp, mapSourceOffsetToBodyTimeline, mapBodyTimelineToSourceOffset } from "@/types/news";
import { HookGlyph } from "./ClipOffsetTrimmer";
import { TimelineKeyframeTrack, TimelinePlayheadNeedle } from "./TimelineMarkers";
import { isActivationKey, isPrimaryPointer, safeReleasePointerCapture, safeSetPointerCapture } from "../utils/domUtils";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";

interface SceneMarker {
    id: string;
    percent: number;
    label?: string;
    shortLabel?: string;
    color?: string;
}

const MainTimelineSegments = React.memo<{
    sceneMarkers: SceneMarker[];
    outroPct: number;
    activeSegIdx: number;
    isOutroActive: boolean;
}>(({ sceneMarkers, outroPct, activeSegIdx, isOutroActive }) => (
    <>
        {sceneMarkers.map((m, idx) => {
            const sceneEndPct = 100 - outroPct;
            const startPct = Math.min(m.percent, sceneEndPct);
            const nextPct = Math.min(sceneMarkers[idx + 1]?.percent ?? sceneEndPct, sceneEndPct);
            const segW = Math.max(0, nextPct - startPct);
            const isNarrow = segW < 8;
            const displayLabel = !isNarrow ? m.label : (segW >= 1.2 ? m.shortLabel : undefined);
            return (
                <div
                    key={m.id || idx}
                    className="tpe-main-scrubber-seg"
                    data-active={idx === activeSegIdx}
                    data-divider={idx < sceneMarkers.length - 1 || outroPct > 0}
                    data-narrow={isNarrow}
                    style={{
                        left: `${startPct}%`,
                        width: `${segW}%`,
                        "--seg-color": m.color || "var(--ui-accent)",
                    } as React.CSSProperties}
                >
                    {displayLabel && (
                        <span className="tpe-main-scrubber-seg-label" data-narrow={isNarrow}>
                            {displayLabel}
                        </span>
                    )}
                </div>
            );
        })}

        {outroPct > 0 && (() => {
            const outroNum = String(sceneMarkers.length + 1).padStart(2, "0");
            const isNarrow = outroPct < 8;
            const outroLabel = !isNarrow ? `${outroNum}. OUTRO` : (outroPct >= 1.2 ? outroNum : undefined);
            return (
                <div
                    className="tpe-main-scrubber-seg"
                    data-outro="true"
                    data-active={isOutroActive}
                    data-narrow={isNarrow}
                    style={{ width: `${outroPct}%` }}
                >
                    {outroLabel && (
                        <span className="tpe-main-scrubber-seg-label" data-narrow={isNarrow}>
                            {outroLabel}
                        </span>
                    )}
                </div>
            );
        })()}
    </>
));
MainTimelineSegments.displayName = "MainTimelineSegments";

interface MainTimelineScrubberProps {
    duration: number;
    currentTime: number;
    liveClock?: LivePlaybackClock;
    isPlaying: boolean;
    sceneMarkers: SceneMarker[];
    keyframes?: VideoKeyframe[];
    outroDuration?: number;
    enableOutro?: boolean;
    showKeyframesLane?: boolean;
    clipDuration?: number;
    bodyMediaSlices?: readonly BodyMediaSlice[];
    bodyStartSec?: number;
    hookDuration?: number;
    hookOffset?: number;
    rehookDuration?: number;
    rehookOffset?: number;
    showHookHandles?: boolean;
    onChangeHookOffset?: (offset: number) => void;
    onPreviewHook?: () => void;
    onChangeRehookOffset?: (offset: number) => void;
    onPreviewRehook?: () => void;
    onHookDragStart?: (target: "hook" | "rehook") => void;
    onHookDragEnd?: (target: "hook" | "rehook", moved: boolean) => void;
    onScrubStart: () => void;
    onScrubMove: (time: number) => void;
    onScrubEnd: (time: number) => void;
    onJumpToTime: (time: number, side?: 'pre' | 'post') => void;
}

/** 2027 NLE-style master timeline scrubber with fused draggable Hook/Re-Hook handles, hover timecode, vertical playhead, and clickable keyframes. */
export const MainTimelineScrubber: React.FC<MainTimelineScrubberProps> = React.memo(({
    duration,
    currentTime,
    liveClock,
    isPlaying,
    sceneMarkers,
    keyframes = [],
    outroDuration = 5,
    enableOutro = false,
    showKeyframesLane = true,
    clipDuration = 0,
    bodyMediaSlices = [],
    bodyStartSec = 0,
    hookDuration = 0,
    hookOffset = 0,
    rehookDuration = 0,
    rehookOffset = 0,
    showHookHandles = false,
    onChangeHookOffset,
    onPreviewHook,
    onChangeRehookOffset,
    onPreviewRehook,
    onHookDragStart,
    onHookDragEnd,
    onScrubStart,
    onScrubMove,
    onScrubEnd,
    onJumpToTime,
}) => {
    const trackRef = useRef<HTMLDivElement>(null);
    const sweepRef = useRef<HTMLDivElement>(null);
    const needleRailRef = useRef<HTMLDivElement>(null);
    const hoverWrapRef = useRef<HTMLDivElement>(null);
    const hoverPillRef = useRef<HTMLDivElement>(null);
    const dragRectRef = useRef<DOMRect | null>(null);
    const lastScrubTimeRef = useRef<number | null>(null);
    const activePointerIdRef = useRef<number | null>(null);
    const isDraggingRef = useRef(false);
    const handleDragRef = useRef<{
        target: "hook" | "rehook";
        pointerId: number;
        startX: number;
        trackLeft: number;
        trackWidth: number;
        grabOffsetPx: number;
        startOffset: number;
        maxOff: number;
        spanDuration: number;
        lastSent: number;
        moved: boolean;
    } | null>(null);
    const [isDragging, setIsDragging] = useState(false);
    const [dragTarget, setDragTarget] = useState<"hook" | "rehook" | null>(null);

    const safeDuration = Math.max(duration, 0.1);
    const pct = clamp((currentTime / safeDuration) * 100, 0, 100);
    const outroPct = enableOutro && duration > 0 ? Math.min(25, (outroDuration / safeDuration) * 100) : 0;
    const sceneEndPct = 100 - outroPct;

    const paintPlayhead = (nextPct: number) => {
        if (sweepRef.current) sweepRef.current.style.transform = `scaleX(${nextPct / 100})`;
        if (needleRailRef.current) needleRailRef.current.style.transform = `translate3d(${nextPct}%, 0, 0)`;
    };

    const onUnmountScrubEnd = useEffectEvent(() => {
        const hDrag = handleDragRef.current;
        if (hDrag) {
            handleDragRef.current = null;
            onHookDragEnd?.(hDrag.target, hDrag.moved);
        }
        if (isDraggingRef.current) {
            isDraggingRef.current = false;
            activePointerIdRef.current = null;
            onScrubEnd(lastScrubTimeRef.current ?? currentTime);
        }
    });
    const onPlaybackStop = useEffectEvent(() => {
        paintPlayhead(pct);
    });

    useEffect(() => () => {
        onUnmountScrubEnd();
    }, []);

    // Restore live 120Hz playhead & sweep synchronously after any React commit during playback
    useLayoutEffect(() => {
        if (!isPlaying || isDragging || !liveClock) return;
        paintPlayhead(clamp((liveClock.getTime() / safeDuration) * 100, 0, 100));
    });

    // Drive master playhead needle + progress sweep at native 120Hz/144Hz via GPU transforms (0 React renders)
    useEffect(() => {
        if (!isPlaying || isDragging || !liveClock) return;
        let lastPct = NaN;
        const applyTime = (t: number) => {
            const nextPct = clamp((t / safeDuration) * 100, 0, 100);
            if (!Number.isNaN(lastPct) && Math.abs(nextPct - lastPct) < 0.015) return;
            lastPct = nextPct;
            paintPlayhead(nextPct);
        };
        applyTime(liveClock.getTime());
        const unsub = liveClock.subscribe((frame) => applyTime(frame.time));
        return () => {
            unsub();
            onPlaybackStop();
        };
    }, [isPlaying, isDragging, liveClock, safeDuration]);

    const updateHoverDom = (nextPct: number, time: number, mode: "scrub" | "hook" | "rehook" = "scrub") => {
        const wrap = hoverWrapRef.current;
        const pill = hoverPillRef.current;
        if (!wrap || !pill) return;
        wrap.style.visibility = "visible";
        wrap.style.transform = `translate3d(${clamp(nextPct, 4, 96)}%, 0, 0)`;
        const accent = mode === "rehook" ? "var(--ui-indicator)" : "var(--ui-accent)";
        pill.style.borderColor = accent;
        pill.style.color = accent;
        let prefix = "";
        if (mode === "hook") {
            prefix = "HOOK ";
        } else if (mode === "rehook") {
            prefix = "RE-HOOK ";
        } else if (outroPct > 0 && nextPct >= 100 - outroPct) {
            prefix = `${String(sceneMarkers.length + 1).padStart(2, '0')}. OUTRO • `;
        } else {
            for (let i = sceneMarkers.length - 1; i >= 0; i--) {
                if (nextPct >= sceneMarkers[i]!.percent) {
                    prefix = sceneMarkers[i]!.label ? `${sceneMarkers[i]!.label} • ` : "";
                    break;
                }
            }
        }
        const label = `${prefix}${formatTimecode(time)}`;
        if (pill.firstChild) pill.firstChild.nodeValue = label;
        else pill.textContent = label;
    };

    const hideHoverDom = () => {
        if (hoverWrapRef.current) hoverWrapRef.current.style.visibility = "hidden";
    };

    // Map Hook & Re-Hook handles 1:1 onto body scene media slices (03. Story, 04. Angle, ...), excluding 01/02 & Outro
    const bodyStartPct = bodyStartSec > 0 ? clamp((bodyStartSec / safeDuration) * 100, 0, sceneEndPct) : 0;
    const fallbackSpanPct = Math.max(0, sceneEndPct - bodyStartPct);
    const mapOffsetToVisual = (sourceOffset: number, spanDuration: number) => {
        const mapped = bodyMediaSlices.length > 0
            ? mapSourceOffsetToBodyTimeline(bodyMediaSlices, sourceOffset, spanDuration)
            : null;
        if (mapped) {
            const leftPct = clamp((mapped.timelineStart / safeDuration) * 100, 0, sceneEndPct);
            const widthPct = mapped.visibleDuration > 0
                ? Math.min(sceneEndPct - leftPct, (mapped.visibleDuration / safeDuration) * 100)
                : 0;
            return { leftPct, widthPct, inRange: mapped.inRange };
        }
        if (clipDuration <= 0) return { leftPct: bodyStartPct, widthPct: 0, inRange: true };
        const leftPct = bodyStartPct + clamp(sourceOffset / clipDuration, 0, 1) * fallbackSpanPct;
        const widthPct = Math.min(sceneEndPct - leftPct, (spanDuration / clipDuration) * fallbackSpanPct);
        return { leftPct, widthPct, inRange: true };
    };

    const hookMax = Math.max(0, clipDuration - hookDuration);
    const hookVis = mapOffsetToVisual(hookOffset, hookDuration);

    const rehookMax = Math.max(0, clipDuration - rehookDuration);
    const rehookVis = mapOffsetToVisual(rehookOffset, rehookDuration);

    const timeAtClientX = (clientX: number, maxSec = safeDuration) => {
        const rect = dragRectRef.current ?? trackRef.current?.getBoundingClientRect();
        if (!rect) return { pct: 0, time: 0 };
        const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
        const snapped = Math.round(ratio * maxSec * 100) / 100;
        return { pct: ratio * 100, time: clamp(snapped, 0, maxSec) };
    };

    const isOutroActive = outroPct > 0 && pct >= 100 - outroPct;
    const activeSegIdx = isOutroActive
        ? -1
        : sceneMarkers.findIndex((m, idx) => {
            const nextPct = sceneMarkers[idx + 1]?.percent ?? (outroPct > 0 ? 100 - outroPct : 100);
            return pct >= m.percent && (pct < nextPct || (outroPct === 0 && idx === sceneMarkers.length - 1 && pct === 100));
        });

    const cancelTrackDrag = (pointerId?: number) => {
        if (!isDraggingRef.current) return;
        if (pointerId !== undefined && activePointerIdRef.current !== null && pointerId !== activePointerIdRef.current) return;
        isDraggingRef.current = false;
        activePointerIdRef.current = null;
        setIsDragging(false);
        const finalTime = lastScrubTimeRef.current ?? currentTime;
        dragRectRef.current = null;
        lastScrubTimeRef.current = null;
        hideHoverDom();
        onScrubEnd(finalTime);
    };

    const startHandleDrag = (e: React.PointerEvent<HTMLButtonElement>, target: "hook" | "rehook") => {
        if (!isPrimaryPointer(e) || handleDragRef.current || isDraggingRef.current || clipDuration <= 0) return;
        e.stopPropagation();
        e.preventDefault();
        safeSetPointerCapture(e.currentTarget, e.pointerId);
        const trackRect = trackRef.current?.getBoundingClientRect();
        const trackLeft = trackRect?.left ?? 0;
        const trackWidth = Math.max(1, trackRect?.width ?? 1);
        const startOffset = target === "hook" ? hookOffset : rehookOffset;
        const spanDuration = target === "hook" ? hookDuration : rehookDuration;
        const startVis = mapOffsetToVisual(startOffset, spanDuration);
        const anchorX = trackLeft + (startVis.leftPct / 100) * trackWidth;
        handleDragRef.current = {
            target,
            pointerId: e.pointerId,
            startX: e.clientX,
            trackLeft,
            trackWidth,
            grabOffsetPx: e.clientX - anchorX,
            startOffset,
            maxOff: target === "hook" ? hookMax : rehookMax,
            spanDuration,
            lastSent: startOffset,
            moved: false,
        };
        setDragTarget(target);
        onHookDragStart?.(target);
        updateHoverDom(startVis.leftPct, startOffset, target);
    };

    const moveHandleDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
        const drag = handleDragRef.current;
        if (!drag || e.pointerId !== drag.pointerId || clipDuration <= 0) return;
        e.stopPropagation();
        if (Math.abs(e.clientX - drag.startX) > 2) drag.moved = true;
        if (!drag.moved) return;
        const targetPct = clamp(((e.clientX - drag.grabOffsetPx - drag.trackLeft) / drag.trackWidth) * 100, 0, sceneEndPct);
        let next: number;
        if (bodyMediaSlices.length > 0) {
            const targetTimeline = (targetPct / 100) * safeDuration;
            next = mapBodyTimelineToSourceOffset(bodyMediaSlices, targetTimeline, drag.maxOff, drag.spanDuration) ?? drag.lastSent;
        } else {
            const fallbackRatio = fallbackSpanPct > 0 ? clamp((targetPct - bodyStartPct) / fallbackSpanPct, 0, 1) : 0;
            next = clamp(Math.round(fallbackRatio * clipDuration * 10) / 10, 0, drag.maxOff);
        }
        if (next !== drag.lastSent) {
            drag.lastSent = next;
            if (drag.target === "hook") onChangeHookOffset?.(next);
            else onChangeRehookOffset?.(next);
            updateHoverDom(mapOffsetToVisual(next, drag.spanDuration).leftPct, next, drag.target);
        }
    };

    const finishHandleDrag = (el: HTMLButtonElement, pointerId?: number) => {
        const drag = handleDragRef.current;
        if (!drag) return;
        if (pointerId !== undefined && pointerId !== drag.pointerId) return;
        handleDragRef.current = null;
        safeReleasePointerCapture(el, drag.pointerId);
        setDragTarget(null);
        hideHoverDom();
        if (onHookDragEnd) {
            onHookDragEnd(drag.target, drag.moved);
        } else if (!drag.moved) {
            if (drag.target === "hook") onPreviewHook?.();
            else onPreviewRehook?.();
        }
    };

    const handleItems = showHookHandles && clipDuration > 0
        ? [
            {
                role: "hook" as const,
                label: "01. Hook",
                offset: hookOffset,
                maxOff: hookMax,
                leftPct: hookVis.leftPct,
                widthPct: hookVis.widthPct,
                inRange: hookVis.inRange,
                onChange: onChangeHookOffset,
                onPreview: onPreviewHook,
            },
            ...(rehookDuration > 0 ? [{
                role: "rehook" as const,
                label: "02. Re-Hook",
                offset: rehookOffset,
                maxOff: rehookMax,
                leftPct: rehookVis.leftPct,
                widthPct: rehookVis.widthPct,
                inRange: rehookVis.inRange,
                onChange: onChangeRehookOffset,
                onPreview: onPreviewRehook,
            }] : []),
        ]
        : [];

    const hasHandles = handleItems.length > 0;

    return (
        <div dir="ltr" className="tpe-main-scrubber-wrap" data-handles={hasHandles}>
            <div
                ref={trackRef}
                className="tpe-scrubber tpe-main-scrubber"
                data-kf-lane={showKeyframesLane}
                role="slider"
                aria-label="Master timeline scrubber"
                aria-orientation="horizontal"
                draggable={false}
                aria-valuemin={0}
                aria-valuemax={Math.round(safeDuration * 10) / 10}
                aria-valuenow={Math.round(currentTime * 10) / 10}
                aria-valuetext={`${formatTimecode(currentTime)} of ${formatTimecode(safeDuration)}`}
                tabIndex={0}
                onKeyDown={(e) => {
                    const step = e.shiftKey ? 5 : 1;
                    const live = isPlaying && liveClock ? clamp(liveClock.getTime(), 0, safeDuration) : currentTime;
                    let next: number | null = null;
                    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = Math.min(safeDuration, live + step);
                    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(0, live - step);
                    else if (e.key === 'Home') next = 0;
                    else if (e.key === 'End') next = safeDuration;
                    if (next === null) return;
                    e.preventDefault();
                    if (Math.abs(next - live) > 0.001) onJumpToTime(next);
                }}
                onPointerEnter={() => {
                    dragRectRef.current = trackRef.current?.getBoundingClientRect() ?? null;
                }}
                onPointerDown={(e) => {
                    if (!isPrimaryPointer(e) || isDraggingRef.current || handleDragRef.current) return;
                    safeSetPointerCapture(e.currentTarget, e.pointerId);
                    activePointerIdRef.current = e.pointerId;
                    dragRectRef.current = trackRef.current?.getBoundingClientRect() ?? null;
                    isDraggingRef.current = true;
                    setIsDragging(true);
                    onScrubStart();
                    const next = timeAtClientX(e.clientX);
                    lastScrubTimeRef.current = next.time;
                    onScrubMove(next.time);
                    updateHoverDom(next.pct, next.time);
                }}
                onPointerMove={(e) => {
                    if (dragTarget) return;
                    if (!isDraggingRef.current && e.pointerType !== "mouse") return;
                    if (isDraggingRef.current && e.pointerId !== activePointerIdRef.current) return;
                    const next = timeAtClientX(e.clientX);
                    updateHoverDom(next.pct, next.time);
                    if (isDraggingRef.current && next.time !== lastScrubTimeRef.current) {
                        lastScrubTimeRef.current = next.time;
                        onScrubMove(next.time);
                    }
                }}
                onPointerUp={(e) => {
                    if (!isDraggingRef.current || e.pointerId !== activePointerIdRef.current) return;
                    isDraggingRef.current = false;
                    activePointerIdRef.current = null;
                    safeReleasePointerCapture(e.currentTarget, e.pointerId);
                    setIsDragging(false);
                    const next = timeAtClientX(e.clientX);
                    dragRectRef.current = null;
                    lastScrubTimeRef.current = null;
                    if (e.pointerType !== "mouse") hideHoverDom();
                    onScrubEnd(next.time);
                }}
                onPointerCancel={(e) => cancelTrackDrag(e.pointerId)}
                onLostPointerCapture={() => cancelTrackDrag()}
                onMouseLeave={() => { if (!isDraggingRef.current && !dragTarget) { dragRectRef.current = null; hideHoverDom(); } }}
            >
                {/* Zero-render hover & drag tooltip driven via GPU translate3d ref */}
                <div ref={hoverWrapRef} className="tpe-main-scrubber-hover-wrap">
                    <div ref={hoverPillRef} className="tpe-main-scrubber-hover-pill" />
                </div>

                {/* Top Lane spacer inside slider height when KEYFRAMES drawer is open (interactive keyframe buttons render as a sibling overlay for ARIA 1.2 compliance) */}
                {showKeyframesLane && <div className="tpe-main-scrubber-kf-lane" aria-hidden="true" />}

                {/* Main Lane: Segmented Angle-Card Blocks */}
                <div className="tpe-main-scrubber-rail">
                    <MainTimelineSegments sceneMarkers={sceneMarkers} outroPct={outroPct} activeSegIdx={activeSegIdx} isOutroActive={isOutroActive} />

                    {/* Hook / Re-Hook Source Clip Span Highlights (GPU translate3d + scaleX) */}
                    {handleItems.map((h) => h.widthPct > 0 && (
                        <div
                            key={h.role}
                            className="tpe-main-scrubber-span"
                            data-role={h.role}
                            data-dragging={dragTarget === h.role}
                            style={{ transform: `translate3d(${h.leftPct}%, 0, 0) scaleX(${h.widthPct / 100})` }}
                        />
                    ))}

                    {/* Played Progress Sweep (GPU scaleX) */}
                    <div
                        ref={sweepRef}
                        className="tpe-main-scrubber-sweep"
                        data-active={isPlaying || isDragging}
                        style={{ transform: `scaleX(${pct / 100})` }}
                    />
                </div>

                <TimelinePlayheadNeedle railRef={needleRailRef} pct={pct} active={isPlaying || isDragging} height={showKeyframesLane ? 42 : 26} width={2.5} zIndex={6} />
            </div>

            {showKeyframesLane && (
                <div className="tpe-main-scrubber-kf-overlay">
                    <TimelineKeyframeTrack keyframes={keyframes} rangeStart={0} rangeDuration={safeDuration} currentTime={currentTime} isPlaying={isPlaying} size={10} zIndex={4} onJump={onJumpToTime} />
                </div>
            )}

            {/* Fused draggable Hook & Re-Hook handles below the timeline rail (GPU translate3d) */}
            {handleItems.map((h) => (
                <div
                    key={h.role}
                    className="tpe-main-scrubber-handle-rail"
                    data-dragging={dragTarget === h.role}
                    style={{ transform: `translate3d(${clamp(h.leftPct, 2, 98)}%, 0, 0)` }}
                >
                    <button
                        type="button"
                        role="slider"
                        aria-valuemin={0}
                        aria-valuemax={Math.round(h.maxOff * 10) / 10}
                        aria-valuenow={Math.round(h.offset * 10) / 10}
                        aria-valuetext={formatTimecode(h.offset)}
                        draggable={false}
                        aria-label={`${h.label} in-point at ${formatTimecode(h.offset)}. Drag or press arrow keys to adjust, Enter to preview.`}
                        onPointerDown={(e) => startHandleDrag(e, h.role)}
                        onPointerMove={moveHandleDrag}
                        onPointerUp={(e) => { e.stopPropagation(); finishHandleDrag(e.currentTarget, e.pointerId); }}
                        onPointerCancel={(e) => { e.stopPropagation(); finishHandleDrag(e.currentTarget, e.pointerId); }}
                        onLostPointerCapture={(e) => finishHandleDrag(e.currentTarget)}
                        onKeyDown={(e) => {
                            if (isActivationKey(e.key)) {
                                e.preventDefault();
                                e.stopPropagation();
                                h.onPreview?.();
                                return;
                            }
                            const delta = e.shiftKey ? 1 : 0.1;
                            if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                                e.preventDefault();
                                e.stopPropagation();
                                const next = clamp(Math.round((h.offset + delta) * 10) / 10, 0, h.maxOff);
                                if (next !== h.offset) h.onChange?.(next);
                            } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                                e.preventDefault();
                                e.stopPropagation();
                                const next = clamp(Math.round((h.offset - delta) * 10) / 10, 0, h.maxOff);
                                if (next !== h.offset) h.onChange?.(next);
                            }
                        }}
                        title={h.inRange
                            ? `Drag to move ${h.label} in-point (${formatTimecode(h.offset)}) or click to preview`
                            : `${h.label} in-point (${formatTimecode(h.offset)}) is outside trimmed body — drag to snap onto timeline or click to preview`}
                        className="tpe-main-scrubber-handle-btn"
                        data-role={h.role}
                        data-parked={!h.inRange}
                        data-dragging={dragTarget === h.role}
                    >
                        <HookGlyph role={h.role} />
                    </button>
                </div>
            ))}
        </div>
    );
});
MainTimelineScrubber.displayName = "MainTimelineScrubber";
