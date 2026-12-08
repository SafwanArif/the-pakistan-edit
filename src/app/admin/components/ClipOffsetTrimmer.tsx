"use client";

import React from "react";
import Image from "next/image";
import { formatCentisecondTimecode, formatTimecode, parseTimeInput, round2 } from "@/types/news";
import { stopEventPropagation } from "../utils/domUtils";
import { useBufferedInput } from "../hooks/useBufferedInput";

type NudgeSpec = readonly [label: string, delta: number, title: string];

/** Shared Hook / Re-Hook glyph using the native Segoe UI Emoji PNG for desktop/mobile parity. */
export const HookGlyph: React.FC<{ role: 'hook' | 'rehook'; className?: string }> = ({ role, className }) => (
    <span className={className ? `tpe-hook-glyph ${className}` : "tpe-hook-glyph"} data-role={role}>
        <Image src="/assets/icons/hook-emoji.png" alt="" aria-hidden="true" width={16} height={16} unoptimized draggable={false} className="tpe-hook-glyph-img" />
    </span>
);

const MODE_LABELS = {
    hook: { title: <><HookGlyph role="hook" /> HOOK IN-POINT</>, cta: 'SET AS HOOK' },
    rehook: { title: <><HookGlyph role="rehook" /> RE-HOOK IN-POINT</>, cta: 'SET RE-HOOK' },
    setup: { title: '🎬 STORY CLIP START', cta: 'SET STORY START' },
    angle: { title: '🎬 ANGLE CLIP START', cta: 'SET ANGLE START' },
} as const;

interface ClipOffsetTrimmerProps {
    sceneIdx: number;
    mode: 'hook' | 'rehook' | 'setup' | 'angle';
    clipStartOffset?: number;
    sceneDuration: number;
    frameStepSec?: number;
    currentMediaTime: number;
    getLiveMediaTime?: () => number;
    isCardActive?: boolean;
    onSetOffset: (sceneIdx: number, nextOffset?: number, snapToStart?: boolean) => void;
}

/** Precision clip start-point trimmer for Hook, Re-Hook, Story, and custom-offset Angles. */
export const ClipOffsetTrimmer: React.FC<ClipOffsetTrimmerProps> = ({
    sceneIdx, mode, clipStartOffset, sceneDuration, frameStepSec = 1 / 30, currentMediaTime, getLiveMediaTime, isCardActive = false, onSetOffset,
}) => {
    const hasOffset = typeof clipStartOffset === "number" && Number.isFinite(clipStartOffset);
    const safeOffset = hasOffset ? Math.max(0, clipStartOffset) : 0;
    const safeFrameStep = Number.isFinite(frameStepSec) && frameStepSec > 0 ? frameStepSec : 1 / 30;
    const negNudges: readonly NudgeSpec[] = [['-1s', -1, 'Nudge -1s'], ['‹', -safeFrameStep, 'Nudge -1 frame']];
    const posNudges: readonly NudgeSpec[] = [['›', safeFrameStep, 'Nudge +1 frame'], ['+1s', 1, 'Nudge +1s']];
    const isHook = mode === 'hook' || mode === 'rehook';
    const showRangeEnd = isHook || mode === 'angle';
    const buffered = useBufferedInput({
        resetKey: `${sceneIdx}:${hasOffset}`,
        onCommit: (raw) => {
            const parsed = parseTimeInput(raw);
            if (parsed !== null && Math.abs(parsed - safeOffset) > 0.0005) onSetOffset(sceneIdx, round2(parsed), true);
        },
    });

    const renderNudges = (nudges: readonly NudgeSpec[]) =>
        nudges.map(([label, delta, tip]) => (
            <button
                key={label}
                type="button"
                disabled={delta < 0 && safeOffset <= 0}
                aria-label={tip}
                title={tip}
                className="tpe-asset-btn tpe-offset-nudge-btn"
                onClick={() => {
                    let next = round2(Math.max(0, safeOffset + delta));
                    if (next === safeOffset && (delta > 0 || safeOffset > 0)) {
                        next = round2(Math.max(0, safeOffset + Math.sign(delta) * 0.01));
                    }
                    if (next !== safeOffset) onSetOffset(sceneIdx, next, true);
                }}
            >
                {label}
            </button>
        ));

    return (
        <div onClick={stopEventPropagation} className="tpe-dashed-card" data-active={isCardActive} data-elevated={hasOffset}>
            <div className="tpe-row-between">
                <span className="tpe-flex-row tpe-kicker tpe-offset-label" data-tone="accent">{MODE_LABELS[mode].title}</span>
                {hasOffset && (
                    <button
                        type="button"
                        aria-label="Reset clip start offset to 00:00.00"
                        title="Reset to clip start (00:00.00)"
                        className="tpe-asset-btn tpe-icon-btn"
                        data-size="xs"
                        onClick={() => { buffered.clearEdit(); onSetOffset(sceneIdx, undefined, true); }}
                    >
                        ↺
                    </button>
                )}
            </div>

            <div className="tpe-row-between tpe-offset-controls">
                {hasOffset ? (
                    <div className="tpe-offset-nudges">
                        {renderNudges(negNudges)}
                        <input
                            {...buffered.baseInputProps}
                            aria-label="Clip start offset timecode"
                            title="Type seconds (e.g. 19.75) or MM:SS.dd (e.g. 00:19.75)"
                            className="tpe-tabular-nums tpe-offset-input"
                            value={buffered.draftText ?? formatCentisecondTimecode(safeOffset)}
                            onFocus={(e) => buffered.handleFocus(e, formatCentisecondTimecode(safeOffset))}
                        />
                        {renderNudges(posNudges)}
                    </div>
                ) : (
                    <>
                        <button
                            type="button"
                            className="tpe-nav-btn tpe-tabular-nums tpe-offset-set-btn"
                            title="Capture the current monitor timestamp as the start point"
                            onClick={() => {
                                const liveT = getLiveMediaTime ? getLiveMediaTime() : currentMediaTime;
                                onSetOffset(sceneIdx, Number.isFinite(liveT) ? liveT : 0, true);
                            }}
                        >
                            🎯 {MODE_LABELS[mode].cta} ({formatTimecode(currentMediaTime)})
                        </button>
                        <span className="tpe-hint" data-italic="true">Scrub monitor & click Set</span>
                    </>
                )}
            </div>

            {hasOffset && (
                <div className="tpe-hint tpe-tabular-nums">
                    {isHook ? 'Hook clip:' : 'Starts at:'} <strong>{formatCentisecondTimecode(safeOffset)}</strong>
                    {showRangeEnd && <> → <strong>{formatCentisecondTimecode(safeOffset + sceneDuration)}</strong></>}
                </div>
            )}
        </div>
    );
};
