import {
    createDefaultVideoDraft,
    ensureUniqueSceneIds,
    resolveHookLinkedScene,
    type SourceMediaInfo,
    type SubtitleSegment,
    type VideoAspectRatio,
    type VideoDraft,
    type VideoFraming,
} from "@/types/news";
import { dedupeId } from "@/utils/idUtils";
import { sanitizeHydratedKeyframes } from "@/utils/videoKeyframes";
import { isSafeMediaUrl } from "./domUtils";
import { postFormDataNdjson } from "./ndjsonStream";

/** Clears all master media metadata fields cleanly (used on 404 self-heal, project load, and clear). */
export const clearMasterMediaFields = (draft: VideoDraft, options?: { clearName?: boolean }): VideoDraft => ({
    ...draft,
    videoUrl: "",
    ...(options?.clearName ? { videoName: "" } : {}),
    sourceFrameLogUrl: undefined,
    sourceFrameIndex: undefined,
    sourceMediaInfo: undefined,
    sourceFps: undefined,
    sourceKeyframeTimes: undefined,
});

/** Returns a shallow clone of `scene` with `mediaUrl` removed (preserving `mediaName`/`mediaType` for relinking). */
export const stripSceneMediaUrl = <T extends { mediaUrl?: string }>(scene: T): T => {
    const copy = { ...scene };
    delete copy.mediaUrl;
    return copy;
};

/** Clears clip-specific state (subtitles, keyframes, star cues, master clipStartOffsets, probe metadata) when loading a new video. */
export const resetClipBoundFields = (draft: VideoDraft): VideoDraft => {
    const scenes = draft.scenes || [];
    return {
        ...draft,
        subtitles: [],
        keyframes: [],
        starCues: undefined,
        sheenCues: undefined,
        sourceFps: undefined,
        sourceFrameLogUrl: undefined,
        sourceFrameIndex: undefined,
        sourceKeyframeTimes: undefined,
        sourceMediaInfo: undefined,
        cropBlackBars: undefined,
        cropBarTrim: undefined,
        scenes: scenes.map((s) => {
            if (s.mediaUrl || s.clipStartOffset === undefined) return s;
            if (s.hookSourceSceneId && resolveHookLinkedScene(scenes, s)?.mediaUrl) return s;
            const copy = { ...s };
            delete copy.clipStartOffset;
            return copy;
        }),
    };
};

/** Strips bulky in-memory PTS & keyframe timestamp arrays before writing drafts to IndexedDB. */
export const toPersistableDraft = (draft: VideoDraft): VideoDraft => {
    if (!draft.sourceFrameIndex && !draft.sourceKeyframeTimes) return draft;
    const { sourceFrameIndex: _omitFrame, sourceKeyframeTimes: _omitKf, ...rest } = draft;
    void _omitFrame;
    void _omitKf;
    return rest;
};

export const uploadWithTelemetry = async (
    formData: FormData,
    onStatus: (msg: string) => void,
    signal?: AbortSignal
): Promise<{ url: string; fps: number; duration?: number; frameIndexUrl?: string; mediaInfo?: SourceMediaInfo }> => {
    let finalUrl = "", finalFps = 30;
    let finalDuration: number | undefined, finalFrameIndexUrl: string | undefined, finalMediaInfo: SourceMediaInfo | undefined;

    await postFormDataNdjson<{
        stage?: string; url?: string; fps?: number | string; duration?: number | string;
        frameIndexUrl?: string; mediaInfo?: SourceMediaInfo; error?: string;
    }>("/api/video/ingest", formData, {
        signal,
        abortMessage: "Upload aborted",
        networkErrorMessage: "Network error during video ingest",
        onUploadProgress: (loaded, total) => {
            const pct = Math.min(99, Math.round((loaded / total) * 100));
            onStatus(`UPLOADING STREAM (${pct}% · ${(loaded / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)} MB)...`);
        },
        onEvent: (evt) => {
            if (evt.stage) onStatus(evt.stage);
            if (evt.url) finalUrl = evt.url;
            if (evt.frameIndexUrl) finalFrameIndexUrl = evt.frameIndexUrl;
            if (evt.mediaInfo) finalMediaInfo = evt.mediaInfo;
            const parsedDur = Number(evt.duration);
            if (Number.isFinite(parsedDur) && parsedDur > 0) finalDuration = parsedDur;
            const parsedFps = Number(evt.fps);
            if (Number.isFinite(parsedFps) && parsedFps > 0) finalFps = parsedFps;
        },
    });
    if (!finalUrl) throw new Error("Ingest completed without media URL");
    return { url: finalUrl, fps: finalFps, duration: finalDuration, frameIndexUrl: finalFrameIndexUrl, mediaInfo: finalMediaInfo };
};

export const MAX_SCENE_IMAGE_BYTES = 10 * 1024 * 1024;

/** Deletes a server-cached ingested video safely with `keepalive: true`. */
export const deleteServerCachedVideo = (videoUrl?: string): void => {
    if (!videoUrl || !videoUrl.startsWith("/api/video/ingest")) return;
    const id = new URLSearchParams(videoUrl.split("?")[1] || "").get("id");
    if (!id) return;
    void fetch(`/api/video/ingest?id=${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }).catch(() => {});
};

/** Reads an image file into a persistent `data:` URL with a 10 MB ceiling and optional `AbortSignal`. */
export const readFileAsDataUrl = (file: File, signal?: AbortSignal): Promise<string> =>
    new Promise<string>((resolve, reject) => {
        if (file.size > MAX_SCENE_IMAGE_BYTES) {
            reject(new Error(`Image exceeds ${(MAX_SCENE_IMAGE_BYTES / 1048576).toFixed(0)} MB limit.`));
            return;
        }
        const reader = new FileReader();
        const onAbort = () => {
            try { reader.abort(); } catch { /* ignore */ }
            reject(new DOMException("Aborted", "AbortError"));
        };
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener("abort", onAbort, { once: true });
        reader.onload = () => {
            signal?.removeEventListener("abort", onAbort);
            if (typeof reader.result === "string") resolve(reader.result);
            else reject(new Error("Invalid image data"));
        };
        reader.onerror = () => {
            signal?.removeEventListener("abort", onAbort);
            reject(new Error("Failed to read image file"));
        };
        reader.readAsDataURL(file);
    });

/** Uploads a video Blob/File to `/api/video/ingest` with NDJSON progress telemetry. */
export const uploadMediaToIngest = (
    file: Blob,
    name: string,
    onStatus: (msg: string) => void,
    signal?: AbortSignal
) => {
    const formData = new FormData();
    formData.append("file", file, name);
    return uploadWithTelemetry(formData, onStatus, signal);
};

export const inferAspectRatioFromDimensions = (width?: number, height?: number): VideoAspectRatio | null => {
    if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null;
    }
    if (height / width >= 1.5) return "9:16";
    if (width / height >= 1.5) return "16:9";
    return "4:5";
};

const sanitizeSubtitleList = (raw: unknown): SubtitleSegment[] => {
    if (!Array.isArray(raw)) return [];
    const seenSubIds = new Set<string>();
    const out: SubtitleSegment[] = [];
    for (let idx = 0; idx < raw.length; idx++) {
        const s = raw[idx];
        if (!s || typeof s !== "object") continue;
        const rec = s as Record<string, unknown>;
        const start = typeof rec.start === "number" ? rec.start : Number.NaN;
        const end = typeof rec.end === "number" ? rec.end : Number.NaN;
        const safeStart = Math.max(0, start);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= safeStart) continue;
        const id = dedupeId(seenSubIds, rec.id, `sub-${idx + 1}`);
        out.push({
            id,
            start: safeStart,
            end,
            text: typeof rec.text === "string" ? rec.text : "",
            ...(typeof rec.translation === "string" && rec.translation.length > 0 ? { translation: rec.translation } : {}),
            ...(rec.speaker === 1 || rec.speaker === 2 ? { speaker: rec.speaker } : {}),
        });
    }
    return out.toSorted((a, b) => a.start - b.start);
};

/** Normalizes hydrated IndexedDB drafts by restoring missing/duplicate scenes and sorting keyframes and star cues ascending by time. */
export const normalizeHydratedVideoDraft = (
    savedDraft: Partial<VideoDraft>,
    baseDraft: VideoDraft = createDefaultVideoDraft()
): VideoDraft => {
    const rawRatio = savedDraft.aspectRatio;
    const validRatio: VideoAspectRatio = rawRatio === "4:5" || rawRatio === "9:16" || rawRatio === "16:9"
        ? rawRatio
        : baseDraft.aspectRatio;
    const draft: VideoDraft = {
        ...baseDraft,
        ...savedDraft,
        videoUrl: typeof savedDraft.videoUrl === "string" ? savedDraft.videoUrl : "",
        aspectRatio: validRatio,
    };
    if (draft.videoUrl && !isSafeMediaUrl(draft.videoUrl, true)) {
        draft.videoUrl = "";
        draft.sourceFrameLogUrl = undefined;
        draft.sourceFrameIndex = undefined;
        draft.sourceKeyframeTimes = undefined;
        draft.sourceMediaInfo = undefined;
        draft.sourceFps = undefined;
    }
    const defaultFramingByRatio: Partial<Record<VideoAspectRatio, VideoFraming>> = {
        ...baseDraft.defaultFramingByRatio,
        ...(savedDraft.defaultFramingByRatio && typeof savedDraft.defaultFramingByRatio === "object" && !Array.isArray(savedDraft.defaultFramingByRatio)
            ? savedDraft.defaultFramingByRatio
            : {}),
    };
    draft.defaultFramingByRatio = defaultFramingByRatio;
    draft.sourceFrameLogUrl = typeof draft.sourceFrameLogUrl === "string" ? draft.sourceFrameLogUrl : undefined;
    const validSceneRecords = Array.isArray(draft.scenes)
        ? draft.scenes.filter((s): s is NonNullable<typeof s> => Boolean(s) && typeof s === "object" && !Array.isArray(s)).map((s) => ({
            ...s,
            id: typeof s.id === "string" && s.id.trim() ? s.id : "",
            title: typeof s.title === "string" ? s.title : "",
            duration: typeof s.duration === "number" && Number.isFinite(s.duration) && s.duration > 0 ? s.duration : 4,
        }))
        : [];
    if (validSceneRecords.length === 0) {
        draft.scenes = baseDraft.scenes;
    } else {
        const unique = ensureUniqueSceneIds(validSceneRecords).map((s) => {
            const rawMediaUrl = typeof s.mediaUrl === "string" ? s.mediaUrl : undefined;
            const unsafeUrl = Boolean(rawMediaUrl && (rawMediaUrl.startsWith("blob:") || !isSafeMediaUrl(rawMediaUrl, true)));
            const copy = unsafeUrl
                ? { ...s, mediaUrl: undefined, mediaName: undefined, mediaType: "video" as const }
                : { ...s, ...(rawMediaUrl === undefined ? { mediaUrl: undefined } : {}) };
            if (Array.isArray(copy.subtitles)) copy.subtitles = sanitizeSubtitleList(copy.subtitles);
            if ("secondarySubtitles" in copy) delete (copy as Record<string, unknown>).secondarySubtitles;
            return copy;
        });
        const sceneIds = new Set(unique.map((s) => s.id));
        draft.scenes = unique.map((s) => {
            if (s.hookSourceSceneId !== undefined && (typeof s.hookSourceSceneId !== "string" || !sceneIds.has(s.hookSourceSceneId))) {
                const copy = { ...s };
                delete copy.hookSourceSceneId;
                return copy;
            }
            return s;
        });
        if (draft.scenes.length > 0 && draft.scenes.every((s) => s.hidden)) {
            const first = { ...draft.scenes[0]! };
            delete first.hidden;
            draft.scenes[0] = first;
        }
    }
    draft.keyframes = sanitizeHydratedKeyframes(draft.keyframes, draft.aspectRatio);
    const sanitizeCues = (cues: VideoDraft["starCues"]) => {
        if (!Array.isArray(cues)) return undefined;
        const valid = cues.filter((c) => Boolean(c) && typeof c === "object" && !Array.isArray(c) && typeof c.time === "number" && Number.isFinite(c.time));
        return valid.length ? valid.toSorted((a, b) => a.time - b.time) : undefined;
    };
    draft.starCues = sanitizeCues(draft.starCues);
    draft.sheenCues = sanitizeCues(draft.sheenCues);
    if (Array.isArray(draft.subtitles)) {
        draft.subtitles = sanitizeSubtitleList(draft.subtitles);
    }
    if ("secondarySubtitles" in draft) delete (draft as Record<string, unknown>).secondarySubtitles;
    return draft;
};
