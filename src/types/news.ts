import { createDefaultTimelineScenes } from "../utils/sceneTimeline";
import type { VideoAspectRatio } from "../config/omnichannel";
import { DEFAULT_HEADING_SCRIM, type HeadingScrimMode } from "./carousel";

export type { VideoAspectRatio } from "../config/omnichannel";
export {
    DEFAULT_HEADING_SCRIM,
    createDefaultDraft,
    getSlideCount,
    resolveHeadingScrim,
    type Draft,
    type HeadingScrimMode,
    type PostMode,
    type SlideAsset,
} from "./carousel";

// ---------------------------------------------------------------------------
// Video Timeline, Keyframes & Star Motion Domain Types
// ---------------------------------------------------------------------------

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
export type VideoGradePresetId = "original" | "mobile-pop" | "custom";
export type VideoSharpenMode = "off" | "auto" | "custom";
export type VideoResolutionTier = "4k" | "1080p" | "720p" | "sd" | "unknown";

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
export type CutVideoKeyframe = VideoKeyframeBase & { easing?: "snap"; pre?: VideoKeyframeState };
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

export const getDefaultSubtitleFontSize = (aspectRatio?: VideoAspectRatio): number => (aspectRatio === "9:16" ? 48 : 42);

/** Resolves a finite, positive subtitle CSS font size with aspect-ratio default fallback. */
export const resolveSubtitleFontSize = (draft: Pick<VideoDraft, "aspectRatio" | "subtitleFontSize">): number => {
    const raw = draft.subtitleFontSize;
    return raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : getDefaultSubtitleFontSize(draft.aspectRatio);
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
    },
    onest: {
        label: "Onest",
        cssFamily: "var(--font-onest), var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), sans-serif",
        assName: "Onest",
        assRegularName: "Onest Medium",
        assScale: 1.275,
    },
    "dm-sans": {
        label: "DM Sans",
        cssFamily: "var(--font-dm-sans), var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), sans-serif",
        assName: "DM Sans",
        assRegularName: "DM Sans Medium",
        assScale: 1.302,
    },
    geist: {
        label: "Geist",
        cssFamily: "var(--font-geist-sans), var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), sans-serif",
        assName: "Geist",
        assRegularName: "Geist Medium",
        assScale: 1.3,
    },
    "noto-nastaliq": {
        label: "Noto Nastaliq Urdu",
        cssFamily: "var(--font-noto-nastaliq-urdu), var(--font-noto-sans-arabic), var(--font-plus-jakarta), sans-serif",
        assName: "Noto Nastaliq Urdu",
        assScale: 2.5,
    },
    "noto-arabic": {
        label: "Noto Sans Arabic",
        cssFamily: "var(--font-noto-sans-arabic), var(--font-plus-jakarta), sans-serif",
        assName: "Noto Sans Arabic",
        assScale: 2.169,
    },
} as const satisfies Record<SubtitleFontId, { label: string; cssFamily: string; assName: string; assRegularName?: string; assScale: number }>;

export {
    MAX_CROP_EDGE_TRIM_PX,
    getActiveSourceCrop,
    getDefaultVideoFraming,
    getHeadingOffsetBounds,
    getTopBoxOffsetY,
    getVideoHeadingOffsetY,
    getVideoHeadingPreset,
    getVideoHeadingScrim,
    has45LetterboxFraming,
    is45LetterboxZoom,
    switchVideoAspectRatio,
} from "../utils/videoFraming";

export {
    VIDEO_GRADE_BOUNDS,
    VIDEO_GRADE_PRESETS,
    VIDEO_SHARPEN_BOUNDS,
    classifyVideoResolutionTier,
    getVideoGradePresetId,
    hasLowResVideoClip,
    resolveVideoGrade,
    resolveVideoSharpen,
    type ResolvedVideoGrade,
    type ResolvedVideoSharpen,
} from "../utils/videoGrade";

export { round1, round2, clamp, finiteOr, URDU_SCRIPT_RE } from "../utils/primitives";
export { downloadBlob } from "../utils/downloadBlob";
export * from "../utils/mediaClock";
export * from "../utils/sceneTimeline";
export * from "../utils/sceneTransitions";
export * from "../utils/sceneRipple";
export * from "../utils/sceneHeadingAndHook";
export * from "../utils/videoTimeline";
export * from "../utils/subtitleLayout";
export * from "../utils/subtitleTimeline";
export * from "../utils/subtitleSrt";
export * from "../utils/subtitleEditorial";
export * from "../utils/starMorphMath";

export const createDefaultVideoDraft = (): VideoDraft => {
    const scenes = createDefaultTimelineScenes();
    return {
        videoUrl: "", videoName: "", category: "BREAKING",
        headline: scenes[0]?.title || "", subtitle: scenes[0]?.subtitle || "",
        sourceName: "", sourcePrefix: "SOURCE:", creditName: "", creditPrefix: "CREDIT:",
        aspectRatio: "9:16", headlinePreset: "bottom", headingScrim: DEFAULT_HEADING_SCRIM,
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
