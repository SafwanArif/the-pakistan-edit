import { clamp, createDefaultTimelineScenes, finiteOr } from "../utils/sceneTimeline";
import type { VideoAspectRatio } from "../config/omnichannel";
export type { VideoAspectRatio } from "../config/omnichannel";

// ---------------------------------------------------------------------------
// 1. Carousel Editorial Domain
// ---------------------------------------------------------------------------

export type HeadingScrimMode = "off" | "soft" | "deep";
export const DEFAULT_HEADING_SCRIM: HeadingScrimMode = "soft";

export interface SlideAsset {
    image?: string;
    imagePosX?: number;
    imagePosY?: number;
    imagePosY_Square?: number;
    imageZoom?: number;
    snapMode?: "height" | "width" | "grid";
    scrim?: HeadingScrimMode;
    imageWidth?: number;
    imageHeight?: number;
    imageCredit?: string;
    creditPrefix?: string;
}

export interface Draft extends SlideAsset {
    headline: string;
    category: string;
    summary?: string;
    sourceName?: string;
    sourcePrefix?: string;
    extraSlides: { heading: string; content: string; sourceName?: string; sourcePrefix?: string }[];
    slideAssets?: Record<number, SlideAsset>;
}

// ---------------------------------------------------------------------------
// 2. Video Timeline, Keyframes & Star Motion Domain
// ---------------------------------------------------------------------------

export type PostMode = "carousel" | "video";
export type VideoHeadlinePreset = "bottom" | "center" | "top";
export type PlaybackSyncProfile = "standard" | "keyframe-scrub" | "decoupled-audio-lock";
export type SubtitleFontId = "plus-jakarta" | "onest" | "dm-sans" | "geist" | "noto-nastaliq" | "noto-arabic";
export type SubtitleBackdropId = "pill" | "glass" | "shadow" | "none";
export type SubtitlePosition = "bottom" | "middle" | "high";
export type SubtitleColorId = "white" | "gold" | "green";
export type SubtitleGrowDirection = "up" | "down";
export type FadePresetMode = "auto" | "micro" | "editorial";
export type HeadingTransitionStyle = "lift" | "dissolve" | "cut";
export type StarSpinMode = "ccw" | "flag-tilt" | "cw-1x" | "cw-2x";
export type StarSequenceMode = "star-crescent" | "star-only" | "crescent-only";
export type StarHoldFeel = "drift" | "still";

export interface VideoFraming { zoom: number; posX: number; posY: number; panY?: number; }
export interface SubtitleSegment { id: string; start: number; end: number; text: string; translation?: string; speaker?: 1 | 2; }
export interface SubtitleTranslationStyle {
    gapPx?: number;
    fontSize?: number;
    font?: SubtitleFontId;
    backdrop?: SubtitleBackdropId;
    color?: SubtitleColorId;
    bold?: boolean;
}
export interface SecondarySubtitleTrack {
    enabled: boolean;
    subtitles: SubtitleSegment[];
    hideOnMaster?: boolean;
    position?: SubtitlePosition;
    offsetYByRatio?: Partial<Record<VideoAspectRatio, number>>;
    fontSize?: number;
    font?: SubtitleFontId;
    backdrop?: SubtitleBackdropId;
    color?: SubtitleColorId;
    bold?: boolean;
    grow?: SubtitleGrowDirection;
    speakerColor?: boolean;
    ignoreSafeZone?: boolean;
    translation?: SubtitleTranslationStyle;
}
export interface StarSpinCue { id: string; time: number; direction?: "ltr" | "rtl"; }
export interface VideoKeyframeState { time?: number; zoom: number; posX: number; posY?: number; panY?: number; }
export interface VideoKeyframeBase { id: string; time: number; zoom: number; posX: number; posY?: number; panY?: number; }
export type SmoothVideoKeyframe = VideoKeyframeBase & { easing?: "smooth"; pre?: never };
export type CutVideoKeyframe = VideoKeyframeBase & { easing: "snap"; pre?: VideoKeyframeState };
export type VideoKeyframe = SmoothVideoKeyframe | CutVideoKeyframe;

export interface SourceFrameIndex {
    mediaUrl: string; fps: number; nominalFps: number; fpsNum?: number; fpsDen?: number; startTime: number; duration: number;
    frameCount: number; cfr: boolean; keyframes: number[]; pts: number[];
    audioPeaks?: number[];
}

export interface DetectedCropRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface CropEdgeTrim {
    top?: number;
    bottom?: number;
    left?: number;
    right?: number;
}
export const MAX_CROP_EDGE_TRIM_PX = 32;

export const CROP_DETECT_VERSION = 2;
export const LONG_GOP_PROXY_THRESHOLD_SEC = 4;

export interface SourceMediaInfo {
    width: number; height: number; exactFps: number; nominalFps: number; fpsNum?: number; fpsDen?: number;
    videoCodec?: string; audioCodec?: string; hasAudio?: boolean;
    videoBitrate?: number; isHdr: boolean;
    audioSampleRate?: number; audioChannels?: number; audioDelaySec?: number; avDurationDeltaSec?: number;
    maxGopSec?: number; isVfr?: boolean; isFragmented?: boolean; moovBeforeMdat?: boolean;
    hasPreviewProxy?: boolean;
    container?: "mp4" | "mov" | "webm" | "mkv" | "unknown"; fileSize?: number;
    detectedCrop?: DetectedCropRect;
    cropDetectVersion?: number;
}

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

export interface TimelineScene {
    id: string; title: string; subtitle?: string; duration: number;
    mediaType?: "video" | "image"; mediaUrl?: string; mediaName?: string; mediaDuration?: number;
    mediaWidth?: number; mediaHeight?: number;
    sourceName?: string; creditName?: string; clipStartOffset?: number; exportLoopAnchorOffset?: number; hookSourceSceneId?: string;
    fadeOut?: boolean; fadeOutPreset?: FadePresetMode; fadeIn?: boolean; fadeInPreset?: FadePresetMode;
    headingStart?: number; headingEnd?: number; headingTransition?: HeadingTransitionStyle;
    showSubtitles?: boolean; shareHookText?: boolean; muteAudio?: boolean; hidden?: boolean;
    subtitles?: SubtitleSegment[]; secondarySubtitles?: SubtitleSegment[];
}

export const DEFAULT_OUTRO_CTA = "Follow @thePakistanEdit for verified institutional intelligence";
export const DEFAULT_OUTRO_PROMPT = "JOIN THE DISCUSSION IN THE COMMENTS";
export const MIN_OUTRO_DURATION_SEC = 2;
export const MAX_OUTRO_DURATION_SEC = 60;
export type OutroAudioFadePreset = "fade-1.5" | "fade-3" | "hard";

export interface VideoDraft {
    videoUrl: string; videoName?: string; videoDuration?: number; sourceFps?: number;
    sourceFrameLogUrl?: string; sourceFrameIndex?: SourceFrameIndex; sourceKeyframeTimes?: number[]; sourceMediaInfo?: SourceMediaInfo;
    cropBlackBars?: boolean;
    cropBarTrim?: CropEdgeTrim;
    category: string; headline: string; subtitle?: string;
    sourceName?: string; sourcePrefix?: string; creditName?: string; creditPrefix?: string;
    aspectRatio: VideoAspectRatio; headlinePreset: VideoHeadlinePreset;
    headingPresets?: Partial<Record<VideoAspectRatio, VideoHeadlinePreset>>;
    headingOffsetYByRatio?: Partial<Record<VideoAspectRatio, number>>;
    headingScrim?: HeadingScrimMode;
    defaultFramingByRatio?: Partial<Record<VideoAspectRatio, VideoFraming>>;
    volume?: number; isMuted?: boolean; normalizeAudio?: boolean;
    gradeGamma?: number; gradeContrast?: number; gradeSaturation?: number;
    gradeSharpenMode?: VideoSharpenMode; gradeSharpen?: number;
    enableOutro: boolean; outroDuration: number; outroCta?: string; outroPrompt?: string; outroKicker?: string; outroFiledUnder?: string; outroSheen?: boolean; outroSheenDirection?: "ltr" | "rtl"; outroAudioCarry?: boolean; outroAudioFade?: OutroAudioFadePreset; outroAudioDuration?: number;
    scenes: TimelineScene[]; keyframes?: VideoKeyframe[]; subtitles?: SubtitleSegment[];
    showSubtitles?: boolean; subtitlePosition?: SubtitlePosition;
    subtitleOffsetYByRatio?: Partial<Record<VideoAspectRatio, number>>;
    subtitleFontSize?: number; subtitleFont?: SubtitleFontId; subtitleBackdrop?: SubtitleBackdropId; subtitleColor?: SubtitleColorId; subtitleBold?: boolean; subtitleGrow?: SubtitleGrowDirection; subtitleSpeakerColor?: boolean; subtitleIgnoreSafeZone?: boolean;
    subtitleTranslation?: SubtitleTranslationStyle;
    secondarySubtitles?: SecondarySubtitleTrack;
    enableMotion?: boolean; enableLogo?: boolean; motionWordmark?: boolean; motionText?: boolean; showProgressBar?: boolean; progressBarAnchor?: "footage" | "canvas";
    starCues?: StarSpinCue[]; sheenCues?: StarSpinCue[]; sheenDirection?: "ltr" | "rtl"; starMorphDuration?: number; starHoldDuration?: number; starScale?: number;
    starSpinMode?: StarSpinMode; starSequence?: StarSequenceMode; starHoldFeel?: StarHoldFeel;
    enableAmbientBlur?: boolean;
}

// ---------------------------------------------------------------------------
// 3. Framing Helpers, Constants, Barrel Re-Exports & Draft Factories
// ---------------------------------------------------------------------------

export const getVideoHeadingPreset = (
    draft: Pick<VideoDraft, "headlinePreset" | "headingPresets">, aspectRatio: VideoAspectRatio
): VideoHeadlinePreset => draft.headingPresets?.[aspectRatio] ?? draft.headlinePreset ?? "bottom";

export const resolveHeadingScrim = (mode?: HeadingScrimMode): HeadingScrimMode =>
    mode === "off" || mode === "deep" ? mode : DEFAULT_HEADING_SCRIM;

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

export const getDefaultSubtitleFontSize = (aspectRatio?: VideoAspectRatio): number => (aspectRatio === "9:16" ? 48 : 42);

/** Resolves a finite, positive subtitle CSS font size with aspect-ratio default fallback. */
export const resolveSubtitleFontSize = (draft: Pick<VideoDraft, "aspectRatio" | "subtitleFontSize">): number => {
    const raw = draft.subtitleFontSize;
    return raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : getDefaultSubtitleFontSize(draft.aspectRatio);
};

/** Computes 4:5 vertical top offset in px from `posY` (`100` = top of canvas, `50` = vertical center, `0` = bottom). */
export const getTopBoxOffsetY = (posY: number | undefined, canvasHeight: number, boxHeight: number): number => {
    const maxTop = Math.max(0, finiteOr(canvasHeight, 0) - finiteOr(boxHeight, 0));
    return ((100 - clamp(finiteOr(posY, 100), 0, 100)) / 100) * maxTop;
};

export const SUBTITLE_COLOR_OPTIONS = {
    white: { label: "White", cssColor: "#FFFFFF", assBgr: "&H00FFFFFF" },
    gold: { label: "Gold", cssColor: "#D1A84B", assBgr: "&H004BA8D1" },
    green: { label: "Green", cssColor: "#4EB068", assBgr: "&H0068B04E" },
} as const satisfies Record<SubtitleColorId, { label: string; cssColor: string; assBgr: string }>;

export const SUBTITLE_BACKDROP_OPTIONS = {
    shadow: { label: "Floating Shadow" },
    pill: { label: "Solid Pill" },
    glass: { label: "Glass Tint" },
    none: { label: "No Backdrop" },
} as const satisfies Record<SubtitleBackdropId, { label: string }>;

export const SUBTITLE_FONT_OPTIONS = {
    "plus-jakarta": {
        label: "Plus Jakarta Sans",
        cssFamily: "var(--font-plus-jakarta), var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), sans-serif",
        assName: "Plus Jakarta Sans",
        assRegularName: "Plus Jakarta Sans Medium",
        assScale: 1.26,
        assRegularScale: 1.26,
    },
    onest: {
        label: "Onest",
        cssFamily: "var(--font-onest), var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), sans-serif",
        assName: "Onest",
        assRegularName: "Onest Medium",
        assScale: 1.275,
        assRegularScale: 1.275,
    },
    "dm-sans": {
        label: "DM Sans",
        cssFamily: "var(--font-dm-sans), var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), sans-serif",
        assName: "DM Sans",
        assRegularName: "DM Sans Medium",
        assScale: 1.302,
        assRegularScale: 1.302,
    },
    geist: {
        label: "Geist",
        cssFamily: "var(--font-geist-sans), var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), sans-serif",
        assName: "Geist",
        assRegularName: "Geist Medium",
        assScale: 1.3,
        assRegularScale: 1.3,
    },
    "noto-nastaliq": {
        label: "Noto Nastaliq Urdu",
        cssFamily: "var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), var(--font-plus-jakarta), sans-serif",
        assName: "Noto Nastaliq Urdu",
        assScale: 2.5,
        assRegularScale: 2.5,
    },
    "noto-arabic": {
        label: "Noto Sans Arabic",
        cssFamily: "var(--font-noto-sans-arabic), var(--font-plus-jakarta), sans-serif",
        assName: "Noto Sans Arabic",
        assScale: 2.169,
        assRegularScale: 2.169,
    },
} as const satisfies Record<SubtitleFontId, { label: string; cssFamily: string; assName: string; assRegularName?: string; assScale: number; assRegularScale: number }>;

export type VideoGradePresetId = "original" | "mobile-pop" | "custom";
export type VideoSharpenMode = "off" | "auto" | "custom";
export type VideoResolutionTier = "4k" | "1080p" | "720p" | "sd" | "unknown";

export const VIDEO_GRADE_BOUNDS = {
    gamma: { min: 75, max: 130, default: 100 },
    contrast: { min: 75, max: 130, default: 100 },
    saturation: { min: 0, max: 150, default: 100 },
} as const;

export const VIDEO_GRADE_PRESETS = [
    {
        id: "original" as const,
        label: "ORIGINAL",
        gradeGamma: 100,
        gradeContrast: 100,
        gradeSaturation: 100,
        title: "Original untouched footage (100% / 100% / 100%)",
    },
    {
        id: "mobile-pop" as const,
        label: "MOBILE POP",
        gradeGamma: 106,
        gradeContrast: 105,
        gradeSaturation: 106,
        title: "Mobile Pop: subtle midtone lift (+6%), contrast (+5%), and saturation (+6%) for TikTok/Reels feeds",
    },
] as const;

export interface ResolvedVideoGrade {
    gammaPct: number;
    contrastPct: number;
    saturationPct: number;
    gamma: number;
    contrast: number;
    saturation: number;
    isNeutral: boolean;
}

/** Resolves clamped integer percentages and normalized FFmpeg/SVG multipliers for master colour grading. */
export const resolveVideoGrade = (
    draft: Pick<VideoDraft, "gradeGamma" | "gradeContrast" | "gradeSaturation">
): ResolvedVideoGrade => {
    const gammaPct = Math.round(clamp(finiteOr(draft.gradeGamma, VIDEO_GRADE_BOUNDS.gamma.default), VIDEO_GRADE_BOUNDS.gamma.min, VIDEO_GRADE_BOUNDS.gamma.max));
    const contrastPct = Math.round(clamp(finiteOr(draft.gradeContrast, VIDEO_GRADE_BOUNDS.contrast.default), VIDEO_GRADE_BOUNDS.contrast.min, VIDEO_GRADE_BOUNDS.contrast.max));
    const saturationPct = Math.round(clamp(finiteOr(draft.gradeSaturation, VIDEO_GRADE_BOUNDS.saturation.default), VIDEO_GRADE_BOUNDS.saturation.min, VIDEO_GRADE_BOUNDS.saturation.max));
    return {
        gammaPct,
        contrastPct,
        saturationPct,
        gamma: gammaPct / 100,
        contrast: contrastPct / 100,
        saturation: saturationPct / 100,
        isNeutral: gammaPct === 100 && contrastPct === 100 && saturationPct === 100,
    };
};

/** Classifies a draft's resolved colour grade into a known preset or `"custom"`. */
export const getVideoGradePresetId = (
    draft: Pick<VideoDraft, "gradeGamma" | "gradeContrast" | "gradeSaturation">
): VideoGradePresetId => {
    const grade = resolveVideoGrade(draft);
    if (grade.isNeutral) return "original";
    if (grade.gammaPct === 106 && grade.contrastPct === 105 && grade.saturationPct === 106) return "mobile-pop";
    return "custom";
};

export const VIDEO_SHARPEN_BOUNDS = { min: 0, max: 60, default: 0 } as const;

export interface ResolvedVideoSharpen {
    mode: VideoSharpenMode;
    tier: VideoResolutionTier;
    pct: number;
    casStrength: number;
    denoiseFilter: string | null;
    isActive: boolean;
}

/** Classifies a video's resolution tier from its short side so landscape & portrait clips align cleanly. */
export const classifyVideoResolutionTier = (width?: number, height?: number): VideoResolutionTier => {
    if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return "unknown";
    }
    const shortSide = Math.min(width, height);
    if (shortSide > 1080) return "4k";
    if (shortSide > 720) return "1080p";
    if (shortSide > 480) return "720p";
    return "sd";
};

/** Resolves 2027 Contrast Adaptive Sharpening (`cas`) + pre-scale `hqdn3d` denoise for `≤720p` clips. */
export const resolveVideoSharpen = (
    draft: Pick<VideoDraft, "gradeSharpenMode" | "gradeSharpen">,
    srcWidth?: number,
    srcHeight?: number
): ResolvedVideoSharpen => {
    const mode: VideoSharpenMode = draft.gradeSharpenMode === "auto" || draft.gradeSharpenMode === "custom" ? draft.gradeSharpenMode : "off";
    const tier = classifyVideoResolutionTier(srcWidth, srcHeight);
    if (mode === "off") return { mode, tier, pct: 0, casStrength: 0, denoiseFilter: null, isActive: false };

    if (mode === "auto") {
        if (tier === "1080p") return { mode, tier, pct: 22, casStrength: 0.22, denoiseFilter: null, isActive: true };
        if (tier === "720p") return { mode, tier, pct: 35, casStrength: 0.35, denoiseFilter: "hqdn3d=1.2:1.2:3:3", isActive: true };
        if (tier === "sd") return { mode, tier, pct: 45, casStrength: 0.45, denoiseFilter: "hqdn3d=2.0:1.5:4:4", isActive: true };
        return { mode, tier, pct: 0, casStrength: 0, denoiseFilter: null, isActive: false };
    }

    const pct = Math.round(clamp(finiteOr(draft.gradeSharpen, 0), VIDEO_SHARPEN_BOUNDS.min, VIDEO_SHARPEN_BOUNDS.max));
    if (pct <= 0) return { mode, tier, pct: 0, casStrength: 0, denoiseFilter: null, isActive: false };
    const denoiseFilter = tier === "sd" ? "hqdn3d=2.0:1.5:4:4" : (tier === "720p" ? "hqdn3d=1.2:1.2:3:3" : null);
    return { mode, tier, pct, casStrength: pct / 100, denoiseFilter, isActive: true };
};

const isLowResTier = (tier: VideoResolutionTier): boolean => tier === "1080p" || tier === "720p" || tier === "sd";

/** True when Master or any visible custom-video angle card is `≤1080p`. */
export const hasLowResVideoClip = (draft: Pick<VideoDraft, "sourceMediaInfo" | "scenes">): boolean => {
    if (isLowResTier(classifyVideoResolutionTier(draft.sourceMediaInfo?.width, draft.sourceMediaInfo?.height))) {
        return true;
    }
    const scenes = draft.scenes || [];
    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        if (!sc || sc.hidden || (sc.mediaType || "video") !== "video") continue;
        if (isLowResTier(classifyVideoResolutionTier(sc.mediaWidth, sc.mediaHeight))) return true;
    }
    return false;
};

export * from "../utils/mediaClock";
export * from "../utils/sceneTimeline";
export * from "../utils/videoTimeline";
export * from "../utils/subtitleTimeline";
export * from "../utils/subtitleEditorial";
export * from "../utils/starMorphMath";

export const createDefaultDraft = (): Draft => ({
    headline: "", category: "ECONOMY", summary: "", sourceName: "", sourcePrefix: "SOURCE:",
    image: "", imagePosX: 50, imagePosY: 50, imageZoom: 100, snapMode: "height",
    imageCredit: "", creditPrefix: "PHOTO:",
    extraSlides: [{ heading: "", content: "", sourceName: "", sourcePrefix: "SOURCE:" }],
    slideAssets: {},
});

export const createDefaultVideoDraft = (): VideoDraft => {
    const scenes = createDefaultTimelineScenes();
    return {
        videoUrl: "", videoName: "", category: "BREAKING",
        headline: scenes[0]?.title || "", subtitle: scenes[0]?.subtitle || "",
        sourceName: "", sourcePrefix: "SOURCE:", creditName: "", creditPrefix: "CREDIT:",
        aspectRatio: "9:16", headlinePreset: "bottom",
        defaultFramingByRatio: {
            "9:16": { zoom: 100, posX: 50, posY: 100 },
            "4:5": { zoom: 0, posX: 50, posY: 50 },
            "16:9": { zoom: 100, posX: 50, posY: 100 },
        },
        volume: 1, isMuted: false, normalizeAudio: true,
        enableOutro: true, outroDuration: 5, outroCta: DEFAULT_OUTRO_CTA, outroPrompt: DEFAULT_OUTRO_PROMPT,
        enableAmbientBlur: true, enableLogo: true,
        starCues: [{ id: "star-0", time: 0 }],
        starMorphDuration: 0.45, starHoldDuration: 0.5, starScale: 100,
        starSpinMode: "ccw", starSequence: "star-crescent", starHoldFeel: "drift",
        scenes, keyframes: [],
    };
};

export const getSceneRoleColor = (idx: number, isReHook: boolean, isSetup: boolean): string =>
    idx === 0 ? "var(--ui-accent)" : isReHook ? "var(--ui-indicator)" : isSetup ? "var(--ui-pre)" : "#a78bfa";

export const getSlideCount = (draft: Draft): number => {
    const count = draft.summary?.trim() ? 2 : 1;
    if (Array.isArray(draft.extraSlides)) {
        for (let i = draft.extraSlides.length - 1; i >= 0; i--) {
            const slide = draft.extraSlides[i];
            if (slide?.content?.trim() || slide?.heading?.trim()) return Math.max(count, i + 3);
        }
    }
    return count;
};
