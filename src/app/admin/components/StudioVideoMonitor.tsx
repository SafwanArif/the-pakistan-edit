"use client";

import React, { useState, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import Image from "next/image";
import {
    type VideoDraft, type VideoAspectRatio, type VideoKeyframe, DEFAULT_STAR_CUES, clamp, ensureSortedKeyframes, interpolateKeyframe,
    formatTimecode, parseTimeInput, setSceneClipStartOffset, getActiveSourceCrop, getBodyMediaSlices,
    getKeyframeParkTolerance, getMasterClipDuration, getSceneBoundaries, getSceneRoleColor, getActiveSubtitleTimelineTimes,
    getTimelineStructure, getSceneRoleLabel, getDefaultVideoFraming, getTotalSubtitleCount, is45LetterboxZoom, resolveRationalFps,
    stepTimelineToNativeFrame, switchVideoAspectRatio,
} from "@/types/news";
import { findParkedKeyframe, toggleKeyframeEasing, updateKeyframeFraming, updateKeyframeTime, upsertKeyframe } from "@/utils/videoKeyframes";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import type { AvSyncDiagSnapshot } from "@/components/templates/VideoCard/avSyncHelpers";
import { VideoCard } from "@/components/templates/VideoCard/index";
import { getInitialMediaAspect, hasHorizontalPanSlack, hasVerticalPanSlack } from "@/components/templates/VideoCard/videoCardGeometry";
import { VIDEO_FORMAT_CONFIGS } from "@/config/omnichannel";
import { PlayIcon, PauseIcon, MobileScenesIcon, VolumeIcon, VolumeMuteIcon } from "@/components/icons/TPEIcons";
import { setTextFast } from "../utils/domUtils";
import { useBufferedInput } from "../hooks/useBufferedInput";
import { useFitScale } from "../hooks/useContainerScale";
import { useLiveClockEffect } from "../hooks/useTimelinePrimitives";
import { useStudioShortcuts } from "../hooks/useStudioShortcuts";
import { useWhisperTranscribe } from "../hooks/useWhisperTranscribe";
import { StudioFramingControls } from "./StudioFramingControls";
import { MainTimelineScrubber } from "./MainTimelineScrubber";
import { getKeyframeTelemetryTint, resolveKeyframeJumpStop } from "../utils/keyframeTelemetry";

const ASPECT_OPTIONS: readonly { ratio: VideoAspectRatio; title: string }[] = [
    { ratio: '9:16', title: 'TikTok 9:16 (1080 × 1920)' },
    { ratio: '4:5', title: 'TikTok 4:5 (1080 × 1350)' },
    { ratio: '16:9', title: 'TikTok 16:9 (1920 × 1080)' },
];

const findAdjacentTime = (sortedTimes: number[], curT: number, direction: 'prev' | 'next'): number | undefined => {
    if (!sortedTimes.length) return undefined;
    if (direction === 'prev') {
        for (let i = sortedTimes.length - 1; i >= 0; i--) {
            if (sortedTimes[i]! < curT - 0.2) return sortedTimes[i];
        }
        return sortedTimes[sortedTimes.length - 1];
    }
    for (let i = 0; i < sortedTimes.length; i++) {
        if (sortedTimes[i]! > curT + 0.2) return sortedTimes[i];
    }
    return sortedTimes[0];
};

const formatTelemetryLabel = (zoom: number, posX: number, yVal: number | undefined, showY: boolean): string =>
    `Z ${Math.round(zoom)}% · X ${Math.round(posX)}%${showY ? ` · Y ${Math.round(yVal ?? 100)}%` : ''}`;

interface StudioVideoMonitorProps {
    draft: VideoDraft;
    companionAudioUrl?: string;
    updateDraft: (draft: VideoDraft) => void;
    onUndo?: () => void;
    onRedo?: () => void;
    onSaveProject?: () => void;
    canUndo?: boolean;
    canRedo?: boolean;
    isPlaying: boolean;
    play?: () => void;
    pause?: () => void;
    togglePlay: () => void;
    currentTime: number;
    liveClock?: LivePlaybackClock;
    seekNonce?: number;
    duration: number;
    seekTo: (time: number) => void;
    isMuted: boolean;
    playbackMode?: 'play-all' | 'loop-angle';
    isLoadingStream?: boolean;
    ingestStatus?: string | null;
    onTimeUpdate?: (current: number, duration: number) => void;
    isMobileScenesOpen: boolean;
    onToggleMobileScenes: () => void;
    externalIsScrubbing?: boolean;
    externalScrubTime?: number | null;
    onRegisterAudioUnlock?: (unlock: (() => void) | null) => void;
}

/** Program Monitor with viewport auto-fit, platform switcher, scrubber, keyframe controls, and focal tuning. */
export const StudioVideoMonitor: React.FC<StudioVideoMonitorProps> = ({
    draft, companionAudioUrl, updateDraft, onUndo, onRedo, onSaveProject, canUndo = false, canRedo = false, isPlaying, play, pause, togglePlay, playbackMode = 'play-all', currentTime, liveClock, seekNonce = 0, duration, seekTo, isMuted, isLoadingStream = false, ingestStatus = null, onTimeUpdate, isMobileScenesOpen, onToggleMobileScenes, externalIsScrubbing = false, externalScrubTime = null, onRegisterAudioUnlock,
}) => {
    const [isScrubbing, setIsScrubbing] = useState(false);
    const [isHookHandleDragging, setIsHookHandleDragging] = useState(false);
    const effectiveIsScrubbing = isScrubbing || externalIsScrubbing;
    const [scrubTime, setScrubTime] = useState<number | null>(null);
    const [activeToolTab, setActiveToolTab] = useState<'layout' | 'keyframes' | 'subtitles' | 'motion' | 'master' | null>(null);
    const [kfEditSide, setKfEditSide] = useState<'post' | 'pre'>('post');
    const [starPreviewNonce, setStarPreviewNonce] = useState(0);
    const [sheenPreviewNonce, setSheenPreviewNonce] = useState(0);
    const [showAvDiag, setShowAvDiag] = useState(false);
    const [showSafeZones, setShowSafeZones] = useState(false);
    const [avDiagText, setAvDiagText] = useState<string>("");
    const [liveMediaAspect, setLiveMediaAspect] = useState<number | null>(null);
    const [prevMediaKey, setPrevMediaKey] = useState(draft.videoUrl);
    if (draft.videoUrl !== prevMediaKey) {
        setPrevMediaKey(draft.videoUrl);
        setLiveMediaAspect(null);
    }
    const handleMediaAspectChange = (aspect: number) => {
        if (Number.isFinite(aspect) && aspect > 0) setLiveMediaAspect(aspect);
    };
    const transcribe = useWhisperTranscribe(draft, updateDraft);
    const wasPlayingBeforeScrubRef = useRef(false);
    const lastNonZeroVolumeRef = useRef(draft.volume && draft.volume > 0 ? draft.volume : 1);
    const draftRef = useRef(draft);
    useLayoutEffect(() => {
        draftRef.current = draft;
        if ((draft.volume ?? 1) > 0) lastNonZeroVolumeRef.current = draft.volume ?? 1;
    }, [draft]);
    const timeInputRef = useRef<HTMLInputElement>(null);
    const telemetryBtnRef = useRef<HTMLButtonElement>(null);
    const lastClockRef = useRef({ tenths: -1, z: -1, x: -1, y: -1, lb: -1 });

    const dimensions = VIDEO_FORMAT_CONFIGS[draft.aspectRatio];
    const { containerRef, scale } = useFitScale(dimensions.width, dimensions.height);

    const activeDisplayTime = isScrubbing && scrubTime !== null
        ? scrubTime
        : (externalIsScrubbing && externalScrubTime !== null ? externalScrubTime : currentTime);
    const defaultFraming = getDefaultVideoFraming(
        { aspectRatio: draft.aspectRatio, defaultFramingByRatio: draft.defaultFramingByRatio, zoom: draft.zoom, posX: draft.posX, posY: draft.posY },
        draft.aspectRatio
    );
    const rationalFps = resolveRationalFps(draft);
    const parkTolerance = getKeyframeParkTolerance(rationalFps);
    const parkedKf = !isPlaying || effectiveIsScrubbing
        ? findParkedKeyframe(draft.keyframes, activeDisplayTime, parkTolerance, rationalFps)
        : { index: -1, inferredSide: null };
    const existingKeyframeIndex = parkedKf.index;
    const activeKf = existingKeyframeIndex >= 0 ? draft.keyframes?.[existingKeyframeIndex] : undefined;
    const isCutKeyframe = activeKf?.easing === 'snap';
    const effectiveEditSide: 'post' | 'pre' = isCutKeyframe ? (parkedKf.inferredSide ?? kfEditSide) : 'post';

    const activeFraming = (() => {
        const fb = defaultFraming;
        if (activeKf && effectiveEditSide === 'pre') {
            if (activeKf.easing === 'snap' && activeKf.pre) {
                return {
                    zoom: activeKf.pre.zoom,
                    posX: activeKf.pre.posX,
                    posY: activeKf.pre.posY ?? defaultFraming.posY,
                    panY: activeKf.pre.panY ?? defaultFraming.panY ?? 50,
                };
            }
            return interpolateKeyframe(draft.keyframes, Math.max(0, activeKf.time - 0.001), fb);
        }
        return interpolateKeyframe(draft.keyframes, activeDisplayTime, fb);
    })();

    const isTopBox45 = draft.aspectRatio === '4:5';
    const isLetterboxActive = is45LetterboxZoom(draft.aspectRatio, activeFraming.zoom);
    const activeCrop = getActiveSourceCrop(draft);
    const isCropBarsActive = Boolean(activeCrop);
    const knownMediaAspect = activeCrop
        ? activeCrop.width / activeCrop.height
        : (liveMediaAspect ?? (draft.sourceMediaInfo && draft.sourceMediaInfo.width > 0 && draft.sourceMediaInfo.height > 0 ? getInitialMediaAspect(draft) : null));
    const canPanForZoom = (zoom: number) =>
        knownMediaAspect !== null ? hasHorizontalPanSlack(draft.aspectRatio, knownMediaAspect, zoom) : !(isTopBox45 && Math.round(zoom) <= 0);
    const canPanYForZoom = (zoom: number) =>
        knownMediaAspect !== null ? hasVerticalPanSlack(draft.aspectRatio, knownMediaAspect, zoom) : Math.round(zoom) > 100;
    const canPanDefault = canPanForZoom(defaultFraming.zoom);
    const canPanActive = canPanForZoom(activeFraming.zoom);
    const canPanYDefault = canPanYForZoom(defaultFraming.zoom);
    const canPanYActive = canPanYForZoom(activeFraming.zoom);
    const zoomMin = isTopBox45 ? 0 : 100;
    const zoomMax = 200;

    const isCurrentlyMuted = draft.isMuted ?? isMuted;
    const effectiveVolume = isCurrentlyMuted ? 0 : (draft.volume ?? 1);
    const volumePercent = Math.round(effectiveVolume * 100);
    const timelineStruct = getTimelineStructure(draft.scenes);
    const masterClipDur = getMasterClipDuration(draft);
    const sceneBounds = getSceneBoundaries(draft.scenes);
    const bodyMediaSlices = useMemo(
        () => getBodyMediaSlices(draft.scenes, masterClipDur),
        [draft.scenes, masterClipDur]
    );
    const bodyStartSec = timelineStruct.storyIdx >= 0 ? timelineStruct.preStoryDur : 0;
    const outroStart = sceneBounds.length > 0 ? sceneBounds[sceneBounds.length - 1]!.end : 0;
    const activeSubtitleTimes = useMemo(() => (
        getTotalSubtitleCount({ scenes: draft.scenes, subtitles: draft.subtitles, secondarySubtitles: draft.secondarySubtitles }) > 0
            ? getActiveSubtitleTimelineTimes({
                scenes: draft.scenes,
                subtitles: draft.subtitles,
                secondarySubtitles: draft.secondarySubtitles,
                videoDuration: draft.videoDuration,
                showSubtitles: draft.showSubtitles,
            } as VideoDraft)
            : []
    ), [draft.scenes, draft.subtitles, draft.secondarySubtitles, draft.videoDuration, draft.showSubtitles]);
    const sortedKeyframes = draft.keyframes?.length ? ensureSortedKeyframes(draft.keyframes) : undefined;
    const sceneStarts = sceneBounds.filter((b) => !b.hidden && b.end > b.start).map((b) => b.start);
    const updateSceneOffset = (i: number, nextOffset: number) => {
        const cur = draftRef.current;
        const next = setSceneClipStartOffset(cur, i, nextOffset);
        if (next !== cur) updateDraft(next);
    };
    const updateHookTarget = (i: number, nextOffset: number, sourceSceneId?: string) => {
        const cur = draftRef.current;
        const next = setSceneClipStartOffset(cur, i, nextOffset, { hookSourceSceneId: sourceSceneId ?? null });
        if (next !== cur) updateDraft(next);
    };

    const timeBuffered = useBufferedInput({
        onCommit: (raw) => {
            const parsed = parseTimeInput(raw);
            if (parsed === null) return;
            const target = clamp(parsed, 0, duration);
            const cur = isPlaying && liveClock ? liveClock.getTime() : activeDisplayTime;
            if (Math.abs(target - cur) > 0.01) seekTo(target);
        },
    });

    const handleTogglePlay = () => {
        togglePlay();
    };
    const handleToggleMute = () => {
        const shouldUnmute = isCurrentlyMuted || (draft.volume ?? 1) <= 0;
        if (shouldUnmute) {
            const restoredVol = lastNonZeroVolumeRef.current > 0 ? lastNonZeroVolumeRef.current : 1;
            updateDraft({ ...draft, volume: restoredVol, isMuted: false });
        } else {
            lastNonZeroVolumeRef.current = draft.volume ?? 1;
            updateDraft({ ...draft, isMuted: true });
        }
    };
    const handleVolumeChange = (rawValue: string) => {
        const volume = parseFloat(rawValue);
        if (!Number.isFinite(volume)) return;
        const clamped = clamp(volume, 0, 1);
        if (clamped > 0) lastNonZeroVolumeRef.current = clamped;
        updateDraft({ ...draft, volume: clamped, isMuted: clamped === 0 });
    };
    const handleToggleToolTab = (tab: 'layout' | 'keyframes' | 'subtitles' | 'motion' | 'master') => {
        setActiveToolTab((p) => (p === tab ? null : tab));
    };
    const handleKeyframesToggle = () => handleToggleToolTab('keyframes');

    const handleAddOrUpdateKeyframe = (kind: 'smooth' | 'snap' = 'snap') => {
        const useLiveClock = isPlaying && Boolean(liveClock);
        const liveTime = useLiveClock ? liveClock!.getTime() : activeDisplayTime;
        const liveFraming = useLiveClock
            ? interpolateKeyframe(draft.keyframes, liveTime, defaultFraming)
            : activeFraming;
        const liveParked = useLiveClock ? findParkedKeyframe(draft.keyframes, liveTime, parkTolerance, rationalFps) : null;
        const { keyframes, nextEditSide, seekTime } = upsertKeyframe(draft, {
            activeDisplayTime: liveTime,
            existingIndex: liveParked ? liveParked.index : existingKeyframeIndex,
            effectiveEditSide: liveParked ? (liveParked.inferredSide ?? 'post') : effectiveEditSide,
            activeFraming: liveFraming,
            isLetterboxActive: is45LetterboxZoom(draft.aspectRatio, liveFraming.zoom),
            kind,
        });
        if (nextEditSide) setKfEditSide(nextEditSide);
        updateDraft({ ...draft, keyframes });
        // Snap paused playhead onto the created frame boundary so SNAP POST previews immediately
        if (!isPlaying && seekTime !== undefined && Math.abs(seekTime - activeDisplayTime) > 1e-4) {
            seekTo(seekTime);
        }
    };

    const handleClearAllKeyframes = () => {
        if (!draft.keyframes?.length) return;
        updateDraft({ ...draft, keyframes: [] });
    };

    const handleImportKeyframes = (keyframes: VideoKeyframe[]) => {
        setKfEditSide('post');
        updateDraft({ ...draft, keyframes });
    };

    const handleRemoveKeyframe = () => {
        if (existingKeyframeIndex >= 0 && draft.keyframes) {
            updateDraft({ ...draft, keyframes: draft.keyframes.filter((_, i) => i !== existingKeyframeIndex) });
        }
    };

    const handleUpdateKeyframeTime = (nextRawTime: number, side?: 'pre' | 'post', quantizeToFrame = false) => {
        const result = updateKeyframeTime(draft, {
            existingIndex: existingKeyframeIndex,
            nextRawTime,
            side: side ?? effectiveEditSide,
            quantizeToFrame,
            duration,
            defaultFraming,
        });
        if (!result) return;
        updateDraft({ ...draft, keyframes: result.keyframes });
        seekTo(result.seekTime);
    };

    const toggleActiveKeyframeEasing = () => {
        const next = toggleKeyframeEasing(draft, existingKeyframeIndex);
        if (next) updateDraft({ ...draft, keyframes: next });
    };

    const paintClockDom = (t: number, zoom: number | undefined, posX: number | undefined, posY: number | undefined, letterbox: boolean | undefined, panY: number | undefined, force = false) => {
        const last = lastClockRef.current;
        const input = timeInputRef.current;
        if (input && document.activeElement !== input && !timeBuffered.isEditing) {
            const tenths = Number.isFinite(t) && t >= 0 ? Math.round(t * 10) : 0;
            if (force || tenths !== last.tenths) {
                last.tenths = tenths;
                input.value = formatTimecode(t);
            }
        }
        const btn = telemetryBtnRef.current;
        if (btn && zoom !== undefined && posX !== undefined) {
            const rz = Math.round(zoom);
            const rx = Math.round(posX);
            const canPanY = !letterbox && canPanYForZoom(zoom);
            const lb = letterbox ? 1 : (canPanY ? 2 : 0);
            const ry = letterbox ? Math.round(posY ?? 100) : (canPanY ? Math.round(panY ?? 50) : -1);
            if (force || rz !== last.z || rx !== last.x || ry !== last.y || lb !== last.lb) {
                last.z = rz; last.x = rx; last.y = ry; last.lb = lb;
                setTextFast(btn, formatTelemetryLabel(rz, rx, ry, lb > 0));
            }
        }
    };

    useLiveClockEffect(
        isPlaying && !effectiveIsScrubbing,
        liveClock,
        (frame, force) => paintClockDom(frame.time, frame.zoom, frame.posX, frame.posY, frame.isLetterbox, frame.panY, force),
        () => {
            lastClockRef.current = { tenths: -1, z: -1, x: -1, y: -1, lb: -1 };
            paintClockDom(activeDisplayTime, activeFraming.zoom, activeFraming.posX, activeFraming.posY, isLetterboxActive, activeFraming.panY, true);
        }
    );

    const handleJumpKeyframe = (direction: 'prev' | 'next') => {
        const curT = isPlaying && liveClock ? liveClock.getTime() : activeDisplayTime;
        const target = resolveKeyframeJumpStop(
            sortedKeyframes,
            curT,
            direction,
            isPlaying ? Math.max(0.2, parkTolerance) : undefined,
            true,
            rationalFps
        );
        if (!target) return;
        if (isPlaying) { if (pause) pause(); else togglePlay(); }
        setKfEditSide(target.side);
        seekTo(target.time);
    };

    const handleCloseToolTab = () => setActiveToolTab(null);

    const handleJumpToTime = (t: number, side?: 'pre' | 'post') => {
        if (side) setKfEditSide(side);
        seekTo(t);
    };

    const jumpAdjacent = (sortedTimes: number[], direction: 'prev' | 'next') => {
        const curT = isPlaying && liveClock ? liveClock.getTime() : activeDisplayTime;
        const target = findAdjacentTime(sortedTimes, curT, direction);
        if (target !== undefined && Math.abs(target - curT) > 0.01) seekTo(target);
    };

    const handleJumpSubtitle = (direction: 'prev' | 'next') => {
        jumpAdjacent(activeSubtitleTimes, direction);
    };

    const handleJumpStarCue = (direction: 'prev' | 'next') => {
        const cues = draft.starCues ?? DEFAULT_STAR_CUES;
        if (cues.length) jumpAdjacent(cues.map((c) => c.time).toSorted((a, b) => a - b), direction);
    };

    const handlePreviewStar = () => setStarPreviewNonce((n) => n + 1);
    const handlePreviewSheen = () => setSheenPreviewNonce((n) => n + 1);

    const handleFramingSliderChange = (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => {
        const next = updateKeyframeFraming(draft, {
            existingIndex: existingKeyframeIndex,
            effectiveEditSide,
            field,
            val,
            activeFraming,
            defaultFraming,
            isTopBox45,
            isLetterboxActive,
        });
        if (next) updateDraft({ ...draft, keyframes: next });
    };

    const handleDefaultFramingChange = (field: 'zoom' | 'posX' | 'posY' | 'panY', val: number) => {
        if (field === 'posY' && !is45LetterboxZoom(draft.aspectRatio, defaultFraming.zoom)) return;
        const currentVal = field === 'panY' ? (defaultFraming.panY ?? 50) : defaultFraming[field];
        if (currentVal === val) return;
        const nextFraming = {
            ...defaultFraming,
            [field]: val,
            ...(field === 'panY' && Math.abs(val - 50) < 0.05 ? { panY: undefined } : {}),
        };
        const { zoom: _z, posX: _x, posY: _y, ...cleanDraft } = draft;
        void _z; void _x; void _y;
        updateDraft({
            ...cleanDraft,
            defaultFramingByRatio: {
                ...draft.defaultFramingByRatio,
                [draft.aspectRatio]: nextFraming,
            },
        });
    };

    const handleSetKfEditSide = (side: 'post' | 'pre') => {
        setKfEditSide(side);
        if (activeKf) seekTo(side === 'pre' && activeKf.easing === 'snap' ? (activeKf.pre?.time ?? activeKf.time) : activeKf.time);
    };

    const handleSelectAspectRatio = (ratio: VideoAspectRatio) => {
        if (draft.aspectRatio === ratio) return;
        updateDraft(switchVideoAspectRatio(draft, ratio));
    };

    const beginScrub = (initialTime?: number) => {
        setIsScrubbing(true);
        wasPlayingBeforeScrubRef.current = isPlaying;
        if (pause) pause();
        else if (isPlaying) togglePlay();
        if (initialTime !== undefined) setScrubTime(initialTime);
    };
    const endScrub = (finalTime: number) => {
        setScrubTime(null);
        setIsScrubbing(false);
        seekTo(finalTime);
        if (wasPlayingBeforeScrubRef.current) {
            wasPlayingBeforeScrubRef.current = false;
            if (play) play();
            else if (!isPlaying) togglePlay();
        }
    };
    const handleScrubberPointerDown = () => beginScrub();
    const sceneMarkers = useMemo(() => getSceneBoundaries(draft.scenes)
        .filter((b) => !b.hidden && b.end > b.start)
        .map((b) => {
            const isReHook = timelineStruct.hasReHook && b.idx === 1;
            const isSetup = b.idx === timelineStruct.storyIdx;
            return {
                id: b.id,
                percent: duration > 0 ? (b.start / duration) * 100 : 0,
                label: getSceneRoleLabel(draft.scenes, b.idx),
                shortLabel: String(b.idx + 1).padStart(2, '0'),
                color: getSceneRoleColor(b.idx, isReHook, isSetup),
            };
        }), [draft.scenes, duration, timelineStruct.hasReHook, timelineStruct.storyIdx]);

    const getLiveShortcutTime = () => (!isScrubbing && liveClock ? liveClock.getTime() : activeDisplayTime);

    const handleFrameStep = (direction: -1 | 1) => {
        if (pause) pause();
        else if (isPlaying) togglePlay();
        const curT = getLiveShortcutTime();
        const stepped = stepTimelineToNativeFrame(draft, curT, direction);
        if (Math.abs(stepped - curT) > 0.0001) seekTo(stepped);
    };

    useStudioShortcuts({
        togglePlay: handleTogglePlay,
        seekTo,
        onFrameStep: handleFrameStep,
        onUndo,
        onRedo,
        onSaveProject,
        onToggleToolTab: handleToggleToolTab,
        sceneStarts,
        outroStart,
        enableOutro: Boolean(draft.enableOutro),
        activeDisplayTime,
        getLiveTime: getLiveShortcutTime,
        duration,
    });

    const handleChangeHookOffset = (v: number) => updateSceneOffset(0, v);
    const handleChangeHookTarget = (v: number, srcId?: string) => updateHookTarget(0, v, srcId);
    const handlePreviewHook = () => seekTo(0);
    const handleChangeRehookOffset = (v: number) => updateSceneOffset(1, v);
    const handleChangeRehookTarget = (v: number, srcId?: string) => updateHookTarget(1, v, srcId);
    const handlePreviewRehook = () => seekTo(getTimelineStructure(draftRef.current.scenes).hookDur);
    const handleHookDragStart = (target: "hook" | "rehook") => {
        setIsHookHandleDragging(true);
        beginScrub(target === "hook" ? 0 : getTimelineStructure(draftRef.current.scenes).hookDur);
    };
    const handleHookDragEnd = (target: "hook" | "rehook") => {
        setIsHookHandleDragging(false);
        endScrub(target === "hook" ? 0 : getTimelineStructure(draftRef.current.scenes).hookDur);
    };

    useEffect(() => {
        if (!showAvDiag) return;
        const sample = () => {
            const d = (globalThis as { __TPE_AV_DIAG__?: AvSyncDiagSnapshot }).__TPE_AV_DIAG__;
            if (!d) { setAvDiagText("NO DIAG"); return; }
            const tag = d.companionAudioFallback ? "FB" : d.companionAudioActive ? "LOCK" : d.profile === "keyframe-scrub" ? "KF" : "STD";
            const sign = d.lastAudioDriftMs >= 0 ? "+" : "";
            setAvDiagText(`${tag} ${sign}${d.lastAudioDriftMs}ms r${d.readyStateAtPlay}/${d.audioReadyStateAtPlay} s${d.audioSnaps} b${d.videoBufferingPauses}${d.lastError ? ` !${d.lastError.slice(0, 12)}` : ""}`);
        };
        sample();
        const id = setInterval(sample, 250);
        return () => clearInterval(id);
    }, [showAvDiag]);

    const telemetryColor = getKeyframeTelemetryTint(sortedKeyframes, activeDisplayTime, effectiveEditSide, isCutKeyframe, true);
    const detectedCrop = draft.sourceMediaInfo?.detectedCrop;

    return (
        <section aria-label="Video Monitor" aria-busy={Boolean(isLoadingStream)} className="tpe-flex-col tpe-monitor-shell">
            {/* Monitor Header */}
            <div className="tpe-flex-row tpe-monitor-header">
                <div className="tpe-flex-row tpe-monitor-head-left">
                    <div className="tpe-mode-cluster tpe-monitor-aspect-switcher" role="group" aria-label="Target aspect ratio">
                        <span className="tpe-monitor-platform-logo">
                            <Image src="/assets/social/logos-trimmed/tt-primary-white.png" alt="TikTok" width={52} height={14} className="tpe-monitor-platform-logo-image" />
                        </span>
                        {ASPECT_OPTIONS.map((opt) => (
                            <button
                                key={opt.ratio}
                                type="button"
                                aria-pressed={draft.aspectRatio === opt.ratio}
                                onClick={() => handleSelectAspectRatio(opt.ratio)}
                                className="tpe-mode-btn tpe-monitor-aspect-button"
                                data-active={draft.aspectRatio === opt.ratio}
                                title={opt.title}
                            >
                                <span>{opt.ratio}</span>
                            </button>
                        ))}
                    </div>
                </div>

                <div className="tpe-flex-row tpe-monitor-status-row">
                    <button
                        type="button"
                        aria-pressed={showAvDiag}
                        aria-label={showAvDiag ? "Hide live A/V sync diagnostics" : `Show live A/V sync diagnostics (${dimensions.width}×${dimensions.height})`}
                        onClick={() => setShowAvDiag((v) => !v)}
                        className="tpe-monitor-status-pill tpe-tabular-nums"
                        data-tone="diag"
                        title={draft.sourceMediaInfo
                            ? `Tap for live A/V sync diag · Source: ${draft.sourceMediaInfo.width}×${draft.sourceMediaInfo.height} @ ${draft.sourceMediaInfo.exactFps}fps${activeCrop ? ` · Active: ${activeCrop.width}×${activeCrop.height}` : ''}${draft.sourceMediaInfo.videoCodec ? ` · ${draft.sourceMediaInfo.videoCodec.toUpperCase()}` : ''}${draft.sourceMediaInfo.audioCodec ? `+${draft.sourceMediaInfo.audioCodec.toUpperCase()}` : ''}${draft.sourceMediaInfo.maxGopSec ? ` · ${draft.sourceMediaInfo.maxGopSec}s GOP` : ''}${draft.sourceMediaInfo.hasPreviewProxy ? ' · 1s-GOP Proxy' : ''}${draft.sourceMediaInfo.videoBitrate ? ` · ${(draft.sourceMediaInfo.videoBitrate / 1_000_000).toFixed(1)} Mbps` : ''}${draft.sourceMediaInfo.isHdr ? ' · HDR→BT.709' : ''}`
                            : `Tap for live A/V sync diag · Export canvas: ${dimensions.width}×${dimensions.height}`}
                    >
                        {showAvDiag ? (avDiagText || "DIAG...") : `${dimensions.width}×${dimensions.height}`}
                    </button>
                    {detectedCrop && !isLoadingStream && (
                        <button
                            type="button"
                            aria-pressed={isCropBarsActive}
                            onClick={() => updateDraft({ ...draft, cropBlackBars: !isCropBarsActive })}
                            className="tpe-monitor-status-pill tpe-tabular-nums"
                            data-tone="crop"
                            data-active={isCropBarsActive}
                            title={isCropBarsActive
                                ? `Active ${detectedCrop.width}×${detectedCrop.height} framing ON (click to restore full ${draft.sourceMediaInfo?.width}×${draft.sourceMediaInfo?.height})`
                                : `Ignore baked-in black bars and frame to active ${detectedCrop.width}×${detectedCrop.height} picture (instant)`}
                        >
                            ✂ {isCropBarsActive ? `${detectedCrop.width}×${detectedCrop.height}` : "CROP BARS"}
                        </button>
                    )}
                    <button
                        type="button"
                        aria-pressed={showSafeZones}
                        aria-label={showSafeZones ? "Hide platform safe-zone guides" : "Show platform safe-zone guides"}
                        onClick={() => setShowSafeZones((v) => !v)}
                        className="tpe-monitor-status-pill"
                        data-tone="safe"
                        data-active={showSafeZones}
                        title="Toggle platform UI safe-zone wireframe overlay"
                    >
                        SAFE
                    </button>
                    <div className="tpe-monitor-status-pill tpe-tabular-nums" data-tone="mode">
                        {isTopBox45
                            ? (Math.round(activeFraming.zoom) === 0 ? '📺 CONTAIN (0%)' : Math.round(activeFraming.zoom) === 100 ? '📱 FILL (100%)' : `🔍 ZOOM ${Math.round(activeFraming.zoom)}%`)
                            : (draft.aspectRatio === '16:9' ? '🖥 LANDSCAPE' : '📱 FULL BLEED')}
                    </div>
                </div>
            </div>

            {/* Center Program Viewport */}
            <div ref={containerRef} tabIndex={-1} className="tpe-monitor-viewport">
                {isLoadingStream ? (
                    <div role="status" aria-live="polite" className="tpe-tabular-nums tpe-monitor-ingest-pill" title="Loading video into playback stream">
                        ⚡ {ingestStatus || 'LOADING STREAM...'}
                    </div>
                ) : transcribe.isTranscribing && transcribe.progress && (
                    <div role="status" aria-live="polite" data-keep-tool-tab="true" className="tpe-flex-col tpe-tabular-nums tpe-monitor-transcribe-pill">
                        <div className="tpe-flex-row tpe-monitor-transcribe-row">
                            <span className="tpe-sub-progress-stage">{transcribe.progress.stage}</span>
                            <span className="tpe-sub-progress-pct">{transcribe.progress.percent}%</span>
                            <span className="tpe-sub-progress-elapsed">
                                {Math.floor(transcribe.elapsedSec / 60)}:{String(transcribe.elapsedSec % 60).padStart(2, '0')}
                            </span>
                            <button
                                type="button"
                                onClick={transcribe.cancelTranscribe}
                                className="tpe-mode-btn tpe-sub-cancel-btn"
                                title="Cancel transcription"
                            >
                                CANCEL
                            </button>
                        </div>
                        <div
                            role="progressbar"
                            aria-label="Transcription progress"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={transcribe.progress.percent}
                            aria-valuetext={`${transcribe.progress.percent}% — ${transcribe.progress.stage}`}
                            className="tpe-sub-progress-track"
                        >
                            <div
                                className="tpe-sub-progress-fill"
                                style={{ transform: `scaleX(${clamp(transcribe.progress.percent / 100, 0.02, 1)})` }}
                            />
                        </div>
                    </div>
                )}
                <div
                    data-keep-tool-tab="true"
                    className="tpe-monitor-frame"
                    style={{
                        width: `${Math.floor(dimensions.width * scale)}px`,
                        height: `${Math.floor(dimensions.height * scale)}px`,
                        borderRadius: `${Math.max(8, Math.round(24 * scale))}px`,
                    }}
                >
                    <div className="tpe-monitor-scaler" style={{ width: `${dimensions.width}px`, height: `${dimensions.height}px`, transform: `scale(${scale})` }}>
                        <VideoCard draft={draft} companionAudioUrl={companionAudioUrl} starPreviewNonce={starPreviewNonce} sheenPreviewNonce={sheenPreviewNonce} showSafeZones={showSafeZones} pausedFramingOverride={!isPlaying && !effectiveIsScrubbing && activeKf && effectiveEditSide === 'pre' ? activeFraming : undefined} isPlaying={isPlaying} isScrubbing={effectiveIsScrubbing} exactScrub={isHookHandleDragging} playbackMode={playbackMode} currentTime={activeDisplayTime} liveClock={liveClock} seekNonce={seekNonce} isMuted={isCurrentlyMuted} isLoadingStream={isLoadingStream} ingestStatus={ingestStatus} onTogglePlay={handleTogglePlay} onRegisterAudioUnlock={onRegisterAudioUnlock} onMediaAspectChange={handleMediaAspectChange} onTimeUpdate={onTimeUpdate} />
                    </div>
                </div>

                {/* Mobile Scenes Button */}
                <div className="tpe-mobile-scenes-control tpe-monitor-mobile-anchor">
                    <button
                        type="button"
                        data-mobile-scenes-trigger="true"
                        aria-label={isMobileScenesOpen ? "Close Scenes menu" : "Open Scenes menu"}
                        aria-expanded={isMobileScenesOpen}
                        aria-controls="mobile-scenes-drawer"
                        onClick={onToggleMobileScenes}
                        className="tpe-mode-btn tpe-mobile-scenes-trigger"
                        title={isMobileScenesOpen ? "Close scene drawer" : "Browse scenes"}
                    >
                        <MobileScenesIcon className="tpe-monitor-mobile-icon" />
                        SCENES
                    </button>
                </div>
            </div>

            {/* Docked Studio Transport Bar */}
            <div className="tpe-flex-col tpe-transport-dock">
                {/* Row 1: Full-width Master Scrubber */}
                <div data-keep-tool-tab="true">
                    <MainTimelineScrubber
                        duration={duration} currentTime={activeDisplayTime} liveClock={liveClock} isPlaying={isPlaying} sceneMarkers={sceneMarkers}
                        keyframes={draft.keyframes} outroDuration={draft.outroDuration} enableOutro={draft.enableOutro}
                        showKeyframesLane={activeToolTab === 'keyframes'}
                        waveformDraft={draft} audioPeaks={draft.sourceFrameIndex?.audioPeaks}
                        clipDuration={masterClipDur} bodyMediaSlices={bodyMediaSlices} bodyStartSec={bodyStartSec}
                        hookDuration={timelineStruct.hookDur} hookOffset={timelineStruct.hookOffset}
                        hookSourceSceneId={draft.scenes?.[0]?.hookSourceSceneId}
                        hookStandaloneMedia={Boolean(draft.scenes?.[0]?.mediaUrl)}
                        rehookDuration={timelineStruct.rehookDur} rehookOffset={timelineStruct.rehookOffset}
                        rehookSourceSceneId={timelineStruct.hasReHook ? draft.scenes?.[1]?.hookSourceSceneId : undefined}
                        rehookStandaloneMedia={Boolean(timelineStruct.hasReHook && draft.scenes?.[1]?.mediaUrl)}
                        showHookHandles={Boolean(draft.scenes?.[0] && (!draft.scenes[0].hidden || (timelineStruct.hasReHook && !draft.scenes[1]?.hidden)) && (bodyMediaSlices.length > 0 || (draft.videoUrl && draft.videoDuration)))}
                        onChangeHookOffset={handleChangeHookOffset} onChangeHookTarget={handleChangeHookTarget} onPreviewHook={handlePreviewHook}
                        onChangeRehookOffset={handleChangeRehookOffset} onChangeRehookTarget={handleChangeRehookTarget} onPreviewRehook={handlePreviewRehook}
                        onHookDragStart={handleHookDragStart} onHookDragEnd={handleHookDragEnd}
                        onScrubStart={handleScrubberPointerDown} onScrubMove={setScrubTime} onScrubEnd={endScrub} onJumpToTime={handleJumpToTime}
                    />
                </div>

                {/* Row 2: Play + Editable Timecode */}
                <div role="toolbar" aria-label="Playback transport" className="tpe-flex-row tpe-transport-row">
                    <div className="tpe-flex-row tpe-transport-left">
                        <button
                            type="button"
                            data-keep-tool-tab="true"
                            aria-keyshortcuts="Space"
                            aria-label={isPlaying ? "Pause Video" : "Play Video"}
                            onClick={handleTogglePlay}
                            className="tpe-asset-btn tpe-transport-play"
                            data-playing={isPlaying}
                            title={isPlaying ? "Pause Video (Spacebar)" : "Play Video (Spacebar)"}
                        >
                            {isPlaying ? <PauseIcon width={11} height={11} fill="currentColor" aria-hidden="true" /> : <PlayIcon width={11} height={11} fill="currentColor" aria-hidden="true" />}
                        </button>
                        <div aria-live="off" translate="no" className="tpe-flex-row tpe-tabular-nums tpe-transport-readout">
                            <input
                                ref={timeInputRef}
                                {...timeBuffered.baseInputProps}
                                aria-label="Jump to timecode"
                                value={timeBuffered.draftText ?? formatTimecode(activeDisplayTime)}
                                onFocus={(e) => timeBuffered.handleFocus(e, formatTimecode(isPlaying && liveClock ? liveClock.getTime() : activeDisplayTime))}
                                title="Type MM:SS.d or seconds + Enter to jump"
                                className="tpe-transport-time-input"
                            />
                            <span className="tpe-transport-slash" aria-hidden="true">/</span>
                            <span className="tpe-transport-dur" data-met={duration >= 60} title={duration >= 60 ? "60s+ Monetisation & SEO runtime met" : "Under 60s target runtime"}>
                                {formatTimecode(duration)}
                            </span>
                            <span aria-hidden="true" className="tpe-transport-divider" />
                            <button
                                ref={telemetryBtnRef}
                                type="button"
                                aria-expanded={activeToolTab === 'keyframes'}
                                data-keep-tool-tab="true"
                                onClick={handleKeyframesToggle}
                                title="Live camera framing (click to open Keyframes)"
                                className="tpe-transport-telemetry"
                                data-playing={isPlaying}
                                style={{ color: telemetryColor }}
                            >
                                {formatTelemetryLabel(
                                    activeFraming.zoom,
                                    activeFraming.posX,
                                    isLetterboxActive ? activeFraming.posY : activeFraming.panY ?? 50,
                                    isLetterboxActive || canPanYActive
                                )}
                            </button>
                        </div>
                        {(onUndo || onRedo) && (
                            <div className="tpe-flex-row tpe-mode-cluster tpe-transport-history" role="group" aria-label="Video undo and redo">
                                <button
                                    type="button"
                                    aria-label="Undo edit"
                                    aria-keyshortcuts="Control+Z"
                                    disabled={!canUndo}
                                    onClick={onUndo}
                                    className="tpe-mode-btn tpe-transport-hist-btn"
                                    title="Undo (Ctrl+Z)"
                                >
                                    ↶
                                </button>
                                <button
                                    type="button"
                                    aria-label="Redo edit"
                                    aria-keyshortcuts="Control+Shift+Z"
                                    disabled={!canRedo}
                                    onClick={onRedo}
                                    className="tpe-mode-btn tpe-transport-hist-btn"
                                    title="Redo (Ctrl+Shift+Z)"
                                >
                                    ↷
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="tpe-flex-row tpe-transport-volume" data-keep-tool-tab="true" role="group" aria-label="Master volume">
                        <button
                            type="button"
                            aria-pressed={volumePercent === 0}
                            aria-label={volumePercent === 0 ? "Unmute Audio" : "Mute Audio"}
                            onClick={handleToggleMute}
                            className="tpe-transport-vol-btn"
                            data-muted={volumePercent === 0 || undefined}
                            title={volumePercent === 0 ? "Unmute Audio" : "Mute Audio"}
                        >
                            {volumePercent === 0 ? <VolumeMuteIcon width={12} height={12} aria-hidden="true" /> : <VolumeIcon width={12} height={12} aria-hidden="true" />}
                        </button>
                        <input
                            type="range"
                            aria-label="Master volume"
                            aria-valuetext={`${volumePercent}%`}
                            min={0}
                            max={1}
                            step={0.05}
                            value={effectiveVolume}
                            onChange={(e) => handleVolumeChange(e.target.value)}
                            className="tpe-transport-vol-range"
                            title={`Master volume (${volumePercent}%) — 0% mutes preview & export`}
                        />
                        <span aria-hidden="true" className="tpe-tabular-nums tpe-transport-vol-pct" data-muted={volumePercent === 0 || undefined}>
                            {volumePercent}%
                        </span>
                    </div>
                </div>

                {/* Unified Camera, Keyframes & Framing Row */}
                <StudioFramingControls
                    draft={draft} duration={duration} aspectRatio={draft.aspectRatio} defaultFraming={defaultFraming} isPlaying={isPlaying && !effectiveIsScrubbing} liveClock={liveClock} isTopBox45={isTopBox45} isLetterboxActive={isLetterboxActive} canPanDefault={canPanDefault} canPanActive={canPanActive} canPanYDefault={canPanYDefault} canPanYActive={canPanYActive}
                    activeFraming={activeFraming} zoomMin={zoomMin} zoomMax={zoomMax}
                    existingKeyframeIndex={existingKeyframeIndex} activePreTime={activeKf?.easing === 'snap' ? (activeKf.pre?.time ?? activeKf.time) : undefined} activePostTime={activeKf?.time} activeKeyframeEasing={activeKf?.easing}
                    kfEditSide={effectiveEditSide} activeDisplayTime={activeDisplayTime} storyStart={timelineStruct.preStoryDur} activeToolTab={activeToolTab} onToggleToolTab={handleToggleToolTab} onCloseToolTab={handleCloseToolTab} seekTo={seekTo} onUpdateDraft={updateDraft}
                    onJumpKeyframe={handleJumpKeyframe} onJumpSubtitle={handleJumpSubtitle} onJumpStarCue={handleJumpStarCue} onPreviewStar={handlePreviewStar} onPreviewSheen={handlePreviewSheen} activeSubtitleCount={activeSubtitleTimes.length} onAddOrUpdateKeyframe={handleAddOrUpdateKeyframe}
                    onRemoveKeyframe={handleRemoveKeyframe} onUpdateKeyframeTime={handleUpdateKeyframeTime}
                    onSetKfEditSide={handleSetKfEditSide}
                    onToggleEasing={toggleActiveKeyframeEasing} onClearAllKeyframes={handleClearAllKeyframes} onImportKeyframes={handleImportKeyframes}
                    onFramingSliderChange={handleFramingSliderChange} onDefaultFramingChange={handleDefaultFramingChange}
                    transcribe={transcribe}
                />
            </div>
        </section>
    );
};
