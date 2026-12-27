"use client";

import { useRef, type RefObject } from "react";
import {
    calculatePsychologyPacedScenes,
    type SourceFrameIndex,
    type VideoAspectRatio,
    type VideoDraft,
} from "@/types/news";
import { extractKeyframeTimesFromFrameIndex } from "../utils/clientMediaInspector";
import { isAbortError } from "../utils/exportStatus";
import { canUseServerIngest } from "../utils/serverCapabilities";
import {
    inferAspectRatioFromDimensions,
    probeVideoMetadata,
    resetClipBoundFields,
    uploadWithTelemetry,
} from "../utils/videoIngestHelpers";
import type { PendingMediaRelink } from "../utils/videoProjectFile";

export const SERVER_OFFLINE_UPLOAD_ERROR =
    "Local studio server offline — restart npm run dev to upload videos.";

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
    preserveProjectState: boolean;
    controller: AbortController;
    isStaleUpload: () => boolean;
    getLiveDraft: () => VideoDraft;
    setIngestStatus: (msg: string) => void;
    onIngestError: (msg: string) => void;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    updatePendingRelinks: (updater: (prev: PendingMediaRelink[]) => PendingMediaRelink[]) => void;
    commitDraft: (draft: VideoDraft, immediate?: boolean) => Promise<void>;
    resetHistory: (draft: VideoDraft, opts?: { preserveServerCache?: boolean }) => void;
    onClearIngestAbort: () => void;
    endUploadJob: () => void;
}

const runMasterIngestPipeline = async (args: RunMasterIngestArgs): Promise<void> => {
    let uploadedServerUrl: string | undefined;
    try {
        const serverIngestAvailable = await canUseServerIngest();
        if (args.isStaleUpload()) return;
        if (!serverIngestAvailable) {
            args.onIngestError(SERVER_OFFLINE_UPLOAD_ERROR);
            return;
        }

        args.setIngestStatus("PREPARING UPLOAD STREAM...");
        const formData = new FormData();
        formData.append("file", args.blob, args.displayName);
        const upload = await uploadWithTelemetry(formData, (stage) => args.setIngestStatus(stage), args.controller.signal);
        uploadedServerUrl = upload.url;
        const mergedMediaInfo = upload.mediaInfo;
        const serverRatio = inferAspectRatioFromDimensions(mergedMediaInfo?.width, mergedMediaInfo?.height);
        const serverDuration = validDuration(upload.duration);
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

        const committedUrl = uploadedServerUrl;
        uploadedServerUrl = undefined;
        const committedDraft: VideoDraft = {
            ...current,
            videoUrl: committedUrl,
            videoName: args.displayName,
            videoDuration: clipDuration,
            sourceFps: upload.fps,
            sourceFrameLogUrl: upload.frameIndexUrl,
            sourceFrameIndex,
            sourceKeyframeTimes: extractKeyframeTimesFromFrameIndex(sourceFrameIndex),
            sourceMediaInfo: mergedMediaInfo,
            aspectRatio: nextRatio,
            scenes: nextScenes,
        };
        args.updatePendingRelinks((prev) => prev.filter((r) => r.scope !== "master"));
        void args.commitDraft(committedDraft);
        args.resetHistory(committedDraft);
    } catch (err) {
        if (args.controller.signal.aborted || isAbortError(err)) return;
        console.error("VIDEO_INGEST_CLIENT_ERROR:", err);
        const msg = err instanceof Error && err.message ? err.message : SERVER_OFFLINE_UPLOAD_ERROR;
        args.onIngestError(msg);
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
    onIngestError: (msg: string | null) => void;
    beginUploadJob: (initialStatus: string) => void;
    endUploadJob: () => void;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    updatePendingRelinks: (updater: (prev: PendingMediaRelink[]) => PendingMediaRelink[]) => void;
    commitDraft: (draft: VideoDraft, immediate?: boolean) => Promise<void>;
    resetHistory: (draft: VideoDraft, opts?: { preserveServerCache?: boolean }) => void;
    resetPlaybackState: () => void;
}

/** Manages abortable server-backed master video ingest and frame-index hydration. */
export function useVideoMasterIngest(opts: UseVideoMasterIngestOptions) {
    const ingestAbortRef = useRef<AbortController | null>(null);

    const abortInFlightIngest = () => {
        ingestAbortRef.current?.abort();
        ingestAbortRef.current = null;
    };

    const ingestVideoBlob = async (
        blob: Blob,
        name?: string,
        options?: { preserveScenes?: boolean }
    ) => {
        const displayName =
            name || (blob instanceof File ? blob.name : opts.videoDraftRef.current.videoName) || "Imported Video.mp4";
        const previousUrl = opts.videoDraftRef.current.videoUrl;
        const preserveProjectState = Boolean(
            options?.preserveScenes || (opts.pendingRelinksRef.current.some((r) => r.scope === "master") && !previousUrl)
        );
        ingestAbortRef.current?.abort();
        const controller = new AbortController();
        ingestAbortRef.current = controller;

        opts.onIngestError(null);
        opts.beginUploadJob("PREPARING STREAM...");
        if (!preserveProjectState) opts.resetPlaybackState();

        await runMasterIngestPipeline({
            blob,
            displayName,
            previousUrl,
            preserveProjectState,
            controller,
            isStaleUpload: () =>
                controller.signal.aborted || Boolean(preserveProjectState && opts.videoDraftRef.current.videoUrl !== previousUrl),
            getLiveDraft: () => opts.videoDraftRef.current,
            setIngestStatus: opts.setIngestStatus,
            onIngestError: (msg) => opts.onIngestError(msg),
            fetchSourceFrameIndex: opts.fetchSourceFrameIndex,
            updatePendingRelinks: opts.updatePendingRelinks,
            commitDraft: opts.commitDraft,
            resetHistory: opts.resetHistory,
            onClearIngestAbort: () => {
                if (ingestAbortRef.current === controller) ingestAbortRef.current = null;
            },
            endUploadJob: opts.endUploadJob,
        });
    };

    return { ingestAbortRef, abortInFlightIngest, ingestVideoBlob };
}
