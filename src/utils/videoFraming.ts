import type {
    DetectedCropRect,
    VideoAspectRatio,
    VideoDraft,
    VideoFraming,
    VideoHeadlinePreset,
    VideoKeyframe,
} from "../types/news";
import { resolveHeadingScrim, type HeadingScrimMode } from "../types/carousel";
import { clamp, finiteOr } from "./primitives";

export const MAX_CROP_EDGE_TRIM_PX = 32;

/** Returns validated active crop rect when virtual black-bar cropping is enabled and smaller than source dims. */
export const getActiveSourceCrop = (
    draft: Pick<VideoDraft, "cropBlackBars" | "cropBarTrim" | "sourceMediaInfo">
): DetectedCropRect | undefined => {
    if (!draft.cropBlackBars) return undefined;
    const info = draft.sourceMediaInfo;
    const crop = info?.detectedCrop;
    if (!info || !crop || info.width <= 0 || info.height <= 0) return undefined;
    if (crop.width < 64 || crop.height < 64 || crop.x < 0 || crop.y < 0) return undefined;
    if (crop.x + crop.width > info.width || crop.y + crop.height > info.height) return undefined;
    if (crop.width >= info.width && crop.height >= info.height) return undefined;

    const trim = draft.cropBarTrim;
    if (!trim) return crop;
    const clampTrim = (v: number | undefined) => clamp(Math.round(finiteOr(v, 0)), 0, MAX_CROP_EDGE_TRIM_PX);
    const l = clampTrim(trim.left);
    const r = clampTrim(trim.right);
    const t = clampTrim(trim.top);
    const b = clampTrim(trim.bottom);
    if (l === 0 && r === 0 && t === 0 && b === 0) return crop;

    const availW = Math.max(0, crop.width - 64);
    const availH = Math.max(0, crop.height - 64);
    const safeL = Math.min(l, availW);
    const safeR = Math.min(r, availW - safeL);
    const safeT = Math.min(t, availH);
    const safeB = Math.min(b, availH - safeT);
    const x = crop.x + safeL;
    const y = crop.y + safeT;
    const width = crop.width - safeL - safeR;
    const height = crop.height - safeT - safeB;
    if (width < 64 || height < 64 || x + width > info.width || y + height > info.height) return crop;
    return { x, y, width, height };
};

export const getVideoHeadingPreset = (
    draft: Pick<VideoDraft, "headlinePreset" | "headingPresets">, aspectRatio: VideoAspectRatio
): VideoHeadlinePreset => draft.headingPresets?.[aspectRatio] ?? draft.headlinePreset ?? "bottom";

export const getVideoHeadingScrim = (draft: Pick<VideoDraft, "headingScrim">): HeadingScrimMode =>
    resolveHeadingScrim(draft.headingScrim);

const HEADING_OFFSET_Y_BOUNDS: Record<VideoAspectRatio, Record<VideoHeadlinePreset, { min: number; max: number }>> = {
    "4:5": {
        top: { min: -220, max: 40 },
        center: { min: -200, max: 200 },
        bottom: { min: -45, max: 220 },
    },
    "9:16": {
        top: { min: -240, max: 140 },
        center: { min: -200, max: 200 },
        bottom: { min: -200, max: 240 },
    },
    "16:9": {
        top: { min: -160, max: 100 },
        center: { min: -100, max: 100 },
        bottom: { min: -55, max: 180 },
    },
};

/** Safe-zone vertical offset bounds (px, positive moves heading UP, negative moves DOWN) per aspect ratio and anchor preset. */
export const getHeadingOffsetBounds = (
    aspectRatio: VideoAspectRatio,
    preset: VideoHeadlinePreset
): { min: number; max: number } => HEADING_OFFSET_Y_BOUNDS[aspectRatio][preset];

/** Resolves clamped integer vertical heading offset (px) for the active aspect ratio (0 = default preset anchor). */
export const getVideoHeadingOffsetY = (
    draft: Pick<VideoDraft, "headlinePreset" | "headingPresets" | "headingOffsetYByRatio">,
    aspectRatio: VideoAspectRatio
): number => {
    const raw = draft.headingOffsetYByRatio?.[aspectRatio];
    if (raw === undefined || !Number.isFinite(raw)) return 0;
    const { min, max } = getHeadingOffsetBounds(aspectRatio, getVideoHeadingPreset(draft, aspectRatio));
    return Math.round(clamp(raw, min, max));
};

export const getDefaultVideoFraming = (
    draft: Pick<VideoDraft, "aspectRatio" | "defaultFramingByRatio">,
    aspectRatio: VideoAspectRatio = draft.aspectRatio
): VideoFraming => {
    const stored = draft.defaultFramingByRatio?.[aspectRatio];
    const rawZoom = finiteOr(stored?.zoom, aspectRatio === "4:5" ? 0 : 100);
    return {
        zoom: clamp(rawZoom, aspectRatio === "4:5" ? 0 : 100, 200),
        posX: clamp(finiteOr(stored?.posX, 50), 0, 100),
        posY: clamp(finiteOr(stored?.posY, aspectRatio === "4:5" ? 50 : 100), 0, 100),
        ...(stored?.panY !== undefined ? { panY: clamp(finiteOr(stored.panY, 50), 0, 100) } : {}),
    };
};

/** Returns true when a 4:5 zoom value is below 100% (exposing top/bottom letterbox margins). */
export const is45LetterboxZoom = (aspectRatio: VideoAspectRatio, zoom: number | undefined): boolean =>
    aspectRatio === "4:5" && Math.round(finiteOr(zoom, 0)) < 100;

/** Returns true only when a 4:5 timeline can expose top/bottom letterbox margins (< 100% zoom). */
export const has45LetterboxFraming = (
    draft: Pick<VideoDraft, "aspectRatio" | "defaultFramingByRatio" | "keyframes">
): boolean => {
    if (draft.aspectRatio !== "4:5") return false;
    const kfs = draft.keyframes;
    const hasStartKeyframe = Boolean(kfs?.some((kf) => Number.isFinite(kf.time) && kf.time <= 0));
    if (!hasStartKeyframe && is45LetterboxZoom("4:5", getDefaultVideoFraming(draft, "4:5").zoom)) return true;
    return Boolean(kfs?.some((kf) =>
        is45LetterboxZoom("4:5", kf.zoom)
        || (kf.easing === "snap" && kf.time > 0 && kf.pre !== undefined && is45LetterboxZoom("4:5", kf.pre.zoom))
    ));
};

/** Switches target aspect ratio while preserving per-ratio default framing and migrating POST/PRE keyframe states. */
export const switchVideoAspectRatio = (draft: VideoDraft, nextRatio: VideoAspectRatio): VideoDraft => {
    if (draft.aspectRatio === nextRatio) return draft;
    const was45 = draft.aspectRatio === "4:5", isNext45 = nextRatio === "4:5";
    const framingByRatio: Partial<Record<VideoAspectRatio, VideoFraming>> = {
        ...draft.defaultFramingByRatio,
        [draft.aspectRatio]: getDefaultVideoFraming(draft, draft.aspectRatio),
    };
    const nextFraming = getDefaultVideoFraming({ ...draft, defaultFramingByRatio: framingByRatio }, nextRatio);
    const migrateZoom = (z: number): number => {
        const safeZ = finiteOr(z, was45 ? 0 : 100);
        if (was45 && !isNext45) return safeZ > 100 ? Math.min(200, safeZ) : 100;
        if (!was45 && isNext45) return safeZ > 100 ? Math.min(200, safeZ) : 0;
        return clamp(safeZ, 100, 200);
    };
    const nextKeyframes = draft.keyframes?.map((kf): VideoKeyframe => {
        const nextZoom = migrateZoom(kf.zoom);
        const nextPosY = is45LetterboxZoom(nextRatio, nextZoom) ? finiteOr(kf.posY, 50) : undefined;
        if (kf.easing === "snap") {
            const nextPre = kf.pre ? (() => {
                const preZoom = migrateZoom(kf.pre.zoom);
                return { ...kf.pre, zoom: preZoom, posY: is45LetterboxZoom(nextRatio, preZoom) ? finiteOr(kf.pre.posY, 50) : undefined };
            })() : undefined;
            return { ...kf, zoom: nextZoom, posY: nextPosY, pre: nextPre };
        }
        return { ...kf, zoom: nextZoom, posY: nextPosY };
    });
    return {
        ...draft, aspectRatio: nextRatio,
        defaultFramingByRatio: { ...framingByRatio, [nextRatio]: nextFraming },
        keyframes: nextKeyframes,
    };
};

/** Computes 4:5 vertical top offset in px from `posY` (`100` = top of canvas, `50` = vertical center, `0` = bottom). */
export const getTopBoxOffsetY = (posY: number | undefined, canvasHeight: number, boxHeight: number): number => {
    const maxTop = Math.max(0, finiteOr(canvasHeight, 0) - finiteOr(boxHeight, 0));
    return ((100 - clamp(finiteOr(posY, 100), 0, 100)) / 100) * maxTop;
};
