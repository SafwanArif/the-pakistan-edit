import type {
    SecondarySubtitleTrack,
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
import { resolveHookLinkedScene } from "./sceneTimeline";

export const MIN_PROJECTED_CUE_SEC = 0.05;
export const SUBTITLE_TRANSLATION_GAP_BOUNDS = { min: -40, max: 80, default: 0 } as const;

const SUBTITLE_MARGIN_V = {
    "4:5": { bottom: 1120, middle: 1070, high: 1020 },
    "9:16": { bottom: 245, middle: 340, high: 435 },
    "16:9": { bottom: 150, middle: 215, high: 280 },
} as const;

const SUBTITLE_CANVAS_H: Record<VideoAspectRatio, number> = { "4:5": 1350, "9:16": 1920, "16:9": 1080 };
const SINGLE_LINE_ANCHOR_PX = 50;

export interface SubtitleVerticalLayout {
    anchor: "top" | "bottom";
    marginPx: number;
    assAlignment: 8 | 2;
}

export interface SubtitleSeamLayout {
    parent: SubtitleVerticalLayout;
    translation: SubtitleVerticalLayout;
}

export interface ResolvedSubtitleTranslationStyle {
    gapPx: number;
    fontSize?: number;
    font: SubtitleFontId;
    backdrop: SubtitleBackdropId;
    color: SubtitleColorId;
    bold: boolean;
}

export type SubtitleTrackId = "primary" | "secondary";

export interface ResolvedSubtitleTrack {
    id: SubtitleTrackId;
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

/** Returns true when a scene stores clip-bound subtitles on `CC 1` or `CC 2`. */
export const hasSceneOwnSubtitles = (
    scene: Pick<TimelineScene, "subtitles" | "secondarySubtitles"> | null | undefined
): boolean => Boolean(scene && (scene.subtitles?.length || scene.secondarySubtitles?.length));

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
    const canvasH = SUBTITLE_CANVAS_H[ratioKey];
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
        ? SUBTITLE_CANVAS_H["4:5"] - SUBTITLE_MARGIN_V["4:5"][posKey] - SINGLE_LINE_ANCHOR_PX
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
    return {
        parent: { anchor: "bottom", marginPx: Math.max(0, canvasH - seamY), assAlignment: 2 },
        translation: { anchor: "top", marginPx: Math.max(0, Math.min(canvasH - 40, seamY + safeGap)), assAlignment: 8 },
    };
};

export const isUrduFontId = (font?: SubtitleFontId): boolean =>
    font === "noto-nastaliq" || font === "noto-arabic";

const anyCueMatches = (
    subtitles: readonly SubtitleSegment[] | undefined,
    predicate: (c: SubtitleSegment) => boolean,
    scenes?: readonly TimelineScene[],
    trackId?: SubtitleTrackId
): boolean => {
    if (subtitles?.some(predicate)) return true;
    if (!scenes || !trackId) return false;
    const linkedHiddenIds = new Set<string>();
    for (const sc of scenes) {
        if (!sc.hidden && sc.hookSourceSceneId) linkedHiddenIds.add(sc.hookSourceSceneId);
    }
    return scenes.some((sc) => {
        if (!isCustomVideoScene(sc) || (sc.hidden && !linkedHiddenIds.has(sc.id))) return false;
        const list = trackId === "secondary" ? sc.secondarySubtitles : sc.subtitles;
        return Boolean(list?.some(predicate));
    });
};

/** Returns true when any subtitle cue in `subtitles` (or visible/linked custom scenes for `trackId`) contains Urdu/Arabic script. */
export const hasUrduScriptInSubtitles = (
    subtitles?: readonly SubtitleSegment[],
    scenes?: readonly TimelineScene[],
    trackId?: SubtitleTrackId
): boolean => anyCueMatches(subtitles, (c) => URDU_SCRIPT_RE.test(c.text), scenes, trackId);

/** Returns true when any subtitle cue in `subtitles` (or visible/linked custom scenes for `trackId`) has a non-empty attached translation. */
export const hasTranslationsInSubtitles = (
    subtitles?: readonly SubtitleSegment[],
    scenes?: readonly TimelineScene[],
    trackId?: SubtitleTrackId
): boolean => anyCueMatches(subtitles, (c) => Boolean(c.translation?.trim()), scenes, trackId);

/** Snaps track style to Urdu broadcast defaults (`Noto Nastaliq Urdu`, `green`, `bold: true`) when transitioning into Urdu. */
export const applyUrduDefaultsIfTransitioned = (
    draft: VideoDraft,
    track: SubtitleTrackId,
    prevSubs: readonly SubtitleSegment[] | undefined,
    nextSubs: readonly SubtitleSegment[]
): VideoDraft => {
    if (hasUrduScriptInSubtitles(prevSubs) || !hasUrduScriptInSubtitles(nextSubs)) return draft;
    if (track === "secondary") {
        const sec = draft.secondarySubtitles;
        if (!sec) return draft;
        return {
            ...draft,
            secondarySubtitles: { ...sec, font: isUrduFontId(sec.font) ? sec.font : "noto-nastaliq", color: "green", bold: true },
        };
    }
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

const resolveTrackStyle = (
    id: SubtitleTrackId,
    rawSubs: SubtitleSegment[],
    enabled: boolean,
    opts: {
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
    },
    scenes?: readonly TimelineScene[]
): ResolvedSubtitleTrack => {
    const isUrduTrack = hasUrduScriptInSubtitles(rawSubs, scenes, id) || isUrduFontId(opts.font);
    return {
        id,
        enabled,
        subtitles: rawSubs,
        position: normalizePos(opts.position),
        offsetYByRatio: opts.offsetYByRatio,
        fontSize: opts.fontSize,
        font: isUrduTrack ? (isUrduFontId(opts.font) ? opts.font! : "noto-nastaliq") : (opts.font || "plus-jakarta"),
        backdrop: opts.backdrop || "none",
        color: opts.color ? normalizeColor(opts.color) : (isUrduTrack ? "green" : "white"),
        bold: opts.bold !== undefined ? opts.bold : isUrduTrack,
        ...(opts.grow ? { grow: opts.grow } : {}),
        speakerColor: opts.speakerColor !== false,
        ignoreSafeZone: Boolean(opts.ignoreSafeZone),
        isUrduTrack,
        translation: resolveTranslationStyle(opts.translation),
    };
};

/** Resolves normalized primary (`CC 1`) subtitle track styling & cues from `draft`. */
export const getPrimarySubtitleTrack = (draft: VideoDraft): ResolvedSubtitleTrack =>
    resolveTrackStyle(
        "primary",
        draft.subtitles || [],
        draft.showSubtitles !== false,
        {
            position: draft.subtitlePosition,
            offsetYByRatio: draft.subtitleOffsetYByRatio,
            fontSize: draft.subtitleFontSize,
            font: draft.subtitleFont,
            backdrop: draft.subtitleBackdrop,
            color: draft.subtitleColor,
            bold: draft.subtitleBold,
            grow: draft.subtitleGrow,
            speakerColor: draft.subtitleSpeakerColor,
            ignoreSafeZone: draft.subtitleIgnoreSafeZone,
            translation: draft.subtitleTranslation,
        },
        draft.scenes
    );

/** Resolves normalized secondary (`CC 2`) subtitle track styling & cues, or `null` when absent. */
export const getSecondarySubtitleTrack = (draft: VideoDraft): ResolvedSubtitleTrack | null => {
    const sec = draft.secondarySubtitles;
    if (!sec) return null;
    return resolveTrackStyle("secondary", sec.subtitles || [], sec.enabled !== false, sec, draft.scenes);
};

/** Creates a secondary (`CC 2`) subtitle track cloning only explicit non-Urdu `CC 1` overrides. */
export const createSecondarySubtitleTrackFromPrimary = (
    draft: VideoDraft,
    subtitles: SubtitleSegment[] = []
): SecondarySubtitleTrack => {
    const primaryIsUrdu = isUrduFontId(draft.subtitleFont) || hasUrduScriptInSubtitles(draft.subtitles, draft.scenes, "primary");
    return {
        enabled: true,
        subtitles,
        position: normalizePos(draft.subtitlePosition),
        ...(draft.subtitleOffsetYByRatio ? { offsetYByRatio: { ...draft.subtitleOffsetYByRatio } } : {}),
        ...(draft.subtitleFontSize !== undefined ? { fontSize: draft.subtitleFontSize } : {}),
        ...(!primaryIsUrdu && draft.subtitleFont !== undefined ? { font: draft.subtitleFont } : {}),
        ...(draft.subtitleBackdrop !== undefined ? { backdrop: draft.subtitleBackdrop } : {}),
        ...(!primaryIsUrdu && draft.subtitleColor !== undefined ? { color: normalizeColor(draft.subtitleColor) } : {}),
        ...(!primaryIsUrdu && draft.subtitleBold !== undefined ? { bold: draft.subtitleBold } : {}),
        ...(draft.subtitleGrow ? { grow: draft.subtitleGrow } : {}),
        ...(draft.subtitleSpeakerColor !== undefined ? { speakerColor: draft.subtitleSpeakerColor } : {}),
        ...(draft.subtitleIgnoreSafeZone ? { ignoreSafeZone: true } : {}),
        ...(draft.subtitleTranslation ? { translation: { ...draft.subtitleTranslation } } : {}),
    };
};

/** Losslessly swaps vertical placement (`position`, `offsetYByRatio`, `grow`) between `CC 1` and `CC 2`. */
export const swapSubtitleTrackPositions = (draft: VideoDraft): VideoDraft => {
    const sec = draft.secondarySubtitles;
    if (!sec) return draft;
    const nextPrimaryPos = normalizePos(sec.position);
    const nextPrimaryOffset = sec.offsetYByRatio ? { ...sec.offsetYByRatio } : undefined;
    const nextPrimaryGrow = sec.grow;
    const nextSecPos = normalizePos(draft.subtitlePosition);
    const nextSecOffset = draft.subtitleOffsetYByRatio ? { ...draft.subtitleOffsetYByRatio } : undefined;
    const nextSecGrow = draft.subtitleGrow;

    const { subtitleOffsetYByRatio: _omitOff, subtitleGrow: _omitGrow, ...draftBase } = draft;
    const { offsetYByRatio: _omitSecOff, grow: _omitSecGrow, ...secBase } = sec;
    void _omitOff;
    void _omitGrow;
    void _omitSecOff;
    void _omitSecGrow;

    return {
        ...draftBase,
        subtitlePosition: nextPrimaryPos,
        ...(nextPrimaryOffset ? { subtitleOffsetYByRatio: nextPrimaryOffset } : {}),
        ...(nextPrimaryGrow ? { subtitleGrow: nextPrimaryGrow } : {}),
        secondarySubtitles: {
            ...secBase,
            position: nextSecPos,
            ...(nextSecOffset ? { offsetYByRatio: nextSecOffset } : {}),
            ...(nextSecGrow ? { grow: nextSecGrow } : {}),
        },
    };
};

/** Returns true when `CC 2` is present for the given clip scope (`"master"` / null vs a custom scene ID). */
export const hasSecondaryTrackForScope = (
    draft: Pick<VideoDraft, "scenes" | "secondarySubtitles">,
    scopeSceneId?: string | null
): boolean => {
    if (scopeSceneId && scopeSceneId !== "master") {
        const sc = (draft.scenes || []).find((s) => s.id === scopeSceneId);
        if (sc) return sc.secondarySubtitles !== undefined;
    }
    return Boolean(draft.secondarySubtitles && !draft.secondarySubtitles.hideOnMaster);
};

/** Adds/enables an independent `CC 2` track strictly on the target clip scope. */
export const addSecondaryTrackForScope = (draft: VideoDraft, scopeSceneId?: string | null): VideoDraft => {
    const scenes = draft.scenes || [];
    if (scopeSceneId && scopeSceneId !== "master") {
        const idx = scenes.findIndex((s) => s.id === scopeSceneId);
        const target = idx >= 0 ? scenes[idx] : undefined;
        if (target) {
            const nextScenes = [...scenes];
            nextScenes[idx] = { ...target, secondarySubtitles: target.secondarySubtitles ?? [] };
            const baseSec = draft.secondarySubtitles ?? { ...createSecondarySubtitleTrackFromPrimary(draft), hideOnMaster: true };
            return { ...draft, scenes: nextScenes, secondarySubtitles: baseSec };
        }
    }
    if (draft.secondarySubtitles) {
        const { hideOnMaster: _omitHide, ...cleanSec } = draft.secondarySubtitles;
        void _omitHide;
        return { ...draft, secondarySubtitles: cleanSec };
    }
    return { ...draft, secondarySubtitles: createSecondarySubtitleTrackFromPrimary(draft) };
};

/** Removes the `CC 2` track strictly from the target clip scope while preserving cues on other clips. */
export const removeSecondaryTrackForScope = (draft: VideoDraft, scopeSceneId?: string | null): VideoDraft => {
    const scenes = draft.scenes || [];
    if (scopeSceneId && scopeSceneId !== "master") {
        const idx = scenes.findIndex((s) => s.id === scopeSceneId);
        const target = idx >= 0 ? scenes[idx] : undefined;
        if (target) {
            const nextTarget = { ...target };
            delete nextTarget.secondarySubtitles;
            const nextScenes = [...scenes];
            nextScenes[idx] = nextTarget;
            const anyCustomHasCc2 = nextScenes.some((s) => isCustomVideoScene(s) && s.secondarySubtitles !== undefined);
            if (draft.secondarySubtitles?.hideOnMaster && !anyCustomHasCc2) {
                const { secondarySubtitles: _omitSec, ...rest } = draft;
                void _omitSec;
                return { ...rest, scenes: nextScenes };
            }
            return { ...draft, scenes: nextScenes };
        }
    }
    const anyCustomHasCc2 = scenes.some((s) => isCustomVideoScene(s) && s.secondarySubtitles !== undefined);
    if (anyCustomHasCc2 && draft.secondarySubtitles) {
        return { ...draft, secondarySubtitles: { ...draft.secondarySubtitles, subtitles: [], hideOnMaster: true } };
    }
    const { secondarySubtitles: _omitSec, ...rest } = draft;
    void _omitSec;
    return rest;
};

/** Counts all cues across Master (`CC 1` + `CC 2`) and custom uploaded video clips. */
export const getTotalSubtitleCount = (draft: Pick<VideoDraft, "subtitles" | "secondarySubtitles" | "scenes">): number => {
    let total = (draft.subtitles?.length ?? 0) + (draft.secondarySubtitles?.subtitles?.length ?? 0);
    for (const sc of draft.scenes || []) {
        if (isCustomVideoScene(sc)) {
            total += (sc.subtitles?.length ?? 0) + (sc.secondarySubtitles?.length ?? 0);
        }
    }
    return total;
};

/** Resolves whether captions should render on `scene`. */
export const shouldShowSceneSubtitles = (
    scene: (Pick<TimelineScene, "mediaUrl" | "mediaType" | "hookSourceSceneId" | "showSubtitles" | "hidden" | "subtitles" | "secondarySubtitles"> & { id?: string }) | null | undefined,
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
