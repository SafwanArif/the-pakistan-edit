"use client";

import { useState, useLayoutEffect, useMemo, useRef } from "react";
import { type PostMode, getTotalVideoDuration, getActiveSceneAtTime } from "@/types/news";
import { useVideoDraftState } from "../hooks/useVideoDraftState";
import { useExportController } from "../hooks/useExportController";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { VideoDraftForm } from "./VideoDraftForm";
import { StudioVideoMonitor } from "./StudioVideoMonitor";
import { TimelineStoryboard } from "./TimelineStoryboard";
import { ExportOverlay } from "./ExportOverlay";
import { SelectionPopover } from "./SelectionPopover";

interface VideoStudioProps {
    mode: PostMode;
    onModeChange: (mode: PostMode) => void;
}

/**
 * Isolated Video Studio root — only hydrates Video IndexedDB, HTTP 206 stream probes, and dual-deck
 * playback when Video mode is active, and loads `videoExportEngine` strictly on export click.
 */
export default function VideoStudio({ mode, onModeChange }: VideoStudioProps) {
    const { exportStatus, isExporting, closeExport, cancelExport, runExport } = useExportController();
    const isMobileViewport = useMediaQuery("(max-width: 900px)");
    const [isMobileScenesOpen, setIsMobileScenesOpen] = useState(false);
    const [isCardScrubbing, setIsCardScrubbing] = useState(false);
    const [cardScrubTime, setCardScrubTime] = useState<number | null>(null);
    const [sceneIngestStatus, setSceneIngestStatus] = useState<string | null>(null);
    const wasPlayingBeforeCardScrubRef = useRef(false);
    const isCardScrubbingRef = useRef(false);
    const audioUnlockRef = useRef<(() => void) | null>(null);

    const {
        isMounted,
        videoDraft,
        companionAudioUrl,
        updateVideoDraft,
        undo,
        redo,
        canUndo,
        canRedo,
        historyEntries,
        historyIndex,
        flushPendingHistory,
        jumpToHistoryIndex,
        revertHistoryItem,
        clearVideo,
        resetVideoDraft,
        isOptimisingVideo,
        ingestStatus,
        ingestVideoBlob,
        isPlaying,
        togglePlay,
        playbackMode,
        setPlaybackMode,
        currentTime,
        liveClock,
        seekNonce,
        seekTo,
        isMuted,
        syncTimeFromVideo,
    } = useVideoDraftState();

    const videoDraftRef = useRef(videoDraft);
    const isPlayingRef = useRef(isPlaying);
    useLayoutEffect(() => {
        videoDraftRef.current = videoDraft;
        isPlayingRef.current = isPlaying;
        isCardScrubbingRef.current = isCardScrubbing;
    });

    const handleRegisterAudioUnlock = (unlock: (() => void) | null) => {
        audioUnlockRef.current = unlock;
    };

    const handleTogglePlay = () => {
        const willPlay = !isPlayingRef.current;
        isPlayingRef.current = willPlay;
        if (willPlay) audioUnlockRef.current?.();
        togglePlay();
    };

    const handleCardScrubStart = () => {
        isCardScrubbingRef.current = true;
        setIsCardScrubbing(true);
        wasPlayingBeforeCardScrubRef.current = isPlayingRef.current;
        if (isPlayingRef.current) {
            isPlayingRef.current = false;
            togglePlay();
        }
    };

    const handleCardScrubEnd = (finalTime: number) => {
        isCardScrubbingRef.current = false;
        setCardScrubTime(null);
        setIsCardScrubbing(false);
        seekTo(finalTime);
        if (wasPlayingBeforeCardScrubRef.current) {
            wasPlayingBeforeCardScrubRef.current = false;
            if (!isPlayingRef.current) handleTogglePlay();
        }
    };

    const runVideoExport = (kind: 'overlay' | 'mp4') => {
        void runExport(
            async (onStatus, signal) => {
                const mod = await import("../utils/videoExportEngine");
                if (kind === 'overlay') await mod.runVideoOverlayExport(videoDraftRef.current, onStatus, signal);
                else await mod.runVideoMP4Export(videoDraftRef.current, onStatus, signal);
            },
            kind === 'overlay' ? "VIDEO_OVERLAY_EXPORT_ERROR:" : "VIDEO_MP4_EXPORT_ERROR:",
            { replaceActive: true }
        );
    };

    const handleExportVideoOverlay = () => runVideoExport('overlay');
    const handleExportVideoMP4 = () => runVideoExport('mp4');

    const handleTogglePlaybackMode = () => {
        setPlaybackMode((m) => (m === 'play-all' ? 'loop-angle' : 'play-all'));
    };
    const handleToggleMobileScenes = () => setIsMobileScenesOpen((open) => !open);
    const handleCloseMobileScenes = () => {
        setIsMobileScenesOpen(false);
        if (isCardScrubbingRef.current) {
            isCardScrubbingRef.current = false;
            setCardScrubTime(null);
            setIsCardScrubbing(false);
            if (wasPlayingBeforeCardScrubRef.current) {
                wasPlayingBeforeCardScrubRef.current = false;
                if (!isPlayingRef.current) handleTogglePlay();
            }
        }
    };

    const activeVideoScene = getActiveSceneAtTime(videoDraft, currentTime);
    const activeSceneTime = (() => {
        const scenes = videoDraft.scenes || [];
        let t = 0;
        for (let i = 0; i < activeVideoScene.sceneIndex && i < scenes.length; i++) {
            t += scenes[i]?.duration || 0;
        }
        return t + (activeVideoScene.isOutro ? 0.1 : 0);
    })();

    const totalVideoDuration = getTotalVideoDuration(videoDraft);
    const activeCompanionAudioUrl = videoDraft.videoUrl?.startsWith("blob:") ? companionAudioUrl : undefined;
    const isOverlayOpen = Boolean(exportStatus);
    const ribbonHistory = useMemo(() => ({
        items: historyEntries.map((entry, idx) => ({
            id: entry.id,
            label: entry.label,
            timestamp: entry.timestamp,
            index: idx,
            isCurrent: idx === historyIndex,
            isFuture: idx > historyIndex,
            canRevertIndividual: idx > 0 && idx <= historyIndex,
        })),
        canUndo,
        canRedo,
        onUndo: undo,
        onRedo: redo,
        onJumpTo: jumpToHistoryIndex,
        onRevertItem: revertHistoryItem,
        onOpenHistory: () => { void flushPendingHistory(); },
    }), [historyEntries, historyIndex, canUndo, canRedo, undo, redo, jumpToHistoryIndex, revertHistoryItem, flushPendingHistory]);

    if (!isMounted) return null;

    return (
        <>
            <header className="command-ribbon" inert={isOverlayOpen}>
                <div className="tpe-flex-row">
                    <VideoDraftForm
                        draft={videoDraft}
                        onChange={updateVideoDraft}
                        onExportOverlay={handleExportVideoOverlay}
                        onExportMP4={handleExportVideoMP4}
                        onClearVideo={clearVideo}
                        onReset={resetVideoDraft}
                        onUploadVideo={ingestVideoBlob}
                        isExporting={isExporting}
                        mode={mode}
                        onModeChange={onModeChange}
                        activeSceneIndex={activeVideoScene.sceneIndex}
                        isOutro={activeVideoScene.isOutro}
                        history={ribbonHistory}
                    />
                </div>
            </header>

            {exportStatus && (
                <ExportOverlay
                    status={exportStatus.status}
                    percent={exportStatus.percent}
                    detail={exportStatus.detail}
                    onClose={closeExport}
                    onCancel={cancelExport}
                />
            )}

            <main className="sandbox-grid" inert={isOverlayOpen}>
                <div className="tpe-nle-split-pane">
                    {/* Left Pane: Dedicated Timeline Storyboard & Production Inspector */}
                    <TimelineStoryboard
                        draft={videoDraft}
                        onChange={updateVideoDraft}
                        currentTime={isMobileViewport && !isMobileScenesOpen ? 0 : currentTime}
                        liveClock={liveClock}
                        isPlaying={isPlaying}
                        seekTo={seekTo}
                        onScrubStart={handleCardScrubStart}
                        onScrubMove={setCardScrubTime}
                        onScrubEnd={handleCardScrubEnd}
                        playbackMode={playbackMode}
                        onTogglePlaybackMode={handleTogglePlaybackMode}
                        onSceneIngestStatusChange={setSceneIngestStatus}
                        isMobileDrawerOpen={isMobileScenesOpen}
                        onCloseMobileDrawer={handleCloseMobileScenes}
                    />

                    {/* Right Pane: Focused Program Monitor with Platform Switcher & Docked Transport */}
                    <StudioVideoMonitor
                        draft={videoDraft}
                        companionAudioUrl={activeCompanionAudioUrl}
                        updateDraft={updateVideoDraft}
                        onUndo={undo}
                        onRedo={redo}
                        canUndo={canUndo}
                        canRedo={canRedo}
                        isPlaying={isPlaying}
                        togglePlay={handleTogglePlay}
                        onRegisterAudioUnlock={handleRegisterAudioUnlock}
                        playbackMode={playbackMode}
                        currentTime={currentTime}
                        liveClock={liveClock}
                        seekNonce={seekNonce}
                        duration={totalVideoDuration}
                        seekTo={seekTo}
                        isMuted={isMuted}
                        isLoadingStream={isOptimisingVideo || Boolean(sceneIngestStatus)}
                        ingestStatus={ingestStatus || sceneIngestStatus}
                        onTimeUpdate={syncTimeFromVideo}
                        isMobileScenesOpen={isMobileScenesOpen}
                        onToggleMobileScenes={handleToggleMobileScenes}
                        externalIsScrubbing={isCardScrubbing}
                        externalScrubTime={cardScrubTime}
                    />
                </div>
            </main>

            <SelectionPopover
                postMode="video"
                videoDraft={videoDraft}
                onVideoChange={updateVideoDraft}
                activeSceneTime={activeSceneTime}
            />
        </>
    );
}
