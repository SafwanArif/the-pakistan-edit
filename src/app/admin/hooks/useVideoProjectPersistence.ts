"use client";

import { useCallback, useRef, useState, type RefObject } from "react";
import { del } from "idb-keyval";
import { getSceneRoleLabel, type SourceFrameIndex, type VideoDraft } from "@/types/news";
import { revokeBlobUrl } from "@/utils/idUtils";
import { inspectVideoBlob } from "../utils/clientMediaInspector";
import { isAbortError } from "../utils/exportStatus";
import { canUseServerIngest } from "../utils/serverCapabilities";
import { STORAGE_KEYS } from "../utils/storageKeys";
import { probeVideoMetadata, uploadWithTelemetry } from "../utils/videoIngestHelpers";
import {
    MAX_VIDEO_PROJECT_BYTES,
    parseVideoProjectFile,
    type PendingMediaRelink,
} from "../utils/videoProjectFile";
import { deleteServerCachedVideo, validDuration } from "./useVideoMasterIngest";

const readFileAsDataUrl = (file: File, signal: AbortSignal): Promise<string> =>
    new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        const onAbort = () => {
            try { reader.abort(); } catch { /* ignore */ }
            reject(new DOMException("Aborted", "AbortError"));
        };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        reader.onload = () => {
            signal.removeEventListener("abort", onAbort);
            if (typeof reader.result === "string") resolve(reader.result);
            else reject(new Error("Invalid image data"));
        };
        reader.onerror = () => {
            signal.removeEventListener("abort", onAbort);
            reject(new Error("Failed to read image file"));
        };
        reader.readAsDataURL(file);
    });

const probeHeadAlive = async (signal: AbortSignal, url?: string): Promise<boolean> => {
    if (!url || !url.startsWith("/api/video/ingest")) return Boolean(url);
    try {
        const res = await fetch(url, { method: "HEAD", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
        return res.ok;
    } catch {
        return false;
    }
};

interface RunLoadProjectArgs {
    file: File;
    ac: AbortController;
    myGen: number;
    loadGenRef: RefObject<number>;
    loadProjectAbortRef: RefObject<AbortController | null>;
    videoDraftRef: RefObject<VideoDraft>;
    abortInFlightIngest: () => void;
    cancelDraftSave: () => void;
    resetPlaybackState: () => void;
    replaceCompanionAudioUrl: (url: string | undefined) => void;
    markUserMutated: () => void;
    bumpProjectSessionId: () => void;
    commitDraft: (draft: VideoDraft, immediate?: boolean) => Promise<void>;
    resetHistory: (draft: VideoDraft, opts?: { preserveServerCache?: boolean }) => void;
    updatePendingRelinks: (next: PendingMediaRelink[]) => void;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    patchDraftAtomically: (updater: (curr: VideoDraft) => VideoDraft, persist?: boolean) => void;
}

const runLoadVideoProject = async (args: RunLoadProjectArgs): Promise<{ ok: boolean; error?: string }> => {
    try {
        const raw = await args.file.text().catch(() => "");
        if (args.ac.signal.aborted || args.myGen !== args.loadGenRef.current) return { ok: false, error: "Load cancelled." };
        const parsed = parseVideoProjectFile(raw);
        if (!parsed.ok) return { ok: false, error: parsed.error };

        const incoming = parsed.draft;
        const incomingScenes = incoming.scenes || [];
        const [masterAlive, ...sceneAlive] = await Promise.all([
            probeHeadAlive(args.ac.signal, incoming.videoUrl),
            ...incomingScenes.map((sc) => probeHeadAlive(args.ac.signal, sc.mediaUrl)),
        ]);
        if (args.ac.signal.aborted || args.myGen !== args.loadGenRef.current) return { ok: false, error: "Load cancelled." };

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

        args.abortInFlightIngest();
        args.cancelDraftSave();
        args.resetPlaybackState();
        args.replaceCompanionAudioUrl(undefined);

        args.markUserMutated();
        args.bumpProjectSessionId();
        const saved = args.commitDraft(nextDraft, true);
        args.resetHistory(nextDraft, { preserveServerCache: true });
        await saved;
        if (args.ac.signal.aborted || args.myGen !== args.loadGenRef.current) return { ok: false, error: "Load cancelled." };
        await del(STORAGE_KEYS.VIDEO_BLOB).catch(() => {});
        if (args.ac.signal.aborted || args.myGen !== args.loadGenRef.current) return { ok: false, error: "Load cancelled." };
        args.updatePendingRelinks(relinks);

        if (nextDraft.videoUrl?.startsWith("/api/video/ingest") && nextDraft.sourceFrameLogUrl && !nextDraft.sourceFrameIndex) {
            const loadedUrl = nextDraft.videoUrl;
            const frameLogUrl = nextDraft.sourceFrameLogUrl;
            void args.fetchSourceFrameIndex(frameLogUrl, args.ac.signal).then((idx) => {
                if (!idx || args.ac.signal.aborted || args.myGen !== args.loadGenRef.current || args.videoDraftRef.current.videoUrl !== loadedUrl) return;
                args.patchDraftAtomically((curr) => (curr.videoUrl === loadedUrl ? { ...curr, sourceFrameIndex: idx } : curr));
            }).catch(() => {});
        }
        return { ok: true };
    } finally {
        if (args.loadProjectAbortRef.current === args.ac) args.loadProjectAbortRef.current = null;
    }
};

type SceneRelinkPatch = {
    mediaUrl: string;
    mediaName: string;
    mediaType: "video" | "image";
    mediaDuration?: number;
    mediaWidth?: number;
    mediaHeight?: number;
};

const runRelinkSceneImage = async (
    file: File,
    ac: AbortController,
    onApplied: (patch: SceneRelinkPatch) => void,
    onCleanup: () => void
): Promise<void> => {
    try {
        const dataUrl = await readFileAsDataUrl(file, ac.signal);
        if (!ac.signal.aborted) onApplied({ mediaUrl: dataUrl, mediaName: file.name, mediaType: "image" });
    } catch (err) {
        if (!ac.signal.aborted && !isAbortError(err)) {
            console.error("SCENE_IMAGE_RELINK_ERROR:", err);
        }
    } finally {
        onCleanup();
    }
};

const runRelinkSceneVideo = async (
    file: File,
    ac: AbortController,
    setIngestStatus: (msg: string) => void,
    patchScenePreserveAll: (patch: SceneRelinkPatch) => boolean,
    onCleanup: () => void,
    endUploadJob: () => void
): Promise<void> => {
    const commitBlobFallback = async () => {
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

    let uploadedServerUrl: string | undefined;
    try {
        const serverOk = await canUseServerIngest();
        if (ac.signal.aborted) return;
        if (serverOk) {
            const fd = new FormData();
            fd.append("file", file, file.name);
            const [upload, inspected] = await Promise.all([
                uploadWithTelemetry(fd, setIngestStatus, ac.signal),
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
        await commitBlobFallback();
    } catch (err) {
        if (ac.signal.aborted || isAbortError(err)) return;
        console.error("SCENE_RELINK_FALLBACK:", err);
        await commitBlobFallback();
    } finally {
        if (uploadedServerUrl) deleteServerCachedVideo(uploadedServerUrl);
        onCleanup();
        endUploadJob();
    }
};

interface UseVideoProjectPersistenceOptions {
    videoDraft: VideoDraft;
    videoDraftRef: RefObject<VideoDraft>;
    pendingRelinksRef: RefObject<PendingMediaRelink[]>;
    abortInFlightIngest: () => void;
    cancelDraftSave: () => void;
    resetPlaybackState: () => void;
    replaceCompanionAudioUrl: (url: string | undefined) => void;
    markUserMutated: () => void;
    bumpProjectSessionId: () => void;
    commitDraft: (draft: VideoDraft, immediate?: boolean) => Promise<void>;
    resetHistory: (draft: VideoDraft, opts?: { preserveServerCache?: boolean }) => void;
    flushHistorySnapshot: (draft: VideoDraft, label: string) => void;
    fetchSourceFrameIndex: (url: string, signal: AbortSignal) => Promise<SourceFrameIndex | undefined>;
    patchDraftAtomically: (updater: (curr: VideoDraft) => VideoDraft, persist?: boolean) => void;
    ingestVideoBlob: (blob: Blob, name?: string, opts?: { preserveScenes?: boolean; isBackgroundMigration?: boolean }) => Promise<void>;
    beginUploadJob: (initialStatus: string) => void;
    endUploadJob: () => void;
    setIngestStatus: (msg: string) => void;
}

/** Manages `.tpe.json` project loading, missing-media HEAD verification, and per-clip non-destructive relinking. */
export function useVideoProjectPersistence(opts: UseVideoProjectPersistenceOptions) {
    const [pendingRelinks, setPendingRelinks] = useState<PendingMediaRelink[]>([]);
    const { pendingRelinksRef } = opts;
    const loadProjectAbortRef = useRef<AbortController | null>(null);
    const loadGenRef = useRef(0);
    const relinkAbortsRef = useRef<Map<string, AbortController>>(new Map());

    const updatePendingRelinks = useCallback((next: PendingMediaRelink[] | ((prev: PendingMediaRelink[]) => PendingMediaRelink[])) => {
        const resolved = typeof next === "function" ? next(pendingRelinksRef.current) : next;
        pendingRelinksRef.current = resolved;
        setPendingRelinks(resolved);
    }, [pendingRelinksRef]);

    const abortAllRelinks = useCallback(() => {
        for (const ac of relinkAbortsRef.current.values()) ac.abort();
        relinkAbortsRef.current.clear();
    }, []);

    const cancelProjectLoads = () => {
        loadProjectAbortRef.current?.abort();
        loadGenRef.current += 1;
        abortAllRelinks();
    };

    const dismissPendingRelinks = useCallback(() => {
        updatePendingRelinks([]);
    }, [updatePendingRelinks]);

    const loadVideoProject = useCallback(async (file: File): Promise<{ ok: boolean; error?: string }> => {
        if (file.size > MAX_VIDEO_PROJECT_BYTES) {
            return { ok: false, error: "Project .tpe.json file exceeds 10 MB limit." };
        }
        loadProjectAbortRef.current?.abort();
        abortAllRelinks();
        const ac = new AbortController();
        loadProjectAbortRef.current = ac;
        const myGen = ++loadGenRef.current;

        return runLoadVideoProject({
            file,
            ac,
            myGen,
            loadGenRef,
            loadProjectAbortRef,
            videoDraftRef: opts.videoDraftRef,
            abortInFlightIngest: opts.abortInFlightIngest,
            cancelDraftSave: opts.cancelDraftSave,
            resetPlaybackState: opts.resetPlaybackState,
            replaceCompanionAudioUrl: opts.replaceCompanionAudioUrl,
            markUserMutated: opts.markUserMutated,
            bumpProjectSessionId: opts.bumpProjectSessionId,
            commitDraft: opts.commitDraft,
            resetHistory: opts.resetHistory,
            updatePendingRelinks,
            fetchSourceFrameIndex: opts.fetchSourceFrameIndex,
            patchDraftAtomically: opts.patchDraftAtomically,
        });
    }, [abortAllRelinks, opts, updatePendingRelinks]);

    const relinkProjectMedia = async (relink: PendingMediaRelink, file: File): Promise<void> => {
        if (relink.scope === "master") {
            await opts.ingestVideoBlob(file, file.name, { preserveScenes: true });
            return;
        }
        const sceneId = relink.sceneId;
        if (!sceneId) return;

        relinkAbortsRef.current.get(sceneId)?.abort();
        const ac = new AbortController();
        relinkAbortsRef.current.set(sceneId, ac);
        const onCleanup = () => {
            if (relinkAbortsRef.current.get(sceneId) === ac) relinkAbortsRef.current.delete(sceneId);
        };

        const patchScenePreserveAll = (patch: SceneRelinkPatch): boolean => {
            if (ac.signal.aborted) return false;
            const curr = opts.videoDraftRef.current;
            const scenes = curr.scenes || [];
            const idx = scenes.findIndex((s) => s.id === sceneId);
            if (idx < 0) return false;
            const updatedScenes = scenes.map((s, i) => (i === idx ? { ...s, ...patch } : s));
            const updatedDraft: VideoDraft = { ...curr, scenes: updatedScenes };
            void opts.commitDraft(updatedDraft);
            opts.flushHistorySnapshot(updatedDraft, `Relinked ${relink.sceneLabel || "clip"}`);
            updatePendingRelinks((prev) => prev.filter((r) => !(r.scope === "scene" && r.sceneId === sceneId)));
            return true;
        };

        if (relink.mediaType === "image" || file.type.startsWith("image/")) {
            await runRelinkSceneImage(file, ac, patchScenePreserveAll, onCleanup);
            return;
        }

        opts.beginUploadJob("RELINKING CLIP STREAM...");
        await runRelinkSceneVideo(file, ac, opts.setIngestStatus, patchScenePreserveAll, onCleanup, opts.endUploadJob);
    };

    const visiblePendingRelinks = pendingRelinks.filter((relink) => {
        if (relink.scope === "master") return !opts.videoDraft.videoUrl;
        const sc = (opts.videoDraft.scenes || []).find((s) => s.id === relink.sceneId);
        return Boolean(sc && !sc.mediaUrl);
    });

    return {
        pendingRelinksRef,
        loadProjectAbortRef,
        visiblePendingRelinks,
        updatePendingRelinks,
        abortAllRelinks,
        cancelProjectLoads,
        dismissPendingRelinks,
        loadVideoProject,
        relinkProjectMedia,
    };
}
