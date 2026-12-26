"use client";

import { useCallback, useState, useRef, useEffect, useEffectEvent, useLayoutEffect } from "react";
import {
    type VideoDraft,
    type VideoAspectRatio,
    CROP_DETECT_VERSION,
    LONG_GOP_PROXY_THRESHOLD_SEC,
    createDefaultVideoDraft,
    calculatePsychologyPacedScenes,
    getSceneRoleLabel,
    type SourceFrameIndex,
    type SourceMediaInfo,
} from "@/types/news";
import { extractIngestMediaId, revokeBlobUrl } from "@/utils/idUtils";
import { del, get, set } from "idb-keyval";
import { useDebouncedIdbSave } from "./useDebouncedIdbSave";
import { useVideoPlaybackClock } from "./useVideoPlaybackClock";
import { canUseServerIngest, deleteServerCachedVideo } from "../utils/serverCapabilities";
import { extractKeyframeTimesFromFrameIndex, inspectVideoBlob, type LocatedIsoBmffMoov } from "../utils/clientMediaInspector";
import { extractAudioM4aBlob } from "../utils/m4aAudioRemuxer";
import { STORAGE_KEYS } from "../utils/storageKeys";
import {
    inferAspectRatioFromDimensions,
    normalizeHydratedVideoDraft,
    probeVideoMetadata,
    resetClipBoundFields,
    toPersistableDraft,
    uploadWithTelemetry,
} from "../utils/videoIngestHelpers";
import {
    MAX_VIDEO_PROJECT_BYTES,
    parseVideoProjectFile,
    type PendingMediaRelink,
} from "../utils/videoProjectFile";

import {
    VIDEO_HISTORY_LIMIT,
    createInitialVideoHistory,
    describeVideoDraftDiff,
    pushVideoHistoryEntry,
    revertSingleHistoryEdit,
    toVideoHistorySnapshot,
    type VideoHistoryEntry,
    type VideoHistoryState,
} from "../utils/videoHistory";

export {
    VIDEO_HISTORY_LIMIT,
    createInitialVideoHistory,
    describeVideoDraftDiff,
    pushVideoHistoryEntry,
    revertSingleHistoryEdit,
    toVideoHistorySnapshot,
    type VideoHistoryEntry,
    type VideoHistoryState,
};

const validDuration = (d?: number | null): number | undefined =>
    typeof d === "number" && Number.isFinite(d) && d > 0 ? d : undefined;

const VIDEO_HISTORY_DEBOUNCE_MS = 600;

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
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        console.warn("SOURCE_FRAME_INDEX_LOAD_FAILED", err);
        return undefined;
    }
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
    const [historyState, setHistoryState] = useState<VideoHistoryState>(() => createInitialVideoHistory(createDefaultVideoDraft(), 0));
    const [hasPendingHistoryEdit, setHasPendingHistoryEdit] = useState(false);
    const [pendingRelinks, setPendingRelinks] = useState<PendingMediaRelink[]>([]);

    const companionAudioUrlRef = useRef<string | undefined>(undefined);
    const ingestAbortRef = useRef<AbortController | null>(null);
    const loadProjectAbortRef = useRef<AbortController | null>(null);
    const relinkAbortRef = useRef<AbortController | null>(null);
    const loadGenRef = useRef(0);
    const activeUploadJobsRef = useRef(0);
    const trackedSessionUrlsRef = useRef<Set<string>>(new Set());
    const videoDraftRef = useRef<VideoDraft>(videoDraft);
    const historyRef = useRef<VideoHistoryState>(historyState);
    const hasPendingHistoryRef = useRef(false);
    const pendingRelinksRef = useRef<PendingMediaRelink[]>([]);
    const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const migrationStartedRef = useRef(false);
    const hasUserMutatedRef = useRef(false);

    const { saveNow: saveDraftNow, cancel: cancelDraftSave, scheduleSave: scheduleDraftSave } = useDebouncedIdbSave<VideoDraft>(
        STORAGE_KEYS.VIDEO_DRAFT,
        toPersistableDraft
    );
    const saveOpsRef = useRef({ scheduleDraftSave, saveDraftNow, cancelDraftSave });

    useLayoutEffect(() => {
        videoDraftRef.current = videoDraft;
        historyRef.current = historyState;
        hasPendingHistoryRef.current = hasPendingHistoryEdit;
        pendingRelinksRef.current = pendingRelinks;
        saveOpsRef.current = { scheduleDraftSave, saveDraftNow, cancelDraftSave };
    });

    const updatePendingRelinks = useCallback((updater: PendingMediaRelink[] | ((prev: PendingMediaRelink[]) => PendingMediaRelink[])) => {
        setPendingRelinks((prev) => {
            const next = typeof updater === "function" ? updater(prev) : updater;
            pendingRelinksRef.current = next;
            return next;
        });
    }, []);

    const clearHistoryTimer = useCallback(() => {
        if (historyTimerRef.current !== null) {
            clearTimeout(historyTimerRef.current);
            historyTimerRef.current = null;
        }
    }, []);

    const trackDraftMediaUrls = useCallback((draft: VideoDraft | undefined) => {
        collectDraftMediaUrls(draft, trackedSessionUrlsRef.current);
    }, []);

    const pruneUnreferencedSessionMedia = useCallback((extraRetained?: Iterable<string>, liveDraftOverride?: VideoDraft) => {
        const live = new Set<string>(extraRetained);
        collectDraftMediaUrls(liveDraftOverride ?? videoDraftRef.current, live);
        for (const entry of historyRef.current.entries) collectDraftMediaUrls(entry.snapshot, live);
        for (const url of Array.from(trackedSessionUrlsRef.current)) {
            if (live.has(url)) continue;
            trackedSessionUrlsRef.current.delete(url);
            if (url.startsWith("blob:") || url.startsWith("/api/video/ingest")) releaseVideoSource(url);
        }
    }, []);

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
        setVideoDraft((curr) => {
            const applied = updater(curr);
            videoDraftRef.current = applied;
            return applied;
        });
        if (persist) saveOpsRef.current.scheduleDraftSave(next);
    }, [trackDraftMediaUrls]);

    const resetHistory = useCallback((draft: VideoDraft) => {
        clearHistoryTimer();
        trackDraftMediaUrls(draft);
        const next = createInitialVideoHistory(draft, 0);
        hasPendingHistoryRef.current = false;
        historyRef.current = next;
        setHasPendingHistoryEdit(false);
        setHistoryState(next);
        pruneUnreferencedSessionMedia(undefined, draft);
    }, [clearHistoryTimer, pruneUnreferencedSessionMedia, trackDraftMediaUrls]);

    const flushHistorySnapshot = useCallback((draft: VideoDraft, label?: string) => {
        clearHistoryTimer();
        trackDraftMediaUrls(draft);
        const next = pushVideoHistoryEntry(historyRef.current, draft, { label });
        hasPendingHistoryRef.current = false;
        historyRef.current = next;
        setHasPendingHistoryEdit(false);
        setHistoryState(next);
        pruneUnreferencedSessionMedia();
    }, [clearHistoryTimer, pruneUnreferencedSessionMedia, trackDraftMediaUrls]);

    const flushPendingHistory = useCallback((): VideoHistoryState => {
        clearHistoryTimer();
        if (!hasPendingHistoryRef.current) return historyRef.current;
        const next = pushVideoHistoryEntry(historyRef.current, videoDraftRef.current);
        hasPendingHistoryRef.current = false;
        historyRef.current = next;
        setHasPendingHistoryEdit(false);
        setHistoryState(next);
        pruneUnreferencedSessionMedia();
        return next;
    }, [clearHistoryTimer, pruneUnreferencedSessionMedia]);

    const scheduleHistorySnapshot = useCallback(() => {
        clearHistoryTimer();
        if (!hasPendingHistoryRef.current) {
            hasPendingHistoryRef.current = true;
            setHasPendingHistoryEdit(true);
        }
        historyTimerRef.current = setTimeout(() => {
            historyTimerRef.current = null;
            flushHistorySnapshot(videoDraftRef.current);
        }, VIDEO_HISTORY_DEBOUNCE_MS);
    }, [clearHistoryTimer, flushHistorySnapshot]);

    const replaceCompanionAudioUrl = useCallback((next?: string) => {
        if (companionAudioUrlRef.current && companionAudioUrlRef.current !== next) {
            revokeBlobUrl(companionAudioUrlRef.current);
        }
        companionAudioUrlRef.current = next;
        setCompanionAudioUrl(next);
    }, []);

    const createCompanionAudioUrlForBlob = async (blob: Blob, preLocatedMoov?: LocatedIsoBmffMoov | null): Promise<string> => {
        const m4aBlob = await extractAudioM4aBlob(blob, preLocatedMoov).catch(() => null);
        return URL.createObjectURL(m4aBlob ?? blob);
    };

    const abortInFlightIngest = useCallback(() => {
        if (!ingestAbortRef.current) return;
        ingestAbortRef.current.abort();
        ingestAbortRef.current = null;
        if (activeUploadJobsRef.current === 0) {
            setIsOptimisingVideo(false);
            setIngestStatus(null);
        }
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

    useEffect(() => () => {
        clearHistoryTimer();
        ingestAbortRef.current?.abort();
        loadProjectAbortRef.current?.abort();
        relinkAbortRef.current?.abort();
        revokeBlobUrl(companionAudioUrlRef.current);
        companionAudioUrlRef.current = undefined;
        const allBlobUrls = new Set<string>(trackedSessionUrlsRef.current);
        collectDraftMediaUrls(videoDraftRef.current, allBlobUrls);
        for (const entry of historyRef.current.entries) collectDraftMediaUrls(entry.snapshot, allBlobUrls);
        for (const url of allBlobUrls) if (url.startsWith("blob:")) revokeBlobUrl(url);
        trackedSessionUrlsRef.current.clear();
    }, [clearHistoryTimer]);

    const updateVideoDraft = useCallback((newDraft: VideoDraft) => {
        const masterChanged = newDraft.videoUrl !== videoDraftRef.current.videoUrl;
        if (masterChanged) {
            abortInFlightIngest();
            if (!newDraft.videoUrl?.startsWith("blob:")) replaceCompanionAudioUrl(undefined);
        }
        void commitDraft(newDraft);
        if (masterChanged) resetHistory(newDraft);
        else scheduleHistorySnapshot();
    }, [abortInFlightIngest, commitDraft, replaceCompanionAudioUrl, resetHistory, scheduleHistorySnapshot]);

    const undo = useCallback(() => {
        const base = flushPendingHistory();
        if (base.index <= 0) return;
        const nextIdx = base.index - 1;
        const nextHistory: VideoHistoryState = { entries: base.entries, index: nextIdx };
        hasPendingHistoryRef.current = false;
        historyRef.current = nextHistory;
        setHasPendingHistoryEdit(false);
        setHistoryState(nextHistory);
        void commitDraft(mergeTransientClipData(base.entries[nextIdx]!.snapshot, videoDraftRef.current));
    }, [commitDraft, flushPendingHistory]);

    const redo = useCallback(() => {
        if (hasPendingHistoryRef.current) return;
        const base = historyRef.current;
        if (base.index >= base.entries.length - 1) return;
        clearHistoryTimer();
        const nextIdx = base.index + 1;
        const nextHistory: VideoHistoryState = { entries: base.entries, index: nextIdx };
        hasPendingHistoryRef.current = false;
        historyRef.current = nextHistory;
        setHasPendingHistoryEdit(false);
        setHistoryState(nextHistory);
        void commitDraft(mergeTransientClipData(base.entries[nextIdx]!.snapshot, videoDraftRef.current));
    }, [clearHistoryTimer, commitDraft]);

    const jumpToHistoryIndex = useCallback((targetIndex: number) => {
        const base = flushPendingHistory();
        const nextIdx = Math.max(0, Math.min(base.entries.length - 1, Math.trunc(targetIndex)));
        const entry = base.entries[nextIdx];
        if (!entry || nextIdx === base.index) return;
        const nextHistory: VideoHistoryState = { entries: base.entries, index: nextIdx };
        hasPendingHistoryRef.current = false;
        historyRef.current = nextHistory;
        setHasPendingHistoryEdit(false);
        setHistoryState(nextHistory);
        void commitDraft(mergeTransientClipData(entry.snapshot, videoDraftRef.current));
    }, [commitDraft, flushPendingHistory]);

    const revertHistoryItem = useCallback((targetIndex: number) => {
        const base = flushPendingHistory();
        if (targetIndex <= 0 || targetIndex > base.index) return;
        const prevEntry = base.entries[targetIndex - 1];
        const targetEntry = base.entries[targetIndex];
        if (!prevEntry || !targetEntry) return;
        const reverted = mergeTransientClipData(
            revertSingleHistoryEdit(videoDraftRef.current, prevEntry.snapshot, targetEntry.snapshot),
            videoDraftRef.current
        );
        void commitDraft(reverted);
        flushHistorySnapshot(reverted, `Reverted: ${targetEntry.label}`);
    }, [commitDraft, flushHistorySnapshot, flushPendingHistory]);

    /** Uploads a video blob to `/api/video/ingest` for HTTP 206 byte-range streaming (or loads directly as `blob:` on serverless). */
    const ingestVideoBlob = async (
        blob: Blob,
        name?: string,
        options?: { preserveScenes?: boolean; isBackgroundMigration?: boolean }
    ) => {
        const displayName =
            name || (blob instanceof File ? blob.name : videoDraftRef.current.videoName) || "Imported Video.mp4";
        const previousUrl = videoDraftRef.current.videoUrl;
        const isBgMigration = Boolean(options?.isBackgroundMigration);
        const preserveProjectState = Boolean(
            isBgMigration || options?.preserveScenes || (pendingRelinksRef.current.some((r) => r.scope === "master") && !previousUrl)
        );
        ingestAbortRef.current?.abort();
        const controller = new AbortController();
        ingestAbortRef.current = controller;

        let uploadedServerUrl: string | undefined;
        const isStaleUpload = () =>
            controller.signal.aborted || Boolean(preserveProjectState && videoDraftRef.current.videoUrl !== previousUrl);

        const commitLocalBlobFallback = async () => {
            if (isStaleUpload()) return;
            const fallbackUrl = URL.createObjectURL(blob);
            setIngestStatus("INSPECTING CODECS & AUDIO RAIL...");
            const [meta, inspected] = await Promise.all([
                probeVideoMetadata(fallbackUrl, controller.signal),
                inspectVideoBlob(blob).catch(() => null),
            ]);
            if (isStaleUpload()) { revokeBlobUrl(fallbackUrl); return; }
            const audioUrl = inspected?.mediaInfo.hasAudio === false
                ? undefined
                : await createCompanionAudioUrlForBlob(blob, inspected?.locatedMoov);
            if (isStaleUpload()) {
                revokeBlobUrl(fallbackUrl);
                revokeBlobUrl(audioUrl);
                return;
            }
            const base = preserveProjectState ? videoDraftRef.current : resetClipBoundFields(videoDraftRef.current);
            const clipDuration = validDuration(meta?.duration) ?? validDuration(inspected?.durationSec) ?? validDuration(base.videoDuration) ?? 60;
            const ratio = preserveProjectState
                ? base.aspectRatio
                : (meta?.aspectRatio ?? inferAspectRatioFromDimensions(inspected?.mediaInfo.width, inspected?.mediaInfo.height) ?? base.aspectRatio);
            try {
                await set(STORAGE_KEYS.VIDEO_BLOB, blob);
            } catch (quotaErr) {
                console.warn("IDB_VIDEO_BLOB_QUOTA_SKIPPED:", quotaErr);
            }
            if (isStaleUpload()) {
                revokeBlobUrl(fallbackUrl);
                revokeBlobUrl(audioUrl);
                return;
            }
            replaceCompanionAudioUrl(audioUrl);
            const nextDraft: VideoDraft = {
                ...base,
                videoUrl: fallbackUrl,
                videoName: displayName,
                videoDuration: clipDuration,
                sourceFps: inspected?.mediaInfo.exactFps,
                sourceKeyframeTimes: inspected?.keyframeTimes.length ? inspected.keyframeTimes : undefined,
                sourceMediaInfo: inspected?.mediaInfo,
                aspectRatio: ratio,
                scenes: preserveProjectState && base.scenes?.length
                    ? base.scenes
                    : calculatePsychologyPacedScenes(clipDuration, base.scenes),
            };
            updatePendingRelinks((prev) => prev.filter((r) => r.scope !== "master"));
            void commitDraft(nextDraft);
            resetHistory(nextDraft);
        };

        beginUploadJob("PREPARING STREAM...");
        if (!preserveProjectState) resetPlaybackState();

        try {
            const serverIngestAvailable = await canUseServerIngest();
            if (isStaleUpload()) return;
            if (!serverIngestAvailable) {
                if (!isBgMigration) await commitLocalBlobFallback();
                return;
            }

            setIngestStatus("PREPARING UPLOAD STREAM...");
            const formData = new FormData();
            formData.append("file", blob, displayName);
            const [upload, inspected] = await Promise.all([
                uploadWithTelemetry(formData, (stage) => setIngestStatus(stage), controller.signal),
                inspectVideoBlob(blob).catch(() => null),
            ]);
            uploadedServerUrl = upload.url;
            const mergedMediaInfo: SourceMediaInfo | undefined = upload.mediaInfo
                ? { ...inspected?.mediaInfo, ...upload.mediaInfo }
                : inspected?.mediaInfo;
            const serverRatio = inferAspectRatioFromDimensions(mergedMediaInfo?.width, mergedMediaInfo?.height);
            const serverDuration = validDuration(upload.duration) ?? validDuration(inspected?.durationSec);
            let meta: { aspectRatio: VideoAspectRatio; duration: number } | null = serverRatio && serverDuration
                ? { aspectRatio: serverRatio, duration: serverDuration }
                : null;
            if (!meta) {
                setIngestStatus("PROBING ASPECT RATIO & DURATION...");
                meta = await probeVideoMetadata(uploadedServerUrl, controller.signal);
            }
            if (isStaleUpload()) return;

            const current = preserveProjectState ? videoDraftRef.current : resetClipBoundFields(videoDraftRef.current);
            const nextRatio = preserveProjectState ? current.aspectRatio : (meta?.aspectRatio ?? current.aspectRatio);
            const clipDuration = validDuration(meta?.duration) ?? validDuration(current.videoDuration) ?? 60;
            const nextScenes = preserveProjectState && current.scenes?.length
                ? current.scenes
                : calculatePsychologyPacedScenes(clipDuration, current.scenes);

            const sourceFrameIndex = upload.frameIndexUrl
                ? await fetchSourceFrameIndex(upload.frameIndexUrl, controller.signal)
                : undefined;
            if (isStaleUpload()) return;

            replaceCompanionAudioUrl(undefined);

            // Commit synchronously BEFORE fire-and-forget IDB blob cleanup to prevent post-await abort races (`P106`)
            const committedUrl = uploadedServerUrl;
            uploadedServerUrl = undefined;
            const committedDraft: VideoDraft = {
                ...current,
                videoUrl: committedUrl,
                videoName: displayName,
                videoDuration: clipDuration,
                sourceFps: upload.fps || inspected?.mediaInfo.exactFps,
                sourceFrameLogUrl: upload.frameIndexUrl,
                sourceFrameIndex,
                sourceKeyframeTimes: inspected?.keyframeTimes.length ? inspected.keyframeTimes : extractKeyframeTimesFromFrameIndex(sourceFrameIndex),
                sourceMediaInfo: mergedMediaInfo,
                aspectRatio: nextRatio,
                scenes: nextScenes,
            };
            updatePendingRelinks((prev) => prev.filter((r) => r.scope !== "master"));
            if (isBgMigration) {
                const updatedEntries = historyRef.current.entries.map((entry) =>
                    entry.snapshot.videoUrl === previousUrl
                        ? { ...entry, snapshot: { ...entry.snapshot, videoUrl: committedUrl, sourceFrameLogUrl: upload.frameIndexUrl, sourceFps: committedDraft.sourceFps, sourceMediaInfo: committedDraft.sourceMediaInfo } }
                        : entry
                );
                const nextHistory: VideoHistoryState = { ...historyRef.current, entries: updatedEntries };
                historyRef.current = nextHistory;
                setHistoryState(nextHistory);
                void commitDraft(committedDraft);
                pruneUnreferencedSessionMedia();
            } else {
                void commitDraft(committedDraft);
                resetHistory(committedDraft);
            }
            void del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
        } catch (err) {
            if (controller.signal.aborted) return;
            if (err instanceof DOMException && err.name === "AbortError") return;
            if (err instanceof Error && err.message === "Upload aborted") return;
            console.error("VIDEO_INGEST_CLIENT_ERROR:", err);
            if (!isBgMigration) await commitLocalBlobFallback();
        } finally {
            if (uploadedServerUrl) deleteServerCachedVideo(uploadedServerUrl);
            if (ingestAbortRef.current === controller) ingestAbortRef.current = null;
            endUploadJob();
        }
    };

    const runPatchDraftAtomically = useEffectEvent(patchDraftAtomically);
    const runSyncHistoryVideoClear = useEffectEvent((deadUrl: string) => {
        const nextEntries = historyRef.current.entries.map((e) =>
            e.snapshot.videoUrl === deadUrl
                ? {
                    ...e,
                    snapshot: {
                        ...e.snapshot, videoUrl: "", videoName: "",
                        sourceFrameLogUrl: undefined, sourceFrameIndex: undefined,
                        sourceMediaInfo: undefined, sourceFps: undefined, sourceKeyframeTimes: undefined,
                    },
                }
                : e
        );
        const nextHist: VideoHistoryState = { ...historyRef.current, entries: nextEntries };
        historyRef.current = nextHist;
        setHistoryState(nextHist);
    });
    const runSyncHistorySceneMediaClear = useEffectEvent((sceneId: string, deadUrl: string) => {
        let changed = false;
        const nextEntries = historyRef.current.entries.map((e) => {
            if (!e.snapshot.scenes?.some((s) => s.id === sceneId && s.mediaUrl === deadUrl)) return e;
            changed = true;
            return {
                ...e,
                snapshot: {
                    ...e.snapshot,
                    scenes: e.snapshot.scenes.map((s) => {
                        if (s.id !== sceneId || s.mediaUrl !== deadUrl) return s;
                        const copy = { ...s };
                        delete copy.mediaUrl;
                        return copy;
                    }),
                },
            };
        });
        if (!changed) return;
        const nextHist: VideoHistoryState = { ...historyRef.current, entries: nextEntries };
        historyRef.current = nextHist;
        setHistoryState(nextHist);
    });
    const runCreateCompanionAudio = useEffectEvent(createCompanionAudioUrlForBlob);
    const runReplaceCompanionAudio = useEffectEvent(replaceCompanionAudioUrl);
    const runIngestVideoBlob = useEffectEvent(ingestVideoBlob);
    const runResetHistory = useEffectEvent(resetHistory);

    useEffect(() => {
        let cancelled = false;
        const ac = new AbortController();
        const init = async () => {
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

            // Rehydrate transient codec/keyframe metadata and `.m4a` companion audio rail from IDB blob with a single `moov` read
            const needsAudioRail = Boolean(savedBlob && hydratedUrl?.startsWith("blob:"));
            const needsInspection = Boolean(savedBlob && (!draft.sourceKeyframeTimes?.length || !draft.sourceMediaInfo));
            if (savedBlob && (needsAudioRail || needsInspection)) {
                void (async () => {
                    const inspected = await inspectVideoBlob(savedBlob).catch(() => null);
                    if (cancelled) return;
                    if (needsInspection && inspected) {
                        runPatchDraftAtomically((curr) => {
                            if (curr.videoUrl !== hydratedUrl) return curr;
                            return {
                                ...curr,
                                sourceFps: curr.sourceFps ?? inspected.mediaInfo.exactFps,
                                sourceKeyframeTimes: curr.sourceKeyframeTimes?.length
                                    ? curr.sourceKeyframeTimes
                                    : (inspected.keyframeTimes.length ? inspected.keyframeTimes : undefined),
                                sourceMediaInfo: curr.sourceMediaInfo ? { ...inspected.mediaInfo, ...curr.sourceMediaInfo } : inspected.mediaInfo,
                            };
                        });
                    }
                    if (needsAudioRail && inspected?.mediaInfo.hasAudio !== false) {
                        const audioUrl = await runCreateCompanionAudio(savedBlob, inspected?.locatedMoov).catch(() => undefined);
                        if (!audioUrl) return;
                        if (cancelled || videoDraftRef.current.videoUrl !== hydratedUrl) { revokeBlobUrl(audioUrl); return; }
                        runReplaceCompanionAudio(audioUrl);
                    }
                })();
            }

            // Lazily rehydrate sourceFrameIndex (and backfill audioPeaks on older cached clips) without bloating IndexedDB
            if (draft.sourceFrameLogUrl && !draft.sourceFrameIndex) {
                const frameUrl = draft.sourceFrameLogUrl;
                void fetchSourceFrameIndex(frameUrl, ac.signal).then(async (idx) => {
                    if (cancelled || !idx) return;
                    runPatchDraftAtomically((curr) => (curr.sourceFrameLogUrl === frameUrl ? { ...curr, sourceFrameIndex: idx } : curr));
                    if (!idx.audioPeaks?.length && draft.videoUrl?.startsWith("/api/video/ingest")) {
                        const mediaId = URL.canParse(draft.videoUrl, "http://localhost")
                            ? new URL(draft.videoUrl, "http://localhost").searchParams.get("id")
                            : null;
                        if (!mediaId) return;
                        try {
                            const res = await fetch(`/api/video/ingest?waveform=${encodeURIComponent(mediaId)}`, { signal: ac.signal });
                            if (!res.ok || cancelled) return;
                            const body = await res.json() as { peaks?: number[] };
                            const peaks = Array.isArray(body.peaks) && body.peaks.length ? body.peaks : undefined;
                            if (!peaks) return;
                            runPatchDraftAtomically((curr) => (
                                curr.sourceFrameLogUrl === frameUrl && curr.sourceFrameIndex
                                    ? { ...curr, sourceFrameIndex: { ...curr.sourceFrameIndex, audioPeaks: peaks } }
                                    : curr
                            ));
                        } catch { /* non-fatal waveform backfill */ }
                    }
                }).catch(() => {});
            }

            // Lazily check once per detection version for baked-in black bars on previously cached clips
            if (draft.videoUrl?.startsWith("/api/video/ingest") && draft.sourceMediaInfo && draft.sourceMediaInfo.cropDetectVersion !== CROP_DETECT_VERSION && !draft.sourceMediaInfo.detectedCrop) {
                const mediaId = extractIngestMediaId(draft.videoUrl);
                if (mediaId) {
                    void (async () => {
                        try {
                            const res = await fetch(`/api/video/ingest?cropdetect=${encodeURIComponent(mediaId)}&v=${CROP_DETECT_VERSION}`, { signal: ac.signal });
                            if (!res.ok || cancelled) return;
                            const body = await res.json() as { detectedCrop?: SourceMediaInfo["detectedCrop"] | null };
                            if (cancelled) return;
                            runPatchDraftAtomically((curr) => {
                                if (curr.videoUrl !== hydratedUrl || !curr.sourceMediaInfo || curr.sourceMediaInfo.cropDetectVersion === CROP_DETECT_VERSION) return curr;
                                return {
                                    ...curr,
                                    sourceMediaInfo: {
                                        ...curr.sourceMediaInfo,
                                        cropDetectVersion: CROP_DETECT_VERSION,
                                        detectedCrop: body.detectedCrop ?? undefined,
                                    },
                                };
                            }, true);
                        } catch { /* non-fatal lazy black-bar probe */ }
                    })();
                }
            }

            // Lazily build 1s-GOP fast-scrub preview proxy for previously cached long-GOP master clips
            if (draft.videoUrl?.startsWith("/api/video/ingest") && draft.sourceMediaInfo && (draft.sourceMediaInfo.maxGopSec ?? 0) > LONG_GOP_PROXY_THRESHOLD_SEC && !draft.sourceMediaInfo.hasPreviewProxy) {
                const mediaId = extractIngestMediaId(draft.videoUrl);
                if (mediaId) {
                    void (async () => {
                        try {
                            const res = await fetch(`/api/video/ingest?proxy=${encodeURIComponent(mediaId)}`, { signal: ac.signal });
                            if (!res.ok || cancelled) return;
                            const body = await res.json() as { hasPreviewProxy?: boolean };
                            if (cancelled || !body.hasPreviewProxy) return;
                            runPatchDraftAtomically((curr) => {
                                if (curr.videoUrl !== hydratedUrl || !curr.sourceMediaInfo || curr.sourceMediaInfo.hasPreviewProxy) return curr;
                                return {
                                    ...curr,
                                    sourceMediaInfo: { ...curr.sourceMediaInfo, hasPreviewProxy: true },
                                };
                            }, true);
                        } catch { /* non-fatal lazy preview proxy backfill */ }
                    })();
                }
            }

            // Validate that persisted local server videos still exist on disk (self-heals wiped `.next/cache`)
            if (draft.videoUrl?.startsWith("/api/video/ingest")) {
                const cachedUrl = draft.videoUrl;
                void fetch(cachedUrl, { method: "HEAD", signal: ac.signal }).then((res) => {
                    if (cancelled || res.status !== 404 || videoDraftRef.current.videoUrl !== cachedUrl) return;
                    runPatchDraftAtomically((curr) => (
                        curr.videoUrl !== cachedUrl
                            ? curr
                            : {
                                ...curr, videoUrl: "", videoName: "",
                                sourceFrameLogUrl: undefined, sourceFrameIndex: undefined,
                                sourceMediaInfo: undefined, sourceFps: undefined, sourceKeyframeTimes: undefined,
                            }
                    ), true);
                    runSyncHistoryVideoClear(cachedUrl);
                }).catch(() => {});
            }
            for (const sc of draft.scenes || []) {
                if (!sc.mediaUrl?.startsWith("/api/video/ingest")) continue;
                const scId = sc.id;
                const scUrl = sc.mediaUrl;
                void fetch(scUrl, { method: "HEAD", signal: ac.signal }).then((res) => {
                    if (cancelled || res.status !== 404) return;
                    runPatchDraftAtomically((curr) => {
                        const scenes = curr.scenes || [];
                        if (!scenes.some((s) => s.id === scId && s.mediaUrl === scUrl)) return curr;
                        return {
                            ...curr,
                            scenes: scenes.map((s) => {
                                if (s.id !== scId || s.mediaUrl !== scUrl) return s;
                                const copy = { ...s };
                                delete copy.mediaUrl;
                                return copy;
                            }),
                        };
                    }, true);
                    runSyncHistorySceneMediaClear(scId, scUrl);
                }).catch(() => {});
            }

            if (pendingMigrationBlob && !migrationStartedRef.current) {
                const canIngest = await canUseServerIngest();
                if (cancelled || hasUserMutatedRef.current || !canIngest || videoDraftRef.current.videoUrl !== hydratedUrl) return;
                migrationStartedRef.current = true;
                void runIngestVideoBlob(pendingMigrationBlob, draft.videoName, { preserveScenes: true, isBackgroundMigration: true });
            }
        };
        void init();
        return () => { cancelled = true; ac.abort(); };
    }, []);

    const releaseDraftMedia = () => {
        abortInFlightIngest();
        cancelDraftSave();
        resetPlaybackState();
        replaceCompanionAudioUrl(undefined);
        return videoDraftRef.current;
    };

    const clearVideo = async () => {
        loadProjectAbortRef.current?.abort();
        relinkAbortRef.current?.abort();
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
        loadProjectAbortRef.current?.abort();
        relinkAbortRef.current?.abort();
        releaseDraftMedia();
        updatePendingRelinks([]);
        const freshDraft = createDefaultVideoDraft();
        const saved = commitDraft(freshDraft, true);
        resetHistory(freshDraft);
        await saved;
        await del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
    };

    const dismissPendingRelinks = useCallback(() => {
        updatePendingRelinks([]);
    }, [updatePendingRelinks]);

    /** Loads a `.tpe.json` Video Studio project file, verifying cached server media and flagging any offline clips for non-destructive relinking. */
    const loadVideoProject = useCallback(async (file: File): Promise<{ ok: boolean; error?: string }> => {
        if (file.size > MAX_VIDEO_PROJECT_BYTES) {
            return { ok: false, error: "Project .tpe.json file exceeds 10 MB limit." };
        }
        loadProjectAbortRef.current?.abort();
        relinkAbortRef.current?.abort();
        const ac = new AbortController();
        loadProjectAbortRef.current = ac;
        const myGen = ++loadGenRef.current;

        const raw = await file.text().catch(() => "");
        if (ac.signal.aborted || myGen !== loadGenRef.current) return { ok: false, error: "Load cancelled." };
        const parsed = parseVideoProjectFile(raw);
        if (!parsed.ok) return { ok: false, error: parsed.error };

        const probeHead = async (url?: string): Promise<boolean> => {
            if (!url || !url.startsWith("/api/video/ingest")) return Boolean(url);
            try {
                const res = await fetch(url, { method: "HEAD", signal: AbortSignal.any([ac.signal, AbortSignal.timeout(5000)]) });
                return res.ok;
            } catch {
                return false;
            }
        };

        const incoming = parsed.draft;
        const incomingScenes = incoming.scenes || [];
        const [masterAlive, ...sceneAlive] = await Promise.all([
            probeHead(incoming.videoUrl),
            ...incomingScenes.map((sc) => probeHead(sc.mediaUrl)),
        ]);
        if (ac.signal.aborted || myGen !== loadGenRef.current) return { ok: false, error: "Load cancelled." };

        const relinks: PendingMediaRelink[] = [];
        const masterRef = parsed.mediaManifest.find((m) => m.scope === "master");
        let nextVideoUrl = incoming.videoUrl || "";
        let nextFrameLogUrl = incoming.sourceFrameLogUrl;
        let nextFrameIndex = incoming.sourceFrameIndex;
        let clearOfflineMasterMeta = false;
        if (nextVideoUrl.startsWith("/api/video/ingest") && !masterAlive) {
            nextVideoUrl = "";
            nextFrameLogUrl = undefined;
            nextFrameIndex = undefined;
            clearOfflineMasterMeta = true;
            relinks.push({
                scope: "master",
                name: incoming.videoName || masterRef?.name || "Master Video",
                mediaType: "video",
            });
        } else if (!nextVideoUrl && (incoming.videoName || masterRef?.name)) {
            clearOfflineMasterMeta = true;
            relinks.push({
                scope: "master",
                name: incoming.videoName || masterRef?.name || "Master Video",
                mediaType: "video",
            });
        }

        const nextScenes = incomingScenes.map((sc, idx) => {
            const manifestRef = parsed.mediaManifest.find((m) => m.scope === "scene" && m.sceneId === sc.id)
                ?? parsed.mediaManifest.find((m) => m.scope === "scene" && !m.sceneId && m.sceneIndex === idx);
            const expectedName = sc.mediaName || manifestRef?.name;
            const mediaType: "video" | "image" = sc.mediaType === "image" || manifestRef?.mediaType === "image" ? "image" : "video";
            if (sc.mediaUrl?.startsWith("/api/video/ingest") && !sceneAlive[idx]) {
                const clean = { ...sc };
                delete clean.mediaUrl;
                relinks.push({
                    scope: "scene",
                    sceneId: sc.id,
                    sceneLabel: manifestRef?.sceneLabel || getSceneRoleLabel(incomingScenes, idx),
                    name: expectedName || `Scene ${idx + 1}`,
                    mediaType,
                });
                return clean;
            }
            if (!sc.mediaUrl && expectedName) {
                relinks.push({
                    scope: "scene",
                    sceneId: sc.id,
                    sceneLabel: manifestRef?.sceneLabel || getSceneRoleLabel(incomingScenes, idx),
                    name: expectedName,
                    mediaType,
                });
            }
            return sc;
        });

        const nextDraft: VideoDraft = {
            ...incoming,
            videoUrl: nextVideoUrl,
            sourceFrameLogUrl: nextFrameLogUrl,
            sourceFrameIndex: nextFrameIndex,
            ...(clearOfflineMasterMeta ? {
                sourceMediaInfo: undefined,
                sourceFps: undefined,
                sourceKeyframeTimes: undefined,
            } : {}),
            scenes: nextScenes,
        };

        abortInFlightIngest();
        cancelDraftSave();
        resetPlaybackState();
        replaceCompanionAudioUrl(undefined);

        hasUserMutatedRef.current = true;
        const saved = commitDraft(nextDraft, true);
        resetHistory(nextDraft);
        await saved;
        await del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
        updatePendingRelinks(relinks);

        if (nextDraft.videoUrl?.startsWith("/api/video/ingest") && nextDraft.sourceFrameLogUrl && !nextDraft.sourceFrameIndex) {
            const loadedUrl = nextDraft.videoUrl;
            const frameLogUrl = nextDraft.sourceFrameLogUrl;
            void fetchSourceFrameIndex(frameLogUrl, ac.signal).then((idx) => {
                if (!idx || ac.signal.aborted || videoDraftRef.current.videoUrl !== loadedUrl) return;
                patchDraftAtomically((curr) => (curr.videoUrl === loadedUrl ? { ...curr, sourceFrameIndex: idx } : curr));
            }).catch(() => {});
        }
        return { ok: true };
    }, [abortInFlightIngest, cancelDraftSave, commitDraft, patchDraftAtomically, replaceCompanionAudioUrl, resetHistory, resetPlaybackState, updatePendingRelinks]);

    /** Relinks a Master or custom-scene media file onto an already-loaded project without wiping scenes, keyframes, or subtitles. */
    const relinkProjectMedia = async (relink: PendingMediaRelink, file: File): Promise<void> => {
        if (relink.scope === "master") {
            await ingestVideoBlob(file, file.name, { preserveScenes: true });
            if (videoDraftRef.current.videoUrl) {
                updatePendingRelinks((prev) => prev.filter((r) => r.scope !== "master"));
            }
            return;
        }
        const sceneId = relink.sceneId;
        if (!sceneId) return;

        relinkAbortRef.current?.abort();
        const ac = new AbortController();
        relinkAbortRef.current = ac;

        const patchScenePreserveAll = (patch: { mediaUrl: string; mediaName: string; mediaType: "video" | "image"; mediaDuration?: number; mediaWidth?: number; mediaHeight?: number }): boolean => {
            if (ac.signal.aborted) return false;
            const curr = videoDraftRef.current;
            const scenes = curr.scenes || [];
            const idx = scenes.findIndex((s) => s.id === sceneId);
            if (idx < 0) return false;
            const updatedScenes = scenes.map((s, i) => (i === idx ? { ...s, ...patch } : s));
            const updatedDraft: VideoDraft = { ...curr, scenes: updatedScenes };
            void commitDraft(updatedDraft);
            flushHistorySnapshot(updatedDraft, `Relinked ${relink.sceneLabel || "clip"}`);
            updatePendingRelinks((prev) => prev.filter((r) => !(r.scope === "scene" && r.sceneId === sceneId)));
            return true;
        };

        if (relink.mediaType === "image" || file.type.startsWith("image/")) {
            const dataUrl = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Invalid image data")));
                reader.onerror = () => reject(new Error("Failed to read image file"));
                reader.readAsDataURL(file);
            });
            patchScenePreserveAll({ mediaUrl: dataUrl, mediaName: file.name, mediaType: "image" });
            return;
        }

        const commitSceneBlobFallback = async () => {
            if (ac.signal.aborted) return;
            const blobUrl = URL.createObjectURL(file);
            const [meta, inspected] = await Promise.all([
                probeVideoMetadata(blobUrl, ac.signal),
                inspectVideoBlob(file).catch(() => null),
            ]);
            const dur = validDuration(meta?.duration) ?? validDuration(inspected?.durationSec);
            const applied = patchScenePreserveAll({
                mediaUrl: blobUrl,
                mediaName: file.name,
                mediaType: "video",
                ...(dur !== undefined ? { mediaDuration: dur } : {}),
            });
            if (!applied) revokeBlobUrl(blobUrl);
        };

        beginUploadJob("RELINKING CLIP STREAM...");
        let uploadedServerUrl: string | undefined;
        try {
            const serverOk = await canUseServerIngest();
            if (ac.signal.aborted) return;
            if (serverOk) {
                const fd = new FormData();
                fd.append("file", file, file.name);
                const [upload, inspected] = await Promise.all([
                    uploadWithTelemetry(fd, (stage) => setIngestStatus(stage), ac.signal),
                    inspectVideoBlob(file).catch(() => null),
                ]);
                uploadedServerUrl = upload.url;
                const dur = validDuration(upload.duration) ?? validDuration(inspected?.durationSec);
                const applied = patchScenePreserveAll({
                    mediaUrl: upload.url,
                    mediaName: file.name,
                    mediaType: "video",
                    ...(dur !== undefined ? { mediaDuration: dur } : {}),
                    ...(upload.mediaInfo?.width && upload.mediaInfo?.height ? { mediaWidth: upload.mediaInfo.width, mediaHeight: upload.mediaInfo.height } : {}),
                });
                if (applied) uploadedServerUrl = undefined;
                return;
            }
            await commitSceneBlobFallback();
        } catch (err) {
            if (ac.signal.aborted) return;
            if (err instanceof DOMException && err.name === "AbortError") return;
            if (err instanceof Error && err.message === "Upload aborted") return;
            console.error("SCENE_RELINK_FALLBACK:", err);
            await commitSceneBlobFallback();
        } finally {
            if (uploadedServerUrl) deleteServerCachedVideo(uploadedServerUrl);
            if (relinkAbortRef.current === ac) relinkAbortRef.current = null;
            endUploadJob();
        }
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
        pendingRelinks,
        dismissPendingRelinks,
        isOptimisingVideo,
        ingestStatus,
        ingestVideoBlob,
        isMuted: Boolean(videoDraft.isMuted),
        ...playbackApi,
    };
};
