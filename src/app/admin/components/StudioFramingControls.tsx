"use client";

import React, { Activity, useRef, useState } from "react";
import { classifyVideoResolutionTier, getActiveSceneAtTime, getActiveSourceCrop, getHeadingOffsetBounds, getTotalSubtitleCount, getVideoGradePresetId, getVideoHeadingOffsetY, getVideoHeadingPreset, getVideoHeadingScrim, hasLowResVideoClip, is45LetterboxZoom, MAX_CROP_EDGE_TRIM_PX, resolveEffectiveSceneMedia, resolveVideoGrade, resolveVideoSharpen, VIDEO_GRADE_BOUNDS, VIDEO_GRADE_PRESETS, VIDEO_SHARPEN_BOUNDS, type CropEdgeTrim, type HeadingScrimMode, type VideoAspectRatio, type VideoDraft, type VideoFraming, type VideoKeyframe } from "@/types/news";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/icons/TPEIcons";
import { useClickOutside, type CloseReason } from "../hooks/useClickOutside";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { FramingControlTrio, useLiveLetterbox } from "./FramingToolbarPrimitives";
import { ScrubPillSlider } from "./ScrubPillSlider";
import { SubtitleEditorTray } from "./SubtitleEditorTray";
import type { WhisperTranscribeController } from "../hooks/useWhisperTranscribe";
import { MotionControlDeck } from "./MotionControlDeck";
import { KeyframeEditorCapsule } from "./KeyframeEditorCapsule";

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
    onUpdateDraft: (draft: VideoDraft) => void;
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
    onImportKeyframes: (keyframes: VideoKeyframe[]) => void;
    onFramingSliderChange: (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => void;
    onDefaultFramingChange: (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => void;
    transcribe: WhisperTranscribeController;
}

/** Video editing toolbar for layout, captions, motion, audio, and keyframe framing. */
export const StudioFramingControls: React.FC<StudioFramingControlsProps> = ({
    draft, duration, isPlaying, liveClock, aspectRatio, defaultFraming, isTopBox45, isLetterboxActive, canPanDefault, canPanActive, canPanYDefault, canPanYActive, activeFraming, zoomMin, zoomMax,
    existingKeyframeIndex, activePreTime, activePostTime, activeKeyframeEasing, kfEditSide,
    activeDisplayTime, storyStart, activeToolTab, onToggleToolTab, onCloseToolTab, seekTo,
    onUpdateDraft, onJumpKeyframe, onJumpSubtitle, onJumpStarCue, onPreviewStar, onPreviewSheen, activeSubtitleCount, onAddOrUpdateKeyframe, onRemoveKeyframe, onUpdateKeyframeTime,
    onSetKfEditSide, onToggleEasing, onClearAllKeyframes, onImportKeyframes, onFramingSliderChange, onDefaultFramingChange, transcribe,
}) => {
    const tabBtnRefs = useRef<Partial<Record<ActiveToolTab, HTMLButtonElement | null>>>({});
    const scheduleFocus = useSafeRaf();
    const closeIfOpen = (reason?: CloseReason) => {
        if (activeToolTab === null) return;
        onCloseToolTab();
        if (reason === "escape") {
            const tab = activeToolTab;
            scheduleFocus(() => tabBtnRefs.current[tab]?.focus());
        }
    };
    const toolbarRef = useClickOutside(closeIfOpen, '[data-keep-tool-tab]', activeToolTab !== null);

    const onDefaultZoom = (v: number) => onDefaultFramingChange('zoom', v);
    const onDefaultPosX = (v: number) => onDefaultFramingChange('posX', v);
    const onDefaultPosY = (v: number) => onDefaultFramingChange('posY', v);
    const onDefaultPanY = (v: number) => onDefaultFramingChange('panY', v);

    const isExpanded = activeToolTab === 'keyframes';
    const isLayoutOpen = activeToolTab === 'layout';
    const isSubtitlesOpen = activeToolTab === 'subtitles';
    const isMotionOpen = activeToolTab === 'motion';
    const isMasterOpen = activeToolTab === 'master';
    const isParked = existingKeyframeIndex >= 0;
    const isDefaultLetterboxActive = is45LetterboxZoom(aspectRatio, defaultFraming.zoom);
    const isCurrentFrameLetterbox = useLiveLetterbox(isLetterboxActive, Boolean(isPlaying), liveClock, isLayoutOpen && aspectRatio === '4:5');
    const isAmbientBlurLockedOff = !isCurrentFrameLetterbox;
    const isAmbientBlurActive = !isAmbientBlurLockedOff && draft.enableAmbientBlur !== false;
    const [subtitlesMounted, setSubtitlesMounted] = useState(isSubtitlesOpen);
    if (isSubtitlesOpen && !subtitlesMounted) setSubtitlesMounted(true);
    const kfCount = draft.keyframes?.length ?? 0;
    const subCount = getTotalSubtitleCount(draft);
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
    const hasUploadedVideo = Boolean(draft.videoUrl.trim()) || (draft.scenes || []).some((s) => Boolean(s.mediaUrl) && (s.mediaType ?? 'video') === 'video');
    const grade = resolveVideoGrade(draft);
    const activeGradePreset = getVideoGradePresetId(draft);
    const isHdrSource = Boolean(draft.sourceMediaInfo?.isHdr);
    const sharpenMode = draft.gradeSharpenMode ?? "off";
    const hasLowRes = hasLowResVideoClip(draft);
    const showSharpen = hasLowRes || sharpenMode !== "off";
    const activeSceneMeta = getActiveSceneAtTime(draft, activeDisplayTime);
    const activeEffMedia = activeSceneMeta.isOutro ? { isCustomVideo: false } : resolveEffectiveSceneMedia(draft.scenes, activeSceneMeta.scene);
    const badgeDims = (() => {
        if (activeEffMedia.isCustomVideo) {
            const w = activeEffMedia.linkedScene?.mediaWidth ?? activeSceneMeta.scene?.mediaWidth;
            const h = activeEffMedia.linkedScene?.mediaHeight ?? activeSceneMeta.scene?.mediaHeight;
            if (w && h) return { w, h };
        }
        if (draft.sourceMediaInfo?.width && draft.sourceMediaInfo?.height) {
            const masterTier = classifyVideoResolutionTier(draft.sourceMediaInfo.width, draft.sourceMediaInfo.height);
            if (masterTier !== "4k") return { w: draft.sourceMediaInfo.width, h: draft.sourceMediaInfo.height };
        }
        let worst: { w: number; h: number; rank: number } | null = null;
        const rankTier = (t: ReturnType<typeof classifyVideoResolutionTier>) => (t === "sd" ? 3 : t === "720p" ? 2 : t === "1080p" ? 1 : 0);
        for (const sc of draft.scenes || []) {
            if (sc.hidden || (sc.mediaType || "video") !== "video" || !sc.mediaWidth || !sc.mediaHeight) continue;
            const rank = rankTier(classifyVideoResolutionTier(sc.mediaWidth, sc.mediaHeight));
            if (rank > 0 && (!worst || rank > worst.rank)) worst = { w: sc.mediaWidth, h: sc.mediaHeight, rank };
        }
        return worst ? { w: worst.w, h: worst.h } : { w: draft.sourceMediaInfo?.width, h: draft.sourceMediaInfo?.height };
    })();
    const resolvedSharpen = resolveVideoSharpen(draft, badgeDims.w, badgeDims.h);
    const sharpenTierLabel = resolvedSharpen.tier === "sd" ? "SD" : resolvedSharpen.tier === "720p" ? "720P" : resolvedSharpen.tier === "1080p" ? "1080P" : resolvedSharpen.tier === "4k" ? "4K" : "CLIP";
    const sharpenStatusText = sharpenMode === "auto"
        ? (resolvedSharpen.isActive
            ? `${sharpenTierLabel} · ${resolvedSharpen.pct}%${resolvedSharpen.denoiseFilter ? " + DENOISE" : ""}`
            : `${sharpenTierLabel} · BYPASSED`)
        : sharpenMode === "custom"
            ? `${sharpenTierLabel} · ${resolvedSharpen.pct}%${resolvedSharpen.denoiseFilter ? " + DENOISE" : ""}`
            : `${sharpenTierLabel} DETECTED`;

    const toolTabs: ToolTabItem[] = [
        {
            tab: 'layout',
            label: 'LAYOUT',
            isActive: isLayoutOpen,
            title: isLayoutOpen ? 'Collapse Layout drawer' : 'Expand Layout drawer',
        },
        {
            tab: 'keyframes',
            label: 'KEYFRAMES',
            count: kfCount,
            navCount: kfCount,
            isActive: isExpanded,
            onJump: onJumpKeyframe,
            prevLabel: 'Jump to previous keyframe',
            nextLabel: 'Jump to next keyframe',
            prevTitle: 'Previous keyframe',
            nextTitle: 'Next keyframe',
            title: isExpanded ? 'Collapse Keyframes drawer' : 'Expand Keyframes drawer',
        },
        {
            tab: 'subtitles',
            label: 'SUBTITLES',
            count: subCount,
            navCount: activeSubtitleCount,
            isActive: isSubtitlesOpen,
            onJump: onJumpSubtitle,
            prevLabel: 'Jump to previous subtitle',
            nextLabel: 'Jump to next subtitle',
            prevTitle: 'Previous subtitle',
            nextTitle: 'Next subtitle',
            title: isSubtitlesOpen ? 'Collapse Subtitles drawer' : 'Expand Subtitles drawer',
        },
        {
            tab: 'motion',
            label: 'MOTION',
            isActive: isMotionOpen,
            title: isMotionOpen ? 'Collapse Motion Control Deck (M)' : 'Expand Motion Control Deck (M): on-demand P. dot → star cues & channels',
        },
        {
            tab: 'master',
            label: 'MASTER',
            isActive: isMasterOpen,
            title: isMasterOpen ? 'Collapse Master drawer' : 'Open Master drawer: loudness (-14 LUFS) & colour grade',
        },
    ];

    return (
        <div ref={toolbarRef} className="tpe-flex-col tpe-framing-root">
            {/* Editing tool tabs */}
            <div className="tpe-flex-row tpe-framing-tabs">
                {toolTabs.filter((item) => activeToolTab === null || activeToolTab === item.tab).map((item) => (
                    <div key={item.tab} className="tpe-mode-cluster tpe-framing-tab-cluster">
                        {(item.navCount ?? 0) > 0 && item.onJump && (
                            <button type="button" aria-label={item.prevLabel} onMouseDown={(e) => e.preventDefault()} onClick={() => item.onJump?.('prev')} className="tpe-cycle-arrow" title={item.prevTitle}>
                                <ChevronLeftIcon />
                            </button>
                        )}
                        <button
                            ref={(el) => { tabBtnRefs.current[item.tab] = el; }}
                            type="button"
                            aria-expanded={item.isActive}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => onToggleToolTab(item.tab)}
                            className="tpe-tab-btn tpe-tabular-nums tpe-framing-tab-btn"
                            data-active={item.isActive}
                            title={item.title}
                        >
                            {item.label}{(item.count ?? 0) > 0 ? ` (${item.count})` : ''}
                        </button>
                        {(item.navCount ?? 0) > 0 && item.onJump && (
                            <button type="button" aria-label={item.nextLabel} onMouseDown={(e) => e.preventDefault()} onClick={() => item.onJump?.('next')} className="tpe-cycle-arrow" title={item.nextTitle}>
                                <ChevronRightIcon />
                            </button>
                        )}
                    </div>
                ))}
            </div>

            {isMasterOpen && (
                <div role="group" aria-label="Master loudness and colour grade" className="tpe-deck-surface tpe-flex-col tpe-master-deck">
                    <div className="tpe-row-between tpe-master-head">
                        <div className="tpe-flex-row tpe-master-head-left">
                            <span className="tpe-kicker">BROADCAST MASTER</span>
                            <span
                                className="tpe-master-spec-badge"
                                data-hdr={isHdrSource || undefined}
                                title={isHdrSource ? "HLG/PQ HDR source detected — Hable tone-mapping to BT.709 SDR runs automatically on export" : "Broadcast Rec.709 TV-range yuv420p output standard"}
                            >
                                {isHdrSource ? "HDR → BT.709" : "BT.709 SDR"}
                            </span>
                        </div>
                        <button
                            type="button"
                            aria-pressed={draft.normalizeAudio !== false}
                            className="tpe-mode-btn tpe-framing-lufs-btn"
                            data-active={draft.normalizeAudio !== false}
                            onClick={() => onUpdateDraft({ ...draft, normalizeAudio: draft.normalizeAudio === false })}
                            title="Broadcast Loudness Mastering (-14 LUFS / -1.5 dBTP, 48kHz AAC) on MP4 export"
                        >
                            -14 LUFS
                        </button>
                    </div>
                    <div className="tpe-flex-col tpe-master-grade-section">
                        <div className="tpe-row-between">
                            <span className="tpe-kicker">COLOUR GRADE</span>
                            {(!grade.isNeutral || sharpenMode !== "off") && (
                                <button
                                    type="button"
                                    className="tpe-master-reset-btn"
                                    onClick={() => onUpdateDraft({ ...draft, gradeGamma: 100, gradeContrast: 100, gradeSaturation: 100, gradeSharpenMode: "off", gradeSharpen: 0 })}
                                    title="Reset colour grade and sharpen to defaults"
                                >
                                    RESET
                                </button>
                            )}
                        </div>
                        <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="Colour grade presets">
                            {VIDEO_GRADE_PRESETS.map((p) => (
                                <button
                                    key={p.id}
                                    type="button"
                                    aria-pressed={activeGradePreset === p.id}
                                    data-active={activeGradePreset === p.id}
                                    className="tpe-mode-btn tpe-nested-btn"
                                    title={p.title}
                                    onClick={() => onUpdateDraft({ ...draft, gradeGamma: p.gradeGamma, gradeContrast: p.gradeContrast, gradeSaturation: p.gradeSaturation })}
                                >
                                    {p.label}
                                </button>
                            ))}
                        </div>
                        <div className="tpe-master-sliders-grid">
                            <ScrubPillSlider
                                label="MIDTONES"
                                value={grade.gammaPct}
                                min={VIDEO_GRADE_BOUNDS.gamma.min}
                                max={VIDEO_GRADE_BOUNDS.gamma.max}
                                step={1}
                                unit="%"
                                defaultValue={VIDEO_GRADE_BOUNDS.gamma.default}
                                width="100%"
                                title="Midtones (Gamma): lifts or deepens shadows/midtones without washing blacks (Alt+Click resets to 100%)"
                                onChange={(v) => onUpdateDraft({ ...draft, gradeGamma: v })}
                            />
                            <ScrubPillSlider
                                label="CONTRAST"
                                value={grade.contrastPct}
                                min={VIDEO_GRADE_BOUNDS.contrast.min}
                                max={VIDEO_GRADE_BOUNDS.contrast.max}
                                step={1}
                                unit="%"
                                defaultValue={VIDEO_GRADE_BOUNDS.contrast.default}
                                width="100%"
                                title="Contrast: adjusts tonal separation around midpoint (Alt+Click resets to 100%)"
                                onChange={(v) => onUpdateDraft({ ...draft, gradeContrast: v })}
                            />
                            <ScrubPillSlider
                                label="SATURATION"
                                value={grade.saturationPct}
                                min={VIDEO_GRADE_BOUNDS.saturation.min}
                                max={VIDEO_GRADE_BOUNDS.saturation.max}
                                step={1}
                                unit="%"
                                defaultValue={VIDEO_GRADE_BOUNDS.saturation.default}
                                width="100%"
                                title="Saturation: adjusts colour vibrancy (0% = B&W, Alt+Click resets to 100%)"
                                onChange={(v) => onUpdateDraft({ ...draft, gradeSaturation: v })}
                            />
                        </div>
                        {showSharpen && (
                            <div className="tpe-flex-col tpe-master-sharpen-section">
                                <div className="tpe-row-between">
                                    <span className="tpe-kicker">SHARPEN</span>
                                    <span className="tpe-master-sharpen-badge" data-active={resolvedSharpen.isActive || undefined}>
                                        {sharpenStatusText}
                                    </span>
                                </div>
                                <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="Resolution-aware sharpen mode">
                                    <button
                                        type="button"
                                        aria-pressed={sharpenMode === "off"}
                                        data-active={sharpenMode === "off"}
                                        className="tpe-mode-btn tpe-nested-btn"
                                        title="Keep source sharpness untouched"
                                        onClick={() => onUpdateDraft({ ...draft, gradeSharpenMode: "off", gradeSharpen: 0 })}
                                    >
                                        OFF
                                    </button>
                                    <button
                                        type="button"
                                        aria-pressed={sharpenMode === "auto"}
                                        data-active={sharpenMode === "auto"}
                                        className="tpe-mode-btn tpe-nested-btn"
                                        title="Per-clip 2027 CAS sharpening: 4K: 0% · 1080p: 22% · 720p: 35% + denoise · ≤480p: 45% + denoise"
                                        onClick={() => onUpdateDraft({ ...draft, gradeSharpenMode: "auto" })}
                                    >
                                        AUTO
                                    </button>
                                </div>
                                <ScrubPillSlider
                                    label="DETAIL"
                                    value={resolvedSharpen.pct}
                                    min={VIDEO_SHARPEN_BOUNDS.min}
                                    max={VIDEO_SHARPEN_BOUNDS.max}
                                    step={1}
                                    unit="%"
                                    defaultValue={VIDEO_SHARPEN_BOUNDS.default}
                                    width="100%"
                                    title="Contrast Adaptive Sharpening (cas): safe 0–60% range with auto pre-denoise on ≤720p clips (Alt+Click resets to 0%)"
                                    onChange={(v) => onUpdateDraft({ ...draft, gradeSharpenMode: v > 0 ? "custom" : "off", gradeSharpen: v })}
                                />
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Nested Layout Drawer */}
            {isLayoutOpen && (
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
                                        onClick={() => onUpdateDraft({
                                            ...draft,
                                            headingScrim: opt.id === 'soft' ? undefined : opt.id,
                                        })}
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
                                        onZoomChange={onDefaultZoom}
                                        onPanChange={onDefaultPosX}
                                        onPosYChange={onDefaultPosY}
                                        onPanYChange={onDefaultPanY}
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
                                        onUpdateDraft({
                                            ...draft,
                                            cropBarTrim: Object.keys(cleanTrim).length > 0 ? cleanTrim : undefined,
                                        });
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
                                                            <button
                                                                type="button"
                                                                className="tpe-crop-trim-step"
                                                                disabled={e.val <= 0}
                                                                aria-label={`Trim ${e.key} edge -1px`}
                                                                title={`Reduce ${e.key} edge trim by 1px`}
                                                                onClick={() => stepEdgeTrim(e.key, -1)}
                                                            >
                                                                −
                                                            </button>
                                                            <span className="tpe-crop-trim-val tpe-tabular-nums">{e.val}px</span>
                                                            <button
                                                                type="button"
                                                                className="tpe-crop-trim-step"
                                                                disabled={e.val >= e.maxAllowed}
                                                                aria-label={`Trim ${e.key} edge +1px`}
                                                                title={`Trim ${e.key} edge inward by 1px (removes matte ringing/edge seams)`}
                                                                onClick={() => stepEdgeTrim(e.key, 1)}
                                                            >
                                                                +
                                                            </button>
                                                        </div>
                                                    ))}
                                                    {hasAnyTrim && (
                                                        <button
                                                            type="button"
                                                            className="tpe-master-reset-btn"
                                                            title="Reset edge trim to 0px"
                                                            onClick={() => onUpdateDraft({ ...draft, cropBarTrim: undefined })}
                                                        >
                                                            RESET
                                                        </button>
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
                                            title={isAmbientBlurLockedOff
                                                ? "Disabled at ≥100% zoom — zoom out (<100%) to enable ambient blur"
                                                : "Toggle the ambient video blur behind the TikTok 4:5 contain frame"}
                                        >
                                            AMBIENT BLUR
                                        </button>
                                        <span className="tpe-hint">
                                            {isAmbientBlurLockedOff
                                                ? "Off at ≥100% zoom — zoom out (<100%) to toggle."
                                                : "Disabled removes the background blur layers."}
                                        </span>
                                    </div>
                                </div>
                            )}
                        </>
                    )}
                </div>
            )}

            {/* Nested Subtitles Drawer — kept alive via React 19.2 <Activity> after first open */}
            {subtitlesMounted && (
                <Activity mode={isSubtitlesOpen ? "visible" : "hidden"}>
                    <div className="tpe-framing-subs-wrap">
                        <SubtitleEditorTray draft={draft} activeDisplayTime={activeDisplayTime} onChange={onUpdateDraft} seekTo={seekTo} transcribe={transcribe} />
                    </div>
                </Activity>
            )}

            {/* Nested On-Demand Motion Control Deck */}
            {isMotionOpen && (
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
            )}

            {/* Nested Keyframes Editor Drawer */}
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
                    activeFraming={activeFraming}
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
                    onImportKeyframes={onImportKeyframes}
                    onFramingSliderChange={onFramingSliderChange}
                />
            )}
        </div>
    );
};
