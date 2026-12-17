import {
    createDefaultVideoDraft,
    DEFAULT_OUTRO_CTA,
    ensureUniqueSceneIds,
    getDefaultVideoFraming,
    LEGACY_DEFAULT_OUTRO_CTA,
    type SourceMediaInfo,
    type VideoAspectRatio,
    type VideoDraft,
    type VideoFraming,
} from "@/types/news";
import { revokeBlobUrl } from "@/utils/idUtils";
import { sanitizeHydratedKeyframes } from "@/utils/videoKeyframes";
import { postFormDataNdjson } from "./ndjsonStream";

/** Clears clip-specific state (subtitles, keyframes, star cues, master clipStartOffsets, probe metadata) when loading a new video. */
export const resetClipBoundFields = (draft: VideoDraft): VideoDraft => ({
    ...draft,
    subtitles: [],
    secondarySubtitles: undefined,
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
    scenes: (draft.scenes || []).map((s) => {
        if (s.mediaUrl || s.clipStartOffset === undefined) return s;
        const copy = { ...s };
        delete copy.clipStartOffset;
        return copy;
    }),
});

export const revokeDraftBlobUrls = (draft: VideoDraft): void => {
    revokeBlobUrl(draft.videoUrl);
    for (const s of draft.scenes || []) revokeBlobUrl(s.mediaUrl);
};

/** Migrates legacy `/api/video/ingest/frame-index?name=...` URLs to the active `?frameIndex=...` route. */
const normalizeFrameLogUrl = (raw?: string): string | undefined => {
    if (!raw || !URL.canParse(raw, "http://localhost")) return raw;
    const parsed = new URL(raw, "http://localhost");
    if (parsed.pathname === "/api/video/ingest/frame-index") {
        const name = parsed.searchParams.get("name");
        return name ? `/api/video/ingest?frameIndex=${encodeURIComponent(name)}` : undefined;
    }
    return raw;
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

export const inferAspectRatioFromDimensions = (width?: number, height?: number): VideoAspectRatio | null => {
    if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null;
    }
    if (height / width >= 1.5) return "9:16";
    if (width / height >= 1.5) return "16:9";
    return "4:5";
};

export const probeVideoMetadata = (
    url: string,
    signal?: AbortSignal
): Promise<{ aspectRatio: VideoAspectRatio; duration: number } | null> =>
    new Promise((resolve) => {
        if (!url || signal?.aborted) { resolve(null); return; }
        const vid = document.createElement("video");
        vid.preload = "metadata";
        vid.muted = true;
        vid.playsInline = true;
        const timeoutSignal = AbortSignal.timeout(8000);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        let settled = false;
        const finish = (result: { aspectRatio: VideoAspectRatio; duration: number } | null) => {
            if (settled) return;
            settled = true;
            combinedSignal.removeEventListener("abort", onAbort);
            vid.onloadedmetadata = null;
            vid.onerror = null;
            vid.removeAttribute("src");
            vid.load();
            resolve(result);
        };
        const onAbort = () => finish(null);
        if (combinedSignal.aborted) { finish(null); return; }
        combinedSignal.addEventListener("abort", onAbort, { once: true });
        vid.onloadedmetadata = () => {
            const aspectRatio: VideoAspectRatio = inferAspectRatioFromDimensions(vid.videoWidth, vid.videoHeight) ?? "4:5";
            const duration = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 60;
            finish({ aspectRatio, duration });
        };
        vid.onerror = () => finish(null);
        vid.src = url;
    });

/** Normalizes hydrated IndexedDB drafts by restoring missing/duplicate scenes and sorting keyframes and star cues ascending by time. */
export const normalizeHydratedVideoDraft = (
    savedDraft: Omit<Partial<VideoDraft>, "aspectRatio"> & { aspectRatio?: VideoAspectRatio | "1:1" },
    baseDraft: VideoDraft = createDefaultVideoDraft()
): VideoDraft => {
    const draft: VideoDraft = {
        ...baseDraft,
        ...savedDraft,
        aspectRatio: savedDraft.aspectRatio === "1:1" ? "16:9" : (savedDraft.aspectRatio ?? baseDraft.aspectRatio),
    };
    if (draft.outroCta === LEGACY_DEFAULT_OUTRO_CTA) {
        draft.outroCta = DEFAULT_OUTRO_CTA;
    }
    const defaultFramingByRatio: Partial<Record<VideoAspectRatio, VideoFraming>> = {
        ...baseDraft.defaultFramingByRatio,
        ...savedDraft.defaultFramingByRatio,
    };
    const hasLegacyFraming = savedDraft.zoom !== undefined || savedDraft.posX !== undefined || savedDraft.posY !== undefined;
    if (!savedDraft.defaultFramingByRatio?.[draft.aspectRatio] && hasLegacyFraming) {
        const base = getDefaultVideoFraming(baseDraft, draft.aspectRatio);
        defaultFramingByRatio[draft.aspectRatio] = {
            zoom: savedDraft.zoom ?? base.zoom,
            posX: savedDraft.posX ?? base.posX,
            posY: savedDraft.posY ?? base.posY,
        };
    }
    draft.defaultFramingByRatio = defaultFramingByRatio;
    delete draft.zoom;
    delete draft.posX;
    delete draft.posY;
    draft.sourceFrameLogUrl = normalizeFrameLogUrl(draft.sourceFrameLogUrl);
    if (!Array.isArray(draft.scenes) || draft.scenes.length === 0) {
        draft.scenes = baseDraft.scenes;
    } else {
        draft.scenes = ensureUniqueSceneIds(draft.scenes).map((s) =>
            s.mediaUrl?.startsWith("blob:")
                ? { ...s, mediaUrl: undefined, mediaName: undefined, mediaType: "video" }
                : s
        );
    }
    draft.keyframes = sanitizeHydratedKeyframes(draft.keyframes, draft.aspectRatio);
    draft.starCues = Array.isArray(draft.starCues) && draft.starCues.length
        ? draft.starCues.toSorted((a, b) => a.time - b.time)
        : undefined;
    draft.sheenCues = Array.isArray(draft.sheenCues) && draft.sheenCues.length
        ? draft.sheenCues.toSorted((a, b) => a.time - b.time)
        : undefined;
    if (Array.isArray(draft.subtitles)) {
        const seenSubIds = new Set<string>();
        draft.subtitles = draft.subtitles
            .filter((s) => s && typeof s === "object" && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > Math.max(0, s.start))
            .map((s, idx) => {
                const rawId = typeof s.id === "string" && s.id.trim() ? s.id.trim() : `sub-${idx + 1}`;
                let id = rawId;
                let suffix = 2;
                while (seenSubIds.has(id)) id = `${rawId}-${suffix++}`;
                seenSubIds.add(id);
                return {
                    id,
                    start: Math.max(0, s.start),
                    end: s.end,
                    text: typeof s.text === "string" ? s.text : "",
                    ...(s.speaker === 1 || s.speaker === 2 ? { speaker: s.speaker } : {}),
                };
            })
            .toSorted((a, b) => a.start - b.start);
    }
    return draft;
};
