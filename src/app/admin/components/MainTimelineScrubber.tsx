"use client";

import React, { useEffect, useEffectEvent, useRef, useState } from "react";
import {
    type VideoDraft, type VideoKeyframe, type BodyMediaSlice,
    formatTimecode, formatCentisecondTimecode, frameDurationSec, getSceneRoleLabel, clamp, round1, round2,
    mapSourceOffsetToBodyTimeline, mapBodyTimelineToHookTarget, quantizeToFrame, resolveRationalFps,
} from "@/types/news";
import { HookGlyph } from "./ClipOffsetTrimmer";
import { TimelineKeyframeTrack, TimelinePlayheadNeedle } from "./TimelineMarkers";
import { TimelineWaveformCanvas } from "./TimelineWaveformCanvas";
import { sampleMasterTimelineWaveform } from "../utils/waveformPeaks";
import { isActivationKey, isPrimaryPointer, resolveSliderKeyValue, safeReleasePointerCapture, safeSetPointerCapture, setTextFast } from "../utils/domUtils";
import { useLiveClockEffect, useTimelineTrackScrub } from "../hooks/useTimelinePrimitives";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";

interface SceneMarker {
    id: string;
    percent: number;
    label?: string;
    shortLabel?: string;
    color?: string;
}

const MainTimelineSegments: React.FC<{
    sceneMarkers: SceneMarker[];
    outroPct: number;
    activeSegIdx: number;
    isOutroActive: boolean;
}> = ({ sceneMarkers, outroPct, activeSegIdx, isOutroActive }) => (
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
);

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
    waveformDraft?: VideoDraft;
    audioPeaks?: readonly number[];
    clipDuration?: number;
    bodyMediaSlices?: readonly BodyMediaSlice[];
    bodyStartSec?: number;
    hookDuration?: number;
    hookOffset?: number;
    hookSourceSceneId?: string;
    hookStandaloneMedia?: boolean;
    rehookDuration?: number;
    rehookOffset?: number;
    rehookSourceSceneId?: string;
    rehookStandaloneMedia?: boolean;
    showHookHandles?: boolean;
    onChangeHookOffset?: (offset: number) => void;
    onChangeHookTarget?: (offset: number, sourceSceneId?: string) => void;
    onPreviewHook?: () => void;
    onChangeRehookOffset?: (offset: number) => void;
    onChangeRehookTarget?: (offset: number, sourceSceneId?: string) => void;
    onPreviewRehook?: () => void;
    onHookDragStart?: (target: "hook" | "rehook") => void;
    onHookDragEnd?: (target: "hook" | "rehook") => void;
    onScrubStart: () => void;
    onScrubMove: (time: number) => void;
    onScrubEnd: (time: number) => void;
    onJumpToTime: (time: number, side?: 'pre' | 'post') => void;
}

/** 2027 NLE-style master timeline scrubber with fused draggable Hook/Re-Hook handles, hover timecode, vertical playhead, and clickable keyframes. */
export const MainTimelineScrubber: React.FC<MainTimelineScrubberProps> = ({
    duration,
    currentTime,
    liveClock,
    isPlaying,
    sceneMarkers,
    keyframes = [],
    outroDuration = 5,
    enableOutro = false,
    showKeyframesLane = true,
    waveformDraft,
    audioPeaks,
    clipDuration = 0,
    bodyMediaSlices = [],
    bodyStartSec = 0,
    hookDuration = 0,
    hookOffset = 0,
    hookSourceSceneId,
    hookStandaloneMedia = false,
    rehookDuration = 0,
    rehookOffset = 0,
    rehookSourceSceneId,
    rehookStandaloneMedia = false,
    showHookHandles = false,
    onChangeHookOffset,
    onChangeHookTarget,
    onPreviewHook,
    onChangeRehookOffset,
    onChangeRehookTarget,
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
    const lastClockPctRef = useRef(NaN);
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
        lastSourceSceneId?: string;
        moved: boolean;
    } | null>(null);
    const [dragTarget, setDragTarget] = useState<"hook" | "rehook" | null>(null);

    const rationalFps = waveformDraft ? resolveRationalFps(waveformDraft) : undefined;
    const safeDuration = Math.max(duration, 0.1);
    const pct = clamp((currentTime / safeDuration) * 100, 0, 100);
    const outroPct = enableOutro && duration > 0 ? clamp((outroDuration / safeDuration) * 100, 0, 100) : 0;
    const sceneEndPct = 100 - outroPct;

    const paintPlayhead = (nextPct: number) => {
        if (sweepRef.current) sweepRef.current.style.transform = `scaleX(${nextPct / 100})`;
        if (needleRailRef.current) needleRailRef.current.style.transform = `translate3d(${nextPct}%, 0, 0)`;
    };

    const onUnmountHandleEnd = useEffectEvent(() => {
        const hDrag = handleDragRef.current;
        if (hDrag) {
            handleDragRef.current = null;
            onHookDragEnd?.(hDrag.target);
        }
    });
    useEffect(() => () => onUnmountHandleEnd(), []);

    const updateHoverDom = (nextPct: number, time: number, mode: "scrub" | "hook" | "rehook" = "scrub", sourceSceneId?: string) => {
        const wrap = hoverWrapRef.current;
        const pill = hoverPillRef.current;
        if (!wrap || !pill) return;
        wrap.style.visibility = "visible";
        wrap.style.transform = `translate3d(${clamp(nextPct, 4, 96)}%, 0, 0)`;
        const accent = mode === "rehook" ? "var(--ui-indicator)" : "var(--ui-accent)";
        pill.style.borderColor = accent;
        pill.style.color = accent;
        let prefix = "";
        if (mode === "hook" || mode === "rehook") {
            const baseRole = mode === "hook" ? "HOOK " : "RE-HOOK ";
            if (sourceSceneId && waveformDraft?.scenes?.length) {
                const sIdx = waveformDraft.scenes.findIndex((s) => s.id === sourceSceneId);
                prefix = sIdx >= 0 ? `${baseRole}[${getSceneRoleLabel(waveformDraft.scenes, sIdx)}] ` : baseRole;
            } else {
                prefix = baseRole;
            }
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
        setTextFast(pill, `${prefix}${mode === "scrub" ? formatTimecode(time) : formatCentisecondTimecode(time)}`);
    };

    const hideHoverDom = () => {
        if (hoverWrapRef.current) hoverWrapRef.current.style.visibility = "hidden";
    };

    const scrub = useTimelineTrackScrub({
        trackRef,
        computeSample: (clientX, rect) => {
            const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
            return { pct: ratio * 100, time: clamp(round2(ratio * safeDuration), 0, safeDuration) };
        },
        getFallbackTime: () => currentTime,
        canStart: () => !handleDragRef.current && !dragTarget,
        onStart: onScrubStart,
        onMove: (sample) => onScrubMove(sample.time),
        onEnd: (finalTime) => onScrubEnd(finalTime),
        onHoverMove: (sample) => updateHoverDom(sample.pct, sample.time),
        onHoverLeave: hideHoverDom,
    });
    const isDragging = scrub.isDragging;

    useLiveClockEffect(
        isPlaying && !isDragging,
        liveClock,
        (frame, force) => {
            const nextPct = clamp((frame.time / safeDuration) * 100, 0, 100);
            if (!force && !Number.isNaN(lastClockPctRef.current) && Math.abs(nextPct - lastClockPctRef.current) < 0.015) return;
            lastClockPctRef.current = nextPct;
            paintPlayhead(nextPct);
        },
        () => {
            lastClockPctRef.current = NaN;
            paintPlayhead(pct);
        }
    );

    // Map Hook & Re-Hook handles 1:1 onto body video slices (Master and custom angle clips), excluding 01/02 & Outro
    const bodyStartPct = bodyStartSec > 0 ? clamp((bodyStartSec / safeDuration) * 100, 0, sceneEndPct) : 0;
    const fallbackSpanPct = Math.max(0, sceneEndPct - bodyStartPct);
    const mapOffsetToVisual = (sourceOffset: number, spanDuration: number, sourceSceneId?: string) => {
        const mapped = bodyMediaSlices.length > 0
            ? mapSourceOffsetToBodyTimeline(bodyMediaSlices, sourceOffset, spanDuration, sourceSceneId)
            : null;
        if (bodyMediaSlices.length > 0) {
            if (!mapped) return { leftPct: bodyStartPct, widthPct: 0, inRange: false };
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

    const resolveTargetMaxOffset = (spanDuration: number, offsetNow: number, sourceSceneId?: string) => {
        if (sourceSceneId && waveformDraft?.scenes?.length) {
            const linkedDur = waveformDraft.scenes.find((s) => s.id === sourceSceneId)?.mediaDuration;
            if (linkedDur && linkedDur > 0) return Math.max(0, linkedDur - spanDuration);
            return Math.max(offsetNow, spanDuration);
        }
        return Math.max(0, clipDuration - spanDuration);
    };

    const hookMax = resolveTargetMaxOffset(hookDuration, hookOffset, hookSourceSceneId);
    const hookVis = mapOffsetToVisual(hookOffset, hookDuration, hookSourceSceneId);

    const rehookMax = resolveTargetMaxOffset(rehookDuration, rehookOffset, rehookSourceSceneId);
    const rehookVis = mapOffsetToVisual(rehookOffset, rehookDuration, rehookSourceSceneId);

    const isOutroActive = outroPct > 0 && pct >= 100 - outroPct;
    const activeSegIdx = isOutroActive
        ? -1
        : sceneMarkers.findIndex((m, idx) => {
            const nextPct = sceneMarkers[idx + 1]?.percent ?? (outroPct > 0 ? 100 - outroPct : 100);
            return pct >= m.percent && (pct < nextPct || (outroPct === 0 && idx === sceneMarkers.length - 1 && pct === 100));
        });

    const canDragAnyBody = bodyMediaSlices.length > 0 || clipDuration > 0;
    const startHandleDrag = (e: React.PointerEvent<HTMLButtonElement>, target: "hook" | "rehook") => {
        if (!isPrimaryPointer(e) || handleDragRef.current || isDragging || !canDragAnyBody) return;
        e.stopPropagation();
        e.preventDefault();
        safeSetPointerCapture(e.currentTarget, e.pointerId);
        const trackRect = trackRef.current?.getBoundingClientRect();
        const trackLeft = trackRect?.left ?? 0;
        const trackWidth = Math.max(1, trackRect?.width ?? 1);
        const startOffset = target === "hook" ? hookOffset : rehookOffset;
        const startSourceSceneId = target === "hook" ? hookSourceSceneId : rehookSourceSceneId;
        const spanDuration = target === "hook" ? hookDuration : rehookDuration;
        const startVis = mapOffsetToVisual(startOffset, spanDuration, startSourceSceneId);
        const anchorX = trackLeft + (clamp(startVis.leftPct, 2, 98) / 100) * trackWidth;
        handleDragRef.current = {
            target,
            pointerId: e.pointerId,
            startX: e.clientX,
            trackLeft,
            trackWidth,
            grabOffsetPx: clamp(e.clientX - anchorX, -14, 14),
            startOffset,
            maxOff: Math.max(0, clipDuration - spanDuration),
            spanDuration,
            lastSent: startOffset,
            lastSourceSceneId: startSourceSceneId,
            moved: false,
        };
        setDragTarget(target);
        onHookDragStart?.(target);
        updateHoverDom(startVis.leftPct, startOffset, target, startSourceSceneId);
    };

    const moveHandleDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
        const drag = handleDragRef.current;
        if (!drag || e.pointerId !== drag.pointerId || !canDragAnyBody) return;
        e.stopPropagation();
        if (Math.abs(e.clientX - drag.startX) > 2) drag.moved = true;
        if (!drag.moved) return;
        const targetPct = clamp(((e.clientX - drag.grabOffsetPx - drag.trackLeft) / drag.trackWidth) * 100, 0, sceneEndPct);
        let nextOffset: number;
        let nextSourceSceneId: string | undefined;
        if (bodyMediaSlices.length > 0) {
            const targetTimeline = (targetPct / 100) * safeDuration;
            const hit = mapBodyTimelineToHookTarget(bodyMediaSlices, targetTimeline, drag.maxOff, drag.spanDuration, rationalFps, waveformDraft?.scenes);
            nextOffset = hit ? hit.offset : drag.lastSent;
            nextSourceSceneId = hit ? hit.sourceSceneId : drag.lastSourceSceneId;
        } else {
            const fallbackRatio = fallbackSpanPct > 0 ? clamp((targetPct - bodyStartPct) / fallbackSpanPct, 0, 1) : 0;
            const rawFallback = fallbackRatio * clipDuration;
            nextOffset = clamp(rationalFps ? quantizeToFrame(rawFallback, rationalFps) : round2(rawFallback), 0, drag.maxOff);
            nextSourceSceneId = undefined;
        }
        if (nextOffset !== drag.lastSent || nextSourceSceneId !== drag.lastSourceSceneId) {
            drag.lastSent = nextOffset;
            drag.lastSourceSceneId = nextSourceSceneId;
            if (drag.target === "hook") {
                if (onChangeHookTarget) onChangeHookTarget(nextOffset, nextSourceSceneId);
                else onChangeHookOffset?.(nextOffset);
            } else {
                if (onChangeRehookTarget) onChangeRehookTarget(nextOffset, nextSourceSceneId);
                else onChangeRehookOffset?.(nextOffset);
            }
            updateHoverDom(mapOffsetToVisual(nextOffset, drag.spanDuration, nextSourceSceneId).leftPct, nextOffset, drag.target, nextSourceSceneId);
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
            onHookDragEnd(drag.target);
        } else if (!drag.moved) {
            if (drag.target === "hook") onPreviewHook?.();
            else onPreviewRehook?.();
        }
    };

    const handleItems = showHookHandles && canDragAnyBody
        ? [
            ...(!hookStandaloneMedia && hookDuration > 0 && !waveformDraft?.scenes?.[0]?.hidden ? [{
                role: "hook" as const,
                label: "01. Hook",
                offset: hookOffset,
                maxOff: hookMax,
                leftPct: hookVis.leftPct,
                widthPct: hookVis.widthPct,
                inRange: hookVis.inRange,
                onChange: (next: number) => (onChangeHookTarget ? onChangeHookTarget(next, hookSourceSceneId) : onChangeHookOffset?.(next)),
                onPreview: onPreviewHook,
            }] : []),
            ...(rehookDuration > 0 && !rehookStandaloneMedia ? [{
                role: "rehook" as const,
                label: "02. Re-Hook",
                offset: rehookOffset,
                maxOff: rehookMax,
                leftPct: rehookVis.leftPct,
                widthPct: rehookVis.widthPct,
                inRange: rehookVis.inRange,
                onChange: (next: number) => (onChangeRehookTarget ? onChangeRehookTarget(next, rehookSourceSceneId) : onChangeRehookOffset?.(next)),
                onPreview: onPreviewRehook,
            }] : []),
        ]
        : [];

    const hasHandles = handleItems.length > 0;
    const waveformKey = waveformDraft
        ? `${(waveformDraft.scenes || []).map((s) => `${s.id}:${s.duration}:${s.clipStartOffset ?? ''}:${s.hookSourceSceneId ?? ''}:${s.mediaType ?? ''}:${s.mediaUrl ? 1 : 0}:${s.muteAudio ? 1 : 0}:${s.hidden ? 1 : 0}`).join('|')}|${waveformDraft.videoDuration ?? ''}|${clipDuration}|${waveformDraft.isMuted ? 1 : 0}|${waveformDraft.enableOutro ? `${waveformDraft.outroDuration}:${waveformDraft.outroAudioCarry ? `${waveformDraft.outroAudioFade ?? 'fade-1.5'}:${waveformDraft.outroAudioDuration ?? ''}` : 0}` : 0}`
        : "";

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
                aria-valuemax={round1(safeDuration)}
                aria-valuenow={round1(currentTime)}
                aria-valuetext={`${formatTimecode(currentTime)} of ${formatTimecode(safeDuration)}`}
                tabIndex={0}
                onKeyDown={(e) => {
                    const live = isPlaying && liveClock ? clamp(liveClock.getTime(), 0, safeDuration) : currentTime;
                    const next = resolveSliderKeyValue(e, live, 0, safeDuration, 1, 5);
                    if (next === null) return;
                    e.preventDefault();
                    if (Math.abs(next - live) > 0.001) onJumpToTime(next);
                }}
                {...scrub.handlers}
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

                    {waveformDraft && audioPeaks?.length ? (
                        <TimelineWaveformCanvas
                            peaks={audioPeaks}
                            waveformKey={waveformKey}
                            color="rgba(209, 168, 75, 0.28)"
                            sampleBars={(barCount) => sampleMasterTimelineWaveform(waveformDraft, audioPeaks, barCount)}
                        />
                    ) : null}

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
                    <TimelineKeyframeTrack keyframes={keyframes} rangeStart={0} rangeDuration={safeDuration} currentTime={currentTime} fps={rationalFps} isPlaying={isPlaying} size={10} zIndex={4} onJump={onJumpToTime} />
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
                        aria-valuemax={round1(h.maxOff)}
                        aria-valuenow={round1(h.offset)}
                        aria-valuetext={formatCentisecondTimecode(h.offset)}
                        draggable={false}
                        aria-label={`${h.label} in-point at ${formatCentisecondTimecode(h.offset)}. Drag or press arrow keys to adjust, Enter to preview.`}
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
                            const keyStep = rationalFps ? frameDurationSec(rationalFps) : 0.04;
                            const next = resolveSliderKeyValue(e, h.offset, 0, h.maxOff, keyStep, 1);
                            if (next === null) return;
                            e.preventDefault();
                            e.stopPropagation();
                            const snapped = rationalFps ? quantizeToFrame(next, rationalFps) : round2(next);
                            if (Math.abs(snapped - h.offset) > 1e-6) h.onChange?.(snapped);
                        }}
                        title={h.inRange
                            ? `Drag to move ${h.label} in-point (${formatCentisecondTimecode(h.offset)}) or click to preview`
                            : `${h.label} in-point (${formatCentisecondTimecode(h.offset)}) is outside trimmed body — drag to snap onto timeline or click to preview`}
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
};
