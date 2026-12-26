"use client";

import React from "react";
import {
    getActiveSourceCrop,
    getHeadingOffsetBounds,
    getVideoHeadingOffsetY,
    getVideoHeadingPreset,
    getVideoHeadingScrim,
    is45LetterboxZoom,
    MAX_CROP_EDGE_TRIM_PX,
    type CropEdgeTrim,
    type HeadingScrimMode,
    type VideoAspectRatio,
    type VideoDraft,
    type VideoFraming,
} from "@/types/news";
import { FramingControlTrio } from "./FramingToolbarPrimitives";
import { ScrubPillSlider } from "./ScrubPillSlider";

const HEADLINE_PRESETS = [
    { id: 'top' as const, label: 'UPPER THIRD', title: 'Upper Third: Safely positioned below the branding masthead; leaves center footage clear' },
    { id: 'center' as const, label: 'OPTICAL CENTER', title: 'Optical Center: Centered at primary eye level for maximum FYP retention hook' },
    { id: 'bottom' as const, label: 'LOWER THIRD', title: 'Lower Third: Broadcast lower third; positioned safely above native TikTok caption UI' },
];

const HEADING_SCRIM_OPTIONS: { id: HeadingScrimMode; label: string; title: string }[] = [
    { id: 'off', label: 'OFF', title: 'No backdrop scrim (text shadow only)' },
    { id: 'soft', label: 'SOFT', title: 'Smooth eased pine-black scrim (default)' },
    { id: 'deep', label: 'DEEP', title: 'Deep pine-black scrim for pure white / blown-out backgrounds' },
];

interface LayoutFramingDrawerProps {
    draft: VideoDraft;
    aspectRatio: VideoAspectRatio;
    hasUploadedVideo: boolean;
    defaultFraming: VideoFraming;
    canPanDefault: boolean;
    canPanYDefault: boolean;
    zoomMin: number;
    zoomMax: number;
    isAmbientBlurLockedOff: boolean;
    isAmbientBlurActive: boolean;
    onUpdateDraft: (draft: VideoDraft) => void;
    onDefaultFramingChange: (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => void;
}

/** Layout drawer controlling heading preset/Y-shift/scrim, default framing, black-bar crop edge trim, and 4:5 ambient blur. */
export const LayoutFramingDrawer: React.FC<LayoutFramingDrawerProps> = ({
    draft,
    aspectRatio,
    hasUploadedVideo,
    defaultFraming,
    canPanDefault,
    canPanYDefault,
    zoomMin,
    zoomMax,
    isAmbientBlurLockedOff,
    isAmbientBlurActive,
    onUpdateDraft,
    onDefaultFramingChange,
}) => {
    const headingPreset = getVideoHeadingPreset(draft, aspectRatio);
    const headingScrim = getVideoHeadingScrim(draft);
    const headingOffsetBounds = getHeadingOffsetBounds(aspectRatio, headingPreset);
    const headingOffsetY = getVideoHeadingOffsetY(draft, aspectRatio);
    const isDefaultLetterboxActive = is45LetterboxZoom(aspectRatio, defaultFraming.zoom);

    const setHeadingOffsetY = (nextOffset: number) => {
        const clamped = Math.round(Math.min(headingOffsetBounds.max, Math.max(headingOffsetBounds.min, nextOffset)));
        const nextMap = { ...draft.headingOffsetYByRatio };
        if (clamped === 0) delete nextMap[aspectRatio];
        else nextMap[aspectRatio] = clamped;
        onUpdateDraft({ ...draft, headingOffsetYByRatio: Object.keys(nextMap).length ? nextMap : undefined });
    };

    return (
        <div className="tpe-deck-surface tpe-flex-col tpe-framing-layout-deck">
            <span className="tpe-kicker">HEADING PLACEMENT · {aspectRatio}</span>
            <div className="tpe-flex-col tpe-heading-placement-capsule">
                <div className="tpe-nested-action-row" role="group" aria-label={`Headings placement for ${aspectRatio}`}>
                    {HEADLINE_PRESETS.map((p) => (
                        <button
                            key={p.id}
                            type="button"
                            aria-pressed={headingPreset === p.id}
                            className="tpe-mode-btn tpe-nested-action"
                            data-active={headingPreset === p.id}
                            onClick={() => {
                                if (headingPreset !== p.id) {
                                    const nextOffsets = { ...draft.headingOffsetYByRatio };
                                    delete nextOffsets[aspectRatio];
                                    onUpdateDraft({
                                        ...draft,
                                        headingPresets: { ...draft.headingPresets, [aspectRatio]: p.id },
                                        headingOffsetYByRatio: Object.keys(nextOffsets).length ? nextOffsets : undefined,
                                    });
                                }
                            }}
                            title={p.title}
                        >
                            {p.label}
                        </button>
                    ))}
                </div>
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
                    <div className="tpe-nested-action-row">
                        {HEADING_SCRIM_OPTIONS.map((opt) => (
                            <button
                                key={opt.id}
                                type="button"
                                aria-pressed={headingScrim === opt.id}
                                className="tpe-mode-btn tpe-nested-action"
                                data-active={headingScrim === opt.id}
                                title={opt.title}
                                onClick={() => onUpdateDraft({ ...draft, headingScrim: opt.id === 'soft' ? undefined : opt.id })}
                            >
                                {opt.label}
                            </button>
                        ))}
                    </div>
                </div>
            </div>
            {hasUploadedVideo && (
                <>
                    <div className="tpe-flex-col tpe-section-divider tpe-framing-section">
                        <span className="tpe-kicker">DEFAULT FRAMING · {aspectRatio}</span>
                        <div className="tpe-flex-row tpe-framing-sliders-row">
                            <FramingControlTrio
                                isTopBox45={aspectRatio === '4:5'}
                                isLetterboxActive={isDefaultLetterboxActive}
                                canPanX={canPanDefault}
                                canPanY={canPanYDefault}
                                zoom={defaultFraming.zoom}
                                posX={defaultFraming.posX}
                                posY={defaultFraming.posY}
                                panY={defaultFraming.panY ?? 50}
                                zoomMin={zoomMin}
                                zoomMax={zoomMax}
                                pillWidth="112px"
                                colClassName="tpe-flex-col tpe-framing-slider-col"
                                padNon45Zoom={true}
                                zoomTitle="Default zoom for this aspect ratio; keyframes override it where present (Alt+Click to reset)"
                                panTitle="Default horizontal pan for this aspect ratio (Alt+Click to reset)"
                                posYTitle="Default 4:5 vertical position (0% = bottom, 100% = top; Alt+Click to reset)"
                                panYTitle="Default vertical pan when zoomed in (0% = top, 50% = center, 100% = bottom; Alt+Click to reset)"
                                onZoomChange={(v) => onDefaultFramingChange('zoom', v)}
                                onPanChange={(v) => onDefaultFramingChange('posX', v)}
                                onPosYChange={(v) => onDefaultFramingChange('posY', v)}
                                onPanYChange={(v) => onDefaultFramingChange('panY', v)}
                            />
                        </div>
                        <span className="tpe-hint">
                            Sets framing without creating keyframes. Existing keyframes override it where they apply.
                        </span>
                        {draft.sourceMediaInfo?.detectedCrop && (() => {
                            const detectedCrop = draft.sourceMediaInfo.detectedCrop;
                            const activeCrop = getActiveSourceCrop(draft);
                            const displayCrop = activeCrop ?? detectedCrop;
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
                            return (
                                <div className="tpe-flex-col tpe-framing-ambient-row">
                                    <div className="tpe-flex-row tpe-framing-ambient-row">
                                        <button
                                            type="button"
                                            aria-pressed={Boolean(draft.cropBlackBars)}
                                            onClick={() => onUpdateDraft({ ...draft, cropBlackBars: !draft.cropBlackBars })}
                                            className="tpe-mode-btn tpe-tabular-nums"
                                            data-size="xs"
                                            data-active={Boolean(draft.cropBlackBars)}
                                            title={`Ignore baked-in black bars and frame Contain, Fill & Ambient Blur to active ${displayCrop.width}×${displayCrop.height} picture`}
                                        >
                                            ✂ CROP BARS ({displayCrop.width}×{displayCrop.height})
                                        </button>
                                        <span className="tpe-hint">
                                            {draft.cropBlackBars
                                                ? `Active framing uses ${displayCrop.width}×${displayCrop.height} (black bars ignored).`
                                                : `Black bars detected (${draft.sourceMediaInfo.width}×${draft.sourceMediaInfo.height} → ${detectedCrop.width}×${detectedCrop.height}).`}
                                        </span>
                                    </div>
                                    {draft.cropBlackBars && edges.length > 0 && (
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
                                    )}
                                </div>
                            );
                        })()}
                    </div>
                    {aspectRatio === '4:5' && (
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
                </>
            )}
        </div>
    );
};
