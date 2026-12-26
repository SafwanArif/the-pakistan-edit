"use client";

import React, { useRef } from "react";
import {
    clamp,
    formatHeadingTimingLabel,
    resolveSceneHeadingTiming,
    round1,
    type HeadingTransitionStyle,
    type TimelineScene,
} from "@/types/news";
import { useBufferedInput } from "../hooks/useBufferedInput";
import { useLiveClockEffect } from "../hooks/useTimelinePrimitives";
import { setTextFast, stopEventPropagation } from "../utils/domUtils";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { useNativePopover } from "./EditorialTools";

interface SceneHeadingTimingPopoverProps {
    scene: TimelineScene;
    sceneLabel: string;
    isSceneActive: boolean;
    localTime: number;
    sceneStart?: number;
    liveClock?: LivePlaybackClock;
    onUpdate: (patch: Partial<TimelineScene>) => void;
}

const HEADING_TRANSITION_OPTIONS: { id: HeadingTransitionStyle; label: string; title: string }[] = [
    { id: "lift", label: "LIFT", title: "Editorial Lift: subtle 14px rise-in and -10px upward dissolve-out" },
    { id: "dissolve", label: "DISSOLVE", title: "Pure calm opacity dissolve in place (zero vertical travel)" },
    { id: "cut", label: "CUT", title: "Instant broadcast frame cut at IN/OUT" },
];

const OUT_PRESETS = [3, 4, 5] as const;

const TimingSecInput: React.FC<{
    ariaLabel: string;
    resetKey: string;
    valueText: string;
    placeholder?: string;
    title: string;
    onCommitNum: (val: number | undefined) => void;
}> = ({ ariaLabel, resetKey, valueText, placeholder, title, onCommitNum }) => {
    const buffered = useBufferedInput({
        resetKey,
        onCommit: (raw) => {
            const cleaned = raw.trim().replace(/s$/i, "").trim();
            if (!cleaned) {
                onCommitNum(undefined);
                return;
            }
            const parsed = Number(cleaned);
            if (Number.isFinite(parsed)) onCommitNum(parsed);
        },
    });
    return (
        <input
            {...buffered.baseInputProps}
            type="text"
            inputMode="decimal"
            aria-label={ariaLabel}
            placeholder={placeholder}
            title={title}
            value={buffered.draftText ?? valueText}
            onFocus={(e) => buffered.handleFocus(e, valueText)}
            className="tpe-tabular-nums tpe-heading-timing-input"
        />
    );
};

/** Compact per-scene popover for timing the Headline & Subheading independently of the Scene Card duration. */
export const SceneHeadingTimingPopover: React.FC<SceneHeadingTimingPopoverProps> = ({
    scene,
    sceneLabel,
    isSceneActive,
    localTime,
    sceneStart,
    liveClock,
    onUpdate,
}) => {
    const timingPop = useNativePopover();
    const sceneDur = Math.max(0.5, Number.isFinite(scene.duration) ? scene.duration : 4);
    const readLiveLocalTime = () => (
        liveClock && sceneStart !== undefined
            ? clamp(liveClock.getTime() - sceneStart, 0, sceneDur)
            : localTime
    );
    const outSnapRef = useRef<HTMLSpanElement>(null);
    useLiveClockEffect(isSceneActive && timingPop.open, liveClock, (frame) => {
        if (sceneStart === undefined) return;
        setTextFast(outSnapRef.current, `🎯 @ ${round1(clamp(frame.time - sceneStart, 0, sceneDur))}s`);
    });
    const timing = resolveSceneHeadingTiming(scene);
    const timingLabel = formatHeadingTimingLabel(scene);

    const setFullCard = () => onUpdate({ headingStart: undefined, headingEnd: undefined });

    const setTimedDefault = () => {
        if (timing.isTimed) return;
        const defaultOut = round1(Math.min(4.5, Math.max(0.5, sceneDur * 0.5)));
        onUpdate({
            headingStart: undefined,
            headingEnd: defaultOut < sceneDur - 0.1 ? defaultOut : round1(Math.max(0.2, sceneDur - 0.5)),
        });
    };

    const commitStart = (raw: number | undefined) => {
        const next = raw === undefined ? 0 : round1(clamp(raw, 0, Math.max(0, timing.end - 0.1)));
        onUpdate({ headingStart: next > 0.01 ? next : undefined });
    };

    const commitEnd = (raw: number | undefined) => {
        if (raw === undefined || raw >= sceneDur - 0.05) {
            onUpdate({ headingEnd: undefined });
            return;
        }
        onUpdate({ headingEnd: round1(clamp(raw, timing.start + 0.1, sceneDur)) });
    };

    const stepStart = (dir: -1 | 1, fine: boolean) => {
        const step = fine ? 0.1 : 0.5;
        commitStart(timing.start + dir * step);
    };

    const stepEnd = (dir: -1 | 1, fine: boolean) => {
        const step = fine ? 0.1 : 0.5;
        const base = timing.hasCustomEnd ? timing.end : sceneDur;
        commitEnd(base + dir * step);
    };

    return (
        <>
            <button
                type="button"
                popoverTarget={timingPop.popoverId}
                className="tpe-mode-btn tpe-scene-pill-btn tpe-tabular-nums"
                data-active={timing.isTimed || timingPop.open}
                aria-expanded={timingPop.open}
                aria-haspopup="dialog"
                style={timingPop.triggerStyle}
                title={timing.isTimed
                    ? `Heading & subheading window (${timingLabel}, ${timing.style.toUpperCase()}) — click to adjust`
                    : "Heading timing: FULL CARD — click to time an earlier IN/OUT transition"}
            >
                T {timingLabel}
            </button>
            <div
                id={timingPop.popoverId}
                popover="auto"
                role="dialog"
                aria-label={`${sceneLabel} heading timing`}
                onClick={stopEventPropagation}
                onKeyDown={stopEventPropagation}
                onToggle={timingPop.onToggle}
                data-anchor-pos="bottom-end"
                className="tpe-popover-surface tpe-heading-timing-pop"
                style={timingPop.popoverStyle}
            >
                {timingPop.open && (
                    <>
                        <div className="tpe-row-between tpe-heading-timing-head">
                            <span className="tpe-kicker">HEADING TIMING</span>
                            <div className="tpe-mode-cluster" role="group" aria-label="Heading timing mode">
                                <button
                                    type="button"
                                    aria-pressed={!timing.isTimed}
                                    onClick={setFullCard}
                                    className="tpe-mode-btn"
                                    data-active={!timing.isTimed}
                                    title="Keep headline & subheading visible for the full card"
                                >
                                    FULL CARD
                                </button>
                                <button
                                    type="button"
                                    aria-pressed={timing.isTimed}
                                    onClick={setTimedDefault}
                                    className="tpe-mode-btn"
                                    data-active={timing.isTimed}
                                    title="Set custom IN / OUT times within this card"
                                >
                                    TIMED
                                </button>
                            </div>
                        </div>

                        <div className="tpe-flex-row tpe-heading-timing-presets" role="group" aria-label="Quick heading OUT presets">
                            <span className="tpe-heading-timing-label">QUICK OUT</span>
                            {OUT_PRESETS.map((sec) => {
                                const disabled = sec >= sceneDur - 0.1;
                                const active = !timing.hasCustomStart && timing.hasCustomEnd && Math.abs(timing.end - sec) < 0.05;
                                return (
                                    <button
                                        key={sec}
                                        type="button"
                                        disabled={disabled}
                                        aria-pressed={active}
                                        onClick={() => onUpdate({ headingStart: undefined, headingEnd: sec })}
                                        className="tpe-mode-btn tpe-heading-timing-preset"
                                        data-active={active}
                                        title={disabled ? `Card is ${round1(sceneDur)}s (shorter than ${sec}s)` : `Show heading for first ${sec}s, then transition out`}
                                    >
                                        {sec}s
                                    </button>
                                );
                            })}
                            <button
                                type="button"
                                aria-pressed={!timing.isTimed}
                                onClick={setFullCard}
                                className="tpe-mode-btn tpe-heading-timing-preset"
                                data-active={!timing.isTimed}
                                title="Reset to FULL CARD"
                            >
                                FULL
                            </button>
                        </div>

                        <div className="tpe-row-between tpe-heading-timing-row">
                            <span className="tpe-heading-timing-label">IN (s)</span>
                            <div className="tpe-flex-row tpe-heading-timing-ctrl">
                                <button
                                    type="button"
                                    disabled={timing.start <= 0}
                                    aria-label="Move heading IN earlier"
                                    title="0.5s earlier (Shift+Click: 0.1s)"
                                    onClick={(e) => stepStart(-1, e.shiftKey)}
                                    className="tpe-asset-btn tpe-icon-btn tpe-heading-timing-step"
                                >
                                    -
                                </button>
                                <TimingSecInput
                                    ariaLabel="Heading IN time in seconds"
                                    resetKey={`${scene.id}:in:${timing.start}`}
                                    valueText={String(round1(timing.start))}
                                    title="Seconds into card when heading enters (0 = immediately)"
                                    onCommitNum={commitStart}
                                />
                                <button
                                    type="button"
                                    disabled={timing.start >= timing.end - 0.1}
                                    aria-label="Move heading IN later"
                                    title="0.5s later (Shift+Click: 0.1s)"
                                    onClick={(e) => stepStart(1, e.shiftKey)}
                                    className="tpe-asset-btn tpe-icon-btn tpe-heading-timing-step"
                                >
                                    +
                                </button>
                                {isSceneActive && (
                                    <button
                                        type="button"
                                        onClick={() => commitStart(readLiveLocalTime())}
                                        className="tpe-mode-btn tpe-heading-timing-snap"
                                        title={`Set heading IN to current playhead (${round1(localTime)}s)`}
                                    >
                                        🎯
                                    </button>
                                )}
                            </div>
                        </div>

                        <div className="tpe-row-between tpe-heading-timing-row">
                            <span className="tpe-heading-timing-label">OUT (s)</span>
                            <div className="tpe-flex-row tpe-heading-timing-ctrl">
                                <button
                                    type="button"
                                    disabled={(timing.hasCustomEnd ? timing.end : sceneDur) <= timing.start + 0.1}
                                    aria-label="Move heading OUT earlier"
                                    title="0.5s earlier (Shift+Click: 0.1s)"
                                    onClick={(e) => stepEnd(-1, e.shiftKey)}
                                    className="tpe-asset-btn tpe-icon-btn tpe-heading-timing-step"
                                >
                                    -
                                </button>
                                <TimingSecInput
                                    ariaLabel="Heading OUT time in seconds"
                                    resetKey={`${scene.id}:out:${timing.hasCustomEnd ? timing.end : "full"}`}
                                    valueText={timing.hasCustomEnd ? String(round1(timing.end)) : ""}
                                    placeholder={`${round1(sceneDur)}`}
                                    title="Seconds into card when heading transitions out (empty = end of card)"
                                    onCommitNum={commitEnd}
                                />
                                <button
                                    type="button"
                                    disabled={!timing.hasCustomEnd}
                                    aria-label="Move heading OUT later"
                                    title="0.5s later (Shift+Click: 0.1s)"
                                    onClick={(e) => stepEnd(1, e.shiftKey)}
                                    className="tpe-asset-btn tpe-icon-btn tpe-heading-timing-step"
                                >
                                    +
                                </button>
                                {isSceneActive && (
                                    <button
                                        type="button"
                                        onClick={() => commitEnd(readLiveLocalTime())}
                                        className="tpe-mode-btn tpe-heading-timing-snap"
                                        title={`Set heading OUT to current playhead (${round1(localTime)}s)`}
                                    >
                                        <span ref={outSnapRef}>🎯 @ {round1(localTime)}s</span>
                                    </button>
                                )}
                            </div>
                        </div>

                        <div className="tpe-row-between tpe-heading-timing-row">
                            <span className="tpe-heading-timing-label">MOTION</span>
                            <div className="tpe-mode-cluster" role="group" aria-label="Heading transition style">
                                {HEADING_TRANSITION_OPTIONS.map((opt) => (
                                    <button
                                        key={opt.id}
                                        type="button"
                                        aria-pressed={timing.style === opt.id}
                                        onClick={() => onUpdate({ headingTransition: opt.id === "lift" ? undefined : opt.id })}
                                        className="tpe-mode-btn"
                                        data-active={timing.style === opt.id}
                                        title={opt.title}
                                    >
                                        {opt.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </>
                )}
            </div>
        </>
    );
};
