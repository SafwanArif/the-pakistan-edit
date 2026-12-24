"use client";

import React, { useId, useRef } from "react";
import { clamp, MAX_OUTRO_DURATION_SEC, MIN_OUTRO_DURATION_SEC, type OutroAudioFadePreset, type VideoDraft } from "@/types/news";
import { resolveOutroAudioFadeSec } from "@/utils/sceneTimeline";
import { ChecklistIcon, CloseIcon } from "@/components/icons/TPEIcons";
import { isInteractiveTarget, stopEventPropagation } from "../utils/domUtils";
import { useNativePopover } from "./EditorialTools";
import { OutroChecklistPopover } from "./SceneChecklistPopover";
import { ScrubPillSlider } from "./ScrubPillSlider";

interface TimelineFooterCardsProps {
    enableOutro: boolean;
    onAddAngle: () => void;
    onAddOutro: () => void;
}

interface TimelineOutroCardProps {
    draft?: VideoDraft;
    sceneCount: number;
    outroDuration?: number;
    outroKicker?: string;
    outroFiledUnder?: string;
    outroSheen?: boolean;
    outroSheenDirection?: "ltr" | "rtl";
    outroAudioCarry?: boolean;
    outroAudioAvailable?: boolean;
    outroAudioFade?: OutroAudioFadePreset;
    outroAudioDuration?: number;
    outroAudioMaxDuration?: number;
    outroStart: number;
    isOutroActive: boolean;
    onSeekOutro: (t: number) => void;
    onChangeOutroDuration?: (nextDur: number) => void;
    onChangeOutroKicker?: (val: string) => void;
    onChangeOutroFiledUnder?: (val: string) => void;
    onUpdateOutro?: (patch: Partial<Pick<VideoDraft, "outroFiledUnder" | "outroCta">>) => void;
    onToggleOutroSheen?: () => void;
    onToggleOutroSheenDirection?: () => void;
    onToggleOutroAudioCarry?: () => void;
    onCycleOutroAudioFade?: () => void;
    onChangeOutroAudioDuration?: (nextSec: number | undefined) => void;
    onRemoveOutro: () => void;
}

const appendBulletSeparator = (raw: string): string => {
    const trimmed = raw.trimEnd();
    if (!trimmed) return "";
    return trimmed.endsWith("•") ? `${trimmed} ` : `${trimmed} • `;
};

const OutroMetaFieldRow: React.FC<{
    label: string;
    value: string;
    placeholder: string;
    title: string;
    onChange: (val: string) => void;
}> = ({ label, value, placeholder, title, onChange }) => {
    const inputId = useId();
    const inputRef = useRef<HTMLInputElement>(null);
    return (
        <div className="tpe-outro-meta-field">
            <label htmlFor={inputId} className="tpe-kicker tpe-outro-meta-label">{label}</label>
            <div className="tpe-flex-row tpe-outro-meta-row">
                <input
                    ref={inputRef}
                    id={inputId}
                    type="text"
                    dir="auto"
                    enterKeyHint="done"
                    autoCapitalize="characters"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={placeholder}
                    title={title}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
                    className="tpe-outro-meta-input"
                />
                <button
                    type="button"
                    aria-label={`Insert separator bullet in ${label}`}
                    title="Insert • separator"
                    className="tpe-asset-btn tpe-outro-meta-btn"
                    onClick={() => {
                        onChange(appendBulletSeparator(value));
                        inputRef.current?.focus();
                    }}
                >
                    •
                </button>
                {value.trim().length > 0 && (
                    <button
                        type="button"
                        aria-label={`Clear ${label}`}
                        title={`Clear ${label}`}
                        className="tpe-asset-btn tpe-icon-btn tpe-outro-meta-btn"
                        data-size="xs"
                        onClick={() => {
                            onChange("");
                            inputRef.current?.focus();
                        }}
                    >
                        ×
                    </button>
                )}
            </div>
        </div>
    );
};

/** Compact actions for adding an angle or navigating to the optional Outro. */
export const TimelineFooterCards: React.FC<TimelineFooterCardsProps> = ({
    enableOutro,
    onAddAngle,
    onAddOutro,
}) => (
    <>
        <button type="button" onClick={onAddAngle} className="tpe-add-angle-btn">
            <span aria-hidden="true" className="tpe-footer-plus">+</span>
            <span className="tpe-footer-label">ADD ANGLE</span>
        </button>
        <button
            type="button"
            aria-label={enableOutro ? "Go to Outro" : "Add Outro"}
            onClick={onAddOutro}
            className="tpe-add-outro-btn"
            data-active={enableOutro}
            title={enableOutro ? "Go to Outro card" : "Add branded Outro card"}
        >
            <span aria-hidden="true" className="tpe-footer-check">{enableOutro ? "✓" : "+"}</span>
            <span className="tpe-footer-label">{enableOutro ? "OUTRO ADDED" : "ADD OUTRO"}</span>
        </button>
    </>
);

/** Branded Outro card rendered as the final slide in the storyboard rack. */
export const TimelineOutroCard: React.FC<TimelineOutroCardProps> = ({
    draft,
    sceneCount,
    outroDuration = 5,
    outroKicker,
    outroFiledUnder,
    outroSheen = true,
    outroSheenDirection = "ltr",
    outroAudioCarry = false,
    outroAudioAvailable = true,
    outroAudioFade = "fade-1.5",
    outroAudioDuration,
    outroAudioMaxDuration,
    outroStart,
    isOutroActive,
    onSeekOutro,
    onChangeOutroDuration,
    onChangeOutroKicker,
    onChangeOutroFiledUnder,
    onUpdateOutro,
    onToggleOutroSheen,
    onToggleOutroSheenDirection,
    onToggleOutroAudioCarry,
    onCycleOutroAudioFade,
    onChangeOutroAudioDuration,
    onRemoveOutro,
}) => {
    const checklistPop = useNativePopover();
    return (
    <div
        role="group"
        aria-label="Outro card"
        aria-current={isOutroActive ? "step" : undefined}
        className="tpe-scene-card tpe-outro-card"
        data-active={isOutroActive}
        onClick={(e) => { if (!isOutroActive && !isInteractiveTarget(e.target)) onSeekOutro(outroStart); }}
    >
        <div className="tpe-row-between tpe-scene-card-row">
            <div className="tpe-flex-row tpe-scene-card-head-left">
                {!isOutroActive ? (
                    <button
                        type="button"
                        onClick={() => onSeekOutro(outroStart)}
                        className="tpe-scene-card-label"
                        aria-label={`Jump to ${String(sceneCount + 1).padStart(2, '0')}. OUTRO`}
                    >
                        {String(sceneCount + 1).padStart(2, '0')}. OUTRO
                    </button>
                ) : (
                    <span className="tpe-scene-card-label">
                        {String(sceneCount + 1).padStart(2, '0')}. OUTRO
                    </span>
                )}
                {isOutroActive && <span className="tpe-scene-playing-pill">PLAYING</span>}
            </div>
            <div className="tpe-flex-row tpe-scene-card-head-left" onKeyDown={stopEventPropagation}>
                {draft && (
                    <>
                        <button
                            type="button"
                            popoverTarget={checklistPop.popoverId}
                            className="tpe-asset-btn tpe-icon-btn"
                            data-active={checklistPop.open}
                            aria-label="Outro Editorial & OCR Checklist"
                            aria-expanded={checklistPop.open}
                            aria-haspopup="dialog"
                            style={checklistPop.triggerStyle}
                            title="Outro Editorial & OCR Checklist"
                        >
                            <ChecklistIcon />
                        </button>
                        <div
                            id={checklistPop.popoverId}
                            popover="auto"
                            role="dialog"
                            aria-label="Outro Editorial & OCR Checklist"
                            onClick={stopEventPropagation}
                            onToggle={checklistPop.onToggle}
                            data-anchor-pos="bottom-end"
                            className="tpe-popover-surface tpe-scene-checklist"
                            style={checklistPop.popoverStyle}
                        >
                            {checklistPop.open && (
                                <OutroChecklistPopover draft={draft} onUpdateOutro={onUpdateOutro} />
                            )}
                        </div>
                    </>
                )}
                {onChangeOutroDuration ? (
                    <div className="tpe-flex-row tpe-scene-dur-group" role="group" aria-label="Outro duration">
                        <button
                            type="button"
                            disabled={outroDuration <= MIN_OUTRO_DURATION_SEC}
                            aria-label="Decrease Outro duration 1s"
                            onClick={() => onChangeOutroDuration(clamp(Math.round(outroDuration - 1), MIN_OUTRO_DURATION_SEC, MAX_OUTRO_DURATION_SEC))}
                            className="tpe-asset-btn tpe-icon-btn tpe-scene-dur-step"
                            title="Decrease Outro 1s"
                        >
                            -
                        </button>
                        <span className="tpe-tabular-nums tpe-outro-dur">{outroDuration}s</span>
                        <button
                            type="button"
                            disabled={outroDuration >= MAX_OUTRO_DURATION_SEC}
                            aria-label="Increase Outro duration 1s"
                            onClick={() => onChangeOutroDuration(clamp(Math.round(outroDuration + 1), MIN_OUTRO_DURATION_SEC, MAX_OUTRO_DURATION_SEC))}
                            className="tpe-asset-btn tpe-icon-btn tpe-scene-dur-step"
                            title="Increase Outro 1s"
                        >
                            +
                        </button>
                    </div>
                ) : (
                    <span className="tpe-tabular-nums tpe-outro-dur">{outroDuration}s</span>
                )}
                <button
                    type="button"
                    aria-label="Remove Outro"
                    className="tpe-asset-btn tpe-asset-btn-danger tpe-icon-btn"
                    onClick={onRemoveOutro}
                    title="Remove Outro"
                >
                    <CloseIcon width={16} height={16} />
                </button>
            </div>
        </div>
        {(onChangeOutroKicker || onChangeOutroFiledUnder) && (
            <div className="tpe-flex-col tpe-outro-meta-group" onKeyDown={stopEventPropagation}>
                {onChangeOutroKicker && (
                    <OutroMetaFieldRow
                        label="ENTITY KICKER"
                        value={outroKicker ?? ""}
                        placeholder="SUBJECT • SOURCE (OPTIONAL)"
                        title="Optional tracked gold kicker below the top bracket (e.g. SIR MICHAEL CAINE • THE ITALIAN JOB (1969))"
                        onChange={onChangeOutroKicker}
                    />
                )}
                {onChangeOutroFiledUnder && (
                    <OutroMetaFieldRow
                        label="TAG BAR"
                        value={outroFiledUnder ?? ""}
                        placeholder="SUBJECT • BRAND • NICHE • INDUSTRY"
                        title="4 ALL-CAPS entities separated by ' • ' (e.g. SHAHID KHAN • FLEX-N-GATE • FOUNDERS • MANUFACTURING — never include PAKISTAN/PAKISTANI)"
                        onChange={onChangeOutroFiledUnder}
                    />
                )}
            </div>
        )}
        {onToggleOutroSheen && (
            <div className="tpe-row-between tpe-inset-box tpe-outro-sheen-tile" onKeyDown={stopEventPropagation}>
                <span className="tpe-kicker" data-tone="accent">✦ OUTRO SHEEN</span>
                <div className="tpe-flex-row tpe-outro-sheen-actions">
                    {outroSheen && onToggleOutroSheenDirection && (
                        <button
                            type="button"
                            aria-pressed={outroSheenDirection === "rtl"}
                            onClick={onToggleOutroSheenDirection}
                            className="tpe-mode-btn tpe-scene-pill-btn"
                            data-active={outroSheenDirection === "rtl"}
                            title="Flip Outro gold sheen sweep direction 180°"
                        >
                            {outroSheenDirection === "rtl" ? "R → L" : "L → R"}
                        </button>
                    )}
                    <button
                        type="button"
                        aria-pressed={outroSheen}
                        onClick={onToggleOutroSheen}
                        className="tpe-mode-btn tpe-scene-pill-btn"
                        data-active={outroSheen}
                        title="Toggle Gold Sheen sweep after the Outro Star & Crescent animation"
                    >
                        {outroSheen ? "ON" : "OFF"}
                    </button>
                </div>
            </div>
        )}
        {onToggleOutroAudioCarry && (
            <div className="tpe-flex-col tpe-inset-box tpe-outro-audio-tile" onKeyDown={stopEventPropagation}>
                <div className="tpe-row-between">
                    <span className="tpe-kicker" data-tone="accent">🔊 OUTRO AUDIO</span>
                    <div className="tpe-flex-row tpe-outro-sheen-actions">
                        {outroAudioCarry && outroAudioAvailable && onCycleOutroAudioFade && (
                            <button
                                type="button"
                                onClick={onCycleOutroAudioFade}
                                className="tpe-mode-btn tpe-scene-pill-btn"
                                data-active={outroAudioFade !== "hard"}
                                title="Cycle Outro tail fade-out (FADE 1.5s → FADE 3s → HARD)"
                            >
                                {outroAudioFade === "hard" ? "HARD" : outroAudioFade === "fade-3" ? "FADE 3s" : "FADE 1.5s"}
                            </button>
                        )}
                        <button
                            type="button"
                            disabled={!outroAudioAvailable && !outroAudioCarry}
                            aria-pressed={outroAudioCarry && outroAudioAvailable}
                            onClick={onToggleOutroAudioCarry}
                            className="tpe-mode-btn tpe-scene-pill-btn"
                            data-active={outroAudioCarry && outroAudioAvailable}
                            title={!outroAudioAvailable
                                ? "Add an unmuted video angle before the Outro to continue its audio"
                                : "Continue last angle card's audio into the Outro card instead of silence"}
                        >
                            {outroAudioCarry && outroAudioAvailable ? "ON" : "OFF"}
                        </button>
                    </div>
                </div>
                {outroAudioCarry && outroAudioAvailable && onChangeOutroAudioDuration && (() => {
                    const maxDur = Math.round(Math.max(0, outroAudioMaxDuration ?? outroDuration) * 10) / 10;
                    if (maxDur < 0.2) {
                        return <div className="tpe-outro-audio-eof">Clip ends at Outro (0.0s remaining)</div>;
                    }
                    const minTail = Math.min(0.2, maxDur);
                    const effectiveDur = outroAudioDuration !== undefined
                        ? Math.round(clamp(outroAudioDuration, minTail, maxDur) * 10) / 10
                        : maxDur;
                    const isTrimmed = outroAudioDuration !== undefined && effectiveDur < maxDur - 0.05;
                    const fadeSec = resolveOutroAudioFadeSec({ outroDuration, outroAudioFade }, effectiveDur);
                    const holdEnd = Math.max(0, Math.round((effectiveDur - fadeSec) * 10) / 10);
                    const tooltip = fadeSec > 0.01
                        ? `Audio ends at ${effectiveDur.toFixed(1)}s (full 0.0–${holdEnd.toFixed(1)}s · fade ${holdEnd.toFixed(1)}–${effectiveDur.toFixed(1)}s · max ${maxDur.toFixed(1)}s)`
                        : `Audio cuts cleanly at ${effectiveDur.toFixed(1)}s (max ${maxDur.toFixed(1)}s)`;
                    return (
                        <div className="tpe-flex-row tpe-outro-audio-trim-row" role="group" aria-label="Outro audio end time">
                            <button
                                type="button"
                                className="tpe-crop-trim-step tpe-sub-step-btn"
                                disabled={effectiveDur <= minTail + 0.001}
                                aria-label="Shorten Outro audio end by 0.1s"
                                title="End audio 0.1s earlier (Shift+Click: 0.5s)"
                                onClick={(e) => {
                                    const next = Math.round(clamp(effectiveDur - (e.shiftKey ? 0.5 : 0.1), minTail, maxDur) * 10) / 10;
                                    onChangeOutroAudioDuration(next);
                                }}
                            >
                                −
                            </button>
                            <ScrubPillSlider
                                label="END"
                                value={effectiveDur}
                                min={minTail}
                                max={maxDur}
                                step={0.1}
                                unit="s"
                                defaultValue={maxDur}
                                width="114px"
                                height="22px"
                                title={tooltip}
                                onChange={(v) => onChangeOutroAudioDuration(v >= maxDur - 0.05 ? undefined : v)}
                            />
                            <button
                                type="button"
                                className="tpe-crop-trim-step tpe-sub-step-btn"
                                disabled={effectiveDur >= maxDur - 0.001}
                                aria-label="Extend Outro audio end by 0.1s"
                                title="End audio 0.1s later (Shift+Click: 0.5s)"
                                onClick={(e) => {
                                    const next = Math.round(clamp(effectiveDur + (e.shiftKey ? 0.5 : 0.1), minTail, maxDur) * 10) / 10;
                                    onChangeOutroAudioDuration(next >= maxDur - 0.05 ? undefined : next);
                                }}
                            >
                                +
                            </button>
                            {isTrimmed && (
                                <button
                                    type="button"
                                    className="tpe-sub-reset-btn"
                                    aria-label="Reset Outro audio end to full available duration"
                                    title={`Reset to full available audio (${maxDur.toFixed(1)}s)`}
                                    onClick={() => onChangeOutroAudioDuration(undefined)}
                                >
                                    ↺
                                </button>
                            )}
                        </div>
                    );
                })()}
            </div>
        )}
    </div>
    );
};
