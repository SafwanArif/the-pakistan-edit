"use client";

import React, { useEffect, useRef, useState } from "react";
import { formatPreciseTimecode, parseTimeInput } from "@/types/news";
import { useBufferedInput } from "../hooks/useBufferedInput";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { ScrubPillSlider } from "./ScrubPillSlider";

/** Tracks whether the live playhead frame is currently zoomed out (<100% 4:5 letterbox), syncing via `liveClock` during playback. */
export const useLiveLetterbox = (
    isLetterboxActive: boolean,
    isPlaying: boolean,
    liveClock: LivePlaybackClock | undefined,
    enabled: boolean
): boolean => {
    const [liveOverride, setLiveOverride] = useState<boolean | null>(null);
    const [prevPlaying, setPrevPlaying] = useState(isPlaying);
    const [prevEnabled, setPrevEnabled] = useState(enabled);
    const [prevLetterbox, setPrevLetterbox] = useState(isLetterboxActive);
    if (isPlaying !== prevPlaying || enabled !== prevEnabled || isLetterboxActive !== prevLetterbox) {
        setPrevPlaying(isPlaying);
        setPrevEnabled(enabled);
        setPrevLetterbox(isLetterboxActive);
        setLiveOverride(null);
    }
    useEffect(() => {
        if (!isPlaying || !enabled || !liveClock) return;
        return liveClock.subscribe((frame) => {
            if (frame.isLetterbox === undefined) return;
            const next = frame.isLetterbox;
            setLiveOverride((prev) => (prev === next ? prev : next));
        });
    }, [isPlaying, enabled, liveClock]);
    return isPlaying && enabled && liveOverride !== null ? liveOverride : isLetterboxActive;
};

const CONTAIN_ZOOM_OPTIONS = [
    { label: 'CONTAIN', val: 0, title: 'Contain: preserve the full 4:5 frame (0%)' },
    { label: 'FILL', val: 100, title: 'Fill: cover the 4:5 frame edge to edge (100%)' },
];
const PAN_SNAP_OPTIONS = [
    { label: 'LEFT', val: 0, title: 'Snap Pan Left (0%)' },
    { label: 'CTR', val: 50, title: 'Snap Pan Center (50%)' },
    { label: 'RIGHT', val: 100, title: 'Snap Pan Right (100%)' },
];
const POS_Y_SNAP_OPTIONS = [
    { label: 'BTM', val: 0, title: 'Snap to Bottom edge (0%)' },
    { label: 'CTR', val: 50, title: 'Snap to Vertical Center (50%)' },
    { label: 'TOP', val: 100, title: 'Snap to Top edge (100%)' },
];
const PAN_Y_SNAP_OPTIONS = [
    { label: 'TOP', val: 0, title: 'Snap Vertical Pan to Top edge (0%)' },
    { label: 'CTR', val: 50, title: 'Snap Vertical Pan to Center (50%)' },
    { label: 'BTM', val: 100, title: 'Snap Vertical Pan to Bottom edge (100%)' },
];

export const KeyDiamondGlyph: React.FC<{ kind: 'snap' | 'glide' }> = ({ kind }) => (
    <span aria-hidden="true" className="tpe-key-diamond" data-kind={kind} />
);

export const SnapCap: React.FC<{
    ariaLabel: string;
    value: number;
    options: { label: string; val: number; title: string }[];
    disabled?: boolean;
    disabledTitle?: string;
    onSelect: (val: number) => void;
}> = ({ ariaLabel, value, options, disabled = false, disabledTitle, onSelect }) => (
    <div
        className="tpe-mode-cluster tpe-snap-cap"
        role="group"
        aria-label={ariaLabel}
        data-disabled={disabled || undefined}
        style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}
    >
        {options.map((opt) => {
            const active = Math.round(value) === opt.val;
            return (
                <button
                    key={opt.label}
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    onClick={() => { if (!disabled && !active) onSelect(opt.val); }}
                    className="tpe-mode-btn tpe-snap-cap-btn"
                    data-active={active}
                    title={disabled && disabledTitle ? disabledTitle : opt.title}
                >
                    {opt.label}
                </button>
            );
        })}
    </div>
);

interface FramingControlTrioProps {
    isTopBox45: boolean;
    isLetterboxActive: boolean;
    canPanX: boolean;
    canPanY?: boolean;
    zoom: number;
    posX: number;
    posY: number;
    panY?: number;
    zoomMin: number;
    zoomMax: number;
    accentColor?: string;
    pillWidth?: string;
    colClassName?: string;
    zoomTitle?: string;
    panTitle?: string;
    posYTitle?: string;
    panYTitle?: string;
    padNon45Zoom?: boolean;
    resetKey?: string | number;
    onZoomChange: (val: number) => void;
    onPanChange: (val: number) => void;
    onPosYChange: (val: number) => void;
    onPanYChange?: (val: number) => void;
}

const PAN_LOCKED_HINT = "Zoom in to unlock horizontal pan";

/** Shared ZOOM / PAN X / POS Y / PAN Y framing slider trio with SnapCaps, pan-slack lock awareness, and Alt+Click default reset. */
export const FramingControlTrio: React.FC<FramingControlTrioProps> = ({
    isTopBox45,
    isLetterboxActive,
    canPanX,
    canPanY = false,
    zoom,
    posX,
    posY,
    panY = 50,
    zoomMin,
    zoomMax,
    accentColor = "var(--ui-accent)",
    pillWidth = "112px",
    colClassName = "tpe-flex-col tpe-kf-col",
    zoomTitle,
    panTitle,
    posYTitle = "4:5 vertical position (0% = bottom, 50% = center, 100% = top)",
    panYTitle = "Vertical pan inside zoomed frame (0% = top, 50% = center, 100% = bottom)",
    padNon45Zoom = false,
    resetKey,
    onZoomChange,
    onPanChange,
    onPosYChange,
    onPanYChange,
}) => (
    <>
        <div className={colClassName}>
            {isTopBox45 ? (
                <SnapCap ariaLabel="4:5 Contain zoom snap" value={zoom} options={CONTAIN_ZOOM_OPTIONS} onSelect={onZoomChange} />
            ) : padNon45Zoom ? (
                <div aria-hidden="true" className="tpe-framing-spacer" />
            ) : null}
            <ScrubPillSlider
                label="ZOOM"
                value={zoom}
                min={zoomMin}
                max={zoomMax}
                defaultValue={zoomMin}
                accentColor={accentColor}
                width={pillWidth}
                height="20px"
                resetKey={resetKey}
                title={zoomTitle}
                onChange={onZoomChange}
            />
        </div>
        <div className={colClassName}>
            <SnapCap
                ariaLabel="Horizontal pan snap"
                value={posX}
                options={PAN_SNAP_OPTIONS}
                disabled={!canPanX}
                disabledTitle={PAN_LOCKED_HINT}
                onSelect={onPanChange}
            />
            <ScrubPillSlider
                label="PAN X"
                value={posX}
                min={0}
                max={100}
                defaultValue={50}
                disabled={!canPanX}
                accentColor={accentColor}
                width={pillWidth}
                height="20px"
                resetKey={resetKey}
                title={canPanX ? panTitle : PAN_LOCKED_HINT}
                onChange={onPanChange}
            />
        </div>
        {isLetterboxActive ? (
            <div className={colClassName}>
                <SnapCap ariaLabel="Vertical position snap" value={posY} options={POS_Y_SNAP_OPTIONS} onSelect={onPosYChange} />
                <ScrubPillSlider
                    label="POS Y"
                    value={posY}
                    min={0}
                    max={100}
                    defaultValue={100}
                    accentColor={accentColor}
                    width={pillWidth}
                    height="20px"
                    resetKey={resetKey}
                    title={posYTitle}
                    onChange={onPosYChange}
                />
            </div>
        ) : canPanY && onPanYChange ? (
            <div className={colClassName}>
                <SnapCap ariaLabel="Vertical pan snap" value={panY} options={PAN_Y_SNAP_OPTIONS} onSelect={onPanYChange} />
                <ScrubPillSlider
                    label="PAN Y"
                    value={panY}
                    min={0}
                    max={100}
                    defaultValue={50}
                    accentColor={accentColor}
                    width={pillWidth}
                    height="20px"
                    resetKey={resetKey}
                    title={panYTitle}
                    onChange={onPanYChange}
                />
            </div>
        ) : null}
    </>
);

export const KeyframeTimeChip: React.FC<{
    prefix: string;
    time: number;
    active: boolean;
    accentColor: string;
    title: string;
    resetKey?: string | number;
    canNudgeNext?: boolean;
    onSelect?: () => void;
    onCommitTime?: (nextTime: number) => void;
    onNudgeTime?: (deltaFrames: number) => void;
}> = ({ prefix, time, active, accentColor, title, resetKey, canNudgeNext = true, onSelect, onCommitTime, onNudgeTime }) => {
    const timeBtnRef = useRef<HTMLButtonElement>(null);
    const scheduleFocus = useSafeRaf();
    const buffered = useBufferedInput({
        resetKey,
        onCommit: (raw) => {
            const parsed = parseTimeInput(raw);
            if (parsed !== null && Math.abs(parsed - time) > 0.0001) onCommitTime?.(parsed);
        },
        onExit: () => scheduleFocus(() => timeBtnRef.current?.focus()),
    });

    const accentVar = { "--chip-accent": accentColor } as React.CSSProperties;

    if (buffered.isEditing && onCommitTime) {
        return (
            <input
                {...buffered.baseInputProps}
                autoFocus
                aria-label={`${prefix} timestamp`}
                className="tpe-tabular-nums tpe-kf-chip-input"
                style={accentVar}
                value={buffered.draftText ?? ""}
                onFocus={buffered.handleFocus}
            />
        );
    }

    const formatted = formatPreciseTimecode(time);

    return (
        <div className="tpe-flex-row tpe-tabular-nums tpe-kf-chip" data-active={active} style={accentVar}>
            {onSelect ? (
                <button
                    type="button"
                    aria-pressed={active}
                    onClick={onSelect}
                    title={title}
                    className="tpe-kf-chip-btn"
                >
                    {prefix}
                </button>
            ) : (
                <span title={title}>{prefix}</span>
            )}
            <span className="tpe-kf-chip-at" aria-hidden="true">@</span>
            {onCommitTime ? (
                <button
                    ref={timeBtnRef}
                    type="button"
                    aria-label={`Edit ${prefix} timestamp`}
                    onClick={() => buffered.startEdit(formatted)}
                    title="Click to edit timestamp"
                    className="tpe-kf-chip-time"
                >
                    {formatted}
                </button>
            ) : (
                <span className="tpe-kf-chip-time-static">{formatted}</span>
            )}
            {onNudgeTime && (
                <>
                    <button
                        type="button"
                        disabled={time <= 0.0005}
                        aria-label={`Nudge ${prefix} keyframe back one frame`}
                        onClick={() => onNudgeTime(-1)}
                        title="Nudge back one frame"
                        className="tpe-kf-chip-nudge"
                    >
                        ‹
                    </button>
                    <button
                        type="button"
                        disabled={!canNudgeNext}
                        aria-label={`Nudge ${prefix} keyframe forward one frame`}
                        onClick={() => onNudgeTime(1)}
                        title="Nudge forward one frame"
                        className="tpe-kf-chip-nudge"
                    >
                        ›
                    </button>
                </>
            )}
        </div>
    );
};
