import {
    createDefaultVideoDraft,
    getSceneRoleLabel,
    getVideoExportBaseName,
    type TimelineScene,
    type VideoDraft,
} from "@/types/news";
import { downloadBlob } from "@/utils/downloadBlob";
import { isSafeMediaUrl } from "./domUtils";
import { getAnchorKeyword } from "./textUtils";
import { normalizeHydratedVideoDraft, toPersistableDraft } from "./videoIngestHelpers";

export const VIDEO_PROJECT_FORMAT = "the-pakistan-edit-video-project" as const;
export const VIDEO_PROJECT_VERSION = 1 as const;
export const MAX_VIDEO_PROJECT_BYTES = 10 * 1024 * 1024;

export interface VideoProjectMediaRef {
    scope: "master" | "scene";
    sceneId?: string;
    sceneIndex?: number;
    sceneLabel?: string;
    name: string;
    mediaType: "video" | "image";
    duration?: number;
    url?: string;
}

export interface VideoProjectEnvelope {
    format: typeof VIDEO_PROJECT_FORMAT;
    version: typeof VIDEO_PROJECT_VERSION;
    savedAt: string;
    mediaManifest: VideoProjectMediaRef[];
    draft: VideoDraft;
}

export interface PendingMediaRelink {
    scope: "master" | "scene";
    sceneId?: string;
    sceneLabel?: string;
    name: string;
    mediaType: "video" | "image";
}

const stripTransientBlobUrls = (draft: VideoDraft): VideoDraft => {
    const rawVideoUrl = typeof draft.videoUrl === "string" ? draft.videoUrl : "";
    const isBlobMaster = rawVideoUrl.startsWith("blob:");
    const cleanScenes: TimelineScene[] | undefined = Array.isArray(draft.scenes)
        ? draft.scenes
            .filter((sc): sc is TimelineScene => isPlainRecord(sc))
            .map((sc) => {
                if (typeof sc.mediaUrl !== "string" || !sc.mediaUrl.startsWith("blob:")) return sc;
                const copy = { ...sc };
                delete copy.mediaUrl;
                return copy;
            })
        : undefined;
    return {
        ...draft,
        videoUrl: isBlobMaster ? "" : rawVideoUrl,
        ...(isBlobMaster ? {
            sourceFrameLogUrl: undefined,
            sourceFrameIndex: undefined,
            sourceKeyframeTimes: undefined,
            sourceMediaInfo: undefined,
            sourceFps: undefined,
        } : {}),
        ...(cleanScenes ? { scenes: cleanScenes } : {}),
    };
};

/** Builds a lightweight media manifest summarizing Master + custom scene clips for project reload & relinking. */
export const buildVideoProjectMediaManifest = (draft: VideoDraft): VideoProjectMediaRef[] => {
    const manifest: VideoProjectMediaRef[] = [];
    if (draft.videoName || draft.videoUrl) {
        manifest.push({
            scope: "master",
            name: draft.videoName || "Master Video",
            mediaType: "video",
            ...(Number.isFinite(draft.videoDuration) && (draft.videoDuration ?? 0) > 0 ? { duration: draft.videoDuration } : {}),
            ...(draft.videoUrl && !draft.videoUrl.startsWith("blob:") ? { url: draft.videoUrl } : {}),
        });
    }
    const scenes = draft.scenes || [];
    scenes.forEach((sc, idx) => {
        if (!sc.mediaUrl && !sc.mediaName) return;
        const mediaType: "video" | "image" = sc.mediaType === "image" ? "image" : "video";
        const dur = mediaType === "video" && Number.isFinite(sc.mediaDuration) && (sc.mediaDuration ?? 0) > 0
            ? sc.mediaDuration
            : undefined;
        manifest.push({
            scope: "scene",
            sceneId: sc.id,
            sceneIndex: idx,
            sceneLabel: getSceneRoleLabel(scenes, idx),
            name: sc.mediaName || `Scene ${idx + 1}`,
            mediaType,
            ...(dur !== undefined ? { duration: dur } : {}),
            ...(sc.mediaUrl && !sc.mediaUrl.startsWith("data:") && !sc.mediaUrl.startsWith("blob:") ? { url: sc.mediaUrl } : {}),
        });
    });
    return manifest;
};

/** Serializes the full Video Studio timeline, keyframes, subtitles, Outro, and motion state into a lightweight JSON envelope. */
export const buildVideoProjectEnvelope = (draft: VideoDraft): VideoProjectEnvelope => {
    const cleanedDraft = stripTransientBlobUrls(toPersistableDraft(draft));
    return {
        format: VIDEO_PROJECT_FORMAT,
        version: VIDEO_PROJECT_VERSION,
        savedAt: new Date().toISOString(),
        mediaManifest: buildVideoProjectMediaManifest(cleanedDraft),
        draft: cleanedDraft,
    };
};

/** Resolves a clean Windows-safe `.tpe.json` project filename. */
export const getVideoProjectFilename = (draft: Pick<VideoDraft, "videoName" | "headline" | "category">): string => {
    const base = draft.videoName?.trim()
        ? getVideoExportBaseName(draft)
        : getAnchorKeyword(draft.headline || draft.category || "video-project");
    return `${base}.tpe.json`;
};

/** Downloads the lightweight `.tpe.json` Video Studio project file and returns the saved filename. */
export const downloadVideoProjectFile = (draft: VideoDraft): string => {
    const filename = getVideoProjectFilename(draft);
    const json = JSON.stringify(buildVideoProjectEnvelope(draft), null, 2);
    downloadBlob(new Blob([json], { type: "application/json;charset=utf-8" }), filename);
    return filename;
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

const sanitizeManifestEntry = (raw: unknown): VideoProjectMediaRef | null => {
    if (!isPlainRecord(raw)) return null;
    if (raw.scope !== "master" && raw.scope !== "scene") return null;
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "";
    if (!name) return null;
    const mediaType: "video" | "image" = raw.mediaType === "image" ? "image" : "video";
    return {
        scope: raw.scope,
        ...(typeof raw.sceneId === "string" && raw.sceneId.trim() ? { sceneId: raw.sceneId.trim() } : {}),
        ...(typeof raw.sceneIndex === "number" && Number.isInteger(raw.sceneIndex) && raw.sceneIndex >= 0 ? { sceneIndex: raw.sceneIndex } : {}),
        ...(typeof raw.sceneLabel === "string" && raw.sceneLabel.trim() ? { sceneLabel: raw.sceneLabel.trim() } : {}),
        name,
        mediaType,
        ...(typeof raw.duration === "number" && Number.isFinite(raw.duration) && raw.duration > 0 ? { duration: raw.duration } : {}),
        ...(typeof raw.url === "string" && raw.url.trim() && isSafeMediaUrl(raw.url.trim(), true) ? { url: raw.url.trim() } : {}),
    };
};

/** Parses and validates a `.tpe.json` Video Studio project file with hydration normalization. */
export const parseVideoProjectFile = (
    raw: string
): { ok: true; draft: VideoDraft; mediaManifest: VideoProjectMediaRef[]; savedAt?: string } | { ok: false; error: string } => {
    if (typeof raw !== "string" || !raw.trim()) {
        return { ok: false, error: "Project file is empty." };
    }
    if (raw.length > MAX_VIDEO_PROJECT_BYTES) {
        return { ok: false, error: "Project .tpe.json file exceeds 10 MB limit." };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { ok: false, error: "Invalid JSON syntax in project file." };
    }
    if (!isPlainRecord(parsed)) {
        return { ok: false, error: "Invalid project file structure." };
    }
    if (parsed.format !== VIDEO_PROJECT_FORMAT) {
        return { ok: false, error: "Unsupported file format (expected a Video .tpe.json project)." };
    }
    if (parsed.version !== VIDEO_PROJECT_VERSION) {
        return { ok: false, error: `Unsupported project version: ${String(parsed.version)}.` };
    }
    if (!isPlainRecord(parsed.draft)) {
        return { ok: false, error: "Project file is missing the draft timeline state." };
    }

    try {
        const preCleaned = stripTransientBlobUrls(parsed.draft as unknown as VideoDraft);
        const draft = normalizeHydratedVideoDraft(preCleaned, createDefaultVideoDraft());
        const manifestEntries = Array.isArray(parsed.mediaManifest)
            ? parsed.mediaManifest.map(sanitizeManifestEntry).filter((x): x is VideoProjectMediaRef => x !== null)
            : [];
        const mediaManifest = manifestEntries.length ? manifestEntries : buildVideoProjectMediaManifest(draft);
        const savedAt = typeof parsed.savedAt === "string" && parsed.savedAt.trim() ? parsed.savedAt : undefined;

        return { ok: true, draft, mediaManifest, ...(savedAt ? { savedAt } : {}) };
    } catch {
        return { ok: false, error: "Invalid or corrupted draft data in project file." };
    }
};
