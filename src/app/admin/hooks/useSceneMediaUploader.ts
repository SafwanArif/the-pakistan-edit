"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { getSceneRoleLabel, type TimelineScene, type VideoDraft } from "@/types/news";
import { revokeBlobUrl } from "@/utils/idUtils";
import { isAbortError } from "../utils/exportStatus";
import { canUseServerIngest, deleteServerCachedVideo } from "../utils/serverCapabilities";
import { uploadWithTelemetry } from "../utils/videoIngestHelpers";

interface RunSceneUploadArgs {
    file: File;
    targetSceneId: string;
    sceneLabel: string;
    controller: AbortController;
    isStaleSession: () => boolean;
    assignLocalBlob: (mediaType: "image" | "video") => void;
    updateSceneById: (sceneId: string, patch: Partial<TimelineScene>) => boolean;
    setStage: (stage: string) => void;
    setWarning: (msg: string) => void;
    onCleanup: () => void;
}

const runSceneVideoUpload = async (args: RunSceneUploadArgs): Promise<void> => {
    let shouldFallbackToLocal = false;
    try {
        if (!(await canUseServerIngest())) {
            shouldFallbackToLocal = true;
            return;
        }
        const formData = new FormData();
        formData.append("file", args.file, args.file.name);
        const { url, duration, mediaInfo } = await uploadWithTelemetry(
            formData,
            (stage) => {
                if (!args.controller.signal.aborted && !args.isStaleSession()) {
                    args.setStage(`${args.sceneLabel} · ${stage}`);
                }
            },
            args.controller.signal
        );
        const dimsPatch = mediaInfo?.width && mediaInfo?.height ? { mediaWidth: mediaInfo.width, mediaHeight: mediaInfo.height } : {};
        if (
            args.controller.signal.aborted
            || args.isStaleSession()
            || !args.updateSceneById(args.targetSceneId, { mediaUrl: url, mediaType: "video", mediaName: args.file.name, mediaDuration: duration, ...dimsPatch })
        ) {
            deleteServerCachedVideo(url);
        }
    } catch (err) {
        if (args.controller.signal.aborted || args.isStaleSession() || isAbortError(err)) return;
        args.setWarning(`Server ingest unavailable for ${args.file.name} — previewing local copy.`);
        shouldFallbackToLocal = true;
    } finally {
        args.onCleanup();
    }
    if (shouldFallbackToLocal && !args.controller.signal.aborted && !args.isStaleSession()) {
        args.assignLocalBlob("video");
    }
};

interface UseSceneMediaUploaderOptions {
    draftRef: RefObject<VideoDraft>;
    projectSessionId: number;
    projectSessionIdRef: RefObject<number>;
    updateSceneById: (sceneId: string, patch: Partial<TimelineScene>) => boolean;
    onSceneIngestStatusChange?: (status: string | null) => void;
}

/** Manages per-scene abortable media uploads with session isolation and local blob fallback. */
export function useSceneMediaUploader({
    draftRef,
    projectSessionId,
    projectSessionIdRef,
    updateSceneById,
    onSceneIngestStatusChange,
}: UseSceneMediaUploaderOptions) {
    const [sceneUploadWarning, setSceneUploadWarning] = useState<string | null>(null);
    const ingestAbortsRef = useRef<Map<string, AbortController>>(new Map());
    const sceneIngestStagesRef = useRef<Map<string, string>>(new Map());
    const statusCallbackRef = useRef(onSceneIngestStatusChange);

    useEffect(() => {
        statusCallbackRef.current = onSceneIngestStatusChange;
    }, [onSceneIngestStatusChange]);

    const syncSceneIngestStatus = useCallback(() => {
        const stages = Array.from(sceneIngestStagesRef.current.values());
        statusCallbackRef.current?.(stages.length ? stages[stages.length - 1]! : null);
    }, []);

    const cancelSceneUpload = useCallback((sceneId: string) => {
        ingestAbortsRef.current.get(sceneId)?.abort();
        ingestAbortsRef.current.delete(sceneId);
        sceneIngestStagesRef.current.delete(sceneId);
        syncSceneIngestStatus();
    }, [syncSceneIngestStatus]);

    const dismissSceneUploadWarning = useCallback(() => {
        setSceneUploadWarning(null);
    }, []);

    useEffect(() => {
        const aborts = ingestAbortsRef.current;
        const stages = sceneIngestStagesRef.current;
        const notifyStatus = statusCallbackRef;
        return () => {
            for (const ac of aborts.values()) ac.abort();
            aborts.clear();
            stages.clear();
            notifyStatus.current?.(null);
        };
    }, []);

    useEffect(() => {
        for (const ac of ingestAbortsRef.current.values()) ac.abort();
        ingestAbortsRef.current.clear();
        sceneIngestStagesRef.current.clear();
        syncSceneIngestStatus();
    }, [projectSessionId, syncSceneIngestStatus]);

    const handleSceneMediaUpload = useCallback(async (idx: number, file: File) => {
        const curScenes = draftRef.current.scenes || [];
        const targetSceneId = curScenes[idx]?.id;
        if (!targetSceneId) return;
        const startSession = projectSessionIdRef.current;
        const isStaleSession = () => projectSessionIdRef.current !== startSession;
        const sceneLabel = getSceneRoleLabel(curScenes, idx);

        ingestAbortsRef.current.get(targetSceneId)?.abort();
        ingestAbortsRef.current.delete(targetSceneId);
        sceneIngestStagesRef.current.delete(targetSceneId);
        syncSceneIngestStatus();
        setSceneUploadWarning(null);

        const assignLocalBlob = (mediaType: "image" | "video") => {
            if (isStaleSession()) return;
            const url = URL.createObjectURL(file);
            if (!updateSceneById(targetSceneId, { mediaUrl: url, mediaType, mediaName: file.name })) revokeBlobUrl(url);
        };
        if (file.type.startsWith("image/")) {
            assignLocalBlob("image");
            return;
        }

        const controller = new AbortController();
        ingestAbortsRef.current.set(targetSceneId, controller);
        sceneIngestStagesRef.current.set(targetSceneId, `${sceneLabel} · PREPARING UPLOAD STREAM...`);
        syncSceneIngestStatus();

        await runSceneVideoUpload({
            file,
            targetSceneId,
            sceneLabel,
            controller,
            isStaleSession,
            assignLocalBlob,
            updateSceneById,
            setStage: (stage) => {
                sceneIngestStagesRef.current.set(targetSceneId, stage);
                syncSceneIngestStatus();
            },
            setWarning: setSceneUploadWarning,
            onCleanup: () => {
                if (ingestAbortsRef.current.get(targetSceneId) === controller) {
                    ingestAbortsRef.current.delete(targetSceneId);
                    sceneIngestStagesRef.current.delete(targetSceneId);
                    syncSceneIngestStatus();
                }
            },
        });
    }, [draftRef, projectSessionIdRef, syncSceneIngestStatus, updateSceneById]);

    return { sceneUploadWarning, dismissSceneUploadWarning, cancelSceneUpload, handleSceneMediaUpload };
}
