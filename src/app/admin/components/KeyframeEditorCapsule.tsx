"use client";

import React from "react";
import { getNativeFrameInfo, stepTimelineToNativeFrame, type VideoDraft } from "@/types/news";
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
    activeFraming: { zoom: number; posX: number; posY: number; panY?: number };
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
}

/** Nested keyframe creation bar and active PRE/POST framing editor capsule. */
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
    activeFraming,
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
}) => {
    const deleteMenu = useNativePopover();
    const hideDeleteMenu = deleteMenu.hide;

    const onZoomChange = (v: number) => onFramingSliderChange('zoom', v);
    const onPanChange = (v: number) => onFramingSliderChange('posX', v);
    const onPosYChange = (v: number) => onFramingSliderChange('posY', v);
    const onPanYChange = (v: number) => onFramingSliderChange('panY', v);

    const selectPre = () => onSetKfEditSide('pre');
    const selectPost = () => onSetKfEditSide('post');
    const commitPre = (t: number) => onUpdateKeyframeTime?.(t, 'pre', true);
    const commitPost = (t: number) => onUpdateKeyframeTime?.(t, 'post', true);
    const nudgeSide = (side: 'pre' | 'post', frames: number) => {
        const base = side === 'pre' ? (activePreTime ?? activePostTime ?? 0) : (activePostTime ?? 0);
        onUpdateKeyframeTime?.(stepTimelineToNativeFrame(draft, base, frames), side, true);
    };
    const nudgePre = (frames: number) => nudgeSide('pre', frames);
    const nudgePost = (frames: number) => nudgeSide('post', frames);

    const isSnap = isParked && activeKeyframeEasing === 'snap';
    const isPreMode = isSnap && kfEditSide === 'pre';
    const targetAccent = isPreMode ? 'var(--ui-pre)' : 'var(--ui-accent)';
    const onSnapModeSelect = (v: number) => {
        if ((v === 1) !== isSnap) onToggleEasing();
    };

    if (!isParked) {
        return (
            <div className="tpe-nested-action-row tpe-nested-capsule">
                <button type="button" onClick={() => onAddOrUpdateKeyframe('snap')} className="tpe-mode-btn tpe-nested-action" title="Insert a Snap Keyframe (with independent PRE & POST states) at playhead">
                    <KeyDiamondGlyph kind="snap" />
                    <span>SNAP</span>
                </button>
                <button type="button" onClick={() => onAddOrUpdateKeyframe('smooth')} className="tpe-mode-btn tpe-nested-action" title="Insert a Smooth Camera Glide keyframe at playhead">
                    <KeyDiamondGlyph kind="glide" />
                    <span>GLIDE</span>
                </button>
            </div>
        );
    }

    const canUpdateTime = Boolean(onUpdateKeyframeTime);
    const postTime = activePostTime ?? 0;
    const preTime = activePreTime ?? postTime;
    const canNudgePreNext = preTime < postTime - 0.0005;
    const canNudgePostNext = !(duration > 0) || postTime < duration - 0.0005;
    const formatFrameHint = (time: number): string => {
        const info = getNativeFrameInfo(draft, time);
        return info ? ` · Frame ${info.frameNumber} @ ${Number(info.fps.toFixed(3))}fps (${info.isVfr ? "VFR" : "CFR"})` : "";
    };

    return (
        <div className="tpe-flex-row tpe-kf-capsule" data-mode={isPreMode ? 'pre' : 'post'}>
            <div className="tpe-flex-col tpe-kf-col">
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
                            onSelect={selectPre}
                            onCommitTime={canUpdateTime ? commitPre : undefined}
                            onNudgeTime={canUpdateTime ? nudgePre : undefined}
                        />
                        <KeyframeTimeChip
                            prefix="◧ POST"
                            time={postTime}
                            active={!isPreMode}
                            accentColor="var(--ui-accent)"
                            resetKey={activeKeyframeId ? `${activeKeyframeId}:post` : undefined}
                            title={`Select & preview outgoing POST framing${formatFrameHint(postTime)}`}
                            canNudgeNext={canNudgePostNext}
                            onSelect={selectPost}
                            onCommitTime={canUpdateTime ? commitPost : undefined}
                            onNudgeTime={canUpdateTime ? nudgePost : undefined}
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
                        onCommitTime={canUpdateTime ? commitPost : undefined}
                        onNudgeTime={canUpdateTime ? nudgePost : undefined}
                    />
                )}
            </div>

            <FramingControlTrio
                isTopBox45={isTopBox45}
                isLetterboxActive={isLetterboxActive}
                canPanX={canPanX}
                canPanY={canPanY}
                zoom={activeFraming.zoom}
                posX={activeFraming.posX}
                posY={activeFraming.posY}
                panY={activeFraming.panY ?? 50}
                zoomMin={zoomMin}
                zoomMax={zoomMax}
                accentColor={targetAccent}
                pillWidth="108px"
                resetKey={activeKeyframeId ? `${activeKeyframeId}:${kfEditSide}` : undefined}
                onZoomChange={onZoomChange}
                onPanChange={onPanChange}
                onPosYChange={onPosYChange}
                onPanYChange={onPanYChange}
            />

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
        </div>
    );
};
KeyframeEditorCapsule.displayName = "KeyframeEditorCapsule";
