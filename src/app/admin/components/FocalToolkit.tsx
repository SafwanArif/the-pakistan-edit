"use client";

import React, { useEffect, useEffectEvent, useRef } from "react";
import { resolveHeadingScrim, type Draft, type HeadingScrimMode } from "@/types/carousel";
import { clamp } from "@/utils/primitives";
import { DraftResolver, getEffectiveSlideAsset } from "../utils/carouselDataAccessors";
import { FocalSlider } from "./FocalSlider";
import { hidePopover, useNativePopover } from "./EditorialTools";
import { UndoIcon, RedoIcon, FitWidthIcon, CoverGridIcon, FitHeightIcon } from "@/components/icons/TPEIcons";

const SNAP_MODES = ['height', 'width', 'grid'] as const;
const SNAP_MODE_LABELS: Record<(typeof SNAP_MODES)[number], string> = {
    height: 'FIT H',
    width: 'FIT W',
    grid: 'COVER',
};
const SCRIM_OPTIONS: { id: HeadingScrimMode; label: string; title: string }[] = [
    { id: 'off', label: 'OFF', title: 'No backdrop scrim (text shadow only)' },
    { id: 'soft', label: 'SOFT', title: 'Smooth eased pine-black scrim (default)' },
    { id: 'deep', label: 'DEEP', title: 'Deep pine-black scrim for pure white / blown-out backgrounds' },
];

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
    const hudPopRef = useRef<HTMLDivElement>(null);
    const onAutoHideHud = useEffectEvent(() => hidePopover(hudPopRef.current));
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
                <button
                    type="button"
                    onClick={undo}
                    disabled={!canUndo}
                    className="tpe-hud-toggle tpe-focal-hud-icon-btn"
                    aria-label="Undo"
                >
                    <UndoIcon />
                </button>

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

                <button
                    type="button"
                    aria-label="Redo"
                    onClick={redo}
                    disabled={!canRedo}
                    className="tpe-hud-toggle tpe-focal-hud-icon-btn"
                >
                    <RedoIcon />
                </button>
            </div>

            <div
                ref={hudPopRef}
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
                        <FocalSlider label="ZOOM" min={10} max={800} value={asset.imageZoom ?? 100} defaultValue={100} field="imageZoom" unit="%" resetKey={`${currentStep}:${asset.imageZoom ?? 100}`} onChange={handleSliderChange} />
                        <FocalSlider label="PAN X" min={0} max={100} value={asset.imagePosX ?? 50} defaultValue={50} field="imagePosX" resetKey={`${currentStep}:${asset.imagePosX ?? 50}`} onChange={handleSliderChange} />
                        <FocalSlider label="PAN Y" min={0} max={100} value={asset.imagePosY ?? 50} defaultValue={50} field="imagePosY" resetKey={`${currentStep}:${asset.imagePosY ?? 50}`} onChange={handleSliderChange} />
                        <FocalSlider label="PAN Y (FB)" min={0} max={100} value={asset.imagePosY_Square ?? asset.imagePosY ?? 50} defaultValue={50} field="imagePosY_Square" resetKey={`${currentStep}:${asset.imagePosY_Square ?? asset.imagePosY ?? 50}`} onChange={handleSliderChange} />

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
                            <span className="tpe-focal-slider-label">SCRIM</span>
                            <div className="tpe-nested-action-row">
                                {SCRIM_OPTIONS.map((opt) => (
                                    <button
                                        key={opt.id}
                                        type="button"
                                        aria-pressed={currentScrim === opt.id}
                                        className="tpe-mode-btn tpe-nested-action"
                                        data-active={currentScrim === opt.id}
                                        title={opt.title}
                                        onClick={() => updateDraft(DraftResolver.patchSlide(currentStep, { scrim: opt.id }, activeDraft))}
                                    >
                                        {opt.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};
