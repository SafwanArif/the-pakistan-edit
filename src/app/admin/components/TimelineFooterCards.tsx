"use client";

import React from "react";
import { clamp, DEFAULT_OUTRO_CTA } from "@/types/news";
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
    outroCta?: string;
    outroSheen?: boolean;
    outroSheenDirection?: "ltr" | "rtl";
    outroStart: number;
    isOutroActive: boolean;
    onSeekOutro: (t: number) => void;
    onChangeOutroDuration?: (nextDur: number) => void;
    onToggleOutroSheen?: () => void;
    onToggleOutroSheenDirection?: () => void;
    onRemoveOutro: () => void;
}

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
    outroCta,
    outroSheen = true,
    outroSheenDirection = "ltr",
    outroStart,
    isOutroActive,
    onSeekOutro,
    onChangeOutroDuration,
    onToggleOutroSheen,
    onToggleOutroSheenDirection,
    onRemoveOutro,
}) => (
    <div
        role="group"
        aria-label="Outro card"
        className="tpe-scene-card tpe-outro-card"
        data-active={isOutroActive}
    >
        <div className="tpe-row-between tpe-scene-card-row">
            <div className="tpe-flex-row tpe-scene-card-head-left">
                <span className="tpe-scene-card-label">
                    {String(sceneCount + 1).padStart(2, '0')}. OUTRO
                </span>
                {isOutroActive && <span className="tpe-scene-playing-pill">PLAYING</span>}
            </div>
            <div className="tpe-flex-row tpe-scene-card-head-left" onClick={stopEventPropagation} onKeyDown={stopEventPropagation}>
                {onChangeOutroDuration ? (
                    <div className="tpe-flex-row tpe-scene-dur-group" role="group" aria-label="Outro duration">
                        <button
                            type="button"
                            disabled={outroDuration <= 2}
                            aria-label="Decrease Outro duration 1s"
                            onClick={() => onChangeOutroDuration(clamp(Math.round(outroDuration - 1), 2, 10))}
                            className="tpe-asset-btn tpe-icon-btn tpe-scene-dur-step"
                            title="Decrease Outro 1s"
                        >
                            -
                        </button>
                        <span className="tpe-tabular-nums tpe-outro-dur">{outroDuration}s</span>
                        <button
                            type="button"
                            disabled={outroDuration >= 10}
                            aria-label="Increase Outro duration 1s"
                            onClick={() => onChangeOutroDuration(clamp(Math.round(outroDuration + 1), 2, 10))}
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
        <button
            type="button"
            aria-label={isOutroActive ? "Outro active" : "Jump to Outro"}
            aria-current={isOutroActive ? "step" : undefined}
            onClick={() => { if (!isOutroActive) onSeekOutro(outroStart); }}
            className="tpe-outro-cta-box"
            data-active={isOutroActive}
            title="Click to jump to Outro"
        >
            <div dir="auto" className="tpe-outro-cta-text">
                {outroCta || DEFAULT_OUTRO_CTA}
            </div>
            {isOutroActive && <div className="tpe-outro-edit-hint">✎ EDITING IN TOP BAR</div>}
        </button>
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
    </div>
);
