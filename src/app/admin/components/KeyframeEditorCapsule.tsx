"use client";

import React, { useCallback, useId, useLayoutEffect, useRef } from "react";
import { nudgeTimeToFrame, type SourceFrameIndex } from "@/types/news";
import { FramingControlTrio, KeyDiamondGlyph, KeyframeTimeChip, SnapCap } from "./FramingToolbarPrimitives";

const SNAP_MODE_OPTIONS = [
    { label: 'SNAP', val: 1, title: 'Instant angle snap with independent PRE & POST states' },
    { label: 'GLIDE', val: 0, title: 'Smooth continuous camera glide through keyframe' },
];

interface KeyframeEditorCapsuleProps {
    sourceFps: number;
    sourceFrameIndex?: SourceFrameIndex;
    duration: number;
    isParked: boolean;
    kfCount: number;
    isTopBox45: boolean;
    isLetterboxActive: boolean;
    canPanX: boolean;
    activeFraming: { zoom: number; posX: number; posY: number };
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
    onFramingSliderChange: (field: 'zoom' | 'posX' | 'posY', val: number) => void;
}

/** Nested keyframe creation bar and active PRE/POST framing editor capsule. */
export const KeyframeEditorCapsule: React.FC<KeyframeEditorCapsuleProps> = React.memo(({
    sourceFps,
    sourceFrameIndex,
    duration,
    isParked,
    kfCount,
    isTopBox45,
    isLetterboxActive,
    canPanX,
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
    const deleteMenuId = useId();
    const deleteMenuRef = useRef<HTMLDivElement>(null);
    const hideDeleteMenu = useCallback(() => {
        try { deleteMenuRef.current?.hidePopover(); } catch { /* popover already closed */ }
    }, []);

    const latestRef = useRef({
        sourceFps,
        sourceFrameIndex,
        activePreTime,
        activePostTime,
        kfEditSide,
        onFramingSliderChange,
        onToggleEasing,
        onSetKfEditSide,
        onUpdateKeyframeTime,
    });
    useLayoutEffect(() => {
        latestRef.current = {
            sourceFps,
            sourceFrameIndex,
            activePreTime,
            activePostTime,
            kfEditSide,
            onFramingSliderChange,
            onToggleEasing,
            onSetKfEditSide,
            onUpdateKeyframeTime,
        };
    });

    const onZoomChange = useCallback((v: number) => latestRef.current.onFramingSliderChange('zoom', v), []);
    const onPanChange = useCallback((v: number) => latestRef.current.onFramingSliderChange('posX', v), []);
    const onPosYChange = useCallback((v: number) => latestRef.current.onFramingSliderChange('posY', v), []);

    const selectPre = useCallback(() => {
        if (latestRef.current.kfEditSide !== 'pre') latestRef.current.onSetKfEditSide('pre');
    }, []);
    const selectPost = useCallback(() => {
        if (latestRef.current.kfEditSide !== 'post') latestRef.current.onSetKfEditSide('post');
    }, []);
    const commitPre = useCallback((t: number) => latestRef.current.onUpdateKeyframeTime?.(t, 'pre'), []);
    const commitPost = useCallback((t: number) => latestRef.current.onUpdateKeyframeTime?.(t, 'post'), []);
    const nudgeSide = useCallback((side: 'pre' | 'post', frames: number) => {
        const s = latestRef.current;
        const base = side === 'pre' ? (s.activePreTime ?? s.activePostTime ?? 0) : (s.activePostTime ?? 0);
        s.onUpdateKeyframeTime?.(nudgeTimeToFrame(base, frames, s.sourceFps, s.sourceFrameIndex), side, true);
    }, []);
    const nudgePre = useCallback((frames: number) => nudgeSide('pre', frames), [nudgeSide]);
    const nudgePost = useCallback((frames: number) => nudgeSide('post', frames), [nudgeSide]);

    const isSnap = isParked && activeKeyframeEasing === 'snap';
    const isPreMode = isSnap && kfEditSide === 'pre';
    const targetAccent = isPreMode ? 'var(--ui-pre)' : 'var(--ui-accent)';
    const onSnapModeSelect = useCallback((v: number) => {
        if ((v === 1) !== isSnap) latestRef.current.onToggleEasing();
    }, [isSnap]);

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
                            title="Select & preview incoming PRE framing"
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
                            title="Select & preview outgoing POST framing"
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
                        title="Smooth glide keyframe"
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
                zoom={activeFraming.zoom}
                posX={activeFraming.posX}
                posY={activeFraming.posY}
                zoomMin={zoomMin}
                zoomMax={zoomMax}
                accentColor={targetAccent}
                pillWidth="108px"
                onZoomChange={onZoomChange}
                onPanChange={onPanChange}
                onPosYChange={onPosYChange}
            />

            <div className="tpe-kf-del-anchor">
                <button
                    type="button"
                    popoverTarget={deleteMenuId}
                    aria-label="Delete keyframe options"
                    aria-haspopup="menu"
                    className="tpe-kf-del-trigger"
                    title="Delete keyframe options"
                >
                    ✕
                </button>
                <div
                    ref={deleteMenuRef}
                    id={deleteMenuId}
                    popover="auto"
                    role="menu"
                    aria-label="Delete keyframe actions"
                    className="tpe-asset-tray-expanded tpe-flex-col tpe-kf-del-menu"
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
                        onClick={hideDeleteMenu}
                        className="tpe-mode-btn tpe-kf-del-item"
                    >
                        Cancel
                    </button>
                </div>
            </div>
        </div>
    );
});
KeyframeEditorCapsule.displayName = "KeyframeEditorCapsule";
