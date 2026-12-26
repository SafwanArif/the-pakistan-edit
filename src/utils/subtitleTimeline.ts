import type { SecondarySubtitleTrack, SubtitleBackdropId, SubtitleColorId, SubtitleFontId, SubtitleGrowDirection, SubtitlePosition, SubtitleSegment, SubtitleTranslationStyle, TimelineScene, VideoAspectRatio, VideoDraft } from "../types/news";
import { generateShortId } from "./idUtils";
import { buildWrappedMediaSlices, clamp, findSceneSpanAtTime, finiteOr, getMasterClipDuration, getSceneBoundaries, getSceneMediaSpans, getTimelineStructure, getTotalVideoDuration, resolveHookLinkedScene, resolveQuantizedExportTimeline, wrapMediaToLoopAnchor } from "./sceneTimeline";
import { timelineTimeToMediaTime, wrapMediaTime } from "./videoTimeline";

export const MIN_PROJECTED_CUE_SEC = 0.05;

const SUBTITLE_MARGIN_V = {
    // 4:5 top-anchored (ASS \an8) in uniform 50px steps (330 / 280 / 230px from 1350px bottom):
    // high (1020px) -> under 0% zoom, middle (1070px) -> under 20–25% zoom, bottom (1120px) -> 30px under 30% zoom
    "4:5": { bottom: 1120, middle: 1070, high: 1020 },
    // 9:16 & 16:9 stay bottom-anchored (ASS \an2) to guard a hard floor above footer / TikTok bottom chrome
    "9:16": { bottom: 245, middle: 340, high: 435 },
    "16:9": { bottom: 150, middle: 215, high: 280 },
} as const;

export interface SubtitleVerticalLayout {
    anchor: "top" | "bottom";
    marginPx: number;
    assAlignment: 8 | 2;
}

/** Ratio-aware horizontal caption safe margins (px): centered on 4:5 (clears TikTok right rail) & 16:9; asymmetric on 9:16 unless `ignoreSafeZone` is true. */
export const getSubtitleHorizontalMargins = (
    aspectRatio?: VideoAspectRatio,
    ignoreSafeZone = false
): { left: number; right: number } => {
    if (ignoreSafeZone) return { left: 60, right: 60 };
    if (aspectRatio === "4:5") return { left: 110, right: 110 };
    if (aspectRatio === "16:9") return { left: 96, right: 96 };
    return { left: 60, right: 140 };
};

const normalizePos = (pos?: string): SubtitlePosition => (pos === "high" || pos === "bottom" ? pos : "middle");

/** Safe vertical Y-shift bounds (px, positive moves caption UP, negative moves caption DOWN) per aspect ratio and anchor preset. */
export const getSubtitleOffsetBounds = (
    aspectRatio?: VideoAspectRatio,
    position?: SubtitlePosition | string
): { min: number; max: number } => {
    const ratioKey: VideoAspectRatio = aspectRatio === "4:5" || aspectRatio === "16:9" ? aspectRatio : "9:16";
    const posKey = normalizePos(position);
    const base = SUBTITLE_MARGIN_V[ratioKey][posKey];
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
    const ratioKey: VideoAspectRatio = aspectRatio === "4:5" || aspectRatio === "16:9" ? aspectRatio : "9:16";
    const raw = offsetYByRatio?.[ratioKey];
    if (raw === undefined || !Number.isFinite(raw)) return 0;
    const { min, max } = getSubtitleOffsetBounds(ratioKey, position);
    return Math.round(clamp(raw, min, max));
};

const SUBTITLE_CANVAS_H: Record<VideoAspectRatio, number> = { "4:5": 1350, "9:16": 1920, "16:9": 1080 };
const SINGLE_LINE_ANCHOR_PX = 50;

/** Default multi-line caption growth direction (`down` below 4:5 letterbox, `up` from lower third on 9:16 & 16:9). */
export const getDefaultSubtitleGrow = (aspectRatio?: VideoAspectRatio): SubtitleGrowDirection =>
    aspectRatio === "4:5" ? "down" : "up";

/** Single canonical vertical caption anchor & offset shared 1:1 between live preview and FFmpeg `libass`. */
export const getSubtitleVerticalLayout = (
    aspectRatio?: VideoAspectRatio,
    position?: SubtitlePosition | string,
    offsetY = 0,
    grow?: SubtitleGrowDirection
): SubtitleVerticalLayout => {
    const ratioKey: VideoAspectRatio = aspectRatio === "4:5" || aspectRatio === "16:9" ? aspectRatio : "9:16";
    const posKey = normalizePos(position);
    const resolvedGrow: SubtitleGrowDirection = grow === "up" || grow === "down" ? grow : getDefaultSubtitleGrow(ratioKey);
    const isTopAnchored = resolvedGrow === "down";
    const baseTop = ratioKey === "4:5"
        ? SUBTITLE_MARGIN_V["4:5"][posKey]
        : SUBTITLE_CANVAS_H[ratioKey] - SUBTITLE_MARGIN_V[ratioKey][posKey] - SINGLE_LINE_ANCHOR_PX;
    const baseBottom = ratioKey === "4:5"
        ? SUBTITLE_CANVAS_H["4:5"] - SUBTITLE_MARGIN_V["4:5"][posKey] - SINGLE_LINE_ANCHOR_PX
        : SUBTITLE_MARGIN_V[ratioKey][posKey];
    const baseMargin = isTopAnchored ? baseTop : baseBottom;
    const { min, max } = getSubtitleOffsetBounds(ratioKey, posKey);
    const safeOffset = Number.isFinite(offsetY) ? Math.round(clamp(offsetY, min, max)) : 0;
    return {
        anchor: isTopAnchored ? "top" : "bottom",
        marginPx: Math.max(0, isTopAnchored ? baseMargin - safeOffset : baseMargin + safeOffset),
        assAlignment: isTopAnchored ? 8 : 2,
    };
};

export const SUBTITLE_TRANSLATION_GAP_BOUNDS = { min: -40, max: 80, default: 0 } as const;
const URDU_SCRIPT_CHECK_RE = /[\u0600-\u06FF]/;

export const isUrduFontId = (font?: SubtitleFontId): boolean =>
    font === "noto-nastaliq" || font === "noto-arabic";

/** Returns true when any subtitle cue in `subtitles` (or custom scenes for `trackId`) contains Urdu/Arabic script. */
export const hasUrduScriptInSubtitles = (
    subtitles?: readonly SubtitleSegment[],
    scenes?: readonly TimelineScene[],
    trackId?: SubtitleTrackId
): boolean => {
    if (subtitles?.some((c) => URDU_SCRIPT_CHECK_RE.test(c.text))) return true;
    if (scenes && trackId) {
        return scenes.some((sc) => {
            if (!isCustomVideoScene(sc)) return false;
            const list = trackId === "secondary" ? sc.secondarySubtitles : sc.subtitles;
            return Boolean(list?.some((c) => URDU_SCRIPT_CHECK_RE.test(c.text)));
        });
    }
    return false;
};

/** Returns true when any subtitle cue in `subtitles` (or custom scenes for `trackId`) has a non-empty attached translation. */
export const hasTranslationsInSubtitles = (
    subtitles?: readonly SubtitleSegment[],
    scenes?: readonly TimelineScene[],
    trackId?: SubtitleTrackId
): boolean => {
    if (subtitles?.some((c) => Boolean(c.translation?.trim()))) return true;
    if (scenes && trackId) {
        return scenes.some((sc) => {
            if (!isCustomVideoScene(sc)) return false;
            const list = trackId === "secondary" ? sc.secondarySubtitles : sc.subtitles;
            return Boolean(list?.some((c) => Boolean(c.translation?.trim())));
        });
    }
    return false;
};

/**
 * When a track transitions from non-Urdu to Urdu (e.g. via Whisper, `.SRT` import, or typing),
 * snaps its style to Urdu broadcast defaults (`Noto Nastaliq Urdu`, `green`, `bold: true`)
 * even if the track previously inherited explicit English overrides.
 */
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
            secondarySubtitles: {
                ...sec,
                font: isUrduFontId(sec.font) ? sec.font : "noto-nastaliq",
                color: "green",
                bold: true,
            },
        };
    }
    return {
        ...draft,
        subtitleFont: isUrduFontId(draft.subtitleFont) ? draft.subtitleFont : "noto-nastaliq",
        subtitleColor: "green",
        subtitleBold: true,
    };
};

export interface SubtitleSeamLayout {
    parent: SubtitleVerticalLayout;
    translation: SubtitleVerticalLayout;
}

/**
 * Canonical 1:1 seam anchor for a subtitle line with an attached translation underneath.
 * Parent grows UP above the seam (`\an2`); translation grows DOWN below the seam (`\an8`) at `seamY + gapPx`.
 */
export const getSubtitleTranslationVerticalLayout = (
    aspectRatio: VideoAspectRatio | undefined,
    position: SubtitlePosition | string | undefined,
    offsetY: number,
    parentCssFontSize: number,
    parentLineHeight: number,
    gapPx: number
): SubtitleSeamLayout => {
    const ratioKey: VideoAspectRatio = aspectRatio === "4:5" || aspectRatio === "16:9" ? aspectRatio : "9:16";
    const posKey = normalizePos(position);
    const canvasH = SUBTITLE_CANVAS_H[ratioKey];
    const baseTop = ratioKey === "4:5"
        ? SUBTITLE_MARGIN_V["4:5"][posKey]
        : canvasH - SUBTITLE_MARGIN_V[ratioKey][posKey] - SINGLE_LINE_ANCHOR_PX;
    const { min, max } = getSubtitleOffsetBounds(ratioKey, posKey);
    const safeOffset = Number.isFinite(offsetY) ? Math.round(clamp(offsetY, min, max)) : 0;
    const parentTop = Math.max(0, baseTop - safeOffset);
    const singleLineH = Math.max(24, Math.round(parentCssFontSize * parentLineHeight));
    const seamY = Math.min(canvasH - 20, parentTop + singleLineH);
    const safeGap = Math.round(clamp(finiteOr(gapPx, 0), SUBTITLE_TRANSLATION_GAP_BOUNDS.min, SUBTITLE_TRANSLATION_GAP_BOUNDS.max));
    return {
        parent: {
            anchor: "bottom",
            marginPx: Math.max(0, canvasH - seamY),
            assAlignment: 2,
        },
        translation: {
            anchor: "top",
            marginPx: Math.max(0, Math.min(canvasH - 40, seamY + safeGap)),
            assAlignment: 8,
        },
    };
};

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

const normalizeColor = (color?: string): SubtitleColorId => (color === "gold" || color === "green" ? color : "white");

export const resolveTranslationStyle = (raw?: SubtitleTranslationStyle): ResolvedSubtitleTranslationStyle => ({
    gapPx: Math.round(clamp(finiteOr(raw?.gapPx, 0), SUBTITLE_TRANSLATION_GAP_BOUNDS.min, SUBTITLE_TRANSLATION_GAP_BOUNDS.max)),
    ...(raw?.fontSize !== undefined ? { fontSize: raw.fontSize } : {}),
    font: raw?.font || "plus-jakarta",
    backdrop: raw?.backdrop || "none",
    color: normalizeColor(raw?.color),
    bold: raw?.bold === true,
});

/** Resolves normalized primary (`CC 1`) subtitle track styling & cues from `draft` (auto-applies Nastaliq/Green/Bold on Urdu tracks). */
export const getPrimarySubtitleTrack = (draft: VideoDraft): ResolvedSubtitleTrack => {
    const rawSubs = draft.subtitles || [];
    const isUrduTrack = hasUrduScriptInSubtitles(rawSubs, draft.scenes, "primary") || isUrduFontId(draft.subtitleFont);
    return {
        id: "primary",
        enabled: draft.showSubtitles !== false,
        subtitles: rawSubs,
        position: normalizePos(draft.subtitlePosition),
        offsetYByRatio: draft.subtitleOffsetYByRatio,
        fontSize: draft.subtitleFontSize,
        font: isUrduTrack
            ? (isUrduFontId(draft.subtitleFont) ? draft.subtitleFont! : "noto-nastaliq")
            : (draft.subtitleFont || "plus-jakarta"),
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

/** Resolves normalized secondary (`CC 2`) subtitle track styling & cues, or `null` when absent. */
export const getSecondarySubtitleTrack = (draft: VideoDraft): ResolvedSubtitleTrack | null => {
    const sec = draft.secondarySubtitles;
    if (!sec) return null;
    const rawSubs = sec.subtitles || [];
    const isUrduTrack = hasUrduScriptInSubtitles(rawSubs, draft.scenes, "secondary") || isUrduFontId(sec.font);
    return {
        id: "secondary",
        enabled: sec.enabled !== false,
        subtitles: rawSubs,
        position: normalizePos(sec.position),
        offsetYByRatio: sec.offsetYByRatio,
        fontSize: sec.fontSize,
        font: isUrduTrack
            ? (isUrduFontId(sec.font) ? sec.font! : "noto-nastaliq")
            : (sec.font || "plus-jakarta"),
        backdrop: sec.backdrop || "none",
        color: sec.color ? normalizeColor(sec.color) : (isUrduTrack ? "green" : "white"),
        bold: sec.bold !== undefined ? sec.bold : isUrduTrack,
        ...(sec.grow ? { grow: sec.grow } : {}),
        speakerColor: sec.speakerColor !== false,
        ignoreSafeZone: Boolean(sec.ignoreSafeZone),
        isUrduTrack,
        translation: resolveTranslationStyle(sec.translation),
    };
};

/** Creates a secondary (`CC 2`) subtitle track cloning only explicit `CC 1` overrides so uncustomized style fields auto-adapt per language (omits Urdu font/colour/bold when `CC 1` is Urdu). */
export const createSecondarySubtitleTrackFromPrimary = (
    draft: VideoDraft,
    subtitles: SubtitleSegment[] = []
): SecondarySubtitleTrack => {
    const primaryIsUrdu = isUrduFontId(draft.subtitleFont)
        || hasUrduScriptInSubtitles(draft.subtitles, draft.scenes, "primary");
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

/** Losslessly swaps vertical placement (`position`, `offsetYByRatio`, `grow`) between `CC 1` and `CC 2` while preserving text, style, and track identity. */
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

/** Adds/enables an independent `CC 2` track strictly on the target clip scope without unexpectedly adding `CC 2` to other scopes. */
export const addSecondaryTrackForScope = (draft: VideoDraft, scopeSceneId?: string | null): VideoDraft => {
    const scenes = draft.scenes || [];
    if (scopeSceneId && scopeSceneId !== "master") {
        const idx = scenes.findIndex((s) => s.id === scopeSceneId);
        const target = idx >= 0 ? scenes[idx] : undefined;
        if (target) {
            const nextScenes = [...scenes];
            nextScenes[idx] = { ...target, secondarySubtitles: target.secondarySubtitles ?? [] };
            const baseSec = draft.secondarySubtitles
                ?? { ...createSecondarySubtitleTrackFromPrimary(draft), hideOnMaster: true };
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

/** Removes the `CC 2` track strictly from the target clip scope while preserving `CC 2` cues & shared styling on other clips. */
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
        return {
            ...draft,
            secondarySubtitles: { ...draft.secondarySubtitles, subtitles: [], hideOnMaster: true },
        };
    }
    const { secondarySubtitles: _omitSec, ...rest } = draft;
    void _omitSec;
    return rest;
};

/** Returns true when `scene` overrides Master video with its own uploaded/external video clip. */
export const isCustomVideoScene = (
    scene: Pick<TimelineScene, "mediaUrl" | "mediaType"> | null | undefined
): boolean => Boolean(scene && scene.mediaUrl && scene.mediaType !== "image");

/** Returns true when a scene stores clip-bound subtitles on `CC 1` or `CC 2`. */
export const hasSceneOwnSubtitles = (
    scene: Pick<TimelineScene, "subtitles" | "secondarySubtitles"> | null | undefined
): boolean => Boolean(scene && (scene.subtitles?.length || scene.secondarySubtitles?.length));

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

/** Resolves whether captions should render on `scene`. Custom video clips (or Hook/Re-Hook linked to one) never inherit Master cues and stay OFF until the clip has own cues. */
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

/** Triggers a browser file download for a Blob and revokes the temporary object URL after 10s. */
export const downloadBlob = (blob: Blob, filename: string): void => {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

const sortedSubtitleCache = new WeakMap<readonly SubtitleSegment[], { sorted: boolean; maxDur: number }>();

const getSubtitleArrayMeta = (subtitles: readonly SubtitleSegment[]): { sorted: boolean; maxDur: number } => {
    const cached = sortedSubtitleCache.get(subtitles);
    if (cached !== undefined) return cached;
    let sorted = true;
    let maxDur = 0;
    for (let i = 0; i < subtitles.length; i++) {
        const seg = subtitles[i]!;
        if (!Number.isFinite(seg.start) || (i > 0 && seg.start < subtitles[i - 1]!.start)) sorted = false;
        if (Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end > seg.start) {
            const d = seg.end - seg.start;
            if (d > maxDur) maxDur = d;
        }
    }
    const meta = { sorted, maxDur };
    sortedSubtitleCache.set(subtitles, meta);
    return meta;
};

const cleanCueText = (text: unknown): string => (typeof text === "string" ? text.trim() : "");

/** Finds the active non-empty subtitle cue at `mediaTime` using `[start, end)` with 2ms tolerance (O(log N) when sorted). */
export const findSubtitleAtMediaTime = (subtitles: readonly SubtitleSegment[] | undefined, mediaTime: number): SubtitleSegment | undefined => {
    if (!subtitles?.length || !Number.isFinite(mediaTime)) return undefined;
    const t = mediaTime + 0.002;
    const isMatch = (seg: SubtitleSegment): boolean =>
        Number.isFinite(seg.start) && Number.isFinite(seg.end) && t >= seg.start && t < seg.end && cleanCueText(seg.text).length > 0;
    if (subtitles.length > 8) {
        const meta = getSubtitleArrayMeta(subtitles);
        if (meta.sorted) {
            let lo = 0, hi = subtitles.length - 1;
            while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (subtitles[mid]!.start <= t) lo = mid; else hi = mid - 1; }
            for (let i = lo; i >= 0; i--) {
                const cand = subtitles[i]!;
                if (isMatch(cand)) return cand;
                if (t - cand.start > meta.maxDur) break;
            }
            return undefined;
        }
    }
    for (let i = subtitles.length - 1; i >= 0; i--) {
        const seg = subtitles[i]!;
        if (isMatch(seg)) return seg;
    }
    return undefined;
};

export interface SceneMediaSlice {
    timelineStart: number;
    mediaStart: number;
    mediaEnd: number;
}

const roundMs = (sec: number): number => Math.round(sec * 1000) / 1000;

/** Single canonical wrapped media-slice generator shared by projection, card captions, and timeline jumps. */
export const resolveSceneMediaSlices = (
    draft: VideoDraft,
    timelineStart: number,
    duration: number,
    masterDuration: number,
    loopAnchorStart: number
): SceneMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    if (!Number.isFinite(masterDuration) || masterDuration <= 0) {
        const mediaStart = timelineTimeToMediaTime(draft, timelineStart);
        return [{ timelineStart, mediaStart, mediaEnd: mediaStart + duration }];
    }
    const loopStart = loopAnchorStart > 0 && loopAnchorStart < masterDuration - 0.05 ? loopAnchorStart : 0;
    return buildWrappedMediaSlices(timelineStart, duration, wrapMediaTime(draft, timelineStart, masterDuration), masterDuration, loopStart);
};

/** Builds local source-media slices for a custom uploaded video card (wrapped against `mediaDuration` if known). */
export const resolveCustomSceneMediaSlices = (
    timelineStart: number,
    duration: number,
    clipStartOffset?: number,
    mediaDuration?: number
): SceneMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    const safeOffset = typeof clipStartOffset === "number" && Number.isFinite(clipStartOffset) && clipStartOffset >= 0 ? clipStartOffset : 0;
    if (!mediaDuration || !Number.isFinite(mediaDuration) || mediaDuration <= 0) {
        return [{ timelineStart, mediaStart: safeOffset, mediaEnd: safeOffset + duration }];
    }
    const loopAnchor = safeOffset > 0 && safeOffset < mediaDuration - 0.05 ? safeOffset : 0;
    const wrappedStart = wrapMediaToLoopAnchor(safeOffset, mediaDuration, 0);
    return buildWrappedMediaSlices(timelineStart, duration, wrappedStart, mediaDuration, loopAnchor);
};

/** Maps timeline seconds to a custom uploaded video card's own local media clock (`00:00 -> clip end`). */
export const getSceneLocalMediaTime = (
    scene: Pick<TimelineScene, "clipStartOffset" | "mediaDuration">,
    timelineTime: number,
    sceneStart: number
): number => {
    const elapsed = Math.max(0, finiteOr(timelineTime, 0) - finiteOr(sceneStart, 0));
    const startOff = typeof scene.clipStartOffset === "number" && Number.isFinite(scene.clipStartOffset) && scene.clipStartOffset >= 0 ? scene.clipStartOffset : 0;
    const dur = scene.mediaDuration;
    if (dur && Number.isFinite(dur) && dur > 0) {
        return wrapMediaToLoopAnchor(startOff + elapsed, dur, startOff);
    }
    return startOff + elapsed;
};

/** Maps a source-media subtitle start timestamp to its timeline seek position across Master or a scoped custom-clip card. */
export const getMediaSubtitleTimelineTime = (
    draft: VideoDraft,
    mediaStart: number,
    scopeSceneId?: string | null
): number => {
    const safeStart = Math.max(0, finiteOr(mediaStart, 0));
    const scenes = draft.scenes || [];
    const bounds = getSceneBoundaries(scenes);
    const spans = getSceneMediaSpans(scenes);
    const { preStoryDur, storyOffset, hasPreStoryCut } = getTimelineStructure(scenes);
    const masterDuration = getMasterClipDuration(draft);
    const globalCcOn = draft.showSubtitles !== false;

    if (scopeSceneId) {
        const idx = scenes.findIndex((s) => s.id === scopeSceneId);
        const sc = idx >= 0 ? scenes[idx] : undefined;
        const b = idx >= 0 ? bounds[idx] : undefined;
        if (sc && b && isCustomVideoScene(sc)) {
            if (!sc.hidden) {
                const slices = resolveCustomSceneMediaSlices(b.start, b.end - b.start, sc.clipStartOffset, sc.mediaDuration);
                for (const sl of slices) {
                    if (safeStart >= sl.mediaStart && safeStart < sl.mediaEnd) {
                        return sl.timelineStart + (safeStart - sl.mediaStart);
                    }
                }
                const startOff = typeof sc.clipStartOffset === "number" && Number.isFinite(sc.clipStartOffset) && sc.clipStartOffset >= 0 ? sc.clipStartOffset : 0;
                return Math.min(Math.max(b.start, b.end - 0.05), b.start + Math.max(0, safeStart - startOff));
            }
            for (let i = 0; i < scenes.length; i++) {
                const s = scenes[i];
                const sb = bounds[i];
                if (!s || !sb || s.hidden || resolveHookLinkedScene(scenes, s)?.id !== scopeSceneId) continue;
                const slices = resolveCustomSceneMediaSlices(sb.start, sb.end - sb.start, s.clipStartOffset, sc.mediaDuration);
                for (const sl of slices) {
                    if (safeStart >= sl.mediaStart && safeStart < sl.mediaEnd) {
                        return sl.timelineStart + (safeStart - sl.mediaStart);
                    }
                }
                const startOff = typeof s.clipStartOffset === "number" && Number.isFinite(s.clipStartOffset) && s.clipStartOffset >= 0 ? s.clipStartOffset : 0;
                return Math.min(Math.max(sb.start, sb.end - 0.05), sb.start + Math.max(0, safeStart - startOff));
            }
        }
    }

    let fallbackMatch: number | null = null;
    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        const b = bounds[i];
        if (!b || sc?.hidden || isCustomVideoScene(sc)) continue;
        const isPhoto = sc?.mediaType === "image" || Boolean(sc?.mediaUrl);
        const visible = shouldShowSceneSubtitles(sc, globalCcOn);
        if (!visible && isPhoto) continue;
        const slices = resolveSceneMediaSlices(draft, b.start, b.end - b.start, masterDuration, spans[i]?.loopAnchorStart ?? 0);
        for (const sl of slices) {
            if (safeStart >= sl.mediaStart && safeStart < sl.mediaEnd) {
                const target = sl.timelineStart + (safeStart - sl.mediaStart);
                if (visible) return target;
                if (fallbackMatch === null) fallbackMatch = target;
            }
        }
    }
    if (fallbackMatch !== null) return fallbackMatch;

    const totalDur = getTotalVideoDuration(draft);
    const clampToTimeline = (t: number) => (totalDur > 0 ? Math.min(Math.max(0, t), Math.max(0, totalDur - 0.05)) : Math.max(0, t));
    if (!hasPreStoryCut) return clampToTimeline(safeStart);
    return clampToTimeline(preStoryDur + Math.max(0, safeStart - storyOffset));
};

const normalizeCueListOrder = (rawSubs: readonly SubtitleSegment[]): readonly SubtitleSegment[] =>
    getSubtitleArrayMeta(rawSubs).sorted
        ? rawSubs
        : rawSubs.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end)).toSorted((a, b) => a.start - b.start);

/** Projects a track (`CC 1` or `CC 2`) across Master + custom-video scenes into one unified timeline. */
export const projectSubtitleListToTimeline = (
    draft: VideoDraft,
    rawSubs: readonly SubtitleSegment[],
    trackEnabled: boolean,
    options?: {
        scenes?: TimelineScene[];
        bounds?: { start: number; end: number }[];
        masterDuration?: number;
        minCueDuration?: number;
        trackId?: SubtitleTrackId;
    }
): SubtitleSegment[] => {
    const trackId: SubtitleTrackId = options?.trackId ?? "primary";
    const scenes = options?.scenes ?? draft.scenes ?? [];
    const hasCustomCues = scenes.some((sc) =>
        isCustomVideoScene(sc) && (trackId === "secondary" ? sc.secondarySubtitles?.length : sc.subtitles?.length)
    );
    if (!rawSubs.length && !hasCustomCues) return [];

    const masterSubs = rawSubs.length ? normalizeCueListOrder(rawSubs) : [];
    if (!scenes.length) {
        return trackEnabled
            ? masterSubs
                .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && cleanCueText(s.text).length > 0)
                .map((s) => ({ ...s, text: cleanCueText(s.text) }))
            : [];
    }

    const effectiveDraft = options?.scenes ? { ...draft, scenes } : draft;
    const bounds = options?.bounds ?? getSceneBoundaries(scenes);
    const rawMaster = options?.masterDuration ?? getMasterClipDuration(draft);
    const masterDuration = Number.isFinite(rawMaster) && rawMaster > 0 ? rawMaster : 0;
    const minCueDuration = options?.minCueDuration ?? 0;
    const spans = getSceneMediaSpans(scenes);
    const projected: SubtitleSegment[] = [];

    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i]!, b = bounds[i];
        if (!b || sc.hidden || !Number.isFinite(b.start) || !Number.isFinite(b.end)) continue;
        const dur = b.end - b.start;
        if (!Number.isFinite(dur) || dur <= 0 || !shouldShowSceneSubtitles(sc, trackEnabled, scenes)) continue;

        const ownCustomVid = isCustomVideoScene(sc);
        const linkedCustom = !ownCustomVid ? resolveHookLinkedScene(scenes, sc) : undefined;
        const subOwner = ownCustomVid ? sc : linkedCustom;
        const rawSceneSubs = subOwner
            ? (trackId === "secondary" ? subOwner.secondarySubtitles : subOwner.subtitles)
            : masterSubs;
        if (!rawSceneSubs?.length) continue;

        const subs = subOwner ? normalizeCueListOrder(rawSceneSubs) : masterSubs;
        const slices = subOwner
            ? resolveCustomSceneMediaSlices(b.start, dur, sc.clipStartOffset, subOwner.mediaDuration)
            : resolveSceneMediaSlices(effectiveDraft, b.start, dur, masterDuration, spans[i]?.loopAnchorStart ?? 0);

        for (const slice of slices) {
            for (let sIdx = 0; sIdx < subs.length; sIdx++) {
                const seg = subs[sIdx]!;
                if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end <= slice.mediaStart || seg.start >= slice.mediaEnd) continue;
                const cleanText = cleanCueText(seg.text);
                if (!cleanText) continue;
                const cleanTrans = seg.translation ? cleanCueText(seg.translation) : "";
                const tStart = roundMs(slice.timelineStart + (Math.max(seg.start, slice.mediaStart) - slice.mediaStart));
                const tEnd = roundMs(slice.timelineStart + (Math.min(seg.end, slice.mediaEnd) - slice.mediaStart));
                if (tEnd <= tStart) continue;

                const prev = projected[projected.length - 1];
                if (prev && prev.text === cleanText && (prev.translation ?? "") === cleanTrans && prev.speaker === seg.speaker && Math.abs(tStart - prev.end) <= 0.01) {
                    prev.end = tEnd;
                    continue;
                }
                if (prev && prev.end > tStart) {
                    prev.end = tStart;
                    if (prev.end <= prev.start) projected.pop();
                }
                projected.push({
                    id: seg.id,
                    start: tStart,
                    end: tEnd,
                    text: cleanText,
                    ...(cleanTrans ? { translation: cleanTrans } : {}),
                    ...(seg.speaker ? { speaker: seg.speaker } : {}),
                });
            }
        }
    }
    return minCueDuration > 0 ? projected.filter((cue) => cue.end - cue.start >= minCueDuration) : projected;
};

/** Single canonical timeline subtitle projector shared by FFmpeg `.ASS` burn-in, `.SRT` export, and studio jumps. */
export const projectSubtitlesToTimeline = (
    draft: VideoDraft,
    options?: { scenes?: TimelineScene[]; bounds?: { start: number; end: number }[]; masterDuration?: number; minCueDuration?: number }
): SubtitleSegment[] =>
    projectSubtitleListToTimeline(draft, draft.subtitles || [], draft.showSubtitles !== false, { ...options, trackId: "primary" });

/** Resolves the subtitle track owner for any scene (linked custom Hook source -> custom scene -> undefined for Master). */
export const resolveSceneSubtitleOwner = (
    scenes: readonly TimelineScene[] | undefined,
    scene: TimelineScene | null | undefined
): TimelineScene | undefined => {
    if (!scene) return undefined;
    if (isCustomVideoScene(scene)) return scene;
    const linked = scenes ? resolveHookLinkedScene(scenes, scene) : undefined;
    return linked && isCustomVideoScene(linked) ? linked : undefined;
};

/** O(N) interval-overlap resolver returning the subtitles for the scene at `startSec` (own cues on custom video clips, Master cues otherwise). */
export const getSceneSubtitles = (draft: VideoDraft, startSec: number, endSec: number): SubtitleSegment[] => {
    if (endSec <= startSec) return [];
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    const activeSpan = findSceneSpanAtTime(spans, startSec);
    const sc = activeSpan ? scenes[activeSpan.idx] : undefined;

    const owner = resolveSceneSubtitleOwner(scenes, sc);
    if (sc && owner) {
        const subs = owner.subtitles || [];
        if (!subs.length) return [];
        const slices = resolveCustomSceneMediaSlices(startSec, endSec - startSec, sc.clipStartOffset, owner.mediaDuration);
        return subs.filter((seg) => slices.some((sl) => seg.end > sl.mediaStart && seg.start < sl.mediaEnd));
    }
    if (sc?.mediaType === "image" && sc.showSubtitles !== true) return [];

    const subs = draft.subtitles || [];
    if (!subs.length) return [];
    const slices = resolveSceneMediaSlices(draft, startSec, endSec - startSec, getMasterClipDuration(draft), activeSpan?.loopAnchorStart ?? 0);
    return subs.filter((seg) => slices.some((sl) => seg.end > sl.mediaStart && seg.start < sl.mediaEnd));
};

/** Returns sorted timeline timestamps (in seconds) for all subtitle cues visible on-screen across `CC 1` and enabled `CC 2`. */
export const getActiveSubtitleTimelineTimes = (draft: VideoDraft): number[] => {
    const times = new Set<number>();
    const p = projectSubtitleListToTimeline(draft, draft.subtitles || [], draft.showSubtitles !== false, { minCueDuration: MIN_PROJECTED_CUE_SEC, trackId: "primary" });
    for (const c of p) times.add(c.start);
    const sec = draft.secondarySubtitles;
    const hasCustomCc2 = (draft.scenes || []).some((sc) => !sc.hidden && Boolean(resolveSceneSubtitleOwner(draft.scenes, sc)?.secondarySubtitles?.length));
    if (sec?.enabled !== false && (sec?.subtitles?.length || hasCustomCc2)) {
        const sProj = projectSubtitleListToTimeline(draft, sec?.subtitles || [], true, { minCueDuration: MIN_PROJECTED_CUE_SEC, trackId: "secondary" });
        for (const c of sProj) times.add(c.start);
    }
    return times.size ? Array.from(times).sort((a, b) => a - b) : [];
};

const toSrtTime = (sec: number): string => {
    const msTotal = Math.max(0, Math.round(finiteOr(sec, 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(msTotal % 1000).padStart(3, "0")}`;
};

export const buildSrtContent = (segments: SubtitleSegment[], options?: { translationOnly?: boolean }): string =>
    segments
        .map((seg) => ({
            start: seg.start,
            end: seg.end,
            body: options?.translationOnly
                ? (seg.translation ? cleanCueText(seg.translation) : "")
                : cleanCueText(seg.text),
        }))
        .filter((seg) => Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end > seg.start && seg.body.length > 0)
        .map((seg, i) => `${i + 1}\n${toSrtTime(seg.start)} --> ${toSrtTime(seg.end)}\n${seg.body}\n`)
        .join("\n");

/** Builds timeline-aligned `.SRT` subtitles on the exact quantized export frame grid matching FFmpeg burn-in. */
export const buildTimelineSrtContent = (
    draft: VideoDraft,
    track: SubtitleTrackId = "primary",
    options?: { translationOnly?: boolean }
): string => {
    const subs = track === "secondary" ? (draft.secondarySubtitles?.subtitles || []) : (draft.subtitles || []);
    if (!draft.scenes?.length) return buildSrtContent(subs, options);
    const { exportDraft } = resolveQuantizedExportTimeline(draft);
    const projected = projectSubtitleListToTimeline(exportDraft, subs, true, { minCueDuration: MIN_PROJECTED_CUE_SEC, trackId: track });
    return buildSrtContent(projected, options);
};

/** Returns a Windows-safe base filename for exported video, subtitle, and keyframe files. */
export const getVideoExportBaseName = (draft: Pick<VideoDraft, "videoName">): string => {
    const stem = (draft.videoName || "the-pakistan-edit").replace(/\.[^.]+$/, "");
    const clean = stem.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").trim();
    return clean || "the-pakistan-edit";
};

export interface SrtExportFile {
    filename: string;
    content: string;
    track: SubtitleTrackId;
    scopeSceneId: string | null;
    isTranslation?: boolean;
}

export interface SubtitleTrackPresence {
    hasPrimary: boolean;
    hasSecondary: boolean;
    timelineFileCount: number;
    sourceFileCount: number;
}

const hasPlayableCue = (list?: readonly SubtitleSegment[]): boolean =>
    Boolean(list?.some((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.trim().length > 0));

const hasPlayableTranslationCue = (list?: readonly SubtitleSegment[]): boolean =>
    Boolean(list?.some((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.trim().length > 0 && Boolean(c.translation?.trim())));

/** O(scenes) summary of populated CC 1 / CC 2 tracks and custom-clip subtitle scopes for export menus. */
export const getSubtitleTrackPresence = (draft: VideoDraft): SubtitleTrackPresence => {
    const hasMasterCc1 = hasPlayableCue(draft.subtitles);
    const hasMasterCc1Tr = hasPlayableTranslationCue(draft.subtitles);
    const hasMasterCc2 = hasPlayableCue(draft.secondarySubtitles?.subtitles);
    const hasMasterCc2Tr = hasPlayableTranslationCue(draft.secondarySubtitles?.subtitles);
    const scenes = draft.scenes || [];
    const visibleOwnerIds = new Set<string>();
    let customCc1Owners = 0;
    let customCc1TrOwners = 0;
    let customCc2Owners = 0;
    let customCc2TrOwners = 0;
    for (const sc of scenes) {
        if (sc.hidden) continue;
        const owner = resolveSceneSubtitleOwner(scenes, sc);
        if (!owner || visibleOwnerIds.has(owner.id)) continue;
        visibleOwnerIds.add(owner.id);
        if (hasPlayableCue(owner.subtitles)) customCc1Owners += 1;
        if (hasPlayableTranslationCue(owner.subtitles)) customCc1TrOwners += 1;
        if (hasPlayableCue(owner.secondarySubtitles)) customCc2Owners += 1;
        if (hasPlayableTranslationCue(owner.secondarySubtitles)) customCc2TrOwners += 1;
    }
    let sourceCustomCc1 = 0;
    let sourceCustomCc1Tr = 0;
    let sourceCustomCc2 = 0;
    let sourceCustomCc2Tr = 0;
    for (const sc of scenes) {
        if (!isCustomVideoScene(sc)) continue;
        if (hasPlayableCue(sc.subtitles)) sourceCustomCc1 += 1;
        if (hasPlayableTranslationCue(sc.subtitles)) sourceCustomCc1Tr += 1;
        if (hasPlayableCue(sc.secondarySubtitles)) sourceCustomCc2 += 1;
        if (hasPlayableTranslationCue(sc.secondarySubtitles)) sourceCustomCc2Tr += 1;
    }
    const hasPrimary = hasMasterCc1 || customCc1Owners > 0;
    const hasPrimaryTr = hasMasterCc1Tr || customCc1TrOwners > 0;
    const hasSecondary = hasMasterCc2 || customCc2Owners > 0;
    const hasSecondaryTr = hasMasterCc2Tr || customCc2TrOwners > 0;
    return {
        hasPrimary,
        hasSecondary,
        timelineFileCount: (hasPrimary ? 1 : 0) + (hasPrimaryTr ? 1 : 0) + (hasSecondary ? 1 : 0) + (hasSecondaryTr ? 1 : 0),
        sourceFileCount: (hasMasterCc1 ? 1 : 0) + (hasMasterCc1Tr ? 1 : 0) + (hasMasterCc2 ? 1 : 0) + (hasMasterCc2Tr ? 1 : 0)
            + sourceCustomCc1 + sourceCustomCc1Tr + sourceCustomCc2 + sourceCustomCc2Tr,
    };
};

/** Collects non-empty timeline-aligned `.SRT` exports across CC 1, CC 2, and any attached translations (merged across Master and custom clips). */
export const collectTimelineSrtExports = (draft: VideoDraft): SrtExportFile[] => {
    const { hasPrimary, hasSecondary } = getSubtitleTrackPresence(draft);
    const cc1Content = hasPrimary ? buildTimelineSrtContent(draft, "primary") : "";
    const cc2Content = hasSecondary ? buildTimelineSrtContent(draft, "secondary") : "";
    const hasCc1 = cc1Content.trim().length > 0;
    const hasCc2 = cc2Content.trim().length > 0;
    const base = getVideoExportBaseName(draft);
    const files: SrtExportFile[] = [];
    if (hasCc1) {
        files.push({
            filename: `${base}${hasCc2 ? "-cc1" : ""}.srt`,
            content: cc1Content,
            track: "primary",
            scopeSceneId: null,
        });
        const cc1TrContent = buildTimelineSrtContent(draft, "primary", { translationOnly: true });
        if (cc1TrContent.trim().length > 0) {
            files.push({
                filename: `${base}${hasCc2 ? "-cc1" : ""}-translation.srt`,
                content: cc1TrContent,
                track: "primary",
                scopeSceneId: null,
                isTranslation: true,
            });
        }
    }
    if (hasCc2) {
        files.push({
            filename: `${base}-cc2.srt`,
            content: cc2Content,
            track: "secondary",
            scopeSceneId: null,
        });
        const cc2TrContent = buildTimelineSrtContent(draft, "secondary", { translationOnly: true });
        if (cc2TrContent.trim().length > 0) {
            files.push({
                filename: `${base}-cc2-translation.srt`,
                content: cc2TrContent,
                track: "secondary",
                scopeSceneId: null,
                isTranslation: true,
            });
        }
    }
    return files;
};

/** Collects non-empty raw source-timed `.SRT` exports for Master and each custom-clip scene across CC 1, CC 2, and attached translations. */
export const collectSourceSrtExports = (draft: VideoDraft): SrtExportFile[] => {
    const base = getVideoExportBaseName(draft);
    const files: SrtExportFile[] = [];

    const pushScopePair = (
        cc1Segments: readonly SubtitleSegment[] | undefined,
        cc2Segments: readonly SubtitleSegment[] | undefined,
        sceneSuffix: string,
        scopeSceneId: string | null,
    ): void => {
        const cc1Content = cc1Segments?.length ? buildSrtContent([...cc1Segments]) : "";
        const cc2Content = cc2Segments?.length ? buildSrtContent([...cc2Segments]) : "";
        const hasCc1 = cc1Content.trim().length > 0;
        const hasCc2 = cc2Content.trim().length > 0;
        if (hasCc1) {
            files.push({
                filename: `${base}${sceneSuffix}${hasCc2 ? "-cc1" : ""}-source.srt`,
                content: cc1Content,
                track: "primary",
                scopeSceneId,
            });
            const cc1TrContent = buildSrtContent([...cc1Segments!], { translationOnly: true });
            if (cc1TrContent.trim().length > 0) {
                files.push({
                    filename: `${base}${sceneSuffix}${hasCc2 ? "-cc1" : ""}-translation-source.srt`,
                    content: cc1TrContent,
                    track: "primary",
                    scopeSceneId,
                    isTranslation: true,
                });
            }
        }
        if (hasCc2) {
            files.push({
                filename: `${base}${sceneSuffix}-cc2-source.srt`,
                content: cc2Content,
                track: "secondary",
                scopeSceneId,
            });
            const cc2TrContent = buildSrtContent([...cc2Segments!], { translationOnly: true });
            if (cc2TrContent.trim().length > 0) {
                files.push({
                    filename: `${base}${sceneSuffix}-cc2-translation-source.srt`,
                    content: cc2TrContent,
                    track: "secondary",
                    scopeSceneId,
                    isTranslation: true,
                });
            }
        }
    };

    pushScopePair(draft.subtitles, draft.secondarySubtitles?.subtitles, "", null);
    (draft.scenes || []).forEach((sc, idx) => {
        if (!isCustomVideoScene(sc)) return;
        pushScopePair(sc.subtitles, sc.secondarySubtitles, `-scene${idx + 1}`, sc.id);
    });
    return files;
};

const downloadSrtExportFiles = (files: readonly SrtExportFile[]): number => {
    files.forEach((file, idx) => {
        const trigger = () => {
            downloadBlob(new Blob([file.content], { type: "text/plain;charset=utf-8" }), file.filename);
        };
        if (idx === 0) trigger();
        else setTimeout(trigger, idx * 150);
    });
    return files.length;
};

/** Downloads timeline-aligned `.SRT` files for all populated tracks (CC 1 and/or CC 2). */
export const downloadAllSrtFiles = (draft: VideoDraft): number =>
    downloadSrtExportFiles(collectTimelineSrtExports(draft));

/** Downloads raw source-timed `.SRT` files for all populated Master and custom-clip tracks. */
export const downloadAllSourceSrtFiles = (draft: VideoDraft): number =>
    downloadSrtExportFiles(collectSourceSrtExports(draft));

export const downloadSrtFile = (
    draft: VideoDraft,
    track: SubtitleTrackId = "primary",
    options?: { translationOnly?: boolean }
): void => {
    const subs = track === "secondary" ? draft.secondarySubtitles?.subtitles : draft.subtitles;
    const hasCustomCues = (draft.scenes || []).some((sc) =>
        isCustomVideoScene(sc) && Boolean(track === "secondary" ? sc.secondarySubtitles?.length : sc.subtitles?.length)
    );
    if (!subs?.length && !hasCustomCues) return;
    const content = buildTimelineSrtContent(draft, track, options);
    if (!content.trim()) return;
    const trackSuffix = track === "secondary" ? "-cc2" : "";
    const trSuffix = options?.translationOnly ? "-translation" : "";
    downloadBlob(new Blob([content], { type: "text/plain;charset=utf-8" }), `${getVideoExportBaseName(draft)}${trackSuffix}${trSuffix}.srt`);
};

/** Downloads raw source-media `.SRT` captions (for Master or a scoped custom-clip card) so files round-trip cleanly into `IMPORT .SRT`. */
export const downloadSourceSrtFile = (
    draft: VideoDraft,
    track: SubtitleTrackId = "primary",
    scopeSceneId?: string | null,
    options?: { translationOnly?: boolean }
): void => {
    const scIdx = scopeSceneId ? (draft.scenes || []).findIndex((s) => s.id === scopeSceneId) : -1;
    const scopedScene = scIdx >= 0 ? draft.scenes?.[scIdx] : undefined;
    const subs = scopedScene && isCustomVideoScene(scopedScene)
        ? (track === "secondary" ? scopedScene.secondarySubtitles : scopedScene.subtitles)
        : (track === "secondary" ? draft.secondarySubtitles?.subtitles : draft.subtitles);
    if (!subs?.length) return;
    const content = buildSrtContent(subs, options);
    if (!content.trim()) return;
    const sceneSuffix = scopedScene && isCustomVideoScene(scopedScene) ? `-scene${scIdx + 1}` : "";
    const trackSuffix = track === "secondary" ? "-cc2" : "";
    const trSuffix = options?.translationOnly ? "-translation" : "";
    downloadBlob(new Blob([content], { type: "text/plain;charset=utf-8" }), `${getVideoExportBaseName(draft)}${sceneSuffix}${trackSuffix}${trSuffix}-source.srt`);
};

export const MAX_SRT_BYTES = 2 * 1024 * 1024;
export const MAX_SRT_CUES = 5000;

const SRT_TIME_RANGE_RE = /^(\d{1,3}):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[.,](\d{1,3})(?:\s+.*)?$/;

const parseSrtTimestampMatch = (hh: string, mm: string, ss: string, ms: string): number | null => {
    const h = Number(hh);
    const m = Number(mm);
    const s = Number(ss);
    const frac = Number(ms.padEnd(3, "0").slice(0, 3));
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s) || !Number.isFinite(frac)) return null;
    if (h < 0 || m < 0 || m >= 60 || s < 0 || s >= 60 || frac < 0 || frac >= 1000) return null;
    return h * 3600 + m * 60 + s + frac / 1000;
};

const stripSrtMarkupLines = (lines: string[]): string =>
    lines
        .map((line) => line.replace(/\{\\[^}]*\}/g, "").replace(/<[^>]+>/g, "").trim())
        .filter((line) => line.length > 0)
        .join("\n");

/** Parses a standard `.SRT` subtitle file into sorted source-timed `SubtitleSegment[]` (BOM/CRLF safe, Urdu ZWNJ/ZWJ & dual-speaker `- ` preserved). */
export const parseSrtContent = (
    raw: string
): { ok: true; segments: SubtitleSegment[] } | { ok: false; error: string } => {
    if (typeof raw !== "string") return { ok: false, error: "Invalid subtitle file." };
    if (raw.length > MAX_SRT_BYTES) return { ok: false, error: "Subtitle .SRT file exceeds 2 MB limit." };

    const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    if (!normalized) return { ok: false, error: "No valid subtitle cues found in .SRT file." };

    const blocks = normalized.split(/\n{2,}/);
    const segments: SubtitleSegment[] = [];

    for (const block of blocks) {
        const lines = block.split("\n").map((l) => l.trimEnd());
        const tcIdx = lines.findIndex((l) => SRT_TIME_RANGE_RE.test(l.trim()));
        if (tcIdx < 0) continue;

        const match = lines[tcIdx]!.trim().match(SRT_TIME_RANGE_RE);
        if (!match) continue;

        const start = parseSrtTimestampMatch(match[1]!, match[2]!, match[3]!, match[4]!);
        const end = parseSrtTimestampMatch(match[5]!, match[6]!, match[7]!, match[8]!);
        if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

        const text = stripSrtMarkupLines(lines.slice(tcIdx + 1));
        if (!text) continue;

        segments.push({
            id: `srt-${generateShortId()}`,
            start: Math.round(start * 1000) / 1000,
            end: Math.round(end * 1000) / 1000,
            text,
        });
        if (segments.length > MAX_SRT_CUES) {
            return { ok: false, error: `Subtitle .SRT exceeds ${MAX_SRT_CUES} cues limit.` };
        }
    }

    if (segments.length === 0) {
        return { ok: false, error: "No valid subtitle cues found in .SRT file." };
    }

    segments.sort((a, b) => a.start - b.start || a.end - b.end);
    return { ok: true, segments };
};
