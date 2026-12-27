"use client";

import React, { Activity, useRef, useState } from "react";
import { getActiveSceneAtTime, getTotalSubtitleCount, type VideoAspectRatio, type VideoDraft, type VideoFraming } from "@/types/news";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/icons/TPEIcons";
import { isPrimaryPointer } from "../utils/domUtils";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { useLiveLetterbox } from "./FramingToolbarPrimitives";
import { SubtitleEditorTray } from "./SubtitleEditorTray";
import type { WhisperTranscribeController } from "../hooks/useWhisperTranscribe";
import { MotionControlDeck } from "./MotionControlDeck";
import { KeyframeEditorCapsule } from "./KeyframeEditorCapsule";
import { MasterGradeDrawer } from "./MasterGradeDrawer";
import { LayoutFramingDrawer } from "./LayoutFramingDrawer";

type ActiveToolTab = 'layout' | 'keyframes' | 'subtitles' | 'motion' | 'master';

interface ToolTabItem {
    tab: ActiveToolTab;
    label: string;
    count?: number;
    navCount?: number;
    isActive: boolean;
    onJump?: (dir: 'prev' | 'next') => void;
    prevLabel?: string;
    nextLabel?: string;
    prevTitle?: string;
    nextTitle?: string;
    title: string;
}

interface StudioFramingControlsProps {
    draft: VideoDraft;
    duration: number;
    isPlaying?: boolean;
    liveClock?: LivePlaybackClock;
    aspectRatio: VideoAspectRatio;
    defaultFraming: VideoFraming;
    isTopBox45: boolean;
    isLetterboxActive: boolean;
    canPanDefault: boolean;
    canPanActive: boolean;
    canPanYDefault: boolean;
    canPanYActive: boolean;
    activeFraming: { zoom: number; posX: number; posY: number; panY?: number };
    zoomMin: number;
    zoomMax: number;
    existingKeyframeIndex: number;
    activePreTime?: number;
    activePostTime?: number;
    activeKeyframeEasing?: 'smooth' | 'snap';
    kfEditSide: 'post' | 'pre';
    activeDisplayTime: number;
    storyStart: number;
    activeToolTab: ActiveToolTab | null;
    onToggleToolTab: (tab: ActiveToolTab) => void;
    onCloseToolTab: () => void;
    seekTo: (time: number) => void;
    onUpdateDraft: (draft: VideoDraft, options?: { immediate?: boolean }) => void;
    onUndo?: () => void;
    canUndo?: boolean;
    onJumpKeyframe: (dir: 'prev' | 'next') => void;
    onJumpSubtitle: (dir: 'prev' | 'next') => void;
    onJumpStarCue: (dir: 'prev' | 'next') => void;
    onPreviewStar: () => void;
    onPreviewSheen: () => void;
    activeSubtitleCount: number;
    onAddOrUpdateKeyframe: (kind: 'smooth' | 'snap') => void;
    onRemoveKeyframe: () => void;
    onUpdateKeyframeTime?: (nextTime: number, side?: 'pre' | 'post', quantizeToFrame?: boolean) => void;
    onSetKfEditSide: (side: 'post' | 'pre') => void;
    onToggleEasing: () => void;
    onClearAllKeyframes: () => void;
    onFramingSliderChange: (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => void;
    onDefaultFramingChange: (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => void;
    transcribe: WhisperTranscribeController;
}

/** Video editing toolbar with always-visible tool tabs and unified Camera/Keyframes drawer. */
export const StudioFramingControls: React.FC<StudioFramingControlsProps> = ({
    draft, duration, isPlaying, liveClock, aspectRatio, defaultFraming, isTopBox45, isLetterboxActive, canPanDefault, canPanActive, canPanYDefault, canPanYActive, activeFraming, zoomMin, zoomMax,
    existingKeyframeIndex, activePreTime, activePostTime, activeKeyframeEasing, kfEditSide,
    activeDisplayTime, storyStart, activeToolTab, onToggleToolTab, onCloseToolTab, seekTo,
    onUpdateDraft, onUndo, canUndo = false, onJumpKeyframe, onJumpSubtitle, onJumpStarCue, onPreviewStar, onPreviewSheen, activeSubtitleCount, onAddOrUpdateKeyframe, onRemoveKeyframe, onUpdateKeyframeTime,
    onSetKfEditSide, onToggleEasing, onClearAllKeyframes, onFramingSliderChange, onDefaultFramingChange, transcribe,
}) => {
    const tabBtnRefs = useRef<Partial<Record<ActiveToolTab, HTMLButtonElement | null>>>({});
    const scheduleFocus = useSafeRaf();

    const handleRootKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key !== 'Escape' || activeToolTab === null) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest('[popover]:popover-open')) return;
        e.preventDefault();
        const tab = activeToolTab;
        onCloseToolTab();
        scheduleFocus(() => tabBtnRefs.current[tab]?.focus());
    };

    const isExpanded = activeToolTab === 'keyframes';
    const isLayoutOpen = activeToolTab === 'layout';
    const isSubtitlesOpen = activeToolTab === 'subtitles';
    const isMotionOpen = activeToolTab === 'motion';
    const isMasterOpen = activeToolTab === 'master';
    const isParked = existingKeyframeIndex >= 0;
    const isCurrentFrameLetterbox = useLiveLetterbox(isLetterboxActive, Boolean(isPlaying), liveClock, isLayoutOpen && aspectRatio === '4:5');
    const isAmbientBlurLockedOff = !isCurrentFrameLetterbox;
    const isAmbientBlurActive = !isAmbientBlurLockedOff && draft.enableAmbientBlur !== false;

    const [subtitlesMounted, setSubtitlesMounted] = useState(isSubtitlesOpen);
    if (isSubtitlesOpen && !subtitlesMounted) setSubtitlesMounted(true);
    const [motionMounted, setMotionMounted] = useState(isMotionOpen);
    if (isMotionOpen && !motionMounted) setMotionMounted(true);

    const kfCount = draft.keyframes?.length ?? 0;
    const subCount = getTotalSubtitleCount(draft);
    const hasUploadedVideo = Boolean(draft.videoUrl.trim()) || (draft.scenes || []).some((s) => Boolean(s.mediaUrl) && (s.mediaType ?? 'video') === 'video');
    const activeSceneMeta = getActiveSceneAtTime(draft, activeDisplayTime);
    const activeSceneIdx = activeSceneMeta.isOutro ? 0 : activeSceneMeta.sceneIndex;

    const toolTabs: ToolTabItem[] = [
        { tab: 'layout', label: 'LAYOUT', isActive: isLayoutOpen, title: isLayoutOpen ? 'Collapse Layout drawer' : 'Expand Layout drawer' },
        {
            tab: 'keyframes', label: 'KEYFRAMES', count: kfCount, navCount: kfCount, isActive: isExpanded,
            onJump: onJumpKeyframe, prevLabel: 'Jump to previous keyframe', nextLabel: 'Jump to next keyframe',
            prevTitle: 'Previous keyframe', nextTitle: 'Next keyframe',
            title: isExpanded ? 'Collapse Keyframes & Camera drawer' : 'Expand Keyframes & Camera drawer',
        },
        {
            tab: 'subtitles', label: 'SUBTITLES', count: subCount, navCount: activeSubtitleCount, isActive: isSubtitlesOpen,
            onJump: onJumpSubtitle, prevLabel: 'Jump to previous subtitle', nextLabel: 'Jump to next subtitle',
            prevTitle: 'Previous subtitle', nextTitle: 'Next subtitle',
            title: isSubtitlesOpen ? 'Collapse Subtitles drawer' : 'Expand Subtitles drawer',
        },
        { tab: 'motion', label: 'MOTION', isActive: isMotionOpen, title: isMotionOpen ? 'Collapse Motion Control Deck (M)' : 'Expand Motion Control Deck (M): on-demand P. dot → star cues & channels' },
        { tab: 'master', label: 'MASTER', isActive: isMasterOpen, title: isMasterOpen ? 'Collapse Master drawer' : 'Open Master drawer: loudness (-14 LUFS) & colour grade' },
    ];

    return (
        <div className="tpe-flex-col tpe-framing-root" onKeyDown={handleRootKeyDown}>
            <div className="tpe-flex-row tpe-framing-tabs">
                {toolTabs.map((item) => (
                    <div key={item.tab} className="tpe-mode-cluster tpe-framing-tab-cluster">
                        {(item.navCount ?? 0) > 0 && item.onJump && (
                            <button type="button" aria-label={item.prevLabel} onPointerDown={(e) => { if (isPrimaryPointer(e)) e.preventDefault(); }} onClick={() => item.onJump?.('prev')} className="tpe-cycle-arrow" title={item.prevTitle}>
                                <ChevronLeftIcon />
                            </button>
                        )}
                        <button
                            ref={(el) => { tabBtnRefs.current[item.tab] = el; }}
                            type="button"
                            aria-expanded={item.isActive}
                            onPointerDown={(e) => { if (isPrimaryPointer(e)) e.preventDefault(); }}
                            onClick={() => onToggleToolTab(item.tab)}
                            className="tpe-tab-btn tpe-tabular-nums tpe-framing-tab-btn"
                            data-active={item.isActive}
                            title={item.title}
                        >
                            {item.label}{(item.count ?? 0) > 0 ? ` (${item.count})` : ''}
                        </button>
                        {(item.navCount ?? 0) > 0 && item.onJump && (
                            <button type="button" aria-label={item.nextLabel} onPointerDown={(e) => { if (isPrimaryPointer(e)) e.preventDefault(); }} onClick={() => item.onJump?.('next')} className="tpe-cycle-arrow" title={item.nextTitle}>
                                <ChevronRightIcon />
                            </button>
                        )}
                    </div>
                ))}
            </div>

            {isMasterOpen && (
                <MasterGradeDrawer draft={draft} activeSceneIndex={activeSceneIdx} onUpdateDraft={onUpdateDraft} />
            )}

            {isLayoutOpen && (
                <LayoutFramingDrawer
                    draft={draft}
                    aspectRatio={aspectRatio}
                    hasUploadedVideo={hasUploadedVideo}
                    isAmbientBlurLockedOff={isAmbientBlurLockedOff}
                    isAmbientBlurActive={isAmbientBlurActive}
                    onUpdateDraft={onUpdateDraft}
                />
            )}

            {subtitlesMounted && (
                <Activity mode={isSubtitlesOpen ? "visible" : "hidden"}>
                    <div className="tpe-framing-subs-wrap">
                        <SubtitleEditorTray
                            draft={draft}
                            activeDisplayTime={activeDisplayTime}
                            isVisible={isSubtitlesOpen}
                            onChange={onUpdateDraft}
                            onUndo={onUndo}
                            canUndo={canUndo}
                            seekTo={seekTo}
                            transcribe={transcribe}
                        />
                    </div>
                </Activity>
            )}

            {motionMounted && (
                <Activity mode={isMotionOpen ? "visible" : "hidden"}>
                    <MotionControlDeck
                        draft={draft}
                        activeDisplayTime={activeDisplayTime}
                        isPlaying={Boolean(isPlaying)}
                        isLetterboxActive={isLetterboxActive}
                        liveClock={liveClock}
                        storyStart={storyStart}
                        onUpdateDraft={onUpdateDraft}
                        onSeekTo={seekTo}
                        onPreviewStar={onPreviewStar}
                        onPreviewSheen={onPreviewSheen}
                        onJumpCue={onJumpStarCue}
                    />
                </Activity>
            )}

            {isExpanded && (
                <KeyframeEditorCapsule
                    draft={draft}
                    duration={duration}
                    isParked={isParked}
                    activeKeyframeId={draft.keyframes?.[existingKeyframeIndex]?.id}
                    kfCount={kfCount}
                    isTopBox45={isTopBox45}
                    isLetterboxActive={isLetterboxActive}
                    canPanX={canPanActive}
                    canPanY={canPanYActive}
                    canPanDefault={canPanDefault}
                    canPanYDefault={canPanYDefault}
                    activeFraming={activeFraming}
                    defaultFraming={defaultFraming}
                    zoomMin={zoomMin}
                    zoomMax={zoomMax}
                    activePreTime={activePreTime}
                    activePostTime={activePostTime}
                    activeKeyframeEasing={activeKeyframeEasing}
                    kfEditSide={kfEditSide}
                    onAddOrUpdateKeyframe={onAddOrUpdateKeyframe}
                    onRemoveKeyframe={onRemoveKeyframe}
                    onUpdateKeyframeTime={onUpdateKeyframeTime}
                    onSetKfEditSide={onSetKfEditSide}
                    onToggleEasing={onToggleEasing}
                    onClearAllKeyframes={onClearAllKeyframes}
                    onFramingSliderChange={onFramingSliderChange}
                    onDefaultFramingChange={onDefaultFramingChange}
                />
            )}
        </div>
    );
};
