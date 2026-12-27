"use client";

import React, { useState } from "react";
import { getNativeFrameInfo, is45LetterboxZoom, stepTimelineToNativeFrame, type VideoDraft, type VideoFraming } from "@/types/news";
import { useNativePopover } from "./EditorialTools";
import { FramingControlTrio, KeyDiamondGlyph, KeyframeTimeChip, SnapCap } from "./FramingToolbarPrimitives";

const SNAP_MODE_OPTIONS = [
    { label: 'SNAP', val: 1, title: 'Instant angle snap with independent PRE & POST states' },
    { label: 'GLIDE', val: 0, title: 'Smooth continuous camera glide through keyframe' },
];

interface KeyframeEditorCapsuleProps {
    draft: VideoDraft;
    duration: number;
    isParked: boolean;
    activeKeyframeId?: string;
    kfCount: number;
    isTopBox45: boolean;
    isLetterboxActive: boolean;
    canPanX: boolean;
    canPanY: boolean;
    canPanDefault: boolean;
    canPanYDefault: boolean;
    activeFraming: { zoom: number; posX: number; posY: number; panY?: number };
    defaultFraming: VideoFraming;
    zoomMin: number;
    zoomMax: number;
    activePreTime?: number;
    activePostTime?: number;
    activeKeyframeEasing?: 'smooth' | 'snap';
    kfEditSide: 'post' | 'pre';
    onAddOrUpdateKeyframe: (kind: 'smooth' | 'snap') => void;
    onRemoveKeyframe: () => void;
    onUpdateKeyframeTime?: (nextTime: number, side?: 'pre' | 'post', quantizeToFrame?: boolean) => void;
    onSetKfEditSide: (side: 'post' | 'pre') => void;
    onToggleEasing: () => void;
    onClearAllKeyframes: () => void;
    onFramingSliderChange: (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => void;
    onDefaultFramingChange: (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => void;
}

/** Unified Camera & Keyframes drawer with persistent `FramingControlTrio` slot so mid-drag auto-keyframing keeps pointer capture. */
export const KeyframeEditorCapsule: React.FC<KeyframeEditorCapsuleProps> = ({
    draft,
    duration,
    isParked,
    activeKeyframeId,
    kfCount,
    isTopBox45,
    isLetterboxActive,
    canPanX,
    canPanY,
    canPanDefault,
    canPanYDefault,
    activeFraming,
    defaultFraming,
    zoomMin,
    zoomMax,
    activePreTime,
    activePostTime,
    activeKeyframeEasing,
    kfEditSide,
    onAddOrUpdateKeyframe,
    onRemoveKeyframe,
    onUpdateKeyframeTime,
    onSetKfEditSide,
    onToggleEasing,
    onClearAllKeyframes,
    onFramingSliderChange,
    onDefaultFramingChange,
}) => {
    const deleteMenu = useNativePopover();
    const hideDeleteMenu = deleteMenu.hide;
    const [editBaseMode, setEditBaseMode] = useState(false);
    const [prevIsParked, setPrevIsParked] = useState(isParked);
    if (isParked !== prevIsParked) {
        setPrevIsParked(isParked);
        if (isParked && editBaseMode) setEditBaseMode(false);
    }

    const isEditingBase = !isParked && (kfCount === 0 || editBaseMode);
    const effectiveFraming = isEditingBase ? defaultFraming : activeFraming;
    const effectiveLetterbox = isEditingBase ? is45LetterboxZoom(draft.aspectRatio, defaultFraming.zoom) : isLetterboxActive;
    const effectiveCanPanX = isEditingBase ? canPanDefault : canPanX;
    const effectiveCanPanY = isEditingBase ? canPanYDefault : canPanY;
    const handleFieldChange = (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => {
        if (isEditingBase) onDefaultFramingChange(field, val);
        else onFramingSliderChange(field, val);
    };

    const isSnap = isParked && activeKeyframeEasing === 'snap';
    const isPreMode = isSnap && kfEditSide === 'pre';
    const targetAccent = isPreMode ? 'var(--ui-pre)' : 'var(--ui-accent)';
    const onSnapModeSelect = (v: number) => {
        if ((v === 1) !== isSnap) onToggleEasing();
    };

    const canUpdateTime = Boolean(onUpdateKeyframeTime);
    const postTime = activePostTime ?? 0;
    const preTime = activePreTime ?? postTime;
    const canNudgePreNext = preTime < postTime - 0.0005;
    const canNudgePostNext = !(duration > 0) || postTime < duration - 0.0005;
    const nudgeSide = (side: 'pre' | 'post', frames: number) => {
        const base = side === 'pre' ? preTime : postTime;
        onUpdateKeyframeTime?.(stepTimelineToNativeFrame(draft, base, frames), side, true);
    };
    const formatFrameHint = (time: number): string => {
        const info = getNativeFrameInfo(draft, time);
        return info ? ` · Frame ${info.frameNumber} @ ${Number(info.fps.toFixed(3))}fps (${info.isVfr ? "VFR" : "CFR"})` : "";
    };

    return (
        <div className="tpe-flex-row tpe-kf-capsule" data-mode={isPreMode ? 'pre' : 'post'}>
            <div className="tpe-flex-col tpe-kf-col">
                {isParked ? (
                    <>
                        <SnapCap
                            ariaLabel="Keyframe interpolation mode"
                            value={isSnap ? 1 : 0}
                            options={SNAP_MODE_OPTIONS}
                            onSelect={onSnapModeSelect}
                        />
                        {isSnap ? (
                            <div className="tpe-flex-row tpe-kf-chip-row">
                                <KeyframeTimeChip
                                    prefix="◧ PRE"
                                    time={preTime}
                                    active={isPreMode}
                                    accentColor="var(--ui-pre)"
                                    resetKey={activeKeyframeId ? `${activeKeyframeId}:pre` : undefined}
                                    title={`Select & preview incoming PRE framing${formatFrameHint(preTime)}`}
                                    canNudgeNext={canNudgePreNext}
                                    onSelect={() => onSetKfEditSide('pre')}
                                    onCommitTime={canUpdateTime ? (t) => onUpdateKeyframeTime?.(t, 'pre', true) : undefined}
                                    onNudgeTime={canUpdateTime ? (f) => nudgeSide('pre', f) : undefined}
                                />
                                <KeyframeTimeChip
                                    prefix="◧ POST"
                                    time={postTime}
                                    active={!isPreMode}
                                    accentColor="var(--ui-accent)"
                                    resetKey={activeKeyframeId ? `${activeKeyframeId}:post` : undefined}
                                    title={`Select & preview outgoing POST framing${formatFrameHint(postTime)}`}
                                    canNudgeNext={canNudgePostNext}
                                    onSelect={() => onSetKfEditSide('post')}
                                    onCommitTime={canUpdateTime ? (t) => onUpdateKeyframeTime?.(t, 'post', true) : undefined}
                                    onNudgeTime={canUpdateTime ? (f) => nudgeSide('post', f) : undefined}
                                />
                            </div>
                        ) : (
                            <KeyframeTimeChip
                                prefix="◆ GLIDE"
                                time={postTime}
                                active={true}
                                accentColor="var(--ui-accent)"
                                resetKey={activeKeyframeId ? `${activeKeyframeId}:glide` : undefined}
                                title={`Smooth glide keyframe${formatFrameHint(postTime)}`}
                                canNudgeNext={canNudgePostNext}
                                onCommitTime={canUpdateTime ? (t) => onUpdateKeyframeTime?.(t, 'post', true) : undefined}
                                onNudgeTime={canUpdateTime ? (f) => nudgeSide('post', f) : undefined}
                            />
                        )}
                    </>
                ) : (
                    <div className="tpe-nested-action-row tpe-nested-capsule">
                        <button type="button" onClick={() => onAddOrUpdateKeyframe('snap')} className="tpe-mode-btn tpe-nested-action" title="Insert a Snap Keyframe (with independent PRE & POST states) at playhead">
                            <KeyDiamondGlyph kind="snap" />
                            <span>SNAP</span>
                        </button>
                        <button type="button" onClick={() => onAddOrUpdateKeyframe('smooth')} className="tpe-mode-btn tpe-nested-action" title="Insert a Smooth Camera Glide keyframe at playhead">
                            <KeyDiamondGlyph kind="glide" />
                            <span>GLIDE</span>
                        </button>
                        {kfCount > 0 && (
                            <button
                                type="button"
                                aria-pressed={editBaseMode}
                                onClick={() => setEditBaseMode((v) => !v)}
                                className="tpe-mode-btn tpe-nested-action"
                                data-active={editBaseMode}
                                title="Edit default base framing without inserting a keyframe"
                            >
                                BASE
                            </button>
                        )}
                    </div>
                )}
            </div>

            <FramingControlTrio
                isTopBox45={isTopBox45}
                isLetterboxActive={effectiveLetterbox}
                canPanX={effectiveCanPanX}
                canPanY={effectiveCanPanY}
                zoom={effectiveFraming.zoom}
                posX={effectiveFraming.posX}
                posY={effectiveFraming.posY}
                panY={effectiveFraming.panY ?? 50}
                zoomMin={zoomMin}
                zoomMax={zoomMax}
                accentColor={targetAccent}
                pillWidth="108px"
                padNon45Zoom={isEditingBase}
                resetKey={isParked && activeKeyframeId ? `${activeKeyframeId}:${kfEditSide}` : (isEditingBase ? 'base' : 'live')}
                onZoomChange={(v) => handleFieldChange('zoom', v)}
                onPanChange={(v) => handleFieldChange('posX', v)}
                onPosYChange={(v) => handleFieldChange('posY', v)}
                onPanYChange={(v) => handleFieldChange('panY', v)}
            />

            {isParked && (
                <div className="tpe-kf-del-anchor">
                    <button
                        type="button"
                        popoverTarget={deleteMenu.popoverId}
                        aria-expanded={deleteMenu.open}
                        aria-label="Delete keyframe options"
                        aria-haspopup="menu"
                        style={deleteMenu.triggerStyle}
                        className="tpe-kf-del-trigger"
                        title="Delete keyframe options"
                    >
                        ✕
                    </button>
                    <div
                        id={deleteMenu.popoverId}
                        popover="auto"
                        role="menu"
                        aria-label="Delete keyframe actions"
                        onToggle={deleteMenu.onToggle}
                        data-anchor-pos="top-start"
                        style={deleteMenu.popoverStyle}
                        className="tpe-popover-surface tpe-flex-col tpe-kf-del-menu"
                    >
                        <button
                            type="button"
                            role="menuitem"
                            onClick={() => { hideDeleteMenu(); onRemoveKeyframe(); }}
                            className="tpe-mode-btn tpe-kf-del-item"
                            data-tone="danger"
                        >
                            ✕ Delete Keyframe
                        </button>
                        {kfCount > 1 && (
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => { hideDeleteMenu(); onClearAllKeyframes(); }}
                                className="tpe-mode-btn tpe-kf-del-item"
                                data-tone="danger"
                            >
                                🗑 Delete All ({kfCount})
                            </button>
                        )}
                        <button
                            type="button"
                            role="menuitem"
                            popoverTarget={deleteMenu.popoverId}
                            popoverTargetAction="hide"
                            className="tpe-mode-btn tpe-kf-del-item"
                        >
                            Cancel
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};
KeyframeEditorCapsule.displayName = "KeyframeEditorCapsule";
