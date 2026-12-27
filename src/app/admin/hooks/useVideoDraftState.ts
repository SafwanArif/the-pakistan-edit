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
import { get } from "idb-keyval";
import { isAbortError } from "../utils/exportStatus";
import { useDebouncedIdbSave } from "./useDebouncedIdbSave";
import { useDraftHistory } from "./useDraftHistory";
import { useVideoMasterIngest } from "./useVideoMasterIngest";
import { useVideoPlaybackClock } from "./useVideoPlaybackClock";
import { useVideoProjectPersistence } from "./useVideoProjectPersistence";
import { STORAGE_KEYS } from "../utils/storageKeys";
import type { PendingMediaRelink } from "../utils/videoProjectFile";
import {
    clearMasterMediaFields,
    deleteServerCachedVideo,
    normalizeHydratedVideoDraft,
    resetClipBoundFields,
    stripSceneMediaUrl,
    toPersistableDraft,
} from "../utils/videoIngestHelpers";

export const mergeTransientClipData = (restored: VideoDraft, current: VideoDraft): VideoDraft => {
    if (!restored.videoUrl || restored.videoUrl !== current.videoUrl) return restored;
    const mergedInfo: SourceMediaInfo | undefined = restored.sourceMediaInfo && current.sourceMediaInfo
        ? {
            ...restored.sourceMediaInfo,
            ...(restored.sourceMediaInfo.hasPreviewProxy === undefined && current.sourceMediaInfo.hasPreviewProxy !== undefined
                ? { hasPreviewProxy: current.sourceMediaInfo.hasPreviewProxy } : {}),
            ...(restored.sourceMediaInfo.detectedCrop === undefined && current.sourceMediaInfo.detectedCrop !== undefined
                ? { detectedCrop: current.sourceMediaInfo.detectedCrop } : {}),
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

const loadInitialVideoDraft = async (): Promise<VideoDraft> => {
    let draft = createDefaultVideoDraft();
    try {
        const savedDraft = await get<VideoDraft>(STORAGE_KEYS.VIDEO_DRAFT);
        if (savedDraft) {
            draft = normalizeHydratedVideoDraft(savedDraft, draft);
            if (draft.videoUrl?.startsWith("blob:")) {
                draft.videoUrl = "";
                draft.videoName = "";
            }
        }
    } catch (err) {
        console.warn("VIDEO_HYDRATION_FAILED:", err);
    }
    return draft;
};

/**
 * Local-first state orchestrator for Video drafts backed by the local FFmpeg studio server
 * (HTTP 206 byte-range streaming & delegated 120Hz playback clock).
 */
export const useVideoDraftState = () => {
    const [isMounted, setIsMounted] = useState(false);
    const [videoDraft, setVideoDraft] = useState<VideoDraft>(createDefaultVideoDraft);
    const [isOptimisingVideo, setIsOptimisingVideo] = useState(false);
    const [ingestStatus, setIngestStatus] = useState<string | null>(null);
    const [ingestError, setIngestError] = useState<string | null>(null);
    const [projectSessionId, setProjectSessionId] = useState(0);
    const [pendingRelinks, setPendingRelinks] = useState<PendingMediaRelink[]>([]);

    const activeUploadJobsRef = useRef(0);
    const trackedSessionUrlsRef = useRef<Set<string>>(new Set());
    const videoDraftRef = useRef<VideoDraft>(videoDraft);
    const hasUserMutatedRef = useRef(false);
    const pendingRelinksRef = useRef<PendingMediaRelink[]>([]);

    const { saveNow: saveDraftNow, cancel: cancelDraftSave, scheduleSave: scheduleDraftSave } = useDebouncedIdbSave<VideoDraft>(
        STORAGE_KEYS.VIDEO_DRAFT,
        toPersistableDraft
    );

    useLayoutEffect(() => {
        videoDraftRef.current = videoDraft;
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
            ? saveDraftNow(nextDraft)
            : Promise.resolve(scheduleDraftSave(nextDraft));
    }, [saveDraftNow, scheduleDraftSave, trackDraftMediaUrls]);

    const history = useDraftHistory<VideoDraft>({
        initialDraft: videoDraft,
        limit: 25,
        debounceMs: 600,
        prepareSnapshot: toPersistableDraft,
        areEqual: (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
    });
    const {
        snapshotsRef,
        clearTimer: clearHistoryTimer,
        resetHistory: resetHistoryBase,
        flushSnapshot: flushHistoryBase,
        scheduleSnapshot: scheduleHistorySnapshot,
        patchSnapshots: patchHistorySnapshots,
        stepHistory,
    } = history;

    const pruneUnreferencedSessionMedia = useCallback((extraRetained: string[] = [], liveDraftOverride?: VideoDraft, preserveServerCache = false) => {
        const live = new Set<string>(extraRetained);
        collectDraftMediaUrls(liveDraftOverride ?? videoDraftRef.current, live);
        for (const snap of snapshotsRef.current) collectDraftMediaUrls(snap, live);
        for (const url of Array.from(trackedSessionUrlsRef.current)) {
            if (live.has(url)) continue;
            if (preserveServerCache && url.startsWith("/api/video/ingest")) continue;
            trackedSessionUrlsRef.current.delete(url);
            if (url.startsWith("blob:") || url.startsWith("/api/video/ingest")) releaseVideoSource(url);
        }
    }, [snapshotsRef]);

    const resetHistory = useCallback((draft: VideoDraft, options?: { preserveServerCache?: boolean }) => {
        trackDraftMediaUrls(draft);
        resetHistoryBase(draft);
        pruneUnreferencedSessionMedia(undefined, draft, Boolean(options?.preserveServerCache));
    }, [pruneUnreferencedSessionMedia, resetHistoryBase, trackDraftMediaUrls]);

    const flushHistorySnapshot = useCallback((draft: VideoDraft) => {
        trackDraftMediaUrls(draft);
        flushHistoryBase(draft);
        pruneUnreferencedSessionMedia();
    }, [flushHistoryBase, pruneUnreferencedSessionMedia, trackDraftMediaUrls]);

    const undo = useCallback(() => {
        const snap = stepHistory(-1, videoDraftRef.current);
        if (!snap) return;
        pruneUnreferencedSessionMedia();
        void commitDraft(mergeTransientClipData(snap, videoDraftRef.current));
    }, [commitDraft, pruneUnreferencedSessionMedia, stepHistory]);

    const redo = useCallback(() => {
        const snap = stepHistory(1, videoDraftRef.current);
        if (!snap) return;
        pruneUnreferencedSessionMedia();
        void commitDraft(mergeTransientClipData(snap, videoDraftRef.current));
    }, [commitDraft, pruneUnreferencedSessionMedia, stepHistory]);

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
        if (persist) scheduleDraftSave(next);
    }, [scheduleDraftSave, trackDraftMediaUrls]);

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

    const updatePendingRelinks = useCallback((next: PendingMediaRelink[] | ((prev: PendingMediaRelink[]) => PendingMediaRelink[])) => {
        const resolved = typeof next === "function" ? next(pendingRelinksRef.current) : next;
        pendingRelinksRef.current = resolved;
        setPendingRelinks(resolved);
    }, []);

    const ingest = useVideoMasterIngest({
        videoDraftRef,
        pendingRelinksRef,
        setIngestStatus,
        onIngestError: setIngestError,
        beginUploadJob,
        endUploadJob,
        fetchSourceFrameIndex,
        updatePendingRelinks,
        commitDraft,
        resetHistory,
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
        updatePendingRelinks,
        abortInFlightIngest: abortInFlightIngestSafe,
        cancelDraftSave,
        resetPlaybackState,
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
        onIngestError: setIngestError,
    });
    const {
        loadProjectAbortRef,
        abortAllRelinks,
        cancelProjectLoads,
        dismissPendingRelinks,
        loadVideoProject,
        relinkProjectMedia,
    } = persistence;

    useEffect(() => () => {
        clearHistoryTimer();
        ingestAbortRef.current?.abort();
        loadProjectAbortRef.current?.abort();
        abortAllRelinks();
        const allBlobUrls = new Set<string>(trackedSessionUrlsRef.current);
        collectDraftMediaUrls(videoDraftRef.current, allBlobUrls);
        for (const snap of snapshotsRef.current) collectDraftMediaUrls(snap, allBlobUrls);
        for (const url of allBlobUrls) if (url.startsWith("blob:")) revokeBlobUrl(url);
        trackedSessionUrlsRef.current.clear();
    }, [abortAllRelinks, clearHistoryTimer, ingestAbortRef, loadProjectAbortRef, snapshotsRef]);

    const updateVideoDraft = useCallback((newDraft: VideoDraft, options?: { immediate?: boolean }) => {
        const masterChanged = newDraft.videoUrl !== videoDraftRef.current.videoUrl;
        if (masterChanged) abortInFlightIngestSafe();
        void commitDraft(newDraft);
        if (masterChanged) resetHistory(newDraft);
        else scheduleHistorySnapshot(newDraft, options);
    }, [abortInFlightIngestSafe, commitDraft, resetHistory, scheduleHistorySnapshot]);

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
    const runResetHistory = useEffectEvent(resetHistory);

    useEffect(() => {
        let cancelled = false;
        const ac = new AbortController();
        void loadInitialVideoDraft().then((draft) => {
            if (cancelled) return;
            if (hasUserMutatedRef.current) { setIsMounted(true); return; }
            const hydratedUrl = draft.videoUrl;
            videoDraftRef.current = draft;
            setVideoDraft(draft);
            runResetHistory(draft);
            setIsMounted(true);

            runVideoDraftSidecarHydration({
                draft,
                hydratedUrl,
                signal: ac.signal,
                getLiveDraft: () => videoDraftRef.current,
                fetchSourceFrameIndex,
                patchDraftAtomically: runPatchDraftAtomically,
                syncHistoryVideoClear: runSyncHistoryVideoClear,
                syncHistorySceneMediaClear: runSyncHistorySceneMediaClear,
            });
        });
        return () => { cancelled = true; ac.abort(); };
    }, []);

    const releaseDraftMedia = () => {
        abortInFlightIngestSafe();
        cancelDraftSave();
        resetPlaybackState();
        setIngestError(null);
        return videoDraftRef.current;
    };

    const clearVideo = async () => {
        cancelProjectLoads();
        setProjectSessionId((n) => n + 1);
        const current = releaseDraftMedia();
        updatePendingRelinks([]);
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
    };

    const visiblePendingRelinks = pendingRelinks.filter((relink) => {
        if (relink.scope === "master") return !videoDraft.videoUrl;
        const sc = (videoDraft.scenes || []).find((s) => s.id === relink.sceneId);
        return Boolean(sc && !sc.mediaUrl);
    });

    const { resetPlaybackState: _omitReset, ...playbackApi } = playback;
    void _omitReset;

    return {
        isMounted,
        videoDraft,
        updateVideoDraft,
        undo,
        redo,
        canUndo: history.canUndo,
        canRedo: history.canRedo,
        clearVideo,
        resetVideoDraft,
        loadVideoProject,
        relinkProjectMedia,
        pendingRelinks: visiblePendingRelinks,
        projectSessionId,
        dismissPendingRelinks,
        isOptimisingVideo,
        ingestStatus,
        ingestError,
        clearIngestError: () => setIngestError(null),
        ingestVideoBlob,
        isMuted: Boolean(videoDraft.isMuted),
        ...playbackApi,
    };
};
