"use client";

import { useCallback, useState, useRef, useEffect, useEffectEvent, useLayoutEffect } from "react";
import {
    type VideoDraft,
    createDefaultVideoDraft,
    type SourceFrameIndex,
    type SourceMediaInfo,
} from "@/types/news";
import { runVideoDraftSidecarHydration } from "../utils/videoDraftHydration";
import { revokeBlobUrl } from "@/utils/idUtils";
import { del, get } from "idb-keyval";
import { isAbortError } from "../utils/exportStatus";
import { useDebouncedIdbSave } from "./useDebouncedIdbSave";
import { useVideoHistoryController } from "./useVideoHistoryController";
import { useVideoMasterIngest } from "./useVideoMasterIngest";
import { useVideoPlaybackClock } from "./useVideoPlaybackClock";
import { useVideoProjectPersistence } from "./useVideoProjectPersistence";
import { deleteServerCachedVideo } from "../utils/serverCapabilities";
import { type LocatedIsoBmffMoov } from "../utils/clientMediaInspector";
import { extractAudioM4aBlob } from "../utils/m4aAudioRemuxer";
import { STORAGE_KEYS } from "../utils/storageKeys";
import type { PendingMediaRelink } from "../utils/videoProjectFile";
import {
    clearMasterMediaFields,
    normalizeHydratedVideoDraft,
    resetClipBoundFields,
    stripSceneMediaUrl,
    toPersistableDraft,
} from "../utils/videoIngestHelpers";
import { type VideoHistoryState } from "../utils/videoHistory";

export const mergeTransientClipData = (restored: VideoDraft, current: VideoDraft): VideoDraft => {
    if (!restored.videoUrl || restored.videoUrl !== current.videoUrl) return restored;
    const mergedInfo: SourceMediaInfo | undefined = restored.sourceMediaInfo && current.sourceMediaInfo
        ? {
            ...restored.sourceMediaInfo,
            ...(restored.sourceMediaInfo.hasPreviewProxy === undefined && current.sourceMediaInfo.hasPreviewProxy !== undefined
                ? { hasPreviewProxy: current.sourceMediaInfo.hasPreviewProxy } : {}),
            ...(restored.sourceMediaInfo.detectedCrop === undefined && current.sourceMediaInfo.detectedCrop !== undefined
                ? { detectedCrop: current.sourceMediaInfo.detectedCrop } : {}),
            ...(restored.sourceMediaInfo.cropDetectVersion === undefined && current.sourceMediaInfo.cropDetectVersion !== undefined
                ? { cropDetectVersion: current.sourceMediaInfo.cropDetectVersion } : {}),
        }
        : (restored.sourceMediaInfo ?? current.sourceMediaInfo);
    return {
        ...restored,
        sourceFps: restored.sourceFps ?? current.sourceFps,
        videoDuration: restored.videoDuration ?? current.videoDuration,
        sourceMediaInfo: mergedInfo,
        sourceFrameIndex: restored.sourceFrameIndex ?? current.sourceFrameIndex,
        sourceKeyframeTimes: restored.sourceKeyframeTimes ?? current.sourceKeyframeTimes,
    };
};

const collectDraftMediaUrls = (draft: VideoDraft | undefined, target: Set<string>): void => {
    if (!draft) return;
    if (draft.videoUrl) target.add(draft.videoUrl);
    for (const s of draft.scenes || []) {
        if (s.mediaUrl) target.add(s.mediaUrl);
    }
};

const releaseVideoSource = (url?: string) => {
    if (!url) return;
    if (url.startsWith("blob:")) revokeBlobUrl(url);
    else deleteServerCachedVideo(url);
};

const fetchSourceFrameIndex = async (url: string, signal: AbortSignal): Promise<SourceFrameIndex | undefined> => {
    try {
        const res = await fetch(url, { signal });
        return res.ok ? (await res.json() as SourceFrameIndex) : undefined;
    } catch (err) {
        if (isAbortError(err)) throw err;
        console.warn("SOURCE_FRAME_INDEX_LOAD_FAILED", err);
        return undefined;
    }
};

const loadInitialVideoDraft = async (): Promise<{
    draft: VideoDraft;
    savedBlob: Blob | undefined;
    pendingMigrationBlob: Blob | undefined;
}> => {
    let draft = createDefaultVideoDraft();
    let savedBlob: Blob | undefined;
    let pendingMigrationBlob: Blob | undefined;

    try {
        const [savedDraft, blobRecord] = await Promise.all([
            get<VideoDraft>(STORAGE_KEYS.VIDEO_DRAFT),
            get<Blob>(STORAGE_KEYS.VIDEO_BLOB),
        ]);
        savedBlob = blobRecord;
        if (savedDraft) {
            draft = normalizeHydratedVideoDraft(savedDraft, draft);
            if (savedBlob && draft.videoUrl?.startsWith("/api/video/ingest")) {
                void del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
            } else if (savedBlob) {
                pendingMigrationBlob = savedBlob;
            } else if (draft.videoUrl?.startsWith("blob:")) {
                draft.videoUrl = "";
                draft.videoName = "";
            }
        } else if (savedBlob) {
            pendingMigrationBlob = savedBlob;
        }
    } catch (err) {
        console.warn("VIDEO_HYDRATION_FAILED:", err);
    }
    return { draft, savedBlob, pendingMigrationBlob };
};

const createCompanionAudioUrlForBlob = async (blob: Blob, preLocatedMoov?: LocatedIsoBmffMoov | null): Promise<string> => {
    const m4aBlob = await extractAudioM4aBlob(blob, preLocatedMoov).catch(() => null);
    return URL.createObjectURL(m4aBlob ?? blob);
};

/**
 * Local-first state orchestrator for Video drafts with disk-backed HTTP 206 byte-range
 * video streaming, `.m4a` companion audio rails, and delegated 120Hz playback clock.
 */
export const useVideoDraftState = () => {
    const [isMounted, setIsMounted] = useState(false);
    const [videoDraft, setVideoDraft] = useState<VideoDraft>(createDefaultVideoDraft);
    const [isOptimisingVideo, setIsOptimisingVideo] = useState(false);
    const [ingestStatus, setIngestStatus] = useState<string | null>(null);
    const [companionAudioUrl, setCompanionAudioUrl] = useState<string | undefined>(undefined);
    const [projectSessionId, setProjectSessionId] = useState(0);

    const companionAudioUrlRef = useRef<string | undefined>(undefined);
    const activeUploadJobsRef = useRef(0);
    const trackedSessionUrlsRef = useRef<Set<string>>(new Set());
    const videoDraftRef = useRef<VideoDraft>(videoDraft);
    const migrationStartedRef = useRef(false);
    const hasUserMutatedRef = useRef(false);

    const { saveNow: saveDraftNow, cancel: cancelDraftSave, scheduleSave: scheduleDraftSave } = useDebouncedIdbSave<VideoDraft>(
        STORAGE_KEYS.VIDEO_DRAFT,
        toPersistableDraft
    );
    const saveOpsRef = useRef({ scheduleDraftSave, saveDraftNow, cancelDraftSave });

    useLayoutEffect(() => {
        videoDraftRef.current = videoDraft;
        saveOpsRef.current = { scheduleDraftSave, saveDraftNow, cancelDraftSave };
    });

    const trackDraftMediaUrls = useCallback((draft: VideoDraft | undefined) => {
        collectDraftMediaUrls(draft, trackedSessionUrlsRef.current);
    }, []);

    const commitDraft = useCallback((nextDraft: VideoDraft, immediate = false) => {
        hasUserMutatedRef.current = true;
        trackDraftMediaUrls(nextDraft);
        videoDraftRef.current = nextDraft;
        setVideoDraft(nextDraft);
        return immediate
            ? saveOpsRef.current.saveDraftNow(nextDraft)
            : Promise.resolve(saveOpsRef.current.scheduleDraftSave(nextDraft));
    }, [trackDraftMediaUrls]);

    const historyRefBridge = useRef<VideoHistoryState["entries"]>([]);
    const pruneUnreferencedSessionMedia = useCallback((extraRetained: string[] = [], liveDraftOverride?: VideoDraft, preserveServerCache = false) => {
        const live = new Set<string>(extraRetained);
        collectDraftMediaUrls(liveDraftOverride ?? videoDraftRef.current, live);
        for (const entry of historyRefBridge.current) collectDraftMediaUrls(entry.snapshot, live);
        for (const url of Array.from(trackedSessionUrlsRef.current)) {
            if (live.has(url)) continue;
            if (preserveServerCache && url.startsWith("/api/video/ingest")) continue;
            trackedSessionUrlsRef.current.delete(url);
            if (url.startsWith("blob:") || url.startsWith("/api/video/ingest")) releaseVideoSource(url);
        }
    }, []);

    const history = useVideoHistoryController({
        videoDraftRef,
        trackDraftMediaUrls,
        pruneUnreferencedSessionMedia,
        commitDraft,
        mergeTransient: mergeTransientClipData,
    });
    const {
        historyState, historyRef, hasPendingHistoryEdit, clearHistoryTimer, resetHistory,
        flushHistorySnapshot, flushPendingHistory, scheduleHistorySnapshot, patchHistorySnapshots,
        undo, redo, jumpToHistoryIndex, revertHistoryItem,
    } = history;
    useLayoutEffect(() => {
        historyRefBridge.current = historyState.entries;
    }, [historyState.entries]);

    const beginUploadJob = useCallback((status: string) => {
        activeUploadJobsRef.current += 1;
        setIsOptimisingVideo(true);
        setIngestStatus(status);
    }, []);

    const endUploadJob = useCallback(() => {
        activeUploadJobsRef.current = Math.max(0, activeUploadJobsRef.current - 1);
        if (activeUploadJobsRef.current === 0) {
            setIsOptimisingVideo(false);
            setIngestStatus(null);
        }
    }, []);

    const patchDraftAtomically = useCallback((updater: (curr: VideoDraft) => VideoDraft, persist = false) => {
        const next = updater(videoDraftRef.current);
        if (next === videoDraftRef.current) return;
        trackDraftMediaUrls(next);
        videoDraftRef.current = next;
        setVideoDraft(next);
        if (persist) saveOpsRef.current.scheduleDraftSave(next);
    }, [trackDraftMediaUrls]);

    const replaceCompanionAudioUrl = useCallback((next?: string) => {
        if (companionAudioUrlRef.current && companionAudioUrlRef.current !== next) {
            revokeBlobUrl(companionAudioUrlRef.current);
        }
        companionAudioUrlRef.current = next;
        setCompanionAudioUrl(next);
    }, []);

    const handlePersistDuration = (mediaDuration: number) => {
        patchDraftAtomically((prev) => {
            if (prev.videoDuration && Math.abs(prev.videoDuration - mediaDuration) <= 1.5) return prev;
            return { ...prev, videoDuration: mediaDuration };
        }, true);
    };

    const playback = useVideoPlaybackClock({
        videoDraft,
        videoDraftRef,
        onPersistDuration: handlePersistDuration,
    });
    const { resetPlaybackState } = playback;

    const pendingRelinksRef = useRef<PendingMediaRelink[]>([]);
    const updatePendingRelinksBridgeRef = useRef<(updater: (prev: PendingMediaRelink[]) => PendingMediaRelink[]) => void>(() => {});

    const ingest = useVideoMasterIngest({
        videoDraftRef,
        pendingRelinksRef,
        setIngestStatus,
        beginUploadJob,
        endUploadJob,
        createCompanionAudioUrl: createCompanionAudioUrlForBlob,
        replaceCompanionAudioUrl,
        fetchSourceFrameIndex,
        updatePendingRelinks: (updater) => updatePendingRelinksBridgeRef.current(updater),
        commitDraft,
        resetHistory,
        patchHistorySnapshots,
        pruneUnreferencedSessionMedia,
        resetPlaybackState,
    });
    const { ingestAbortRef, abortInFlightIngest, ingestVideoBlob } = ingest;

    const abortInFlightIngestSafe = useCallback(() => {
        if (!ingestAbortRef.current) return;
        abortInFlightIngest();
        if (activeUploadJobsRef.current === 0) {
            setIsOptimisingVideo(false);
            setIngestStatus(null);
        }
    }, [abortInFlightIngest, ingestAbortRef]);

    const persistence = useVideoProjectPersistence({
        videoDraft,
        videoDraftRef,
        pendingRelinksRef,
        abortInFlightIngest: abortInFlightIngestSafe,
        cancelDraftSave,
        resetPlaybackState,
        replaceCompanionAudioUrl,
        markUserMutated: () => { hasUserMutatedRef.current = true; },
        bumpProjectSessionId: () => setProjectSessionId((n) => n + 1),
        commitDraft,
        resetHistory,
        flushHistorySnapshot,
        fetchSourceFrameIndex,
        patchDraftAtomically,
        ingestVideoBlob,
        beginUploadJob,
        endUploadJob,
        setIngestStatus,
    });
    const {
        loadProjectAbortRef,
        visiblePendingRelinks,
        updatePendingRelinks,
        abortAllRelinks,
        cancelProjectLoads,
        dismissPendingRelinks,
        loadVideoProject,
        relinkProjectMedia,
    } = persistence;

    useLayoutEffect(() => {
        updatePendingRelinksBridgeRef.current = updatePendingRelinks;
    });

    useEffect(() => () => {
        clearHistoryTimer();
        ingestAbortRef.current?.abort();
        loadProjectAbortRef.current?.abort();
        abortAllRelinks();
        revokeBlobUrl(companionAudioUrlRef.current);
        companionAudioUrlRef.current = undefined;
        const allBlobUrls = new Set<string>(trackedSessionUrlsRef.current);
        collectDraftMediaUrls(videoDraftRef.current, allBlobUrls);
        for (const entry of historyRef.current.entries) collectDraftMediaUrls(entry.snapshot, allBlobUrls);
        for (const url of allBlobUrls) if (url.startsWith("blob:")) revokeBlobUrl(url);
        trackedSessionUrlsRef.current.clear();
    }, [abortAllRelinks, clearHistoryTimer, historyRef, ingestAbortRef, loadProjectAbortRef]);

    const updateVideoDraft = useCallback((newDraft: VideoDraft) => {
        const masterChanged = newDraft.videoUrl !== videoDraftRef.current.videoUrl;
        if (masterChanged) {
            abortInFlightIngestSafe();
            if (!newDraft.videoUrl?.startsWith("blob:")) replaceCompanionAudioUrl(undefined);
        }
        void commitDraft(newDraft);
        if (masterChanged) resetHistory(newDraft);
        else scheduleHistorySnapshot();
    }, [abortInFlightIngestSafe, commitDraft, replaceCompanionAudioUrl, resetHistory, scheduleHistorySnapshot]);

    const runPatchDraftAtomically = useEffectEvent(patchDraftAtomically);
    const runSyncHistoryVideoClear = useEffectEvent((deadUrl: string) => {
        patchHistorySnapshots((snap) => (snap.videoUrl === deadUrl ? clearMasterMediaFields(snap, { clearName: true }) : snap));
    });
    const runSyncHistorySceneMediaClear = useEffectEvent((sceneId: string, deadUrl: string) => {
        patchHistorySnapshots((snap) => {
            if (!snap.scenes?.some((s) => s.id === sceneId && s.mediaUrl === deadUrl)) return snap;
            return { ...snap, scenes: snap.scenes.map((s) => (s.id === sceneId && s.mediaUrl === deadUrl ? stripSceneMediaUrl(s) : s)) };
        });
    });
    const runReplaceCompanionAudio = useEffectEvent(replaceCompanionAudioUrl);
    const runIngestVideoBlob = useEffectEvent(ingestVideoBlob);
    const runResetHistory = useEffectEvent(resetHistory);

    useEffect(() => {
        let cancelled = false;
        const ac = new AbortController();
        void loadInitialVideoDraft().then(({ draft, savedBlob, pendingMigrationBlob }) => {
            if (cancelled) return;
            if (hasUserMutatedRef.current) { setIsMounted(true); return; }
            if (pendingMigrationBlob && (!draft.videoUrl || draft.videoUrl.startsWith("blob:"))) {
                draft.videoUrl = URL.createObjectURL(pendingMigrationBlob);
            }
            const hydratedUrl = draft.videoUrl;
            videoDraftRef.current = draft;
            setVideoDraft(draft);
            runResetHistory(draft);
            setIsMounted(true);

            runVideoDraftSidecarHydration({
                draft,
                hydratedUrl,
                savedBlob,
                pendingMigrationBlob,
                signal: ac.signal,
                hasUserMutated: () => hasUserMutatedRef.current,
                getLiveDraft: () => videoDraftRef.current,
                fetchSourceFrameIndex,
                patchDraftAtomically: runPatchDraftAtomically,
                createCompanionAudio: createCompanionAudioUrlForBlob,
                replaceCompanionAudio: runReplaceCompanionAudio,
                syncHistoryVideoClear: runSyncHistoryVideoClear,
                syncHistorySceneMediaClear: runSyncHistorySceneMediaClear,
                shouldStartMigration: () => !migrationStartedRef.current,
                markMigrationStarted: () => { migrationStartedRef.current = true; },
                ingestVideoBlob: runIngestVideoBlob,
            });
        });
        return () => { cancelled = true; ac.abort(); };
    }, []);

    const releaseDraftMedia = () => {
        abortInFlightIngestSafe();
        cancelDraftSave();
        resetPlaybackState();
        replaceCompanionAudioUrl(undefined);
        return videoDraftRef.current;
    };

    const clearVideo = async () => {
        cancelProjectLoads();
        setProjectSessionId((n) => n + 1);
        const current = releaseDraftMedia();
        updatePendingRelinks([]);
        await del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
        const nextDraft: VideoDraft = {
            ...resetClipBoundFields(current),
            videoUrl: "",
            videoName: "",
            videoDuration: undefined,
            sourceName: "",
            creditName: "",
        };
        const saved = commitDraft(nextDraft, true);
        resetHistory(nextDraft);
        await saved;
    };

    const resetVideoDraft = async () => {
        cancelProjectLoads();
        setProjectSessionId((n) => n + 1);
        releaseDraftMedia();
        updatePendingRelinks([]);
        const freshDraft = createDefaultVideoDraft();
        const saved = commitDraft(freshDraft, true);
        resetHistory(freshDraft);
        await saved;
        await del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
    };

    const { resetPlaybackState: _omitReset, ...playbackApi } = playback;
    void _omitReset;

    return {
        isMounted,
        videoDraft,
        companionAudioUrl,
        updateVideoDraft,
        undo,
        redo,
        canUndo: historyState.index > 0 || (hasPendingHistoryEdit && historyState.index >= 0),
        canRedo: !hasPendingHistoryEdit && historyState.index < historyState.entries.length - 1,
        historyEntries: historyState.entries,
        historyIndex: historyState.index,
        flushPendingHistory,
        jumpToHistoryIndex,
        revertHistoryItem,
        clearVideo,
        resetVideoDraft,
        loadVideoProject,
        relinkProjectMedia,
        pendingRelinks: visiblePendingRelinks,
        projectSessionId,
        dismissPendingRelinks,
        isOptimisingVideo,
        ingestStatus,
        ingestVideoBlob,
        isMuted: Boolean(videoDraft.isMuted),
        ...playbackApi,
    };
};
