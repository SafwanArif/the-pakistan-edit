"use client";

import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type VideoDraft, type TimelineScene, applyScenesWithRipple, getActiveSceneAtTime, getTotalVideoDuration, getVisibleSceneCount, moveBodyScene, resolveHookLinkedScene, timelineTimeToMediaTime, frameDurationSec, getMasterClipDuration, getMediaSubtitleTimelineTime, getSceneBoundaries, getSceneMediaSpans, getSceneRoleColor, getSceneRoleLabel, getSceneSubtitles, getTotalSubtitleCount, isCustomVideoScene, quantizeToFrame, resolveRationalFps, resolveSceneFade, resolveSceneMediaSlices, setSceneClipStartOffset, getTimelineStructure, clamp } from "@/types/news";
import { resolveEffectiveSceneMedia } from "@/utils/sceneTimeline";
import { resolveOutroCarryMaxDur, hasOutroAudioSource } from "@/utils/sceneTransitions";
import { resolveSceneSubtitleOwner } from "@/utils/subtitleTimeline";
import { generateShortId } from "@/utils/idUtils";
import { useLatestRef } from "../hooks/useTimelinePrimitives";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useMobileSceneDrawer } from "../hooks/useMobileSceneDrawer";
import { useSceneMediaUploader } from "../hooks/useSceneMediaUploader";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { MasterChecklistControl } from "./MasterChecklistPopover";
import { TimelineFooterCards, TimelineOutroCard } from "./TimelineFooterCards";
import { SceneStoryboardCard } from "./SceneStoryboardCard";
import { SegmentedControl } from "./StudioPrimitives";
import { ChevronLeftIcon, ChevronRightIcon, LoopAngleIcon, PlayAllIcon } from "@/components/icons/TPEIcons";

const EMPTY_SCENES: TimelineScene[] = [];

interface TimelineStoryboardProps {
    draft: VideoDraft;
    projectSessionId?: number;
    onChange: (d: VideoDraft) => void;
    currentTime: number;
    liveClock?: LivePlaybackClock;
    isPlaying?: boolean;
    seekTo: (time: number) => void;
    onScrubStart?: () => void;
    onScrubMove?: (time: number) => void;
    onScrubEnd?: (finalTime: number) => void;
    playbackMode?: 'play-all' | 'loop-angle';
    onTogglePlaybackMode?: () => void;
    onSceneIngestStatusChange?: (status: string | null) => void;
    isMobileDrawerOpen: boolean;
    onCloseMobileDrawer: () => void;
}

interface PlaybackModeControlProps {
    playbackMode: 'play-all' | 'loop-angle';
    onTogglePlaybackMode: () => void;
}

const PlaybackModeControl: React.FC<PlaybackModeControlProps> = ({ playbackMode, onTogglePlaybackMode }) => (
    <SegmentedControl
        ariaLabel="Playback mode"
        value={playbackMode}
        options={[
            { value: 'play-all', label: <PlayAllIcon />, ariaLabel: "Play All: play straight through all angle cards", title: "Play All: play straight through all angle cards" },
            { value: 'loop-angle', label: <LoopAngleIcon />, ariaLabel: "Loop Angle: repeat only the active angle card", title: "Loop Angle: repeat only the active angle card" },
        ]}
        onChange={() => onTogglePlaybackMode()}
        className="tpe-mode-cluster tpe-playback-mode"
        buttonClassName="tpe-mode-btn tpe-playback-mode-btn"
    />
);

/** Maps a subtitle segment's media start time inside a scene card to a clamped timeline seek target. */
export function resolveSceneSubtitleSeekTime(
    draft: VideoDraft,
    bounds: { start: number; end: number },
    sceneDuration: number,
    mediaStart: number,
    storyOffset: number,
): number {
    const maxTarget = Math.max(bounds.start, bounds.end - 0.05);
    const spans = getSceneMediaSpans(draft.scenes || []);
    const activeSpan = spans.find((sp, idx) => bounds.start < sp.end || idx === spans.length - 1);
    const slices = resolveSceneMediaSlices(draft, bounds.start, sceneDuration, draft.videoDuration || 0, activeSpan?.loopAnchorStart ?? storyOffset);
    for (const sl of slices) {
        if (mediaStart >= sl.mediaStart && mediaStart < sl.mediaEnd) {
            return clamp(sl.timelineStart + (mediaStart - sl.mediaStart), bounds.start, maxTarget);
        }
    }
    const first = slices[0];
    const fallback = first ? bounds.start + Math.max(0, mediaStart - first.mediaStart) : bounds.start;
    return clamp(fallback, bounds.start, maxTarget);
}

/** Left-pane scene storyboard inspector with 60s monetisation pacing and cold-open hook extractor. */
export const TimelineStoryboard: React.FC<TimelineStoryboardProps> = ({
    draft, projectSessionId = 0, onChange, currentTime, liveClock, isPlaying = false, seekTo, onScrubStart, onScrubMove, onScrubEnd, playbackMode = 'play-all', onTogglePlaybackMode, onSceneIngestStatusChange, isMobileDrawerOpen, onCloseMobileDrawer,
}) => {
    const projectSessionIdRef = useLatestRef(projectSessionId);
    const isMobileViewport = useMediaQuery("(max-width: 900px)");
    const [openSubSceneId, setOpenSubSceneId] = useState<string | null>(null);
    const [openChecklistSceneId, setOpenChecklistSceneId] = useState<string | null>(null);
    const scenes = draft.scenes || EMPTY_SCENES;
    const carouselItemCount = scenes.length + (draft.enableOutro ? 1 : 0);

    const sceneBoundaries = useMemo(() => getSceneBoundaries(scenes), [scenes]);
    const sceneSpans = useMemo(() => getSceneMediaSpans(scenes), [scenes]);
    const clipDuration = getMasterClipDuration(draft);
    const rationalFps = resolveRationalFps(draft);
    const frameStepSec = frameDurationSec(rationalFps);
    const { hasReHook, storyIdx } = getTimelineStructure(scenes);
    const visibleSceneCount = getVisibleSceneCount(scenes);
    const sceneSubtitlesList = useMemo(() => {
        const subDraft = { scenes, subtitles: draft.subtitles, secondarySubtitles: draft.secondarySubtitles, videoDuration: draft.videoDuration } as VideoDraft;
        if (getTotalSubtitleCount(subDraft) === 0) return sceneBoundaries.map(() => []);
        return sceneBoundaries.map((b) => getSceneSubtitles(subDraft, b.start, b.end));
    }, [sceneBoundaries, scenes, draft.subtitles, draft.secondarySubtitles, draft.videoDuration]);
    const sceneFadesList = scenes.map((_, idx) => resolveSceneFade(scenes, idx));
    const outroStart = sceneBoundaries.length > 0 ? sceneBoundaries[sceneBoundaries.length - 1]!.end : 0;
    const isOutroActive = Boolean(draft.enableOutro && currentTime >= outroStart);
    const currentMediaTime = quantizeToFrame(timelineTimeToMediaTime(draft, currentTime), rationalFps, draft.sourceFrameIndex);

    const derivedSceneIndex = (() => {
        if (draft.enableOutro && currentTime >= outroStart) return scenes.length;
        const activeIndex = sceneBoundaries.findIndex((bounds) => !bounds.hidden && currentTime >= bounds.start && currentTime < bounds.end);
        return activeIndex >= 0 ? activeIndex : 0;
    })();

    const currentTimeRef = useRef(currentTime);
    const draftRef = useRef(draft);
    const sceneBoundariesRef = useRef(sceneBoundaries);
    const onChangeRef = useRef(onChange);
    const seekToRef = useRef(seekTo);
    const liveClockRef = useRef(liveClock);
    const frameStepSecRef = useRef(frameStepSec);
    useLayoutEffect(() => {
        currentTimeRef.current = currentTime;
        draftRef.current = draft;
        sceneBoundariesRef.current = sceneBoundaries;
        onChangeRef.current = onChange;
        seekToRef.current = seekTo;
        liveClockRef.current = liveClock;
        frameStepSecRef.current = frameStepSec;
    });

    const {
        mobileDrawerRef,
        mobileSceneRackRef,
        mobileSceneIndex,
        handleCloseDrawer,
        handleDrawerToggle,
        handleMobileSceneScroll,
        handleMobileSceneNavigate,
        focusOutroInDrawer,
    } = useMobileSceneDrawer({
        isMobileViewport,
        isMobileDrawerOpen,
        carouselItemCount,
        derivedSceneIndex,
        draftRef,
        sceneBoundariesRef,
        seekTo,
        onCloseMobileDrawer,
    });

    const getLiveMediaTime = useCallback(() => {
        const curDraft = draftRef.current;
        const liveT = liveClockRef.current ? liveClockRef.current.getTime() : currentTimeRef.current;
        return quantizeToFrame(timelineTimeToMediaTime(curDraft, liveT), resolveRationalFps(curDraft), curDraft.sourceFrameIndex);
    }, []);

    const handleSeekTo = useCallback((time: number) => {
        seekToRef.current(time);
    }, []);

    const handleChecklistOpenChange = useCallback((sceneId: string, open: boolean) => {
        setOpenChecklistSceneId((prev) => (open ? sceneId : (prev === sceneId ? null : prev)));
    }, []);

    const updateScene = useCallback((index: number, patch: Partial<TimelineScene>) => {
        const curDraft = draftRef.current;
        const updated = [...(curDraft.scenes || [])];
        const prev = updated[index];
        if (!prev) return;
        const mediaChanged = 'mediaUrl' in patch && patch.mediaUrl !== prev.mediaUrl;
        const nextScene: TimelineScene = { ...prev, ...patch };
        if (mediaChanged) {
            if (!('clipStartOffset' in patch)) delete nextScene.clipStartOffset;
            if (!('mediaDuration' in patch)) delete nextScene.mediaDuration;
            if (!('mediaWidth' in patch)) delete nextScene.mediaWidth;
            if (!('mediaHeight' in patch)) delete nextScene.mediaHeight;
            if (!('subtitles' in patch)) delete nextScene.subtitles;
            if (!('secondarySubtitles' in patch)) delete nextScene.secondarySubtitles;
            if (!('showSubtitles' in patch)) delete nextScene.showSubtitles;
            if (patch.mediaUrl && !('hookSourceSceneId' in patch)) delete nextScene.hookSourceSceneId;
        }
        updated[index] = nextScene;
        onChangeRef.current(applyScenesWithRipple(curDraft, updated));
    }, []);

    const updateSceneById = useCallback((sceneId: string, patch: Partial<TimelineScene>): boolean => {
        const curScenes = draftRef.current.scenes || [];
        const liveIdx = curScenes.findIndex((s) => s.id === sceneId);
        if (liveIdx < 0) return false;
        updateScene(liveIdx, patch);
        return true;
    }, [updateScene]);

    const { sceneUploadWarning, dismissSceneUploadWarning, cancelSceneUpload, handleSceneMediaUpload } = useSceneMediaUploader({
        draftRef,
        projectSessionId,
        projectSessionIdRef,
        updateSceneById,
        onSceneIngestStatusChange,
    });

    const handleDeleteScene = useCallback((index: number) => {
        const curDraft = draftRef.current;
        const curScenes = curDraft.scenes || [];
        const removed = curScenes[index];
        if (curScenes.length <= 1 || !removed) return;
        cancelSceneUpload(removed.id);
        setOpenSubSceneId((prev) => (prev === removed.id ? null : prev));
        setOpenChecklistSceneId((prev) => (prev === removed.id ? null : prev));
        const surviving = curScenes
            .filter((_, i) => i !== index)
            .map((sc) => (
                sc.hookSourceSceneId === removed.id
                    ? { ...sc, hookSourceSceneId: undefined, clipStartOffset: 0 }
                    : sc
            ));
        if (surviving.length > 0 && surviving.every((s) => s.hidden)) {
            const { hidden: _unhide, ...rest } = surviving[0]!;
            void _unhide;
            surviving[0] = rest;
        }
        onChangeRef.current(applyScenesWithRipple(curDraft, surviving));
    }, [cancelSceneUpload]);

    const handleToggleHide = useCallback((index: number) => {
        const curDraft = draftRef.current;
        const curScenes = curDraft.scenes || [];
        const target = curScenes[index];
        if (!target) return;
        const willHide = !target.hidden;
        if (willHide && getVisibleSceneCount(curScenes) <= 1) return;
        const prevBound = sceneBoundariesRef.current[index];
        const nextScenes = curScenes.map((sc, i) => {
            if (i !== index) return sc;
            if (willHide) return { ...sc, hidden: true };
            const { hidden: _unhide, ...rest } = sc;
            void _unhide;
            return rest;
        });
        const nextDraft = applyScenesWithRipple(curDraft, nextScenes);
        if (willHide) {
            setOpenSubSceneId((prev) => (prev === target.id ? null : prev));
            setOpenChecklistSceneId((prev) => (prev === target.id ? null : prev));
        }
        onChangeRef.current(nextDraft);
        if (willHide && prevBound) {
            const curT = currentTimeRef.current;
            if (curT >= prevBound.start && curT < prevBound.end) {
                const maxNext = Math.max(0, getTotalVideoDuration(nextDraft) - 0.05);
                seekToRef.current(clamp(prevBound.start, 0, maxNext));
            }
        }
    }, []);

    const handleMoveScene = useCallback((index: number, direction: -1 | 1) => {
        const curDraft = draftRef.current;
        const movingId = curDraft.scenes?.[index]?.id;
        const targetIdx = index + direction;
        const targetId = curDraft.scenes?.[targetIdx]?.id;
        const prevMovingBounds = movingId ? sceneBoundariesRef.current[index] : undefined;
        const prevTargetBounds = targetId ? sceneBoundariesRef.current[targetIdx] : undefined;
        const nextDraft = moveBodyScene(curDraft, index, direction);
        if (nextDraft === curDraft) return;
        onChangeRef.current(nextDraft);
        const curT = currentTimeRef.current;
        const nextBounds = getSceneBoundaries(nextDraft.scenes);
        if (movingId && prevMovingBounds && curT >= prevMovingBounds.start && curT < prevMovingBounds.end) {
            const movedBounds = nextBounds.find((b) => b.id === movingId);
            if (movedBounds) seekToRef.current(movedBounds.start);
        } else if (targetId && prevTargetBounds && curT >= prevTargetBounds.start && curT < prevTargetBounds.end) {
            const movedBounds = nextBounds.find((b) => b.id === targetId);
            if (movedBounds) seekToRef.current(movedBounds.start);
        }
    }, []);

    const setSceneOffset = useCallback((sceneIdx: number, nextOffset?: number, snapToStart = false) => {
        const curDraft = draftRef.current;
        const curScenes = curDraft.scenes || [];
        const target = curScenes[sceneIdx];
        const { hasReHook: curHasReHook } = getTimelineStructure(curScenes);
        const isHookOrReHook = sceneIdx === 0 || (curHasReHook && sceneIdx === 1);
        let options: { hookSourceSceneId?: string | null } | undefined;
        if (isHookOrReHook && target && !target.mediaUrl && target.clipStartOffset === undefined && nextOffset !== undefined) {
            const liveTimelineT = liveClockRef.current ? liveClockRef.current.getTime() : currentTimeRef.current;
            const activeScene = getActiveSceneAtTime(curDraft, liveTimelineT).scene;
            if (activeScene && activeScene.id !== target.id) {
                const eff = resolveEffectiveSceneMedia(curScenes, activeScene);
                options = { hookSourceSceneId: eff.isCustomVideo ? (eff.linkedScene?.id ?? activeScene.id) : null };
            }
        }
        const nextDraft = options
            ? setSceneClipStartOffset(curDraft, sceneIdx, nextOffset, options)
            : setSceneClipStartOffset(curDraft, sceneIdx, nextOffset);
        if (nextDraft !== curDraft) onChangeRef.current(nextDraft);
        if (snapToStart) seekToRef.current(sceneBoundariesRef.current[sceneIdx]?.start ?? 0);
    }, []);

    const setSceneDuration = useCallback((sceneIdx: number, nextDuration: number, snapToEnd = false) => {
        updateScene(sceneIdx, { duration: nextDuration });
        if (snapToEnd) {
            const start = sceneBoundariesRef.current[sceneIdx]?.start ?? 0;
            const stepMargin = frameStepSecRef.current > 0 ? frameStepSecRef.current : 1 / 30;
            seekToRef.current(start + Math.max(0, nextDuration - stepMargin));
        }
    }, [updateScene]);

    const handleAddScene = () => {
        const curDraft = draftRef.current;
        const curScenes = curDraft.scenes || [];
        onChange(applyScenesWithRipple(curDraft, [...curScenes, { id: `scene-${generateShortId()}`, title: `KEY ANGLE ${curScenes.length + 1}: STRATEGIC ANALYSIS`, subtitle: "Verified intelligence breakdown and future market impact.", duration: 15, mediaType: 'video' }]));
    };

    const handleAddOutro = () => {
        const curDraft = draftRef.current;
        const outroIndex = curDraft.scenes?.length ?? 0;
        if (!curDraft.enableOutro) onChange({ ...curDraft, enableOutro: true });
        focusOutroInDrawer(outroIndex);
        seekTo(sceneBoundariesRef.current[sceneBoundariesRef.current.length - 1]?.end ?? 0);
    };

    const handleRemoveOutro = () => {
        onChange({ ...draftRef.current, enableOutro: false });
    };

    const handleAddReHook = useCallback(() => {
        const curDraft = draftRef.current;
        const curScenes = curDraft.scenes || [];
        if (getTimelineStructure(curScenes).hasReHook) return;
        const updated = [...curScenes];
        updated.splice(1, 0, { id: `rehook-${generateShortId()}`, title: "WAIT — HERE IS ==THE REAL SHIFT==", subtitle: "The overlooked turning point right before the full picture emerged.", duration: 4, mediaType: 'video', shareHookText: true });
        onChangeRef.current(applyScenesWithRipple(curDraft, updated));
    }, []);

    const handleJumpToReHook = useCallback(() => {
        const b1 = sceneBoundariesRef.current[1];
        if (b1 && !b1.hidden) seekToRef.current(b1.start);
    }, []);

    const handleToggleSubs = useCallback((idx: number) => {
        const sceneId = draftRef.current.scenes?.[idx]?.id;
        if (!sceneId) return;
        setOpenSubSceneId((prev) => (prev === sceneId ? null : sceneId));
    }, []);

    const handleUpdateSubtitleText = useCallback((id: string, text: string) => {
        const curDraft = draftRef.current;
        const allSubs = curDraft.subtitles || [];
        let touchedScene = false;
        const nextScenes = (curDraft.scenes || []).map((sc) => {
            if (!sc.subtitles?.some((s) => s.id === id)) return sc;
            touchedScene = true;
            return { ...sc, subtitles: sc.subtitles.map((s) => (s.id === id ? { ...s, text } : s)) };
        });
        onChangeRef.current({
            ...curDraft,
            subtitles: allSubs.map((s) => (s.id === id ? { ...s, text } : s)),
            ...(touchedScene ? { scenes: nextScenes } : {}),
        });
    }, []);

    const handleRemoveSubtitle = useCallback((id: string) => {
        const curDraft = draftRef.current;
        const allSubs = curDraft.subtitles || [];
        let touchedScene = false;
        const nextScenes = (curDraft.scenes || []).map((sc) => {
            if (!sc.subtitles?.some((s) => s.id === id)) return sc;
            touchedScene = true;
            const remaining = sc.subtitles.filter((s) => s.id !== id);
            return { ...sc, subtitles: remaining.length ? remaining : undefined };
        });
        onChangeRef.current({
            ...curDraft,
            subtitles: allSubs.filter((s) => s.id !== id),
            ...(touchedScene ? { scenes: nextScenes } : {}),
        });
    }, []);

    const handleSeekSceneSubtitle = useCallback((idx: number, mediaStart: number) => {
        const curDraft = draftRef.current;
        const scene = curDraft.scenes?.[idx];
        const bounds = sceneBoundariesRef.current[idx];
        if (!scene) return;
        const owner = resolveSceneSubtitleOwner(curDraft.scenes, scene);
        if (owner) {
            seekToRef.current(getMediaSubtitleTimelineTime(curDraft, mediaStart, owner.id));
            return;
        }
        const { storyOffset: sOff } = getTimelineStructure(curDraft.scenes);
        seekToRef.current(bounds
            ? resolveSceneSubtitleSeekTime(curDraft, bounds, scene.duration, mediaStart, sOff)
            : Math.max(0, mediaStart - (scene.clipStartOffset ?? 0)));
    }, []);

    const hasVideo = Boolean(draft.videoUrl);
    const hasSubtitles = Boolean(draft.subtitles?.length);
    const globalShowSubtitles = draft.showSubtitles !== false;
    const reHookAnchored = scenes[1]?.shareHookText !== false;

    return (
        <>
            <aside
                id="mobile-scenes-drawer"
                ref={mobileDrawerRef}
                popover={isMobileViewport ? "auto" : undefined}
                role={isMobileDrawerOpen ? "region" : undefined}
                aria-label={isMobileDrawerOpen ? "Scenes drawer" : "Timeline Storyboard"}
                className="tpe-flex-col tpe-storyboard-pane"
                onToggle={handleDrawerToggle}
            >
                <div className="tpe-mobile-scenes-header">
                    <div className="tpe-flex-row tpe-storyboard-head-left">
                        <div className="tpe-flex-col tpe-storyboard-title-col">
                            <span className="tpe-storyboard-title">SCENES</span>
                            <span aria-live="polite" className="tpe-storyboard-counter tpe-tabular-nums">
                                {carouselItemCount > 0 ? `SCENE ${mobileSceneIndex + 1} OF ${carouselItemCount}` : 'NO SCENES'}
                            </span>
                        </div>
                        {isMobileViewport && onTogglePlaybackMode && (
                            <PlaybackModeControl
                                playbackMode={playbackMode}
                                onTogglePlaybackMode={onTogglePlaybackMode}
                            />
                        )}
                        {isMobileViewport && <MasterChecklistControl variant="mobile" draft={draft} onChange={onChange} />}
                    </div>
                    <div className="tpe-flex-row tpe-storyboard-nav-right">
                        <button type="button" aria-label="Previous card" disabled={mobileSceneIndex <= 0} onClick={() => handleMobileSceneNavigate(-1)} className="tpe-cycle-arrow" title="Previous card">
                            <ChevronLeftIcon />
                        </button>
                        <button type="button" aria-label="Next card" disabled={mobileSceneIndex >= carouselItemCount - 1} onClick={() => handleMobileSceneNavigate(1)} className="tpe-cycle-arrow" title="Next card">
                            <ChevronRightIcon />
                        </button>
                        <button type="button" aria-label="Close Scenes drawer" onClick={() => handleCloseDrawer("escape")} className="tpe-asset-btn tpe-icon-btn" data-size="lg" title="Close Scenes drawer">×</button>
                    </div>
                </div>

                {/* Timeline Control HUD */}
                <div className="tpe-flex-col tpe-storyboard-hud">
                    <div className="tpe-flex-row tpe-storyboard-hud-row">
                        {!isMobileViewport && onTogglePlaybackMode && (
                            <PlaybackModeControl
                                playbackMode={playbackMode}
                                onTogglePlaybackMode={onTogglePlaybackMode}
                            />
                        )}
                        {!isMobileViewport && <MasterChecklistControl variant="desktop" draft={draft} onChange={onChange} />}
                    </div>
                </div>

                {/* Scene Storyboard Rack */}
                {sceneUploadWarning && (
                    <div role="status" aria-live="polite" className="tpe-row-between tpe-storyboard-warn">
                        <span>{sceneUploadWarning}</span>
                        <button type="button" aria-label="Dismiss warning" onClick={dismissSceneUploadWarning} className="tpe-ghost-btn tpe-storyboard-warn-close">×</button>
                    </div>
                )}
                <div
                    ref={mobileSceneRackRef}
                    onScroll={handleMobileSceneScroll}
                    role="region"
                    aria-label="Swipeable scene cards"
                    aria-roledescription="carousel"
                    className="tpe-storyboard-rack"
                >
                    {scenes.map((scene, idx) => {
                        const bounds = sceneBoundaries[idx];
                        const isSceneActive = !scene.hidden && Boolean(bounds && currentTime >= bounds.start && currentTime < bounds.end);
                        const isReHook = idx === 1 && hasReHook;
                        const isSetup = idx === storyIdx;
                        const sceneLabel = getSceneRoleLabel(scenes, idx);
                        const roleColor = getSceneRoleColor(idx, isReHook, isSetup);
                        const rf = sceneFadesList[idx] ?? resolveSceneFade(scenes, idx);
                        const cardSubs = sceneSubtitlesList[idx] ?? [];
                        const linkedHookScene = resolveHookLinkedScene(scenes, scene);
                        const linkedHookIdx = linkedHookScene ? scenes.findIndex((s) => s.id === linkedHookScene.id) : -1;
                        const hookSourceLabel = linkedHookIdx >= 0 ? getSceneRoleLabel(scenes, linkedHookIdx) : undefined;
                        const effectiveClipDur = linkedHookScene
                            ? (linkedHookScene.mediaDuration ?? 0)
                            : (isCustomVideoScene(scene) ? (scene.mediaDuration ?? 0) : clipDuration);
                        const effectiveHasVideo = hasVideo || Boolean(linkedHookScene?.mediaUrl || scene.mediaUrl);
                        const canMoveUp = storyIdx >= 0 && idx > storyIdx;
                        const canMoveDown = storyIdx >= 0 && idx >= storyIdx && idx < scenes.length - 1;
                        const canHide = Boolean(scene.hidden || visibleSceneCount > 1);
                        const isUsedByHook = Boolean(scene.mediaUrl && scenes.some((s, i) => !s.hidden && (i === 0 || (hasReHook && i === 1)) && s.hookSourceSceneId === scene.id));
                        const localTime = bounds
                            ? (isSceneActive ? clamp(currentTime - bounds.start, 0, scene.duration) : (currentTime >= bounds.end ? scene.duration : 0))
                            : 0;
                        return (
                            <SceneStoryboardCard
                                key={scene.id || idx}
                                idx={idx}
                                scene={scene}
                                sceneLabel={sceneLabel}
                                roleColor={roleColor}
                                carouselItemCount={carouselItemCount}
                                canDelete={scenes.length > 1}
                                canMoveUp={canMoveUp}
                                canMoveDown={canMoveDown}
                                canHide={canHide}
                                isUsedByHook={isUsedByHook}
                                hookSourceLabel={hookSourceLabel}
                                bounds={bounds}
                                isSceneActive={isSceneActive}
                                isReHook={isReHook}
                                isSetup={isSetup}
                                hasReHook={hasReHook}
                                reHookAnchored={reHookAnchored}
                                hasVideo={effectiveHasVideo}
                                videoDuration={linkedHookScene ? linkedHookScene.mediaDuration : (isCustomVideoScene(scene) ? scene.mediaDuration : draft.videoDuration)}
                                clipDuration={effectiveClipDur}
                                frameStepSec={frameStepSec}
                                sourceFrameIndex={!scene.mediaUrl && !linkedHookScene ? draft.sourceFrameIndex : undefined}
                                mediaStart={sceneSpans[idx]?.mediaStart ?? 0}
                                loopAnchorStart={sceneSpans[idx]?.loopAnchorStart ?? 0}
                                audioPeaks={draft.sourceFrameIndex?.audioPeaks}
                                hasSubtitles={hasSubtitles}
                                globalShowSubtitles={globalShowSubtitles}
                                keyframes={draft.keyframes}
                                localTime={localTime}
                                currentMediaTime={currentMediaTime}
                                getLiveMediaTime={getLiveMediaTime}
                                liveClock={liveClock}
                                isPlaying={isPlaying}
                                rf={rf}
                                cardSubs={cardSubs}
                                isSubsOpen={openSubSceneId === scene.id}
                                checklistDraft={openChecklistSceneId === scene.id ? draft : undefined}
                                onChecklistOpenChange={handleChecklistOpenChange}
                                onSeekTo={handleSeekTo}
                                onScrubStart={onScrubStart}
                                onScrubMove={onScrubMove}
                                onScrubEnd={onScrubEnd}
                                onUpdateScene={updateScene}
                                onDeleteScene={handleDeleteScene}
                                onToggleHide={handleToggleHide}
                                onMoveScene={handleMoveScene}
                                onSetOffset={setSceneOffset}
                                onSetSceneDuration={setSceneDuration}
                                onToggleSubs={handleToggleSubs}
                                onAddReHook={handleAddReHook}
                                onJumpToReHook={handleJumpToReHook}
                                onSceneMediaUpload={handleSceneMediaUpload}
                                onUpdateSubtitleText={handleUpdateSubtitleText}
                                onRemoveSubtitle={handleRemoveSubtitle}
                                onSeekSceneSubtitle={handleSeekSceneSubtitle}
                            />
                        );
                    })}
                    {draft.enableOutro && (
                        <TimelineOutroCard
                            draft={draft}
                            sceneCount={visibleSceneCount}
                            outroStart={outroStart}
                            isOutroActive={isOutroActive}
                            outroAudioAvailable={hasOutroAudioSource(draft)}
                            outroAudioMaxDuration={resolveOutroCarryMaxDur(draft)}
                            onSeekOutro={seekTo}
                            onUpdateOutro={(patch) => onChange({ ...draftRef.current, ...patch })}
                            onRemoveOutro={handleRemoveOutro}
                        />
                    )}
                </div>
                <div className="tpe-storyboard-footer-controls">
                    <TimelineFooterCards
                        enableOutro={Boolean(draft.enableOutro)}
                        onAddAngle={handleAddScene}
                        onAddOutro={handleAddOutro}
                    />
                </div>
            </aside>
        </>
    );
};
