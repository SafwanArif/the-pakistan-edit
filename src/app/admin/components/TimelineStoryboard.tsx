"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type VideoDraft, type TimelineScene, MAX_OUTRO_DURATION_SEC, MIN_OUTRO_DURATION_SEC, applyScenesWithRipple, timelineTimeToMediaTime, frameDurationSec, getMasterClipDuration, getMediaSubtitleTimelineTime, getSceneBoundaries, getSceneMediaSpans, getSceneRoleColor, getSceneRoleLabel, getSceneSubtitles, getTotalSubtitleCount, isCustomVideoScene, quantizeToFrame, resolveRationalFps, resolveSceneFade, resolveSceneMediaSlices, setSceneClipStartOffset, getTimelineStructure, clamp } from "@/types/news";
import { generateShortId, revokeBlobUrl } from "@/utils/idUtils";
import { useClickOutside, type CloseReason } from "../hooks/useClickOutside";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { canUseServerIngest, deleteServerCachedVideo } from "../utils/serverCapabilities";
import { uploadWithTelemetry } from "../utils/videoIngestHelpers";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { MasterChecklistControl } from "./MasterChecklistPopover";
import { TimelineFooterCards, TimelineOutroCard } from "./TimelineFooterCards";
import { SceneStoryboardCard } from "./SceneStoryboardCard";
import { ChevronLeftIcon, ChevronRightIcon, LoopAngleIcon, PlayAllIcon } from "@/components/icons/TPEIcons";

const EMPTY_SCENES: TimelineScene[] = [];

interface TimelineStoryboardProps {
    draft: VideoDraft;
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
    <div className="tpe-mode-cluster tpe-playback-mode" role="group" aria-label="Playback mode">
        <button
            type="button"
            aria-pressed={playbackMode === 'play-all'}
            aria-label="Play All: play straight through all angle cards"
            onClick={() => { if (playbackMode !== 'play-all') onTogglePlaybackMode(); }}
            className="tpe-mode-btn tpe-playback-mode-btn"
            data-active={playbackMode === 'play-all'}
            title="Play All: play straight through all angle cards"
        >
            <PlayAllIcon />
        </button>
        <button
            type="button"
            aria-pressed={playbackMode === 'loop-angle'}
            aria-label="Loop Angle: repeat only the active angle card"
            onClick={() => { if (playbackMode !== 'loop-angle') onTogglePlaybackMode(); }}
            className="tpe-mode-btn tpe-playback-mode-btn"
            data-active={playbackMode === 'loop-angle'}
            title="Loop Angle: repeat only the active angle card"
        >
            <LoopAngleIcon />
        </button>
    </div>
);

/** Maps a subtitle segment's media start time inside a scene card to a clamped timeline seek target. */
export function resolveSceneSubtitleSeekTime(
    draft: VideoDraft,
    bounds: { start: number; end: number },
    sceneDuration: number,
    mediaStart: number,
    preStoryDur: number,
    storyOffset: number,
): number {
    const maxTarget = Math.max(bounds.start, bounds.end - 0.05);
    const spans = getSceneMediaSpans(draft.scenes || []);
    const activeSpan = spans.find((sp, idx) => bounds.start < sp.end || idx === spans.length - 1);
    const slices = resolveSceneMediaSlices(draft, bounds.start, sceneDuration, draft.videoDuration || 0, activeSpan?.loopAnchorStart ?? storyOffset, preStoryDur);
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
    draft, onChange, currentTime, liveClock, isPlaying = false, seekTo, onScrubStart, onScrubMove, onScrubEnd, playbackMode = 'play-all', onTogglePlaybackMode, onSceneIngestStatusChange, isMobileDrawerOpen, onCloseMobileDrawer,
}) => {
    const isMobileViewport = useMediaQuery("(max-width: 900px)");
    const [openSubSceneId, setOpenSubSceneId] = useState<string | null>(null);
    const [openChecklistSceneId, setOpenChecklistSceneId] = useState<string | null>(null);
    const [drawerSceneIndex, setDrawerSceneIndex] = useState<number | null>(null);
    const [sceneUploadWarning, setSceneUploadWarning] = useState<string | null>(null);
    const carouselSeekTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const suppressScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const scheduleFocus = useSafeRaf();
    const handleCloseDrawer = (reason?: CloseReason) => {
        if (carouselSeekTimeoutRef.current !== null) {
            clearTimeout(carouselSeekTimeoutRef.current);
            carouselSeekTimeoutRef.current = null;
        }
        setDrawerSceneIndex(null);
        onCloseMobileDrawer();
        if (reason === "escape") {
            scheduleFocus(() => {
                (document.querySelector('[data-mobile-scenes-trigger="true"]') as HTMLElement | null)?.focus();
            });
        }
    };
    const mobileDrawerRef = useClickOutside(handleCloseDrawer, '[data-mobile-scenes-trigger="true"], .tpe-checklist-popover', isMobileDrawerOpen);
    const mobileSceneRackRef = useRef<HTMLDivElement>(null);
    const suppressScrollSeekRef = useRef(false);
    const scenes = draft.scenes || EMPTY_SCENES;
    const carouselItemCount = scenes.length + (draft.enableOutro ? 1 : 0);

    const sceneBoundaries = getSceneBoundaries(scenes);
    const sceneSpans = getSceneMediaSpans(scenes);
    const clipDuration = getMasterClipDuration(draft);
    const rationalFps = resolveRationalFps(draft);
    const frameStepSec = frameDurationSec(rationalFps);
    const { hasReHook, storyIdx, preStoryDur, storyOffset } = getTimelineStructure(scenes);
    const sceneSubtitlesList = useMemo(() => {
        if (getTotalSubtitleCount(draft) === 0) return sceneBoundaries.map(() => []);
        const subDraft = { scenes, subtitles: draft.subtitles, secondarySubtitles: draft.secondarySubtitles, videoDuration: draft.videoDuration } as VideoDraft;
        return sceneBoundaries.map((b) => getSceneSubtitles(subDraft, b.start, b.end));
    }, [sceneBoundaries, scenes, draft]);
    const sceneFadesList = scenes.map((_, idx) => resolveSceneFade(scenes, idx));
    const outroStart = sceneBoundaries.length > 0 ? sceneBoundaries[sceneBoundaries.length - 1]!.end : 0;
    const isOutroActive = Boolean(draft.enableOutro && currentTime >= outroStart);
    const currentMediaTime = quantizeToFrame(timelineTimeToMediaTime(draft, currentTime), rationalFps, draft.sourceFrameIndex);

    const derivedSceneIndex = (() => {
        if (draft.enableOutro && currentTime >= outroStart) return scenes.length;
        const activeIndex = sceneBoundaries.findIndex((bounds) => currentTime >= bounds.start && currentTime < bounds.end);
        return activeIndex >= 0 ? activeIndex : 0;
    })();

    const maxCarouselIndex = Math.max(0, carouselItemCount - 1);
    const mobileSceneIndex = clamp(
        isMobileDrawerOpen && drawerSceneIndex !== null ? drawerSceneIndex : derivedSceneIndex,
        0,
        maxCarouselIndex
    );
    const mobileSceneIndexRef = useRef(mobileSceneIndex);
    const currentTimeRef = useRef(currentTime);
    const draftRef = useRef(draft);
    const sceneBoundariesRef = useRef(sceneBoundaries);
    const structRef = useRef({ preStoryDur, storyOffset });
    const onChangeRef = useRef(onChange);
    const seekToRef = useRef(seekTo);
    const liveClockRef = useRef(liveClock);
    const frameStepSecRef = useRef(frameStepSec);
    const onSceneIngestStatusChangeRef = useRef(onSceneIngestStatusChange);
    useLayoutEffect(() => {
        mobileSceneIndexRef.current = mobileSceneIndex;
        currentTimeRef.current = currentTime;
        draftRef.current = draft;
        sceneBoundariesRef.current = sceneBoundaries;
        structRef.current = { preStoryDur, storyOffset };
        onChangeRef.current = onChange;
        seekToRef.current = seekTo;
        liveClockRef.current = liveClock;
        frameStepSecRef.current = frameStepSec;
        onSceneIngestStatusChangeRef.current = onSceneIngestStatusChange;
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

    const seekToCarouselIndex = (nextIndex: number) => {
        const curScenes = draftRef.current.scenes || [];
        if (nextIndex < curScenes.length) {
            const bounds = sceneBoundariesRef.current[nextIndex];
            if (bounds) seekTo(bounds.start);
        } else if (draftRef.current.enableOutro) {
            const endTime = sceneBoundariesRef.current[sceneBoundariesRef.current.length - 1]?.end ?? 0;
            seekTo(endTime);
        }
    };

    useEffect(() => {
        const rack = mobileSceneRackRef.current;
        if (!isMobileDrawerOpen || !rack?.clientWidth) return;
        suppressScrollSeekRef.current = true;
        rack.scrollTo({ left: mobileSceneIndexRef.current * rack.clientWidth, behavior: 'auto' });
        const rafId = requestAnimationFrame(() => { suppressScrollSeekRef.current = false; });
        return () => {
            cancelAnimationFrame(rafId);
            suppressScrollSeekRef.current = false;
        };
    }, [carouselItemCount, isMobileDrawerOpen]);

    useLayoutEffect(() => {
        const rack = mobileSceneRackRef.current;
        if (!rack) return;

        // Offscreen slides should not force the drawer to stay as tall as the longest card.
        const syncActiveSlideHeight = () => {
            if (!isMobileDrawerOpen || window.innerWidth > 900) {
                rack.style.removeProperty("block-size");
                return;
            }
            const activeSlide = rack.children.item(mobileSceneIndexRef.current) as HTMLElement | null;
            if (activeSlide) rack.style.blockSize = `${activeSlide.getBoundingClientRect().height}px`;
            else rack.style.removeProperty("block-size");
        };

        const observer = new ResizeObserver(syncActiveSlideHeight);
        const activeSlide = rack.children.item(mobileSceneIndexRef.current);
        if (activeSlide) observer.observe(activeSlide);
        syncActiveSlideHeight();
        window.addEventListener("resize", syncActiveSlideHeight);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", syncActiveSlideHeight);
        };
    }, [carouselItemCount, isMobileDrawerOpen, mobileSceneIndex]);

    useEffect(() => () => {
        if (carouselSeekTimeoutRef.current !== null) clearTimeout(carouselSeekTimeoutRef.current);
        if (suppressScrollTimerRef.current !== null) clearTimeout(suppressScrollTimerRef.current);
    }, []);

    const handleMobileSceneScroll = (event: React.UIEvent<HTMLDivElement>) => {
        const rack = event.currentTarget;
        if (!rack.clientWidth || carouselItemCount === 0) return;
        const nextIndex = clamp(Math.round(rack.scrollLeft / rack.clientWidth), 0, carouselItemCount - 1);
        const prevIndex = mobileSceneIndexRef.current;
        mobileSceneIndexRef.current = nextIndex;
        setDrawerSceneIndex((current) => (current === nextIndex ? current : nextIndex));
        if (suppressScrollSeekRef.current || nextIndex === prevIndex) return;
        if (carouselSeekTimeoutRef.current !== null) clearTimeout(carouselSeekTimeoutRef.current);
        carouselSeekTimeoutRef.current = setTimeout(() => {
            carouselSeekTimeoutRef.current = null;
            seekToCarouselIndex(nextIndex);
        }, 140);
    };

    const releaseSceneMedia = (mediaUrl?: string) => {
        revokeBlobUrl(mediaUrl);
        deleteServerCachedVideo(mediaUrl);
    };

    const updateScene = useCallback((index: number, patch: Partial<TimelineScene>) => {
        const curDraft = draftRef.current;
        const updated = [...(curDraft.scenes || [])];
        const prev = updated[index];
        if (!prev) return;
        const mediaChanged = 'mediaUrl' in patch && patch.mediaUrl !== prev.mediaUrl;
        if (mediaChanged) releaseSceneMedia(prev.mediaUrl);
        const nextScene: TimelineScene = { ...prev, ...patch };
        if (mediaChanged) {
            if (!('mediaDuration' in patch)) delete nextScene.mediaDuration;
            if (!('subtitles' in patch)) delete nextScene.subtitles;
            if (!('secondarySubtitles' in patch)) delete nextScene.secondarySubtitles;
            if (!('showSubtitles' in patch)) delete nextScene.showSubtitles;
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

    const ingestAbortsRef = useRef<Map<string, AbortController>>(new Map());
    const sceneIngestStagesRef = useRef<Map<string, string>>(new Map());
    const syncSceneIngestStatus = useCallback(() => {
        let latest: string | null = null;
        sceneIngestStagesRef.current.forEach((stage) => {
            latest = stage;
        });
        onSceneIngestStatusChangeRef.current?.(latest);
    }, []);

    useEffect(() => {
        const aborts = ingestAbortsRef.current;
        const stages = sceneIngestStagesRef.current;
        const notifyStatus = onSceneIngestStatusChangeRef;
        return () => {
            aborts.forEach((ctrl) => ctrl.abort());
            aborts.clear();
            stages.clear();
            notifyStatus.current?.(null);
        };
    }, []);

    const handleDeleteScene = useCallback((index: number) => {
        const curDraft = draftRef.current;
        const curScenes = curDraft.scenes || [];
        const removed = curScenes[index];
        if (curScenes.length <= 1 || !removed) return;
        releaseSceneMedia(removed.mediaUrl);
        ingestAbortsRef.current.get(removed.id)?.abort();
        ingestAbortsRef.current.delete(removed.id);
        sceneIngestStagesRef.current.delete(removed.id);
        syncSceneIngestStatus();
        setOpenSubSceneId((prev) => (prev === removed.id ? null : prev));
        setOpenChecklistSceneId((prev) => (prev === removed.id ? null : prev));
        onChangeRef.current(applyScenesWithRipple(curDraft, curScenes.filter((_, i) => i !== index)));
    }, [syncSceneIngestStatus]);

    const setSceneOffset = useCallback((sceneIdx: number, nextOffset?: number, snapToStart = false) => {
        const nextDraft = setSceneClipStartOffset(draftRef.current, sceneIdx, nextOffset);
        if (nextDraft !== draftRef.current) onChangeRef.current(nextDraft);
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
        mobileSceneIndexRef.current = outroIndex;
        setDrawerSceneIndex(outroIndex);
        if (isMobileDrawerOpen) {
            const rack = mobileSceneRackRef.current;
            if (rack?.clientWidth) rack.scrollTo({ left: outroIndex * rack.clientWidth, behavior: 'smooth' });
        }
        seekTo(sceneBoundariesRef.current[sceneBoundariesRef.current.length - 1]?.end ?? 0);
    };

    const handleToggleOutroSheen = () => {
        const cur = draftRef.current;
        onChange({ ...cur, outroSheen: cur.outroSheen === false });
    };

    const handleToggleOutroSheenDirection = () => {
        const cur = draftRef.current;
        const dir = cur.outroSheenDirection ?? cur.sheenDirection ?? "ltr";
        onChange({ ...cur, outroSheenDirection: dir === "rtl" ? "ltr" : "rtl" });
    };

    const handleToggleOutroAudioCarry = () => {
        const cur = draftRef.current;
        onChange({ ...cur, outroAudioCarry: !cur.outroAudioCarry });
    };

    const handleCycleOutroAudioFade = () => {
        const cur = draftRef.current;
        const next = cur.outroAudioFade === "fade-3" ? "hard" : cur.outroAudioFade === "hard" ? "fade-1.5" : "fade-3";
        onChange({ ...cur, outroAudioFade: next });
    };

    const handleRemoveOutro = () => {
        onChange({ ...draftRef.current, enableOutro: false });
    };

    const handleChangeOutroDuration = (nextDur: number) => {
        onChange({ ...draftRef.current, outroDuration: clamp(Math.round(nextDur), MIN_OUTRO_DURATION_SEC, MAX_OUTRO_DURATION_SEC) });
    };

    const handleChangeOutroKicker = (val: string) => {
        onChange({ ...draftRef.current, outroKicker: val || undefined });
    };

    const handleChangeOutroFiledUnder = (val: string) => {
        onChange({ ...draftRef.current, outroFiledUnder: val || undefined });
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
        if (b1) seekToRef.current(b1.start);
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
        if (isCustomVideoScene(scene)) {
            seekToRef.current(getMediaSubtitleTimelineTime(curDraft, mediaStart, scene.id));
            return;
        }
        const { preStoryDur: preDur, storyOffset: sOff } = structRef.current;
        seekToRef.current(bounds
            ? resolveSceneSubtitleSeekTime(curDraft, bounds, scene.duration, mediaStart, preDur, sOff)
            : Math.max(0, mediaStart - (scene.clipStartOffset ?? 0)));
    }, []);

    const handleSceneMediaUpload = useCallback(async (idx: number, file: File) => {
        const curScenes = draftRef.current.scenes || [];
        const targetSceneId = curScenes[idx]?.id;
        if (!targetSceneId) return;
        const sceneLabel = `${String(idx + 1).padStart(2, '0')}. ${getSceneRoleLabel(curScenes, idx)}`;
        ingestAbortsRef.current.get(targetSceneId)?.abort();
        ingestAbortsRef.current.delete(targetSceneId);
        sceneIngestStagesRef.current.delete(targetSceneId);
        syncSceneIngestStatus();
        setSceneUploadWarning(null);
        const assignLocalBlob = (mediaType: 'image' | 'video') => {
            const url = URL.createObjectURL(file);
            if (!updateSceneById(targetSceneId, { mediaUrl: url, mediaType, mediaName: file.name })) revokeBlobUrl(url);
        };
        if (file.type.startsWith('image/')) {
            assignLocalBlob('image');
            return;
        }
        const controller = new AbortController();
        ingestAbortsRef.current.set(targetSceneId, controller);
        sceneIngestStagesRef.current.set(targetSceneId, `${sceneLabel} · PREPARING UPLOAD STREAM...`);
        syncSceneIngestStatus();
        try {
            if (!(await canUseServerIngest())) {
                if (!controller.signal.aborted) assignLocalBlob('video');
                return;
            }
            const formData = new FormData();
            formData.append('file', file, file.name);
            const { url, duration } = await uploadWithTelemetry(
                formData,
                (stage) => {
                    if (controller.signal.aborted) return;
                    sceneIngestStagesRef.current.set(targetSceneId, `${sceneLabel} · ${stage}`);
                    syncSceneIngestStatus();
                },
                controller.signal
            );
            if (controller.signal.aborted || !updateSceneById(targetSceneId, { mediaUrl: url, mediaType: 'video', mediaName: file.name, mediaDuration: duration })) {
                deleteServerCachedVideo(url);
            }
            return;
        } catch (err) {
            if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
            setSceneUploadWarning(`Server ingest unavailable for ${file.name} — previewing local copy.`);
        } finally {
            if (ingestAbortsRef.current.get(targetSceneId) === controller) {
                ingestAbortsRef.current.delete(targetSceneId);
                sceneIngestStagesRef.current.delete(targetSceneId);
                syncSceneIngestStatus();
            }
        }
        if (!controller.signal.aborted) assignLocalBlob('video');
    }, [syncSceneIngestStatus, updateSceneById]);

    const handleMobileSceneNavigate = (direction: -1 | 1) => {
        const rack = mobileSceneRackRef.current;
        if (!rack || carouselItemCount === 0) return;
        const nextIndex = clamp(mobileSceneIndexRef.current + direction, 0, carouselItemCount - 1);
        if (nextIndex === mobileSceneIndexRef.current) return;
        if (carouselSeekTimeoutRef.current !== null) {
            clearTimeout(carouselSeekTimeoutRef.current);
            carouselSeekTimeoutRef.current = null;
        }
        suppressScrollSeekRef.current = true;
        if (suppressScrollTimerRef.current !== null) clearTimeout(suppressScrollTimerRef.current);
        suppressScrollTimerRef.current = setTimeout(() => {
            suppressScrollTimerRef.current = null;
            suppressScrollSeekRef.current = false;
        }, 350);
        mobileSceneIndexRef.current = nextIndex;
        setDrawerSceneIndex(nextIndex);
        rack.scrollTo({ left: nextIndex * rack.clientWidth, behavior: 'smooth' });
        seekToCarouselIndex(nextIndex);
    };

    const hasVideo = Boolean(draft.videoUrl);
    const hasSubtitles = Boolean(draft.subtitles?.length);
    const globalShowSubtitles = draft.showSubtitles !== false;
    const reHookAnchored = scenes[1]?.shareHookText !== false;

    return (
        <>
            {isMobileDrawerOpen && (
                <button
                    type="button"
                    className="tpe-mobile-scenes-backdrop"
                    aria-hidden="true"
                    tabIndex={-1}
                    onClick={() => handleCloseDrawer()}
                />
            )}
            <aside
                id="mobile-scenes-drawer"
                ref={mobileDrawerRef}
                role={isMobileDrawerOpen ? "region" : undefined}
                aria-label={isMobileDrawerOpen ? "Scenes drawer" : "Timeline Storyboard"}
                data-mobile-open={isMobileDrawerOpen}
                className="tpe-flex-col tpe-storyboard-pane"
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
                        <button type="button" aria-label="Dismiss warning" onClick={() => setSceneUploadWarning(null)} className="tpe-ghost-btn tpe-storyboard-warn-close">×</button>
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
                        const isSceneActive = Boolean(bounds && currentTime >= bounds.start && currentTime < bounds.end);
                        const isReHook = idx === 1 && hasReHook;
                        const isSetup = idx === storyIdx;
                        const sceneLabel = getSceneRoleLabel(scenes, idx);
                        const roleColor = getSceneRoleColor(idx, isReHook, isSetup);
                        const rf = sceneFadesList[idx] ?? resolveSceneFade(scenes, idx);
                        const cardSubs = sceneSubtitlesList[idx] ?? [];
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
                                bounds={bounds}
                                isSceneActive={isSceneActive}
                                isReHook={isReHook}
                                isSetup={isSetup}
                                hasReHook={hasReHook}
                                reHookAnchored={reHookAnchored}
                                hasVideo={hasVideo}
                                videoDuration={draft.videoDuration}
                                clipDuration={clipDuration}
                                frameStepSec={frameStepSec}
                                sourceFrameIndex={!scene.mediaUrl ? draft.sourceFrameIndex : undefined}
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
                        <div
                            role="group"
                            aria-roledescription="slide"
                            aria-label={`${String(scenes.length + 1).padStart(2, '0')}. OUTRO, scene ${scenes.length + 1} of ${carouselItemCount}`}
                            aria-current={isOutroActive ? "step" : undefined}
                            className="tpe-storyboard-slide"
                        >
                            <TimelineOutroCard
                                sceneCount={scenes.length}
                                outroDuration={draft.outroDuration}
                                outroKicker={draft.outroKicker}
                                outroFiledUnder={draft.outroFiledUnder}
                                outroSheen={draft.outroSheen !== false}
                                outroSheenDirection={draft.outroSheenDirection ?? draft.sheenDirection ?? "ltr"}
                                outroAudioCarry={Boolean(draft.outroAudioCarry)}
                                outroAudioFade={draft.outroAudioFade ?? "fade-1.5"}
                                outroStart={outroStart}
                                isOutroActive={isOutroActive}
                                onSeekOutro={seekTo}
                                onChangeOutroDuration={handleChangeOutroDuration}
                                onChangeOutroKicker={handleChangeOutroKicker}
                                onChangeOutroFiledUnder={handleChangeOutroFiledUnder}
                                onToggleOutroSheen={handleToggleOutroSheen}
                                onToggleOutroSheenDirection={handleToggleOutroSheenDirection}
                                onToggleOutroAudioCarry={handleToggleOutroAudioCarry}
                                onCycleOutroAudioFade={handleCycleOutroAudioFade}
                                onRemoveOutro={handleRemoveOutro}
                            />
                        </div>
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
