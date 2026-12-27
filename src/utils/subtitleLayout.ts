import type {
    SubtitleBackdropId,
    SubtitleColorId,
    SubtitleFontId,
    SubtitleGrowDirection,
    SubtitlePosition,
    SubtitleSegment,
    SubtitleTranslationStyle,
    TimelineScene,
    VideoAspectRatio,
    VideoDraft,
} from "../types/news";
import { clamp, finiteOr, URDU_SCRIPT_RE } from "./primitives";
import { VIDEO_FORMAT_CONFIGS } from "../config/omnichannel";
import { resolveHookLinkedScene } from "./sceneTimeline";

export const MIN_PROJECTED_CUE_SEC = 0.05;
export const SUBTITLE_TRANSLATION_GAP_BOUNDS = { min: -40, max: 80, default: 0 } as const;

const SUBTITLE_MARGIN_V = {
    "4:5": { bottom: 1120, middle: 1070, high: 1020 },
    "9:16": { bottom: 245, middle: 340, high: 435 },
    "16:9": { bottom: 150, middle: 215, high: 280 },
} as const;

const SINGLE_LINE_ANCHOR_PX = 50;

export interface SubtitleVerticalLayout {
    anchor: "top" | "bottom";
    marginPx: number;
    assAlignment: 8 | 2;
}

export interface SubtitleSeamLayout {
    parent: SubtitleVerticalLayout;
    translation: SubtitleVerticalLayout;
    translationSolo: SubtitleVerticalLayout;
}

export interface ResolvedSubtitleTranslationStyle {
    gapPx: number;
    fontSize?: number;
    font: SubtitleFontId;
    backdrop: SubtitleBackdropId;
    color: SubtitleColorId;
    bold: boolean;
}

export interface ResolvedSubtitleTrack {
    enabled: boolean;
    subtitles: SubtitleSegment[];
    position: SubtitlePosition;
    offsetYByRatio?: Partial<Record<VideoAspectRatio, number>>;
    fontSize?: number;
    font: SubtitleFontId;
    backdrop: SubtitleBackdropId;
    color: SubtitleColorId;
    bold: boolean;
    grow?: SubtitleGrowDirection;
    speakerColor: boolean;
    ignoreSafeZone: boolean;
    isUrduTrack: boolean;
    translation: ResolvedSubtitleTranslationStyle;
}

const normalizePos = (pos?: string): SubtitlePosition => (pos === "high" || pos === "bottom" ? pos : "middle");
const normalizeColor = (color?: string): SubtitleColorId => (color === "gold" || color === "green" ? color : "white");
const normalizeRatio = (aspectRatio?: VideoAspectRatio): VideoAspectRatio =>
    aspectRatio === "4:5" || aspectRatio === "16:9" ? aspectRatio : "9:16";

/** Returns true when `scene` overrides Master video with its own uploaded/external video clip. */
export const isCustomVideoScene = (
    scene: Pick<TimelineScene, "mediaUrl" | "mediaType"> | null | undefined
): boolean => Boolean(scene && scene.mediaUrl && scene.mediaType !== "image");

/** Returns true when a scene stores clip-bound subtitles. */
export const hasSceneOwnSubtitles = (
    scene: Pick<TimelineScene, "subtitles"> | null | undefined
): boolean => Boolean(scene?.subtitles?.length);

/** Ratio-aware horizontal caption safe margins (px): centered on 4:5 & 16:9; asymmetric on 9:16 unless `ignoreSafeZone` is true. */
export const getSubtitleHorizontalMargins = (
    aspectRatio?: VideoAspectRatio,
    ignoreSafeZone = false
): { left: number; right: number } => {
    if (ignoreSafeZone) return { left: 60, right: 60 };
    if (aspectRatio === "4:5") return { left: 110, right: 110 };
    if (aspectRatio === "16:9") return { left: 96, right: 96 };
    return { left: 60, right: 140 };
};

/** Safe vertical Y-shift bounds (px, positive moves caption UP, negative moves caption DOWN) per aspect ratio and anchor preset. */
export const getSubtitleOffsetBounds = (
    aspectRatio?: VideoAspectRatio,
    position?: SubtitlePosition | string
): { min: number; max: number } => {
    const ratioKey = normalizeRatio(aspectRatio);
    const base = SUBTITLE_MARGIN_V[ratioKey][normalizePos(position)];
    if (ratioKey === "4:5") return { min: base - 1270, max: 400 };
    if (ratioKey === "9:16") return { min: 60 - base, max: 500 };
    return { min: 40 - base, max: 360 };
};

/** Resolves clamped integer vertical caption offset (px) for the active aspect ratio (0 = default anchor). */
export const getSubtitleOffsetY = (
    offsetYByRatio: Partial<Record<VideoAspectRatio, number>> | undefined,
    aspectRatio?: VideoAspectRatio,
    position?: SubtitlePosition | string
): number => {
    const ratioKey = normalizeRatio(aspectRatio);
    const raw = offsetYByRatio?.[ratioKey];
    if (raw === undefined || !Number.isFinite(raw)) return 0;
    const { min, max } = getSubtitleOffsetBounds(ratioKey, position);
    return Math.round(clamp(raw, min, max));
};

/** Default multi-line caption growth direction (`down` below 4:5 letterbox, `up` from lower third on 9:16 & 16:9). */
export const getDefaultSubtitleGrow = (aspectRatio?: VideoAspectRatio): SubtitleGrowDirection =>
    aspectRatio === "4:5" ? "down" : "up";

const resolveSubtitleBaseTop = (aspectRatio?: VideoAspectRatio, position?: SubtitlePosition | string, offsetY = 0) => {
    const ratioKey = normalizeRatio(aspectRatio);
    const posKey = normalizePos(position);
    const canvasH = VIDEO_FORMAT_CONFIGS[ratioKey].height;
    const baseTop = ratioKey === "4:5"
        ? SUBTITLE_MARGIN_V["4:5"][posKey]
        : canvasH - SUBTITLE_MARGIN_V[ratioKey][posKey] - SINGLE_LINE_ANCHOR_PX;
    const { min, max } = getSubtitleOffsetBounds(ratioKey, posKey);
    const safeOffset = Number.isFinite(offsetY) ? Math.round(clamp(offsetY, min, max)) : 0;
    return { ratioKey, posKey, canvasH, baseTop, safeOffset };
};

/** Single canonical vertical caption anchor & offset shared 1:1 between live preview and FFmpeg `libass`. */
export const getSubtitleVerticalLayout = (
    aspectRatio?: VideoAspectRatio,
    position?: SubtitlePosition | string,
    offsetY = 0,
    grow?: SubtitleGrowDirection
): SubtitleVerticalLayout => {
    const { ratioKey, posKey, baseTop, safeOffset } = resolveSubtitleBaseTop(aspectRatio, position, offsetY);
    const resolvedGrow: SubtitleGrowDirection = grow === "up" || grow === "down" ? grow : getDefaultSubtitleGrow(ratioKey);
    const isTopAnchored = resolvedGrow === "down";
    const baseBottom = ratioKey === "4:5"
        ? VIDEO_FORMAT_CONFIGS["4:5"].height - SUBTITLE_MARGIN_V["4:5"][posKey] - SINGLE_LINE_ANCHOR_PX
        : SUBTITLE_MARGIN_V[ratioKey][posKey];
    const baseMargin = isTopAnchored ? baseTop : baseBottom;
    return {
        anchor: isTopAnchored ? "top" : "bottom",
        marginPx: Math.max(0, isTopAnchored ? baseMargin - safeOffset : baseMargin + safeOffset),
        assAlignment: isTopAnchored ? 8 : 2,
    };
};

/** Canonical 1:1 seam anchor for a subtitle line with an attached translation underneath. */
export const getSubtitleTranslationVerticalLayout = (
    aspectRatio: VideoAspectRatio | undefined,
    position: SubtitlePosition | string | undefined,
    offsetY: number,
    parentCssFontSize: number,
    parentLineHeight: number,
    gapPx: number
): SubtitleSeamLayout => {
    const { canvasH, baseTop, safeOffset } = resolveSubtitleBaseTop(aspectRatio, position, offsetY);
    const parentTop = Math.max(0, baseTop - safeOffset);
    const singleLineH = Math.max(24, Math.round(parentCssFontSize * parentLineHeight));
    const seamY = Math.min(canvasH - 20, parentTop + singleLineH);
    const safeGap = Math.round(clamp(finiteOr(gapPx, 0), SUBTITLE_TRANSLATION_GAP_BOUNDS.min, SUBTITLE_TRANSLATION_GAP_BOUNDS.max));
    const visibleParentH = Math.min(singleLineH, Math.max(24, Math.round(parentCssFontSize * 1.35)));
    const visibleParentTop = seamY - visibleParentH;
    const soloTop = Math.max(0, Math.min(canvasH - 40, Math.round((visibleParentTop + seamY + safeGap) / 2)));
    return {
        parent: { anchor: "bottom", marginPx: Math.max(0, canvasH - seamY), assAlignment: 2 },
        translation: { anchor: "top", marginPx: Math.max(0, Math.min(canvasH - 40, seamY + safeGap)), assAlignment: 8 },
        translationSolo: { anchor: "top", marginPx: soloTop, assAlignment: 8 },
    };
};

export const isUrduFontId = (font?: SubtitleFontId): boolean =>
    font === "noto-nastaliq" || font === "noto-arabic";

const anyCueMatches = (
    subtitles: readonly SubtitleSegment[] | undefined,
    predicate: (c: SubtitleSegment) => boolean,
    scenes?: readonly TimelineScene[]
): boolean => {
    if (subtitles?.some(predicate)) return true;
    if (!scenes) return false;
    const linkedHiddenIds = new Set<string>();
    for (const sc of scenes) {
        if (!sc.hidden && sc.hookSourceSceneId) linkedHiddenIds.add(sc.hookSourceSceneId);
    }
    return scenes.some((sc) =>
        isCustomVideoScene(sc)
        && (!sc.hidden || linkedHiddenIds.has(sc.id))
        && Boolean(sc.subtitles?.some(predicate))
    );
};

/** Returns true when any subtitle cue in `subtitles` (or visible/linked custom scenes) contains Urdu/Arabic script. */
export const hasUrduScriptInSubtitles = (
    subtitles?: readonly SubtitleSegment[],
    scenes?: readonly TimelineScene[]
): boolean => anyCueMatches(subtitles, (c) => URDU_SCRIPT_RE.test(c.text), scenes);

/** Returns true when any subtitle cue in `subtitles` (or visible/linked custom scenes) has a non-empty attached translation. */
export const hasTranslationsInSubtitles = (
    subtitles?: readonly SubtitleSegment[],
    scenes?: readonly TimelineScene[]
): boolean => anyCueMatches(subtitles, (c) => Boolean(c.translation?.trim()), scenes);

/** Snaps track style to Urdu broadcast defaults (`Noto Nastaliq Urdu`, `green`, `bold: true`) when transitioning into Urdu. */
export const applyUrduDefaultsIfTransitioned = (
    draft: VideoDraft,
    prevSubs: readonly SubtitleSegment[] | undefined,
    nextSubs: readonly SubtitleSegment[]
): VideoDraft => {
    if (hasUrduScriptInSubtitles(prevSubs) || !hasUrduScriptInSubtitles(nextSubs)) return draft;
    return {
        ...draft,
        subtitleFont: isUrduFontId(draft.subtitleFont) ? draft.subtitleFont : "noto-nastaliq",
        subtitleColor: "green",
        subtitleBold: true,
    };
};

export const resolveTranslationStyle = (raw?: SubtitleTranslationStyle): ResolvedSubtitleTranslationStyle => ({
    gapPx: Math.round(clamp(finiteOr(raw?.gapPx, 0), SUBTITLE_TRANSLATION_GAP_BOUNDS.min, SUBTITLE_TRANSLATION_GAP_BOUNDS.max)),
    ...(raw?.fontSize !== undefined ? { fontSize: raw.fontSize } : {}),
    font: raw?.font || "plus-jakarta",
    backdrop: raw?.backdrop || "none",
    color: normalizeColor(raw?.color),
    bold: raw?.bold === true,
});

/** Resolves normalized subtitle track styling & cues from `draft`. */
export const getPrimarySubtitleTrack = (draft: VideoDraft): ResolvedSubtitleTrack => {
    const rawSubs = draft.subtitles || [];
    const isUrduTrack = hasUrduScriptInSubtitles(rawSubs, draft.scenes) || isUrduFontId(draft.subtitleFont);
    return {
        enabled: draft.showSubtitles !== false,
        subtitles: rawSubs,
        position: normalizePos(draft.subtitlePosition),
        offsetYByRatio: draft.subtitleOffsetYByRatio,
        fontSize: draft.subtitleFontSize,
        font: isUrduTrack ? (isUrduFontId(draft.subtitleFont) ? draft.subtitleFont! : "noto-nastaliq") : (draft.subtitleFont || "plus-jakarta"),
        backdrop: draft.subtitleBackdrop || "none",
        color: draft.subtitleColor ? normalizeColor(draft.subtitleColor) : (isUrduTrack ? "green" : "white"),
        bold: draft.subtitleBold !== undefined ? draft.subtitleBold : isUrduTrack,
        ...(draft.subtitleGrow ? { grow: draft.subtitleGrow } : {}),
        speakerColor: draft.subtitleSpeakerColor !== false,
        ignoreSafeZone: Boolean(draft.subtitleIgnoreSafeZone),
        isUrduTrack,
        translation: resolveTranslationStyle(draft.subtitleTranslation),
    };
};

/** Counts all cues across Master and custom uploaded video clips. */
export const getTotalSubtitleCount = (draft: Pick<VideoDraft, "subtitles" | "scenes">): number => {
    let total = draft.subtitles?.length ?? 0;
    for (const sc of draft.scenes || []) {
        if (isCustomVideoScene(sc)) total += sc.subtitles?.length ?? 0;
    }
    return total;
};

/** Resolves whether captions should render on `scene`. */
export const shouldShowSceneSubtitles = (
    scene: (Pick<TimelineScene, "mediaUrl" | "mediaType" | "hookSourceSceneId" | "showSubtitles" | "hidden" | "subtitles"> & { id?: string }) | null | undefined,
    globalCcOn: boolean,
    scenes?: readonly TimelineScene[]
): boolean => {
    if (!scene) return globalCcOn;
    if (scene.hidden) return false;
    if (isCustomVideoScene(scene)) {
        if (!hasSceneOwnSubtitles(scene)) return false;
        return scene.showSubtitles !== undefined ? scene.showSubtitles : globalCcOn;
    }
    const linked = scenes ? resolveHookLinkedScene(scenes, scene) : undefined;
    if (linked) {
        if (!hasSceneOwnSubtitles(linked)) return false;
        return scene.showSubtitles !== undefined ? scene.showSubtitles : globalCcOn;
    }
    if (scene.showSubtitles !== undefined) return scene.showSubtitles;
    return Boolean(scene.mediaUrl) || scene.mediaType === "image" ? false : globalCcOn;
};
