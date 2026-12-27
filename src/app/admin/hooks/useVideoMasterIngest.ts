"use client";

import { useRef, type RefObject } from "react";
import { del, set } from "idb-keyval";
import {
    calculatePsychologyPacedScenes,
    type SourceFrameIndex,
    type SourceMediaInfo,
    type VideoAspectRatio,
    type VideoDraft,
} from "@/types/news";
import { revokeBlobUrl } from "@/utils/idUtils";
import { extractKeyframeTimesFromFrameIndex, inspectVideoBlob, type LocatedIsoBmffMoov } from "../utils/clientMediaInspector";
import { isAbortError } from "../utils/exportStatus";
import { canUseServerIngest } from "../utils/serverCapabilities";
import { STORAGE_KEYS } from "../utils/storageKeys";
import {
    inferAspectRatioFromDimensions,
    probeVideoMetadata,
    resetClipBoundFields,
    uploadWithTelemetry,
} from "../utils/videoIngestHelpers";
import type { PendingMediaRelink } from "../utils/videoProjectFile";

export const validDuration = (val?: number): number | undefined =>
    typeof val === "number" && Number.isFinite(val) && val > 0 ? val : undefined;

export const deleteServerCachedVideo = (rawUrl?: string): void => {
    if (!rawUrl || !rawUrl.startsWith("/api/video/ingest")) return;
    void fetch(rawUrl, { method: "DELETE" }).catch(() => {});
};

interface RunMasterIngestArgs {
    blob: Blob;
    displayName: string;
    previousUrl: string;
    isBgMigration: boolean;
    preserveProjectState: boolean;
    controller: AbortController;
    isStaleUpload: () => boolean;
    getLiveDraft: () => VideoDraft;
    setIngestStatus: (msg: string) => void;
    createCompanionAudioUrl: (blob: Blob, moov?: LocatedIsoBmffMoov | null) => Promise<string | undefined>;
    replaceCompanionAudioUrl: (url: string | undefined) => void;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    updatePendingRelinks: (updater: (prev: PendingMediaRelink[]) => PendingMediaRelink[]) => void;
    commitDraft: (draft: VideoDraft, immediate?: boolean) => Promise<void>;
    resetHistory: (draft: VideoDraft, opts?: { preserveServerCache?: boolean }) => void;
    patchHistorySnapshots: (updater: (snap: VideoDraft) => VideoDraft) => void;
    pruneUnreferencedSessionMedia: () => void;
    onClearIngestAbort: () => void;
    endUploadJob: () => void;
}

const commitMasterLocalBlobFallback = async (args: RunMasterIngestArgs): Promise<void> => {
    if (args.isStaleUpload()) return;
    const fallbackUrl = URL.createObjectURL(args.blob);
    args.setIngestStatus("INSPECTING CODECS & AUDIO RAIL...");
    const [meta, inspected] = await Promise.all([
        probeVideoMetadata(fallbackUrl, args.controller.signal),
        inspectVideoBlob(args.blob).catch(() => null),
    ]);
    if (args.isStaleUpload()) { revokeBlobUrl(fallbackUrl); return; }
    const audioUrl = inspected?.mediaInfo.hasAudio === false
        ? undefined
        : await args.createCompanionAudioUrl(args.blob, inspected?.locatedMoov);
    if (args.isStaleUpload()) {
        revokeBlobUrl(fallbackUrl);
        revokeBlobUrl(audioUrl);
        return;
    }
    try {
        await set(STORAGE_KEYS.VIDEO_BLOB, args.blob);
    } catch (quotaErr) {
        console.warn("IDB_VIDEO_BLOB_QUOTA_SKIPPED:", quotaErr);
    }
    if (args.isStaleUpload()) {
        revokeBlobUrl(fallbackUrl);
        revokeBlobUrl(audioUrl);
        return;
    }
    const latestBase = args.preserveProjectState ? args.getLiveDraft() : resetClipBoundFields(args.getLiveDraft());
    const latestClipDuration = validDuration(meta?.duration) ?? validDuration(inspected?.durationSec) ?? validDuration(latestBase.videoDuration) ?? 60;
    const latestRatio = args.preserveProjectState
        ? latestBase.aspectRatio
        : (meta?.aspectRatio ?? inferAspectRatioFromDimensions(inspected?.mediaInfo.width, inspected?.mediaInfo.height) ?? latestBase.aspectRatio);
    args.replaceCompanionAudioUrl(audioUrl);
    const nextDraft: VideoDraft = {
        ...latestBase,
        videoUrl: fallbackUrl,
        videoName: args.displayName,
        videoDuration: latestClipDuration,
        sourceFps: inspected?.mediaInfo.exactFps,
        sourceKeyframeTimes: inspected?.keyframeTimes.length ? inspected.keyframeTimes : undefined,
        sourceMediaInfo: inspected?.mediaInfo,
        aspectRatio: latestRatio,
        scenes: args.preserveProjectState && latestBase.scenes?.length
            ? latestBase.scenes
            : calculatePsychologyPacedScenes(latestClipDuration, latestBase.scenes),
    };
    args.updatePendingRelinks((prev) => prev.filter((r) => r.scope !== "master"));
    void args.commitDraft(nextDraft);
    args.resetHistory(nextDraft);
};

const runMasterIngestPipeline = async (args: RunMasterIngestArgs): Promise<void> => {
    let uploadedServerUrl: string | undefined;
    try {
        const serverIngestAvailable = await canUseServerIngest();
        if (args.isStaleUpload()) return;
        if (!serverIngestAvailable) {
            if (!args.isBgMigration) await commitMasterLocalBlobFallback(args);
            return;
        }

        args.setIngestStatus("PREPARING UPLOAD STREAM...");
        const formData = new FormData();
        formData.append("file", args.blob, args.displayName);
        const [upload, inspected] = await Promise.all([
            uploadWithTelemetry(formData, (stage) => args.setIngestStatus(stage), args.controller.signal),
            inspectVideoBlob(args.blob).catch(() => null),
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
            args.setIngestStatus("PROBING ASPECT RATIO & DURATION...");
            meta = await probeVideoMetadata(uploadedServerUrl, args.controller.signal);
        }
        if (args.isStaleUpload()) return;

        const sourceFrameIndex = upload.frameIndexUrl
            ? await args.fetchSourceFrameIndex(upload.frameIndexUrl, args.controller.signal)
            : undefined;
        if (args.isStaleUpload()) return;

        const current = args.preserveProjectState ? args.getLiveDraft() : resetClipBoundFields(args.getLiveDraft());
        const nextRatio = args.preserveProjectState ? current.aspectRatio : (meta?.aspectRatio ?? current.aspectRatio);
        const clipDuration = validDuration(meta?.duration) ?? validDuration(current.videoDuration) ?? 60;
        const nextScenes = args.preserveProjectState && current.scenes?.length
            ? current.scenes
            : calculatePsychologyPacedScenes(clipDuration, current.scenes);

        args.replaceCompanionAudioUrl(undefined);

        // Commit synchronously BEFORE fire-and-forget IDB blob cleanup to prevent post-await abort races (`P106`)
        const committedUrl = uploadedServerUrl;
        uploadedServerUrl = undefined;
        const committedDraft: VideoDraft = {
            ...current,
            videoUrl: committedUrl,
            videoName: args.displayName,
            videoDuration: clipDuration,
            sourceFps: upload.fps || inspected?.mediaInfo.exactFps,
            sourceFrameLogUrl: upload.frameIndexUrl,
            sourceFrameIndex,
            sourceKeyframeTimes: inspected?.keyframeTimes.length ? inspected.keyframeTimes : extractKeyframeTimesFromFrameIndex(sourceFrameIndex),
            sourceMediaInfo: mergedMediaInfo,
            aspectRatio: nextRatio,
            scenes: nextScenes,
        };
        args.updatePendingRelinks((prev) => prev.filter((r) => r.scope !== "master"));
        if (args.isBgMigration) {
            args.patchHistorySnapshots((snap) => (
                snap.videoUrl === args.previousUrl
                    ? { ...snap, videoUrl: committedUrl, sourceFrameLogUrl: upload.frameIndexUrl, sourceFps: committedDraft.sourceFps, sourceMediaInfo: committedDraft.sourceMediaInfo }
                    : snap
            ));
            void args.commitDraft(committedDraft);
            args.pruneUnreferencedSessionMedia();
        } else {
            void args.commitDraft(committedDraft);
            args.resetHistory(committedDraft);
        }
        void del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
    } catch (err) {
        if (args.controller.signal.aborted || isAbortError(err)) return;
        console.error("VIDEO_INGEST_CLIENT_ERROR:", err);
        if (!args.isBgMigration) await commitMasterLocalBlobFallback(args);
    } finally {
        if (uploadedServerUrl) deleteServerCachedVideo(uploadedServerUrl);
        args.onClearIngestAbort();
        args.endUploadJob();
    }
};

interface UseVideoMasterIngestOptions {
    videoDraftRef: RefObject<VideoDraft>;
    pendingRelinksRef: RefObject<PendingMediaRelink[]>;
    setIngestStatus: (msg: string) => void;
    beginUploadJob: (initialStatus: string) => void;
    endUploadJob: () => void;
    createCompanionAudioUrl: (blob: Blob, moov?: LocatedIsoBmffMoov | null) => Promise<string | undefined>;
    replaceCompanionAudioUrl: (url: string | undefined) => void;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    updatePendingRelinks: (updater: (prev: PendingMediaRelink[]) => PendingMediaRelink[]) => void;
    commitDraft: (draft: VideoDraft, immediate?: boolean) => Promise<void>;
    resetHistory: (draft: VideoDraft, opts?: { preserveServerCache?: boolean }) => void;
    patchHistorySnapshots: (updater: (snap: VideoDraft) => VideoDraft) => void;
    pruneUnreferencedSessionMedia: () => void;
    resetPlaybackState: () => void;
}

/** Manages abortable master-video server ingest, local blob fallback, and codec/frame-index hydration. */
export function useVideoMasterIngest(opts: UseVideoMasterIngestOptions) {
    const ingestAbortRef = useRef<AbortController | null>(null);

    const abortInFlightIngest = () => {
        ingestAbortRef.current?.abort();
        ingestAbortRef.current = null;
    };

    const ingestVideoBlob = async (
        blob: Blob,
        name?: string,
        options?: { preserveScenes?: boolean; isBackgroundMigration?: boolean }
    ) => {
        const displayName =
            name || (blob instanceof File ? blob.name : opts.videoDraftRef.current.videoName) || "Imported Video.mp4";
        const previousUrl = opts.videoDraftRef.current.videoUrl;
        const isBgMigration = Boolean(options?.isBackgroundMigration);
        const preserveProjectState = Boolean(
            isBgMigration || options?.preserveScenes || (opts.pendingRelinksRef.current.some((r) => r.scope === "master") && !previousUrl)
        );
        ingestAbortRef.current?.abort();
        const controller = new AbortController();
        ingestAbortRef.current = controller;

        opts.beginUploadJob("PREPARING STREAM...");
        if (!preserveProjectState) opts.resetPlaybackState();

        await runMasterIngestPipeline({
            blob,
            displayName,
            previousUrl,
            isBgMigration,
            preserveProjectState,
            controller,
            isStaleUpload: () =>
                controller.signal.aborted || Boolean(preserveProjectState && opts.videoDraftRef.current.videoUrl !== previousUrl),
            getLiveDraft: () => opts.videoDraftRef.current,
            setIngestStatus: opts.setIngestStatus,
            createCompanionAudioUrl: opts.createCompanionAudioUrl,
            replaceCompanionAudioUrl: opts.replaceCompanionAudioUrl,
            fetchSourceFrameIndex: opts.fetchSourceFrameIndex,
            updatePendingRelinks: opts.updatePendingRelinks,
            commitDraft: opts.commitDraft,
            resetHistory: opts.resetHistory,
            patchHistorySnapshots: opts.patchHistorySnapshots,
            pruneUnreferencedSessionMedia: opts.pruneUnreferencedSessionMedia,
            onClearIngestAbort: () => {
                if (ingestAbortRef.current === controller) ingestAbortRef.current = null;
            },
            endUploadJob: opts.endUploadJob,
        });
    };

    return { ingestAbortRef, abortInFlightIngest, ingestVideoBlob };
}
