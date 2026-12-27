"use client";

import React from "react";
import { HEADING_SCRIM_OPTIONS } from "@/types/carousel";
import {
    getHeadingOffsetBounds,
    getVideoHeadingOffsetY,
    getVideoHeadingPreset,
    getVideoHeadingScrim,
    MAX_CROP_EDGE_TRIM_PX,
    type CropEdgeTrim,
    type VideoAspectRatio,
    type VideoDraft,
} from "@/types/news";
import { ScrubPillSlider } from "./ScrubPillSlider";
import { SegmentedControl } from "./StudioPrimitives";

const HEADLINE_PRESETS = [
    { id: 'top' as const, label: 'UPPER THIRD', title: 'Upper Third: Safely positioned below the branding masthead; leaves center footage clear' },
    { id: 'center' as const, label: 'OPTICAL CENTER', title: 'Optical Center: Centered at primary eye level for maximum FYP retention hook' },
    { id: 'bottom' as const, label: 'LOWER THIRD', title: 'Lower Third: Broadcast lower third; positioned safely above native TikTok caption UI' },
];

interface LayoutFramingDrawerProps {
    draft: VideoDraft;
    aspectRatio: VideoAspectRatio;
    hasUploadedVideo: boolean;
    isAmbientBlurLockedOff: boolean;
    isAmbientBlurActive: boolean;
    onUpdateDraft: (draft: VideoDraft) => void;
}

/** Layout drawer controlling heading preset/Y-shift/scrim, black-bar edge trim (when enabled), and 4:5 ambient blur. */
export const LayoutFramingDrawer: React.FC<LayoutFramingDrawerProps> = ({
    draft,
    aspectRatio,
    hasUploadedVideo,
    isAmbientBlurLockedOff,
    isAmbientBlurActive,
    onUpdateDraft,
}) => {
    const headingPreset = getVideoHeadingPreset(draft, aspectRatio);
    const headingScrim = getVideoHeadingScrim(draft);
    const headingOffsetBounds = getHeadingOffsetBounds(aspectRatio, headingPreset);
    const headingOffsetY = getVideoHeadingOffsetY(draft, aspectRatio);

    const setHeadingOffsetY = (nextOffset: number) => {
        const clamped = Math.round(Math.min(headingOffsetBounds.max, Math.max(headingOffsetBounds.min, nextOffset)));
        const nextMap = { ...draft.headingOffsetYByRatio };
        if (clamped === 0) delete nextMap[aspectRatio];
        else nextMap[aspectRatio] = clamped;
        onUpdateDraft({ ...draft, headingOffsetYByRatio: Object.keys(nextMap).length ? nextMap : undefined });
    };

    const detectedCrop = draft.cropBlackBars ? draft.sourceMediaInfo?.detectedCrop : undefined;

    return (
        <div className="tpe-deck-surface tpe-flex-col tpe-framing-layout-deck">
            <span className="tpe-kicker">HEADING PLACEMENT · {aspectRatio}</span>
            <div className="tpe-flex-col tpe-heading-placement-capsule">
                <SegmentedControl
                    ariaLabel={`Headings placement for ${aspectRatio}`}
                    value={headingPreset}
                    options={HEADLINE_PRESETS.map((p) => ({ value: p.id, label: p.label, title: p.title }))}
                    onChange={(id) => {
                        const nextOffsets = { ...draft.headingOffsetYByRatio };
                        delete nextOffsets[aspectRatio];
                        onUpdateDraft({
                            ...draft,
                            headingPresets: { ...draft.headingPresets, [aspectRatio]: id },
                            headingOffsetYByRatio: Object.keys(nextOffsets).length ? nextOffsets : undefined,
                        });
                    }}
                    className="tpe-nested-action-row"
                    buttonClassName="tpe-mode-btn tpe-nested-action"
                />
                <div className="tpe-heading-shift-row" role="group" aria-label={`Vertical heading offset for ${aspectRatio}`}>
                    <div className="tpe-flex-row tpe-heading-shift-center">
                        <button
                            type="button"
                            className="tpe-crop-trim-step"
                            disabled={headingOffsetY <= headingOffsetBounds.min}
                            aria-label="Move heading down"
                            title="Move heading down 1px (Shift+Click: 10px)"
                            onClick={(e) => setHeadingOffsetY(headingOffsetY - (e.shiftKey ? 10 : 1))}
                        >
                            ↓
                        </button>
                        <ScrubPillSlider
                            label="Y SHIFT"
                            value={headingOffsetY}
                            min={headingOffsetBounds.min}
                            max={headingOffsetBounds.max}
                            step={1}
                            unit="px"
                            defaultValue={0}
                            width="132px"
                            title={`Vertical offset from ${headingPreset.toUpperCase()} anchor (+ up / - down within safe zones, Alt+Click resets to 0px)`}
                            onChange={setHeadingOffsetY}
                        />
                        <button
                            type="button"
                            className="tpe-crop-trim-step"
                            disabled={headingOffsetY >= headingOffsetBounds.max}
                            aria-label="Move heading up"
                            title="Move heading up 1px (Shift+Click: 10px)"
                            onClick={(e) => setHeadingOffsetY(headingOffsetY + (e.shiftKey ? 10 : 1))}
                        >
                            ↑
                        </button>
                    </div>
                    <button
                        type="button"
                        className="tpe-heading-shift-reset"
                        data-hidden={headingOffsetY === 0 || undefined}
                        disabled={headingOffsetY === 0}
                        tabIndex={headingOffsetY === 0 ? -1 : undefined}
                        aria-label="Reset heading vertical shift to 0px"
                        title="Reset heading vertical shift to 0px"
                        onClick={() => setHeadingOffsetY(0)}
                    >
                        ↺
                    </button>
                </div>
                <div className="tpe-heading-scrim-row" role="group" aria-label="Heading backdrop scrim">
                    <span className="tpe-kicker">SCRIM</span>
                    <SegmentedControl
                        ariaLabel="Heading backdrop scrim"
                        value={headingScrim}
                        options={HEADING_SCRIM_OPTIONS.map((opt) => ({ value: opt.mode, label: opt.label, title: opt.title }))}
                        onChange={(mode) => onUpdateDraft({ ...draft, headingScrim: mode === 'soft' ? undefined : mode })}
                        className="tpe-nested-action-row"
                        buttonClassName="tpe-mode-btn tpe-nested-action"
                    />
                </div>
            </div>
            {hasUploadedVideo && detectedCrop && draft.sourceMediaInfo && (() => {
                const hasVerticalBars = detectedCrop.height < draft.sourceMediaInfo.height;
                const hasHorizontalBars = detectedCrop.width < draft.sourceMediaInfo.width;
                const trim = draft.cropBarTrim;
                const topTrim = Math.max(0, Math.round(trim?.top ?? 0));
                const botTrim = Math.max(0, Math.round(trim?.bottom ?? 0));
                const leftTrim = Math.max(0, Math.round(trim?.left ?? 0));
                const rightTrim = Math.max(0, Math.round(trim?.right ?? 0));
                const hasAnyTrim = topTrim > 0 || botTrim > 0 || leftTrim > 0 || rightTrim > 0;
                const getEdgeMaxAllowed = (edge: keyof CropEdgeTrim): number => {
                    const oppEdge: keyof CropEdgeTrim = edge === 'top' ? 'bottom' : edge === 'bottom' ? 'top' : edge === 'left' ? 'right' : 'left';
                    const axisSize = edge === 'top' || edge === 'bottom' ? detectedCrop.height : detectedCrop.width;
                    const oppVal = Math.max(0, Math.round(trim?.[oppEdge] ?? 0));
                    return Math.min(MAX_CROP_EDGE_TRIM_PX, Math.max(0, axisSize - 64 - oppVal));
                };
                const stepEdgeTrim = (edge: keyof CropEdgeTrim, delta: number) => {
                    const maxAllowed = getEdgeMaxAllowed(edge);
                    const curVal = Math.max(0, Math.round(trim?.[edge] ?? 0));
                    const nextVal = Math.max(0, Math.min(maxAllowed, curVal + delta));
                    if (nextVal === curVal) return;
                    const nextTrim: CropEdgeTrim = { ...trim, [edge]: nextVal };
                    const cleanTrim: CropEdgeTrim = {
                        ...(nextTrim.top ? { top: nextTrim.top } : {}),
                        ...(nextTrim.bottom ? { bottom: nextTrim.bottom } : {}),
                        ...(nextTrim.left ? { left: nextTrim.left } : {}),
                        ...(nextTrim.right ? { right: nextTrim.right } : {}),
                    };
                    onUpdateDraft({ ...draft, cropBarTrim: Object.keys(cleanTrim).length > 0 ? cleanTrim : undefined });
                };
                const edges: Array<{ key: keyof CropEdgeTrim; label: string; val: number; maxAllowed: number }> = [
                    ...(hasVerticalBars ? [{ key: 'top' as const, label: 'TOP', val: topTrim, maxAllowed: getEdgeMaxAllowed('top') }, { key: 'bottom' as const, label: 'BOT', val: botTrim, maxAllowed: getEdgeMaxAllowed('bottom') }] : []),
                    ...(hasHorizontalBars ? [{ key: 'left' as const, label: 'LEFT', val: leftTrim, maxAllowed: getEdgeMaxAllowed('left') }, { key: 'right' as const, label: 'RIGHT', val: rightTrim, maxAllowed: getEdgeMaxAllowed('right') }] : []),
                ];
                if (edges.length === 0) return null;
                return (
                    <div className="tpe-flex-col tpe-section-divider tpe-framing-section">
                        <span className="tpe-kicker">CROP BAR EDGE TRIM</span>
                        <div className="tpe-flex-row tpe-crop-trim-row">
                            {edges.map((e) => (
                                <div key={e.key} className="tpe-flex-row tpe-crop-trim-chip">
                                    <span className="tpe-crop-trim-label">{e.label}</span>
                                    <button type="button" className="tpe-crop-trim-step" disabled={e.val <= 0} aria-label={`Trim ${e.key} edge -1px`} title={`Reduce ${e.key} edge trim by 1px`} onClick={() => stepEdgeTrim(e.key, -1)}>−</button>
                                    <span className="tpe-crop-trim-val tpe-tabular-nums">{e.val}px</span>
                                    <button type="button" className="tpe-crop-trim-step" disabled={e.val >= e.maxAllowed} aria-label={`Trim ${e.key} edge +1px`} title={`Trim ${e.key} edge inward by 1px (removes matte ringing/edge seams)`} onClick={() => stepEdgeTrim(e.key, 1)}>+</button>
                                </div>
                            ))}
                            {hasAnyTrim && (
                                <button type="button" className="tpe-master-reset-btn" title="Reset edge trim to 0px" onClick={() => onUpdateDraft({ ...draft, cropBarTrim: undefined })}>RESET</button>
                            )}
                        </div>
                    </div>
                );
            })()}
            {hasUploadedVideo && aspectRatio === '4:5' && (
                <div className="tpe-flex-col tpe-section-divider tpe-framing-section">
                    <span className="tpe-kicker">4:5 BACKGROUND TREATMENT</span>
                    <div className="tpe-flex-row tpe-framing-ambient-row">
                        <button
                            type="button"
                            disabled={isAmbientBlurLockedOff}
                            aria-pressed={isAmbientBlurActive}
                            onClick={() => onUpdateDraft({ ...draft, enableAmbientBlur: draft.enableAmbientBlur === false })}
                            className="tpe-mode-btn"
                            data-size="xs"
                            data-active={isAmbientBlurActive}
                            title={isAmbientBlurLockedOff ? "Disabled at ≥100% zoom — zoom out (<100%) to enable ambient blur" : "Toggle the ambient video blur behind the TikTok 4:5 contain frame"}
                        >
                            AMBIENT BLUR
                        </button>
                        <span className="tpe-hint">
                            {isAmbientBlurLockedOff ? "Off at ≥100% zoom — zoom out (<100%) to toggle." : "Disabled removes the background blur layers."}
                        </span>
                    </div>
                </div>
            )}
        </div>
    );
};
