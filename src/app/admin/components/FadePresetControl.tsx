"use client";

import React, { useState } from "react";
import type { FadePresetMode, TimelineScene } from "@/types/news";
import { PowerIcon } from "@/components/icons/TPEIcons";
import { SegmentedControl } from "./StudioPrimitives";

interface FadePresetControlProps {
    sceneIdx: number;
    fadeInEnabled: boolean;
    fadeInPreset: FadePresetMode;
    fadeInDuration: number;
    fadeOutEnabled: boolean;
    fadeOutPreset: FadePresetMode;
    fadeOutDuration: number;
    defaultSide?: 'in' | 'out';
    inHint?: string;
    outHint?: string;
    isCardActive?: boolean;
    onUpdate: (sceneIdx: number, patch: Partial<TimelineScene>) => void;
}

const FADE_PRESETS = [
    { value: 'auto' as const, label: 'AUTO', title: 'Boundary-aware default (Micro-Dip on Anchored Hook, Editorial Dip on Story/Angles)' },
    { value: 'micro' as const, label: 'MICRO', title: '4–5 frame subliminal B-roll / pattern-interrupt dip (0.06s / 0.08s)' },
    { value: 'editorial' as const, label: 'EDIT', title: 'Asymmetric 0.30s editorial act-break dip (0.12s / 0.18s)' },
];

/** Boundary-aware IN / OUT fade preset tile with 0.00s hard-cut toggle. */
export const FadePresetControl: React.FC<FadePresetControlProps> = ({
    sceneIdx, fadeInEnabled, fadeInPreset, fadeInDuration, fadeOutEnabled, fadeOutPreset, fadeOutDuration, defaultSide = 'out', inHint, outHint, isCardActive = false, onUpdate,
}) => {
    const [side, setSide] = useState<'in' | 'out'>(defaultSide);
    const isIn = side === 'in';
    const enabled = isIn ? fadeInEnabled : fadeOutEnabled;
    const activePreset = isIn ? fadeInPreset : fadeOutPreset;
    const duration = isIn ? fadeInDuration : fadeOutDuration;
    const activeHint = isIn ? inHint : outHint;

    return (
        <div
            title="2026–2027 Fade Presets (or OFF for 0.00s hard cut)"
            className="tpe-dashed-card"
            data-elevated={enabled}
            data-active={isCardActive}
        >
            <div className="tpe-row-between tpe-fade-header">
                <div className="tpe-flex-row tpe-fade-head-left">
                    <span className="tpe-kicker tpe-fade-title" data-tone="accent">🌑 FADE</span>
                    <SegmentedControl
                        ariaLabel="Fade side"
                        value={side}
                        onChange={setSide}
                        className="tpe-mode-cluster tpe-fade-side-cluster"
                        buttonClassName="tpe-mode-btn tpe-fade-side-btn"
                        options={[
                            {
                                value: 'in',
                                title: `Fade In from black (${fadeInEnabled ? 'ON' : 'OFF'})`,
                                label: <>IN<span aria-hidden="true" className="tpe-fade-dot" data-on={fadeInEnabled} data-selected={isIn} /></>,
                            },
                            {
                                value: 'out',
                                title: `Fade Out to black (${fadeOutEnabled ? 'ON' : 'OFF'})`,
                                label: <>OUT<span aria-hidden="true" className="tpe-fade-dot" data-on={fadeOutEnabled} data-selected={!isIn} /></>,
                            },
                        ]}
                    />
                </div>
                <button
                    type="button"
                    aria-pressed={enabled}
                    aria-label={enabled ? "Fade Active (click to Hard Cut 0.00s)" : "Hard Cut 0.00s (click to enable Fade)"}
                    className="tpe-asset-btn tpe-icon-btn"
                    data-size="xs"
                    data-active={enabled}
                    onClick={() => onUpdate(sceneIdx, isIn ? { fadeIn: !fadeInEnabled } : { fadeOut: !fadeOutEnabled })}
                    title={enabled ? "Fade Active (click to Hard Cut 0.00s)" : "Hard Cut 0.00s (click to enable Fade)"}
                >
                    <PowerIcon />
                </button>
            </div>
            {enabled ? (
                <SegmentedControl
                    ariaLabel="Fade preset"
                    value={activePreset}
                    onChange={(p) => onUpdate(sceneIdx, isIn ? { fadeInPreset: p } : { fadeOutPreset: p })}
                    className="tpe-mode-cluster tpe-fade-presets"
                    buttonClassName="tpe-mode-btn tpe-fade-preset-btn"
                    options={FADE_PRESETS}
                />
            ) : (
                <span className="tpe-hint" data-italic="true">Hard cut (0.00s)</span>
            )}
            <div className="tpe-flex-row tpe-hint tpe-fade-footer">
                {activeHint ? <span>{activeHint}:</span> : <span>Duration:</span>}
                <strong className="tpe-tabular-nums">{enabled ? `${duration.toFixed(2)}s` : '0.00s'}</strong>
            </div>
        </div>
    );
};
