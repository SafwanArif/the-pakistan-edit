"use client";

import React, { useEffect, useEffectEvent } from "react";
import { HEADING_SCRIM_OPTIONS, resolveHeadingScrim, type Draft } from "@/types/carousel";
import { clamp } from "@/utils/primitives";
import { DraftResolver, getEffectiveSlideAsset } from "../utils/carouselDataAccessors";
import { ScrubPillSlider } from "./ScrubPillSlider";
import { useNativePopover } from "./EditorialTools";
import { HistoryStepButtons, SegmentedControl } from "./StudioPrimitives";
import { FitWidthIcon, CoverGridIcon, FitHeightIcon } from "@/components/icons/TPEIcons";

const SNAP_MODES = ['height', 'width', 'grid'] as const;
const SNAP_MODE_LABELS: Record<(typeof SNAP_MODES)[number], string> = {
    height: 'FIT H',
    width: 'FIT W',
    grid: 'COVER',
};

interface FocalToolkitProps {
    activeDraft: Draft;
    updateDraft: (draft: Draft) => void;
    currentStep: number;
    setStep: (step: number) => void | Promise<void>;
    undo?: () => void;
    redo?: () => void;
    canUndo?: boolean;
    canRedo?: boolean;
}

/**
 * Floating HUD for per-slide focal pan/zoom, snap mode, slide steps, and undo/redo.
 */
export const FocalToolkit: React.FC<FocalToolkitProps> = ({
    activeDraft, updateDraft, currentStep, setStep, undo, redo, canUndo, canRedo,
}) => {
    const hudPop = useNativePopover();
    const onAutoHideHud = useEffectEvent(() => hudPop.hide());
    const asset = getEffectiveSlideAsset(currentStep, activeDraft);
    const hasImage = Boolean(asset.image);
    useEffect(() => {
        if (!hasImage) onAutoHideHud();
    }, [hasImage]);

    const handleSliderChange = (field: string, value: number, min: number, max: number) => {
        const val = clamp(value, min, max);
        updateDraft(DraftResolver.set(`slide-${currentStep}-${field}`, val, activeDraft));
    };

    const handleAddAngle = (e: React.MouseEvent) => {
        e.preventDefault();
        const newSlides = [...(activeDraft.extraSlides || [])];
        newSlides.push({ heading: '', content: '', sourceName: '', sourcePrefix: 'SOURCE:' });
        const nextDraft = { ...activeDraft, extraSlides: newSlides };
        const nextStep = 2 + newSlides.length;
        updateDraft(nextDraft);
        void Promise.resolve(setStep(nextStep)).catch((err) => console.error("FOCAL_STEP_ERROR:", err));
    };

    const handleRemoveAngle = (e: React.MouseEvent) => {
        e.preventDefault();
        const index = currentStep - 3;
        if (currentStep <= 3 || index < 0 || !activeDraft.extraSlides) return;
        const slides = [...activeDraft.extraSlides];
        slides.splice(index, 1);
        let nextSlideAssets = activeDraft.slideAssets;
        if (activeDraft.slideAssets) {
            const rebuilt: NonNullable<Draft["slideAssets"]> = {};
            for (const [key, val] of Object.entries(activeDraft.slideAssets)) {
                const num = Number(key);
                if (num === currentStep) continue;
                rebuilt[num > currentStep ? num - 1 : num] = val;
            }
            nextSlideAssets = rebuilt;
        }
        const nextDraft = { ...activeDraft, extraSlides: slides, slideAssets: nextSlideAssets };
        const nextStep = currentStep - 1;
        updateDraft(nextDraft);
        void Promise.resolve(setStep(nextStep)).catch((err) => console.error("FOCAL_STEP_ERROR:", err));
    };

    const handleCycleSnap = () => {
        const currentMode = asset.snapMode || 'height';
        const next = SNAP_MODES[(SNAP_MODES.indexOf(currentMode) + 1) % SNAP_MODES.length] ?? 'height';
        updateDraft(DraftResolver.patchSlide(currentStep, {
            snapMode: next,
            imageZoom: 100,
            imagePosX: 50,
            imagePosY: 50,
            imagePosY_Square: 50,
        }, activeDraft));
    };

    if (currentStep < 1) return null;

    const currentSnapMode = asset.snapMode || 'height';
    const currentScrim = resolveHeadingScrim(asset.scrim);

    return (
        <div className="tpe-flex-col tpe-focal-hud">
            {/* CONTEXTUAL HUD ROW */}
            <div className="tpe-flex-row tpe-focal-hud-row">
                <HistoryStepButtons
                    canUndo={canUndo}
                    canRedo={canRedo}
                    onUndo={undo}
                    onRedo={redo}
                    ariaLabel="Carousel undo and redo"
                    className="tpe-flex-row"
                    buttonClassName="tpe-hud-toggle tpe-focal-hud-icon-btn"
                />

                {currentStep >= 3 && (
                    <button type="button" onClick={handleAddAngle} className="tpe-hud-toggle tpe-focal-hud-step-btn" aria-label="Add Angle">
                        +
                    </button>
                )}

                {hasImage && (
                    <button
                        type="button"
                        popoverTarget={hudPop.popoverId}
                        aria-expanded={hudPop.open}
                        aria-haspopup="dialog"
                        className="tpe-hud-toggle tpe-focal-hud-toggle-btn"
                        data-active={hudPop.open}
                        style={hudPop.triggerStyle}
                    >
                        FOCAL TOOLS
                    </button>
                )}

                {currentStep >= 3 && activeDraft.extraSlides && activeDraft.extraSlides.length > 0 && (
                    <button
                        type="button"
                        onClick={handleRemoveAngle}
                        disabled={currentStep === 3}
                        className="tpe-hud-toggle tpe-focal-hud-step-btn"
                        data-tone="danger"
                        aria-label="Remove Angle"
                    >
                        -
                    </button>
                )}
            </div>

            <div
                id={hudPop.popoverId}
                popover="auto"
                role="dialog"
                aria-label="Focal controls"
                data-anchor-pos="bottom-center"
                className="tpe-popover-surface tpe-flex-col tpe-hud-container tpe-focal-hud-panel"
                style={hudPop.popoverStyle}
                onToggle={hudPop.onToggle}
            >
                {hudPop.open && hasImage && (
                    <div className="tpe-hud-grid">
                        <ScrubPillSlider label="ZOOM" min={10} max={800} value={asset.imageZoom ?? 100} defaultValue={100} unit="%" width="100%" resetKey={`${currentStep}:zoom`} onChange={(v) => handleSliderChange("imageZoom", v, 10, 800)} />
                        <ScrubPillSlider label="PAN X" min={0} max={100} value={asset.imagePosX ?? 50} defaultValue={50} unit="%" width="100%" resetKey={`${currentStep}:posX`} onChange={(v) => handleSliderChange("imagePosX", v, 0, 100)} />
                        <ScrubPillSlider label="PAN Y" min={0} max={100} value={asset.imagePosY ?? 50} defaultValue={50} unit="%" width="100%" resetKey={`${currentStep}:posY`} onChange={(v) => handleSliderChange("imagePosY", v, 0, 100)} />
                        <ScrubPillSlider label="PAN Y (FB)" min={0} max={100} value={asset.imagePosY_Square ?? asset.imagePosY ?? 50} defaultValue={50} unit="%" width="100%" resetKey={`${currentStep}:posY_Sq`} onChange={(v) => handleSliderChange("imagePosY_Square", v, 0, 100)} />

                        <div className="tpe-flex-row tpe-focal-snap-wrap">
                            <button
                                type="button"
                                onClick={handleCycleSnap}
                                className="tpe-btn-primary tpe-focal-snap-btn"
                                aria-label={`Snap mode: ${SNAP_MODE_LABELS[currentSnapMode]} — click to cycle and reset focal controls`}
                                title={`Snap mode: ${SNAP_MODE_LABELS[currentSnapMode]} (click to cycle & reset)`}
                            >
                                {currentSnapMode === 'width' ? <FitWidthIcon /> : currentSnapMode === 'grid' ? <CoverGridIcon /> : <FitHeightIcon />}
                            </button>
                            <span className="tpe-focal-snap-label">{SNAP_MODE_LABELS[currentSnapMode]}</span>
                        </div>

                        <div className="tpe-focal-scrim-wrap" role="group" aria-label="Slide scrim intensity">
                            <span className="tpe-kicker">SCRIM</span>
                            <SegmentedControl
                                ariaLabel="Slide scrim intensity"
                                value={currentScrim}
                                options={HEADING_SCRIM_OPTIONS.map((opt) => ({ value: opt.mode, label: opt.label, title: opt.title }))}
                                onChange={(mode) => updateDraft(DraftResolver.patchSlide(currentStep, { scrim: mode }, activeDraft))}
                                className="tpe-nested-action-row"
                                buttonClassName="tpe-mode-btn tpe-nested-action"
                            />
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};
