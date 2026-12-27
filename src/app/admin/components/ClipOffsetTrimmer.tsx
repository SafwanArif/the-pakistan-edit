"use client";

import React, { useRef, useState } from "react";
import Image from "next/image";
import {
    clamp, formatCentisecondTimecode, formatTimecode, parseTimeInput,
    rationalFromFloat, rationalToFloat, stepFrame, stepSubFrame, type SourceFrameIndex,
} from "@/types/news";
import { roundUs } from "@/utils/primitives";
import { useBufferedInput } from "../hooks/useBufferedInput";
import { useLiveClockEffect } from "../hooks/useTimelinePrimitives";
import { setTextFast } from "../utils/domUtils";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { SegmentedControl } from "./StudioPrimitives";

type NudgeSpec = readonly [label: string, kind: 'frame' | 'subframe', delta: number, title: string];

const formatExactTimeTooltip = (sec: number, fpsFloat: number, label: string): string => {
    const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const mins = Math.floor(safe / 60);
    const rem = safe - mins * 60;
    const remStr = rem.toFixed(3).padStart(6, '0');
    const exactFrames = (safe * fpsFloat).toFixed(2);
    const fpsStr = Number.isInteger(fpsFloat) ? String(fpsFloat) : fpsFloat.toFixed(3);
    return `${String(mins).padStart(2, '0')}:${remStr}s (${exactFrames}f @ ${fpsStr}fps) — ${label}`;
};

/** Shared Hook / Re-Hook glyph using the native Segoe UI Emoji PNG for desktop/mobile parity. */
export const HookGlyph: React.FC<{ role: 'hook' | 'rehook'; className?: string }> = ({ role, className }) => (
    <span className={className ? `tpe-hook-glyph ${className}` : "tpe-hook-glyph"} data-role={role}>
        <Image src="/assets/icons/hook-emoji.png" alt="" aria-hidden="true" width={16} height={16} draggable={false} className="tpe-hook-glyph-img" />
    </span>
);

const CLIP_META = {
    hook: { title: <><HookGlyph role="hook" /> CLIP</>, startCta: 'SET AS HOOK' },
    rehook: { title: <><HookGlyph role="rehook" /> CLIP</>, startCta: 'SET RE-HOOK' },
    setup: { title: '🎬 CLIP', startCta: 'SET START' },
    angle: { title: '🎬 CLIP', startCta: 'SET START' },
} as const;

interface ClipOffsetTrimmerProps {
    sceneIdx: number;
    mode: 'hook' | 'rehook' | 'setup' | 'angle';
    clipStartOffset?: number;
    mediaStart?: number;
    sceneDuration: number;
    clipDuration?: number;
    maxDuration?: number;
    frameStepSec?: number;
    sourceFrameIndex?: SourceFrameIndex;
    currentMediaTime: number;
    getLiveMediaTime?: () => number;
    liveClock?: LivePlaybackClock;
    isPlaying?: boolean;
    isCardActive?: boolean;
    onSetOffset: (sceneIdx: number, nextOffset?: number, snapToStart?: boolean) => void;
    onSetSceneDuration?: (sceneIdx: number, nextDuration: number, snapToEnd?: boolean) => void;
}

const DEFAULT_FRAME_STEP_SEC = 1 / 30;

/** Unified precision clip START / END point trimmer (mirrors Fade IN / OUT control). */
export const ClipOffsetTrimmer: React.FC<ClipOffsetTrimmerProps> = ({
    sceneIdx, mode, clipStartOffset, mediaStart, sceneDuration, clipDuration = 0, maxDuration = 600,
    frameStepSec = DEFAULT_FRAME_STEP_SEC, sourceFrameIndex, currentMediaTime, getLiveMediaTime, liveClock, isPlaying = false, isCardActive = false, onSetOffset, onSetSceneDuration,
}) => {
    const startSetSpanRef = useRef<HTMLSpanElement>(null);
    const endSetSpanRef = useRef<HTMLSpanElement>(null);
    const lastTcRef = useRef("");
    const [side, setSide] = useState<'start' | 'end'>('start');
    const isStart = side === 'start';
    const hasOffset = typeof clipStartOffset === "number" && Number.isFinite(clipStartOffset);
    useLiveClockEffect(isPlaying && (!isStart || !hasOffset), liveClock, (_frame, force) => {
        const liveMedia = getLiveMediaTime ? getLiveMediaTime() : currentMediaTime;
        const formatted = formatTimecode(liveMedia);
        if (!force && formatted === lastTcRef.current) return;
        lastTcRef.current = formatted;
        setTextFast(startSetSpanRef.current, `🎯 ${CLIP_META[mode].startCta} (${formatted})`);
        setTextFast(endSetSpanRef.current, `🎯 SET END (${formatted})`);
    }, () => { lastTcRef.current = ""; });
    const safeOffset = hasOffset ? Math.max(0, clipStartOffset) : 0;
    const safeMediaStart = typeof mediaStart === "number" && Number.isFinite(mediaStart) && mediaStart >= 0 ? mediaStart : safeOffset;
    const safeDuration = Number.isFinite(sceneDuration) && sceneDuration > 0 ? sceneDuration : 2;
    const safeFrameStep = Number.isFinite(frameStepSec) && frameStepSec > 0 ? frameStepSec : 1 / 30;
    const rationalFps = rationalFromFloat(1 / safeFrameStep, 30);
    const fpsFloat = rationalToFloat(rationalFps);
    const quarterMs = ((1000 / fpsFloat) / 4).toFixed(1);
    const isHook = mode === 'hook' || mode === 'rehook';

    const currentEnd = roundUs(safeMediaStart + safeDuration);
    const minEnd = roundUs(safeMediaStart + 2);
    const maxEnd = roundUs(safeMediaStart + Math.max(2, maxDuration));
    const canFitClip = !isHook && Number.isFinite(clipDuration) && clipDuration > 0;
    const fitRemainingDur = canFitClip ? Math.max(2, Math.floor((clipDuration - safeMediaStart) * 10 + 1e-6) / 10) : safeDuration;
    const canFitNow = canFitClip && Boolean(onSetSceneDuration) && Math.abs(safeDuration - fitRemainingDur) >= 0.15;
    const isEndCustomized = isHook ? Math.abs(safeDuration - 4) >= 0.1 : canFitNow;

    const startBuffered = useBufferedInput({
        resetKey: `${sceneIdx}:start:${hasOffset}`,
        onCommit: (raw) => {
            const parsed = parseTimeInput(raw);
            if (parsed === null) return;
            const next = Math.max(0, roundUs(parsed));
            if (Math.abs(next - safeOffset) > 0.0005) onSetOffset(sceneIdx, next, true);
        },
    });
    const endBuffered = useBufferedInput({
        resetKey: `${sceneIdx}:end:${safeMediaStart}`,
        onCommit: (raw) => {
            const parsed = parseTimeInput(raw);
            if (parsed === null || !onSetSceneDuration) return;
            const nextDur = clamp(roundUs(parsed - safeMediaStart), 2, maxDuration);
            if (Math.abs(nextDur - safeDuration) > 0.0005) onSetSceneDuration(sceneIdx, nextDur, true);
        },
    });

    const negNudges: readonly NudgeSpec[] = [
        ['‹', 'frame', -1, 'Nudge -1 frame (snaps video & audio to native frame)'],
        ['-¼', 'subframe', -1, `Audio micro-nudge -¼ frame (~${quarterMs}ms)`],
    ];
    const posNudges: readonly NudgeSpec[] = [
        ['+¼', 'subframe', 1, `Audio micro-nudge +¼ frame (~${quarterMs}ms)`],
        ['›', 'frame', 1, 'Nudge +1 frame (snaps video & audio to native frame)'],
    ];

    const renderNudges = (
        nudges: readonly NudgeSpec[],
        currentVal: number,
        minVal: number,
        maxVal: number,
        onStep: (nextVal: number) => void
    ) =>
        nudges.map(([label, kind, delta, tip]) => (
            <button
                key={label}
                type="button"
                disabled={(delta < 0 && currentVal <= minVal) || (delta > 0 && currentVal >= maxVal)}
                aria-label={tip}
                title={tip}
                className="tpe-asset-btn tpe-offset-nudge-btn"
                onClick={() => {
                    const next = kind === 'frame'
                        ? clamp(roundUs(stepFrame(currentVal, delta, rationalFps, sourceFrameIndex)), minVal, maxVal)
                        : clamp(roundUs(stepSubFrame(currentVal, delta, rationalFps, 4)), minVal, maxVal);
                    if (Math.abs(next - currentVal) > 1e-7) onStep(next);
                }}
            >
                {label}
            </button>
        ));

    const sideOptions = [
        { id: 'start' as const, label: 'START', selected: isStart, on: hasOffset, title: 'Set clip in-point (Start)' },
        { id: 'end' as const, label: 'END', selected: !isStart, on: isEndCustomized, title: 'Set clip out-point (End)' },
    ];

    return (
        <div className="tpe-dashed-card" data-active={isCardActive} data-elevated={isStart ? hasOffset : isEndCustomized}>
            <div className="tpe-row-between tpe-fade-header">
                <div className="tpe-flex-row tpe-fade-head-left">
                    <span className="tpe-flex-row tpe-kicker tpe-offset-label" data-tone="accent">{CLIP_META[mode].title}</span>
                    <SegmentedControl
                        ariaLabel="Clip point side"
                        value={side}
                        options={sideOptions.map((opt) => ({
                            value: opt.id,
                            label: (
                                <>
                                    {opt.label}
                                    <span aria-hidden="true" className="tpe-fade-dot" data-on={opt.on} data-selected={opt.selected} />
                                </>
                            ),
                            title: opt.title,
                        }))}
                        onChange={setSide}
                        className="tpe-mode-cluster tpe-fade-side-cluster"
                        buttonClassName="tpe-mode-btn tpe-fade-side-btn"
                    />
                </div>
                {isStart ? (
                    hasOffset && (
                        <button
                            type="button"
                            aria-label="Reset clip start offset to 00:00.00"
                            title="Reset to clip start (00:00.00)"
                            className="tpe-asset-btn tpe-icon-btn"
                            data-size="xs"
                            onClick={() => { startBuffered.clearEdit(); onSetOffset(sceneIdx, undefined, true); }}
                        >
                            ↺
                        </button>
                    )
                ) : (
                    canFitNow && (
                        <button
                            type="button"
                            aria-label={`Fit clip end to remaining clip (${formatTimecode(fitRemainingDur)})`}
                            title={`Fit scene duration to remaining clip (${formatTimecode(fitRemainingDur)})`}
                            className="tpe-asset-btn tpe-icon-btn"
                            data-size="xs"
                            onClick={() => { endBuffered.clearEdit(); onSetSceneDuration?.(sceneIdx, fitRemainingDur, true); }}
                        >
                            ↺
                        </button>
                    )
                )}
            </div>

            {isStart ? (
                <>
                    <div className="tpe-row-between tpe-offset-controls">
                        {hasOffset ? (
                            <div className="tpe-offset-nudges">
                                {renderNudges(negNudges, safeOffset, 0, Number.POSITIVE_INFINITY, (next) => onSetOffset(sceneIdx, next, true))}
                                <input
                                    {...startBuffered.baseInputProps}
                                    aria-label="Clip start offset timecode"
                                    title={formatExactTimeTooltip(safeOffset, fpsFloat, 'Type seconds (e.g. 19.754) or MM:SS.ddd')}
                                    className="tpe-tabular-nums tpe-offset-input"
                                    value={startBuffered.draftText ?? formatCentisecondTimecode(safeOffset)}
                                    onFocus={(e) => startBuffered.handleFocus(e, formatCentisecondTimecode(safeOffset))}
                                />
                                {renderNudges(posNudges, safeOffset, 0, Number.POSITIVE_INFINITY, (next) => onSetOffset(sceneIdx, next, true))}
                            </div>
                        ) : (
                            <>
                                <button
                                    type="button"
                                    className="tpe-nav-btn tpe-tabular-nums tpe-offset-set-btn"
                                    title="Capture the current monitor timestamp as the clip start point"
                                    onClick={() => {
                                        const liveT = getLiveMediaTime ? getLiveMediaTime() : currentMediaTime;
                                        onSetOffset(sceneIdx, Number.isFinite(liveT) ? liveT : 0, true);
                                    }}
                                >
                                    <span ref={startSetSpanRef}>🎯 {CLIP_META[mode].startCta} ({formatTimecode(currentMediaTime)})</span>
                                </button>
                                <span className="tpe-hint" data-italic="true">Scrub monitor &amp; click Set</span>
                            </>
                        )}
                    </div>
                    {hasOffset && (
                        <div className="tpe-hint tpe-tabular-nums">
                            {isHook ? 'Range:' : 'Starts:'} <strong>{formatCentisecondTimecode(safeOffset)}</strong>
                            {(isHook || mode === 'angle') && <> → <strong>{formatCentisecondTimecode(currentEnd)}</strong></>}
                        </div>
                    )}
                </>
            ) : (
                <>
                    <div className="tpe-row-between tpe-offset-controls">
                        <div className="tpe-offset-nudges">
                            {renderNudges(negNudges, currentEnd, minEnd, maxEnd, (nextEnd) => {
                                onSetSceneDuration?.(sceneIdx, clamp(roundUs(nextEnd - safeMediaStart), 2, maxDuration), true);
                            })}
                            <input
                                {...endBuffered.baseInputProps}
                                aria-label="Clip end timecode"
                                title={formatExactTimeTooltip(currentEnd, fpsFloat, 'Type end timestamp (seconds or MM:SS.ddd)')}
                                className="tpe-tabular-nums tpe-offset-input"
                                value={endBuffered.draftText ?? formatCentisecondTimecode(currentEnd)}
                                onFocus={(e) => endBuffered.handleFocus(e, formatCentisecondTimecode(currentEnd))}
                            />
                            {renderNudges(posNudges, currentEnd, minEnd, maxEnd, (nextEnd) => {
                                onSetSceneDuration?.(sceneIdx, clamp(roundUs(nextEnd - safeMediaStart), 2, maxDuration), true);
                            })}
                        </div>
                    </div>
                    <div className="tpe-row-between tpe-clip-end-actions">
                        <button
                            type="button"
                            className="tpe-nav-btn tpe-tabular-nums tpe-offset-set-btn"
                            title="Capture the current monitor timestamp as the clip end point"
                            onClick={() => {
                                const liveT = getLiveMediaTime ? getLiveMediaTime() : currentMediaTime;
                                const nextDur = clamp(roundUs((Number.isFinite(liveT) ? liveT : currentEnd) - safeMediaStart), 2, maxDuration);
                                onSetSceneDuration?.(sceneIdx, nextDur, true);
                            }}
                        >
                            <span ref={endSetSpanRef}>🎯 SET END ({formatTimecode(currentMediaTime)})</span>
                        </button>
                        {canFitNow ? (
                            <button
                                type="button"
                                className="tpe-mode-btn tpe-tabular-nums tpe-offset-fit-btn"
                                title={`Fit duration to remaining clip (${formatTimecode(fitRemainingDur)})`}
                                onClick={() => onSetSceneDuration?.(sceneIdx, fitRemainingDur, true)}
                            >
                                FIT ({formatTimecode(fitRemainingDur)})
                            </button>
                        ) : (
                            <span className="tpe-hint tpe-tabular-nums">
                                <strong>{formatCentisecondTimecode(safeMediaStart)}</strong> → <strong>{formatCentisecondTimecode(currentEnd)}</strong>
                            </span>
                        )}
                    </div>
                </>
            )}
        </div>
    );
};
