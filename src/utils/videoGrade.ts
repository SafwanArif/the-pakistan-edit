import type { VideoDraft, VideoGradePresetId, VideoResolutionTier, VideoSharpenMode } from "../types/news";
import { clamp, finiteOr } from "./primitives";

export const VIDEO_GRADE_BOUNDS = {
    gamma: { min: 75, max: 130, default: 100 },
    contrast: { min: 75, max: 130, default: 100 },
    saturation: { min: 0, max: 150, default: 100 },
} as const;

export const VIDEO_GRADE_PRESETS = [
    {
        id: "original",
        label: "ORIGINAL",
        gradeGamma: 100,
        gradeContrast: 100,
        gradeSaturation: 100,
        title: "Original untouched footage (100% / 100% / 100%)",
    },
    {
        id: "mobile-pop",
        label: "MOBILE POP",
        gradeGamma: 106,
        gradeContrast: 105,
        gradeSaturation: 106,
        title: "Mobile Pop: subtle midtone lift (+6%), contrast (+5%), and saturation (+6%) for TikTok/Reels feeds",
    },
] as const satisfies readonly {
    id: Exclude<VideoGradePresetId, "custom">;
    label: string;
    gradeGamma: number;
    gradeContrast: number;
    gradeSaturation: number;
    title: string;
}[];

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
    const match = VIDEO_GRADE_PRESETS.find((p) =>
        p.gradeGamma === grade.gammaPct && p.gradeContrast === grade.contrastPct && p.gradeSaturation === grade.saturationPct
    );
    return match?.id ?? "custom";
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

/** Resolves Contrast Adaptive Sharpening (`cas`) + pre-scale `hqdn3d` denoise for `≤720p` clips. */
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
