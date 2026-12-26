"use client";

import { useState, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { type PostMode, getSceneBoundaries, getTotalVideoDuration, getActiveSceneAtTime } from "@/types/news";
import { useVideoDraftState } from "../hooks/useVideoDraftState";
import { useExportController } from "../hooks/useExportController";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { downloadVideoProjectFile, type PendingMediaRelink } from "../utils/videoProjectFile";
import type { CommandProjectController } from "./CommandRibbonMenu";
import { VideoDraftForm } from "./VideoDraftForm";
import { StudioVideoMonitor } from "./StudioVideoMonitor";
import { TimelineStoryboard } from "./TimelineStoryboard";
import { VideoDraftResolver } from "../utils/videoDataAccessors";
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
    const [projectError, setProjectError] = useState<string | null>(null);
    const [relinkTarget, setRelinkTarget] = useState<PendingMediaRelink | null>(null);
    const wasPlayingBeforeCardScrubRef = useRef(false);
    const isCardScrubbingRef = useRef(false);
    const audioUnlockRef = useRef<(() => void) | null>(null);
    const relinkFileInputRef = useRef<HTMLInputElement>(null);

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
        loadVideoProject,
        relinkProjectMedia,
        pendingRelinks,
        projectSessionId,
        dismissPendingRelinks,
        isOptimisingVideo,
        ingestStatus,
        ingestVideoBlob,
        isPlaying,
        play,
        pause,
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
    useLayoutEffect(() => {
        videoDraftRef.current = videoDraft;
        isCardScrubbingRef.current = isCardScrubbing;
    });

    const handleRegisterAudioUnlock = (unlock: (() => void) | null) => {
        audioUnlockRef.current = unlock;
    };

    const handlePlay = useCallback(() => {
        audioUnlockRef.current?.();
        play();
    }, [play]);

    const handleTogglePlay = useCallback(() => {
        if (!isPlaying) audioUnlockRef.current?.();
        togglePlay();
    }, [isPlaying, togglePlay]);

    const handleCardScrubStart = useCallback(() => {
        isCardScrubbingRef.current = true;
        setIsCardScrubbing(true);
        wasPlayingBeforeCardScrubRef.current = isPlaying;
        pause();
    }, [isPlaying, pause]);

    const handleCardScrubEnd = useCallback((finalTime: number) => {
        isCardScrubbingRef.current = false;
        setCardScrubTime(null);
        setIsCardScrubbing(false);
        seekTo(finalTime);
        if (wasPlayingBeforeCardScrubRef.current) {
            wasPlayingBeforeCardScrubRef.current = false;
            handlePlay();
        }
    }, [seekTo, handlePlay]);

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
                handlePlay();
            }
        }
    };

    const activeVideoScene = getActiveSceneAtTime(videoDraft, currentTime);
    const activeSceneTime = (() => {
        const bounds = getSceneBoundaries(videoDraft.scenes);
        if (activeVideoScene.isOutro) return (bounds[bounds.length - 1]?.end ?? 0) + 0.1;
        return bounds[activeVideoScene.sceneIndex]?.start ?? 0;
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

    const handleSaveProject = useCallback(() => {
        setProjectError(null);
        downloadVideoProjectFile(videoDraftRef.current);
    }, []);

    const handleLoadProjectFile = useCallback(async (file: File) => {
        setProjectError(null);
        const res = await loadVideoProject(file);
        if (!res.ok) setProjectError(res.error || "Failed to load project file.");
        return res;
    }, [loadVideoProject]);

    const ribbonProject = useMemo<CommandProjectController>(() => ({
        onSave: handleSaveProject,
        onLoadFile: handleLoadProjectFile,
    }), [handleSaveProject, handleLoadProjectFile]);

    const handleTriggerRelink = (item: PendingMediaRelink) => {
        setProjectError(null);
        setRelinkTarget(item);
        const input = relinkFileInputRef.current;
        if (!input) return;
        input.accept = item.mediaType === "image" ? "image/*" : "video/*,.mkv,.mov,.mp4,.webm";
        input.click();
    };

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
                        project={ribbonProject}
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
                <input
                    ref={relinkFileInputRef}
                    type="file"
                    aria-label="Relink missing project media file"
                    hidden
                    onChange={(e) => {
                        const file = e.target.files?.[0];
                        const target = relinkTarget;
                        e.target.value = "";
                        setRelinkTarget(null);
                        if (!file || !target) return;
                        void relinkProjectMedia(target, file).catch((err) => {
                            setProjectError(err instanceof Error ? err.message : "Failed to relink media file.");
                        });
                    }}
                />
                {(projectError || pendingRelinks.length > 0) && (
                    <div role={projectError ? "alert" : "status"} className="tpe-flex-row tpe-project-bar">
                        {projectError && (
                            <span className="tpe-project-bar-error">{projectError}</span>
                        )}
                        {pendingRelinks.length > 0 && (
                            <div className="tpe-flex-row tpe-project-relink-list">
                                <span className="tpe-kicker" data-tone="accent">RELINK CLIPS TO RESTORE PLAYBACK:</span>
                                {pendingRelinks.map((item) => {
                                    const scopeLabel = item.scope === "master" ? "MASTER" : (item.sceneLabel || "CLIP");
                                    const key = `${item.scope}:${item.sceneId ?? "master"}`;
                                    return (
                                        <button
                                            key={key}
                                            type="button"
                                            disabled={isOptimisingVideo}
                                            onClick={() => handleTriggerRelink(item)}
                                            className="tpe-mode-btn tpe-project-relink-btn"
                                            title={`Relink ${scopeLabel}: ${item.name}`}
                                        >
                                            <span>🔗 {scopeLabel} · {item.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                        <button
                            type="button"
                            onClick={() => { setProjectError(null); dismissPendingRelinks(); }}
                            className="tpe-mode-btn tpe-project-bar-dismiss"
                            aria-label="Dismiss project notice"
                            title="Dismiss"
                        >
                            ×
                        </button>
                    </div>
                )}
                <div className="tpe-nle-split-pane">
                    {/* Left Pane: Dedicated Timeline Storyboard & Production Inspector */}
                    <TimelineStoryboard
                        draft={videoDraft}
                        projectSessionId={projectSessionId}
                        onChange={updateVideoDraft}
                        currentTime={isMobileViewport && !isMobileScenesOpen ? 0 : (isCardScrubbing && cardScrubTime !== null ? cardScrubTime : currentTime)}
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
                        onSaveProject={handleSaveProject}
                        canUndo={canUndo}
                        canRedo={canRedo}
                        isPlaying={isPlaying}
                        play={handlePlay}
                        pause={pause}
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
                onUpdateField={(fieldId, newVal) => {
                    updateVideoDraft(VideoDraftResolver.set(fieldId, newVal, videoDraft, activeSceneTime));
                }}
            />
        </>
    );
}
