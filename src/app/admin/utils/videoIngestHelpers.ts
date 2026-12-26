import {
    createDefaultVideoDraft,
    DEFAULT_OUTRO_CTA,
    ensureUniqueSceneIds,
    getDefaultVideoFraming,
    resolveHookLinkedScene,
    type SourceMediaInfo,
    type SubtitleSegment,
    type VideoAspectRatio,
    type VideoDraft,
    type VideoFraming,
} from "@/types/news";
import { sanitizeHydratedKeyframes } from "@/utils/videoKeyframes";
import { isSafeMediaUrl } from "./domUtils";
import { postFormDataNdjson } from "./ndjsonStream";

const LEGACY_DEFAULT_OUTRO_CTA = "FOLLOW @THEPAKISTANEDIT FOR VERIFIED INSTITUTIONAL INTELLIGENCE";

/** Clears clip-specific state (subtitles, keyframes, star cues, master clipStartOffsets, probe metadata) when loading a new video. */
export const resetClipBoundFields = (draft: VideoDraft): VideoDraft => {
    const scenes = draft.scenes || [];
    const hasCustomSecondary = scenes.some((s) => Boolean(s.mediaUrl && s.secondarySubtitles?.length));
    return {
        ...draft,
        subtitles: [],
        secondarySubtitles: draft.secondarySubtitles && hasCustomSecondary
            ? { ...draft.secondarySubtitles, subtitles: [] }
            : undefined,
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
        const rawId = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `sub-${idx + 1}`;
        let id = rawId;
        let suffix = 2;
        while (seenSubIds.has(id)) id = `${rawId}-${suffix++}`;
        seenSubIds.add(id);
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
    savedDraft: Omit<Partial<VideoDraft>, "aspectRatio"> & { aspectRatio?: VideoAspectRatio | "1:1"; zoom?: number; posX?: number; posY?: number },
    baseDraft: VideoDraft = createDefaultVideoDraft()
): VideoDraft => {
    const { zoom: legacyZoom, posX: legacyPosX, posY: legacyPosY, ...restSaved } = savedDraft;
    const rawRatio = savedDraft.aspectRatio === "1:1" ? "16:9" : savedDraft.aspectRatio;
    const validRatio: VideoAspectRatio = rawRatio === "4:5" || rawRatio === "9:16" || rawRatio === "16:9"
        ? rawRatio
        : baseDraft.aspectRatio;
    const draft: VideoDraft = {
        ...baseDraft,
        ...restSaved,
        videoUrl: typeof restSaved.videoUrl === "string" ? restSaved.videoUrl : "",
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
    if (draft.outroCta === LEGACY_DEFAULT_OUTRO_CTA) {
        draft.outroCta = DEFAULT_OUTRO_CTA;
    }
    const defaultFramingByRatio: Partial<Record<VideoAspectRatio, VideoFraming>> = {
        ...baseDraft.defaultFramingByRatio,
        ...(savedDraft.defaultFramingByRatio && typeof savedDraft.defaultFramingByRatio === "object" && !Array.isArray(savedDraft.defaultFramingByRatio)
            ? savedDraft.defaultFramingByRatio
            : {}),
    };
    const hasLegacyFraming = legacyZoom !== undefined || legacyPosX !== undefined || legacyPosY !== undefined;
    if (!savedDraft.defaultFramingByRatio?.[draft.aspectRatio] && hasLegacyFraming) {
        const base = getDefaultVideoFraming(baseDraft, draft.aspectRatio);
        defaultFramingByRatio[draft.aspectRatio] = {
            zoom: legacyZoom ?? base.zoom,
            posX: legacyPosX ?? base.posX,
            posY: legacyPosY ?? base.posY,
        };
    }
    draft.defaultFramingByRatio = defaultFramingByRatio;
    draft.sourceFrameLogUrl = typeof draft.sourceFrameLogUrl === "string" ? normalizeFrameLogUrl(draft.sourceFrameLogUrl) : undefined;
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
            if (Array.isArray(copy.secondarySubtitles)) copy.secondarySubtitles = sanitizeSubtitleList(copy.secondarySubtitles);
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
    if (draft.secondarySubtitles && Array.isArray(draft.secondarySubtitles.subtitles)) {
        draft.secondarySubtitles = {
            ...draft.secondarySubtitles,
            subtitles: sanitizeSubtitleList(draft.secondarySubtitles.subtitles),
        };
    }
    return draft;
};
