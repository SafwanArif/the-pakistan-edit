"use client";

import React, { useId, useRef } from "react";
import { clamp, MAX_OUTRO_DURATION_SEC, MIN_OUTRO_DURATION_SEC, type OutroAudioFadePreset } from "@/types/news";
import { CloseIcon } from "@/components/icons/TPEIcons";
import { stopEventPropagation } from "../utils/domUtils";

interface TimelineFooterCardsProps {
    enableOutro: boolean;
    onAddAngle: () => void;
    onAddOutro: () => void;
}

interface TimelineOutroCardProps {
    sceneCount: number;
    outroDuration?: number;
    outroKicker?: string;
    outroFiledUnder?: string;
    outroSheen?: boolean;
    outroSheenDirection?: "ltr" | "rtl";
    outroAudioCarry?: boolean;
    outroAudioFade?: OutroAudioFadePreset;
    outroStart: number;
    isOutroActive: boolean;
    onSeekOutro: (t: number) => void;
    onChangeOutroDuration?: (nextDur: number) => void;
    onChangeOutroKicker?: (val: string) => void;
    onChangeOutroFiledUnder?: (val: string) => void;
    onToggleOutroSheen?: () => void;
    onToggleOutroSheenDirection?: () => void;
    onToggleOutroAudioCarry?: () => void;
    onCycleOutroAudioFade?: () => void;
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
    sceneCount,
    outroDuration = 5,
    outroKicker,
    outroFiledUnder,
    outroSheen = true,
    outroSheenDirection = "ltr",
    outroAudioCarry = false,
    outroAudioFade = "fade-1.5",
    outroStart,
    isOutroActive,
    onSeekOutro,
    onChangeOutroDuration,
    onChangeOutroKicker,
    onChangeOutroFiledUnder,
    onToggleOutroSheen,
    onToggleOutroSheenDirection,
    onToggleOutroAudioCarry,
    onCycleOutroAudioFade,
    onRemoveOutro,
}) => (
    <div
        role="group"
        aria-label="Outro card"
        aria-current={isOutroActive ? "step" : undefined}
        className="tpe-scene-card tpe-outro-card"
        data-active={isOutroActive}
        onClick={() => { if (!isOutroActive) onSeekOutro(outroStart); }}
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
            <div className="tpe-flex-row tpe-scene-card-head-left" onClick={stopEventPropagation} onKeyDown={stopEventPropagation}>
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
            <div className="tpe-flex-col tpe-outro-meta-group" onClick={stopEventPropagation} onKeyDown={stopEventPropagation}>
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
                        label="INDEX LINE"
                        value={outroFiledUnder ?? ""}
                        placeholder="TOPIC • ENTITY • CONTEXT (OPTIONAL)"
                        title="Optional quiet index/footnote line below the CTA pill (e.g. RIP MICHAEL CAINE • BRITISH CINEMA • CHARLIE CROKER)"
                        onChange={onChangeOutroFiledUnder}
                    />
                )}
            </div>
        )}
        {onToggleOutroSheen && (
            <div className="tpe-row-between tpe-inset-box tpe-outro-sheen-tile" onClick={stopEventPropagation} onKeyDown={stopEventPropagation}>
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
            <div className="tpe-row-between tpe-inset-box tpe-outro-sheen-tile" onClick={stopEventPropagation} onKeyDown={stopEventPropagation}>
                <span className="tpe-kicker" data-tone="accent">🔊 OUTRO AUDIO</span>
                <div className="tpe-flex-row tpe-outro-sheen-actions">
                    {outroAudioCarry && onCycleOutroAudioFade && (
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
                        aria-pressed={outroAudioCarry}
                        onClick={onToggleOutroAudioCarry}
                        className="tpe-mode-btn tpe-scene-pill-btn"
                        data-active={outroAudioCarry}
                        title="Continue last angle card's audio into the Outro card instead of silence"
                    >
                        {outroAudioCarry ? "ON" : "OFF"}
                    </button>
                </div>
            </div>
        )}
    </div>
);
