"use client";

import { useState, useRef, useEffect, useEffectEvent, useLayoutEffect } from "react";
import {
    type VideoDraft,
    type VideoAspectRatio,
    CROP_DETECT_VERSION,
    createDefaultVideoDraft,
    calculatePsychologyPacedScenes,
    type SourceFrameIndex,
    type SourceMediaInfo,
} from "@/types/news";
import { revokeBlobUrl } from "@/utils/idUtils";
import { del, get, set } from "idb-keyval";
import { useDebouncedIdbSave } from "./useDebouncedIdbSave";
import { useVideoPlaybackClock } from "./useVideoPlaybackClock";
import { canUseServerIngest, deleteServerCachedVideo } from "../utils/serverCapabilities";
import { consumeNdjsonStream } from "../utils/ndjsonStream";
import { extractKeyframeTimesFromFrameIndex, inspectVideoBlob, type LocatedIsoBmffMoov } from "../utils/clientMediaInspector";
import { extractAudioM4aBlob } from "../utils/m4aAudioRemuxer";
import { STORAGE_KEYS } from "../utils/storageKeys";
import {
    inferAspectRatioFromDimensions,
    normalizeHydratedVideoDraft,
    probeVideoMetadata,
    resetClipBoundFields,
    revokeDraftBlobUrls,
    toPersistableDraft,
    uploadWithTelemetry,
} from "../utils/videoIngestHelpers";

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

const mergeTransientClipData = (restored: VideoDraft, current: VideoDraft): VideoDraft => {
    if (!restored.videoUrl || restored.videoUrl !== current.videoUrl) return restored;
    return {
        ...restored,
        sourceFrameIndex: restored.sourceFrameIndex ?? current.sourceFrameIndex,
        sourceKeyframeTimes: restored.sourceKeyframeTimes ?? current.sourceKeyframeTimes,
    };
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

    const companionAudioUrlRef = useRef<string | undefined>(undefined);
    const ingestAbortRef = useRef<AbortController | null>(null);
    const videoDraftRef = useRef<VideoDraft>(videoDraft);
    const historyRef = useRef<VideoHistoryState>(historyState);
    const hasPendingHistoryRef = useRef(false);
    const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const migrationStartedRef = useRef(false);
    const hasUserMutatedRef = useRef(false);

    const { scheduleSave: scheduleDraftSave, saveNow: saveDraftNow, cancel: cancelDraftSave } = useDebouncedIdbSave<VideoDraft>(
        STORAGE_KEYS.VIDEO_DRAFT,
        toPersistableDraft
    );

    useLayoutEffect(() => {
        videoDraftRef.current = videoDraft;
        historyRef.current = historyState;
        hasPendingHistoryRef.current = hasPendingHistoryEdit;
    });

    const clearHistoryTimer = () => {
        if (historyTimerRef.current !== null) {
            clearTimeout(historyTimerRef.current);
            historyTimerRef.current = null;
        }
    };

    const resetHistory = (draft: VideoDraft) => {
        clearHistoryTimer();
        const next = createInitialVideoHistory(draft, 0);
        hasPendingHistoryRef.current = false;
        historyRef.current = next;
        setHasPendingHistoryEdit(false);
        setHistoryState(next);
    };

    const flushHistorySnapshot = (draft: VideoDraft, label?: string) => {
        clearHistoryTimer();
        const next = pushVideoHistoryEntry(historyRef.current, draft, { label });
        hasPendingHistoryRef.current = false;
        historyRef.current = next;
        setHasPendingHistoryEdit(false);
        setHistoryState(next);
    };

    const flushPendingHistory = (): VideoHistoryState => {
        clearHistoryTimer();
        if (!hasPendingHistoryRef.current) return historyRef.current;
        const next = pushVideoHistoryEntry(historyRef.current, videoDraftRef.current);
        hasPendingHistoryRef.current = false;
        historyRef.current = next;
        setHasPendingHistoryEdit(false);
        setHistoryState(next);
        return next;
    };

    const scheduleHistorySnapshot = () => {
        clearHistoryTimer();
        hasPendingHistoryRef.current = true;
        setHasPendingHistoryEdit(true);
        historyTimerRef.current = setTimeout(() => {
            historyTimerRef.current = null;
            flushHistorySnapshot(videoDraftRef.current);
        }, VIDEO_HISTORY_DEBOUNCE_MS);
    };

    const replaceCompanionAudioUrl = (next?: string) => {
        if (companionAudioUrlRef.current && companionAudioUrlRef.current !== next) {
            revokeBlobUrl(companionAudioUrlRef.current);
        }
        companionAudioUrlRef.current = next;
        setCompanionAudioUrl(next);
    };

    const createCompanionAudioUrlForBlob = async (blob: Blob, preLocatedMoov?: LocatedIsoBmffMoov | null): Promise<string> => {
        const m4aBlob = await extractAudioM4aBlob(blob, preLocatedMoov).catch(() => null);
        return URL.createObjectURL(m4aBlob ?? blob);
    };

    const abortInFlightIngest = () => {
        if (!ingestAbortRef.current) return;
        ingestAbortRef.current.abort();
        ingestAbortRef.current = null;
        setIsOptimisingVideo(false);
        setIngestStatus(null);
    };

    const commitDraft = (nextDraft: VideoDraft, immediate = false) => {
        hasUserMutatedRef.current = true;
        videoDraftRef.current = nextDraft;
        setVideoDraft(nextDraft);
        return immediate ? saveDraftNow(nextDraft) : Promise.resolve(scheduleDraftSave(nextDraft));
    };

    const handlePersistDuration = (mediaDuration: number) => {
        const prev = videoDraftRef.current;
        if (prev.videoDuration && Math.abs(prev.videoDuration - mediaDuration) <= 1.5) return;
        const updated: VideoDraft = { ...prev, videoDuration: mediaDuration };
        videoDraftRef.current = updated;
        setVideoDraft(updated);
        scheduleDraftSave(updated);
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
        revokeBlobUrl(companionAudioUrlRef.current);
        companionAudioUrlRef.current = undefined;
        revokeDraftBlobUrls(videoDraftRef.current);
    }, []);

    const updateVideoDraft = (newDraft: VideoDraft) => {
        if (newDraft.videoUrl !== videoDraftRef.current.videoUrl) {
            abortInFlightIngest();
            if (!newDraft.videoUrl?.startsWith("blob:")) replaceCompanionAudioUrl(undefined);
        }
        void commitDraft(newDraft);
        scheduleHistorySnapshot();
    };

    const undo = () => {
        const base = flushPendingHistory();
        if (base.index <= 0) return;
        const nextIdx = base.index - 1;
        const nextHistory: VideoHistoryState = { entries: base.entries, index: nextIdx };
        hasPendingHistoryRef.current = false;
        historyRef.current = nextHistory;
        setHasPendingHistoryEdit(false);
        setHistoryState(nextHistory);
        void commitDraft(mergeTransientClipData(base.entries[nextIdx]!.snapshot, videoDraftRef.current));
    };

    const redo = () => {
        clearHistoryTimer();
        const base = historyRef.current;
        if (base.index >= base.entries.length - 1) return;
        const nextIdx = base.index + 1;
        const nextHistory: VideoHistoryState = { entries: base.entries, index: nextIdx };
        hasPendingHistoryRef.current = false;
        historyRef.current = nextHistory;
        setHasPendingHistoryEdit(false);
        setHistoryState(nextHistory);
        void commitDraft(mergeTransientClipData(base.entries[nextIdx]!.snapshot, videoDraftRef.current));
    };

    const jumpToHistoryIndex = (targetIndex: number) => {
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
    };

    const revertHistoryItem = (targetIndex: number) => {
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
    };

    /** Uploads a video blob to `/api/video/ingest` for HTTP 206 byte-range streaming (or loads directly as `blob:` on serverless). */
    const ingestVideoBlob = async (
        blob: Blob,
        name?: string,
        options?: { preserveScenes?: boolean }
    ) => {
        const displayName =
            name || (blob instanceof File ? blob.name : videoDraftRef.current.videoName) || "Imported Video.mp4";
        const previousUrl = videoDraftRef.current.videoUrl;
        ingestAbortRef.current?.abort();
        const controller = new AbortController();
        ingestAbortRef.current = controller;

        const commitLocalBlobFallback = async () => {
            if (options?.preserveScenes || controller.signal.aborted) return;
            const fallbackUrl = URL.createObjectURL(blob);
            setIngestStatus("INSPECTING CODECS & AUDIO RAIL...");
            const [meta, inspected] = await Promise.all([
                probeVideoMetadata(fallbackUrl, controller.signal),
                inspectVideoBlob(blob).catch(() => null),
            ]);
            const audioUrl = await createCompanionAudioUrlForBlob(blob, inspected?.locatedMoov);
            if (controller.signal.aborted) {
                revokeBlobUrl(fallbackUrl);
                revokeBlobUrl(audioUrl);
                return;
            }
            const base = resetClipBoundFields(videoDraftRef.current);
            const clipDuration = validDuration(meta?.duration) ?? validDuration(inspected?.durationSec) ?? validDuration(base.videoDuration) ?? 60;
            const ratio = meta?.aspectRatio ?? inferAspectRatioFromDimensions(inspected?.mediaInfo.width, inspected?.mediaInfo.height) ?? base.aspectRatio;
            try {
                await set(STORAGE_KEYS.VIDEO_BLOB, blob);
            } catch (quotaErr) {
                console.warn("IDB_VIDEO_BLOB_QUOTA_SKIPPED:", quotaErr);
            }
            if (controller.signal.aborted) {
                revokeBlobUrl(fallbackUrl);
                revokeBlobUrl(audioUrl);
                return;
            }
            releaseVideoSource(previousUrl);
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
                scenes: calculatePsychologyPacedScenes(clipDuration, base.scenes),
            };
            resetHistory(nextDraft);
            void commitDraft(nextDraft);
        };

        setIsOptimisingVideo(true);
        setIngestStatus("PREPARING STREAM...");
        if (!options?.preserveScenes) resetPlaybackState();

        let uploadedServerUrl: string | undefined;
        const isStaleUpload = () =>
            controller.signal.aborted || Boolean(options?.preserveScenes && videoDraftRef.current.videoUrl !== previousUrl);

        try {
            const serverIngestAvailable = await canUseServerIngest();
            if (controller.signal.aborted) return;
            if (!serverIngestAvailable) {
                await commitLocalBlobFallback();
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

            const current = options?.preserveScenes ? videoDraftRef.current : resetClipBoundFields(videoDraftRef.current);
            const nextRatio = options?.preserveScenes ? current.aspectRatio : (meta?.aspectRatio ?? current.aspectRatio);
            const clipDuration = validDuration(meta?.duration) ?? validDuration(current.videoDuration) ?? 60;
            const nextScenes = options?.preserveScenes && current.scenes?.length
                ? current.scenes
                : calculatePsychologyPacedScenes(clipDuration, current.scenes);

            const sourceFrameIndex = upload.frameIndexUrl
                ? await fetchSourceFrameIndex(upload.frameIndexUrl, controller.signal)
                : undefined;
            if (isStaleUpload()) return;

            if (previousUrl?.startsWith("blob:")) revokeBlobUrl(previousUrl);
            else if (!options?.preserveScenes && previousUrl && previousUrl !== uploadedServerUrl) deleteServerCachedVideo(previousUrl);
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
            resetHistory(committedDraft);
            void commitDraft(committedDraft);
            void del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
        } catch (err) {
            if (controller.signal.aborted) return;
            if (err instanceof DOMException && err.name === "AbortError") return;
            if (err instanceof Error && err.message === "Upload aborted") return;
            console.error("VIDEO_INGEST_CLIENT_ERROR:", err);
            await commitLocalBlobFallback();
        } finally {
            if (uploadedServerUrl) deleteServerCachedVideo(uploadedServerUrl);
            if (ingestAbortRef.current === controller) {
                ingestAbortRef.current = null;
                setIsOptimisingVideo(false);
                setIngestStatus(null);
            }
        }
    };

    const runCreateCompanionAudio = useEffectEvent(createCompanionAudioUrlForBlob);
    const runReplaceCompanionAudio = useEffectEvent(replaceCompanionAudioUrl);
    const runScheduleDraftSave = useEffectEvent(scheduleDraftSave);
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
                        setVideoDraft((curr) => {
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
                    if (needsAudioRail) {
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
                    setVideoDraft((curr) => (curr.sourceFrameLogUrl === frameUrl ? { ...curr, sourceFrameIndex: idx } : curr));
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
                            setVideoDraft((curr) => (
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
                const mediaId = URL.canParse(draft.videoUrl, "http://localhost")
                    ? new URL(draft.videoUrl, "http://localhost").searchParams.get("id")
                    : null;
                if (mediaId) {
                    void (async () => {
                        try {
                            const res = await fetch(`/api/video/ingest?cropdetect=${encodeURIComponent(mediaId)}&v=${CROP_DETECT_VERSION}`, { signal: ac.signal });
                            if (!res.ok || cancelled) return;
                            const body = await res.json() as { detectedCrop?: SourceMediaInfo["detectedCrop"] | null };
                            if (cancelled) return;
                            const curr = videoDraftRef.current;
                            if (curr.videoUrl !== hydratedUrl || !curr.sourceMediaInfo || curr.sourceMediaInfo.cropDetectVersion === CROP_DETECT_VERSION) return;
                            const nextDraft: VideoDraft = {
                                ...curr,
                                sourceMediaInfo: {
                                    ...curr.sourceMediaInfo,
                                    cropChecked: true,
                                    cropDetectVersion: CROP_DETECT_VERSION,
                                    detectedCrop: body.detectedCrop ?? undefined,
                                },
                            };
                            videoDraftRef.current = nextDraft;
                            setVideoDraft(nextDraft);
                            runScheduleDraftSave(nextDraft);
                        } catch { /* non-fatal lazy black-bar probe */ }
                    })();
                }
            }

            // Validate that a persisted local server video still exists on disk (self-heals wiped `.next/cache`)
            if (draft.videoUrl?.startsWith("/api/video/ingest")) {
                const cachedUrl = draft.videoUrl;
                void fetch(cachedUrl, { method: "HEAD", signal: ac.signal }).then((res) => {
                    if (cancelled || res.status !== 404 || videoDraftRef.current.videoUrl !== cachedUrl) return;
                    const healed: VideoDraft = { ...videoDraftRef.current, videoUrl: "", videoName: "", sourceFrameLogUrl: undefined, sourceFrameIndex: undefined };
                    videoDraftRef.current = healed;
                    setVideoDraft(healed);
                    runScheduleDraftSave(healed);
                }).catch(() => {});
            }

            if (pendingMigrationBlob && !migrationStartedRef.current) {
                const canIngest = await canUseServerIngest();
                if (cancelled || hasUserMutatedRef.current || !canIngest || videoDraftRef.current.videoUrl !== hydratedUrl) return;
                migrationStartedRef.current = true;
                void runIngestVideoBlob(pendingMigrationBlob, draft.videoName, { preserveScenes: true });
            }
        };
        void init();
        return () => { cancelled = true; ac.abort(); };
    }, []);

    const releaseDraftMedia = (includeScenes: boolean) => {
        abortInFlightIngest();
        cancelDraftSave();
        resetPlaybackState();
        const current = videoDraftRef.current;
        if (includeScenes) {
            revokeDraftBlobUrls(current);
            deleteServerCachedVideo(current.videoUrl);
            for (const s of current.scenes || []) deleteServerCachedVideo(s.mediaUrl);
        } else {
            releaseVideoSource(current.videoUrl);
        }
        replaceCompanionAudioUrl(undefined);
        return current;
    };

    const dismissDetectedCrop = () => {
        const current = videoDraftRef.current;
        if (!current.sourceMediaInfo?.detectedCrop) return;
        const nextDraft: VideoDraft = {
            ...current,
            sourceMediaInfo: {
                ...current.sourceMediaInfo,
                detectedCrop: undefined,
                cropChecked: true,
                cropDetectVersion: CROP_DETECT_VERSION,
            },
        };
        void commitDraft(nextDraft, true);
    };

    const cropVideoBlackBars = async () => {
        const current = videoDraftRef.current;
        const crop = current.sourceMediaInfo?.detectedCrop;
        if (!crop || !current.videoUrl?.startsWith("/api/video/ingest")) return;
        const mediaId = URL.canParse(current.videoUrl, "http://localhost")
            ? new URL(current.videoUrl, "http://localhost").searchParams.get("id")
            : null;
        if (!mediaId) return;

        abortInFlightIngest();
        const controller = new AbortController();
        ingestAbortRef.current = controller;
        const previousUrl = current.videoUrl;
        setIsOptimisingVideo(true);
        setIngestStatus(`CROPPING BLACK BARS (${crop.width}×${crop.height})...`);

        interface CropResponsePayload {
            url: string;
            fps: number;
            duration: number;
            frameIndexUrl?: string;
            mediaInfo?: SourceMediaInfo;
        }
        let croppedServerUrl: string | undefined;
        try {
            const response = await fetch("/api/video/ingest", {
                method: "PATCH",
                headers: {
                    "Content-Type": "application/json",
                    "Accept": "application/x-ndjson",
                },
                body: JSON.stringify({ id: mediaId, crop }),
                signal: controller.signal,
            });
            if (!response.ok) {
                const errPayload = await response.json().catch(() => null) as { error?: string } | null;
                throw new Error(errPayload?.error || `Crop failed (${response.status})`);
            }

            const resultBox: { payload: CropResponsePayload | null } = { payload: null };
            if (response.headers.get("content-type")?.includes("application/x-ndjson")) {
                await consumeNdjsonStream<Partial<CropResponsePayload> & { stage?: string; error?: string }>(
                    response,
                    (evt) => {
                        if (evt.error) throw new Error(evt.error);
                        if (evt.stage) setIngestStatus(evt.stage);
                        if (evt.url) {
                            croppedServerUrl = evt.url;
                            resultBox.payload = {
                                url: evt.url,
                                fps: evt.fps ?? 0,
                                duration: evt.duration ?? 0,
                                frameIndexUrl: evt.frameIndexUrl,
                                mediaInfo: evt.mediaInfo,
                            };
                        }
                    },
                    controller.signal
                );
            } else {
                resultBox.payload = await response.json() as CropResponsePayload;
                croppedServerUrl = resultBox.payload.url;
            }

            const payload = resultBox.payload;
            if (controller.signal.aborted || !payload?.url) return;
            const latest = videoDraftRef.current;
            if (latest.videoUrl !== previousUrl) return;

            const sourceFrameIndex = payload.frameIndexUrl
                ? await fetchSourceFrameIndex(payload.frameIndexUrl, controller.signal)
                : undefined;
            if (controller.signal.aborted || videoDraftRef.current.videoUrl !== previousUrl) return;

            const committedUrl = payload.url;
            croppedServerUrl = undefined;
            if (previousUrl !== committedUrl) deleteServerCachedVideo(previousUrl);
            replaceCompanionAudioUrl(undefined);

            const baseMediaInfo = latest.sourceMediaInfo ?? current.sourceMediaInfo!;
            const nextMediaInfo: SourceMediaInfo = payload.mediaInfo ?? {
                ...baseMediaInfo,
                width: crop.width,
                height: crop.height,
                isHdr: false,
                detectedCrop: undefined,
                cropChecked: true,
                cropDetectVersion: CROP_DETECT_VERSION,
            };
            const committedDraft: VideoDraft = {
                ...latest,
                videoUrl: committedUrl,
                videoDuration: validDuration(payload.duration) ?? latest.videoDuration,
                sourceFps: payload.fps || latest.sourceFps,
                sourceFrameLogUrl: payload.frameIndexUrl || undefined,
                sourceFrameIndex,
                sourceKeyframeTimes: extractKeyframeTimesFromFrameIndex(sourceFrameIndex),
                sourceMediaInfo: nextMediaInfo,
            };
            resetHistory(committedDraft);
            void commitDraft(committedDraft, true);
        } catch (err) {
            if (controller.signal.aborted) return;
            if (err instanceof DOMException && err.name === "AbortError") return;
            console.error("VIDEO_BLACK_BAR_CROP_ERROR:", err);
        } finally {
            if (croppedServerUrl) deleteServerCachedVideo(croppedServerUrl);
            if (ingestAbortRef.current === controller) {
                ingestAbortRef.current = null;
                setIsOptimisingVideo(false);
                setIngestStatus(null);
            }
        }
    };

    const clearVideo = async () => {
        const current = releaseDraftMedia(false);
        await del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
        const nextDraft: VideoDraft = {
            ...resetClipBoundFields(current),
            videoUrl: "",
            videoName: "",
            videoDuration: undefined,
            sourceName: "",
            creditName: "",
        };
        resetHistory(nextDraft);
        await commitDraft(nextDraft, true);
    };

    const resetVideoDraft = async () => {
        releaseDraftMedia(true);
        const freshDraft = createDefaultVideoDraft();
        resetHistory(freshDraft);
        await commitDraft(freshDraft, true);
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
        canRedo: historyState.index < historyState.entries.length - 1,
        historyEntries: historyState.entries,
        historyIndex: historyState.index,
        flushPendingHistory,
        jumpToHistoryIndex,
        revertHistoryItem,
        clearVideo,
        resetVideoDraft,
        cropVideoBlackBars,
        dismissDetectedCrop,
        isOptimisingVideo,
        ingestStatus,
        ingestVideoBlob,
        isMuted: Boolean(videoDraft.isMuted),
        ...playbackApi,
    };
};
