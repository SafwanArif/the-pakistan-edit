import {
    applyUrduDefaultsIfTransitioned,
    clamp,
    createAdjacentSubtitle,
    createSecondarySubtitleTrackFromPrimary,
    hasUrduScriptInSubtitles,
    isUrduFontId,
    round2,
    splitCueToDualSpeaker,
    type SecondarySubtitleTrack,
    type SubtitleSegment,
    type TimelineScene,
    type TranscribeLanguageMode,
    type VideoDraft,
} from "@/types/news";
import type { SubtitleTrackId } from "@/utils/subtitleLayout";
import type { SubtitleStylePatch } from "../components/SubtitleStyleDeck";

/** Switches a subtitle track's font/color/bold preset cleanly between English & Urdu/Punjabi styles. */
export const applyTrackLanguageStyle = (
    targetDraft: VideoDraft,
    track: SubtitleTrackId,
    mode: TranscribeLanguageMode
): VideoDraft => {
    if (track === "secondary") {
        const sec = targetDraft.secondarySubtitles;
        if (!sec) return targetDraft;
        if (mode === "en") {
            if (!isUrduFontId(sec.font)) return targetDraft;
            return { ...targetDraft, secondarySubtitles: { ...sec, font: "plus-jakarta", color: "white", bold: false } };
        }
        const nextFont = isUrduFontId(sec.font) ? sec.font : "noto-nastaliq";
        if (sec.font === nextFont && sec.color === "green" && sec.bold === true) return targetDraft;
        return { ...targetDraft, secondarySubtitles: { ...sec, font: nextFont, color: "green", bold: true } };
    }
    if (mode === "en") {
        if (!isUrduFontId(targetDraft.subtitleFont)) return targetDraft;
        return { ...targetDraft, subtitleFont: "plus-jakarta", subtitleColor: "white", subtitleBold: false };
    }
    const nextFont = isUrduFontId(targetDraft.subtitleFont) ? targetDraft.subtitleFont : "noto-nastaliq";
    if (targetDraft.subtitleFont === nextFont && targetDraft.subtitleColor === "green" && targetDraft.subtitleBold === true) {
        return targetDraft;
    }
    return { ...targetDraft, subtitleFont: nextFont, subtitleColor: "green", subtitleBold: true };
};

/** Applies updated cue segments to either Master or a scoped custom-clip track with Urdu/EN style sync. */
export const applySubtitleTrackSegments = (
    draft: VideoDraft,
    activeTrack: SubtitleTrackId,
    prevSubs: SubtitleSegment[],
    nextSubs: SubtitleSegment[],
    opts?: {
        activeCustomEntry?: { idx: number; scene: TimelineScene } | null;
        enableTrack?: boolean;
        preferredLang?: TranscribeLanguageMode;
    }
): VideoDraft => {
    const enableTrack = opts?.enableTrack ?? false;
    const preferredLang = opts?.preferredLang;
    const finalize = (nextDraft: VideoDraft): VideoDraft => {
        const withLang = preferredLang && !(preferredLang === "en" && hasUrduScriptInSubtitles(nextSubs))
            ? applyTrackLanguageStyle(nextDraft, activeTrack, preferredLang)
            : nextDraft;
        return applyUrduDefaultsIfTransitioned(withLang, activeTrack, prevSubs, nextSubs);
    };

    if (opts?.activeCustomEntry) {
        const scenes = draft.scenes || [];
        const targetIdx = opts.activeCustomEntry.idx;
        const targetScene = scenes[targetIdx];
        if (!targetScene) return draft;
        const nextScene = { ...targetScene };
        if (enableTrack && nextScene.showSubtitles === false) delete nextScene.showSubtitles;
        if (activeTrack === "secondary") nextScene.secondarySubtitles = nextSubs;
        else nextScene.subtitles = nextSubs.length ? nextSubs : undefined;
        const nextScenes = [...scenes];
        nextScenes[targetIdx] = nextScene;
        const baseSec = draft.secondarySubtitles ?? { ...createSecondarySubtitleTrackFromPrimary(draft), hideOnMaster: true };
        return finalize({
            ...draft,
            scenes: nextScenes,
            ...(activeTrack === "secondary"
                ? { secondarySubtitles: enableTrack ? { ...baseSec, enabled: true } : baseSec }
                : (enableTrack ? { showSubtitles: true } : {})),
        });
    }

    if (activeTrack === "secondary") {
        const baseSec = draft.secondarySubtitles ?? createSecondarySubtitleTrackFromPrimary(draft);
        const cleanSec: SecondarySubtitleTrack = { ...baseSec };
        delete cleanSec.hideOnMaster;
        return finalize({
            ...draft,
            secondarySubtitles: {
                ...cleanSec,
                subtitles: nextSubs,
                ...(enableTrack ? { enabled: true } : {}),
            },
        });
    }

    return finalize({
        ...draft,
        subtitles: nextSubs,
        ...(enableTrack ? { showSubtitles: true } : {}),
    });
};

/** Applies style overrides cleanly to either primary (`CC 1`) or secondary (`CC 2`) track fields. */
export const applySubtitleTrackStyle = (
    draft: VideoDraft,
    activeTrack: SubtitleTrackId,
    patch: SubtitleStylePatch
): VideoDraft => {
    if (activeTrack === "secondary") {
        const baseSec = draft.secondarySubtitles ?? createSecondarySubtitleTrackFromPrimary(draft);
        const nextSec: SecondarySubtitleTrack = { ...baseSec };
        if (patch.enabled !== undefined) nextSec.enabled = patch.enabled;
        if (patch.position !== undefined) nextSec.position = patch.position;
        if ("offsetYByRatio" in patch) {
            if (patch.offsetYByRatio && Object.keys(patch.offsetYByRatio).length) nextSec.offsetYByRatio = patch.offsetYByRatio;
            else delete nextSec.offsetYByRatio;
        }
        if (patch.fontSize !== undefined) nextSec.fontSize = patch.fontSize;
        if (patch.font !== undefined) nextSec.font = patch.font;
        if (patch.backdrop !== undefined) nextSec.backdrop = patch.backdrop;
        if (patch.color !== undefined) nextSec.color = patch.color;
        if (patch.bold !== undefined) nextSec.bold = patch.bold;
        if (patch.grow !== undefined) nextSec.grow = patch.grow;
        if (patch.speakerColor !== undefined) nextSec.speakerColor = patch.speakerColor;
        if ("ignoreSafeZone" in patch) {
            if (patch.ignoreSafeZone) nextSec.ignoreSafeZone = true;
            else delete nextSec.ignoreSafeZone;
        }
        if ("translation" in patch) {
            if (patch.translation && Object.keys(patch.translation).length) nextSec.translation = patch.translation;
            else delete nextSec.translation;
        }
        return { ...draft, secondarySubtitles: nextSec };
    }

    return {
        ...draft,
        ...(patch.enabled !== undefined ? { showSubtitles: patch.enabled } : {}),
        ...(patch.position !== undefined ? { subtitlePosition: patch.position } : {}),
        ...("offsetYByRatio" in patch ? { subtitleOffsetYByRatio: patch.offsetYByRatio } : {}),
        ...(patch.fontSize !== undefined ? { subtitleFontSize: patch.fontSize } : {}),
        ...(patch.font !== undefined ? { subtitleFont: patch.font } : {}),
        ...(patch.backdrop !== undefined ? { subtitleBackdrop: patch.backdrop } : {}),
        ...(patch.color !== undefined ? { subtitleColor: patch.color } : {}),
        ...(patch.bold !== undefined ? { subtitleBold: patch.bold } : {}),
        ...(patch.grow !== undefined ? { subtitleGrow: patch.grow } : {}),
        ...(patch.speakerColor !== undefined ? { subtitleSpeakerColor: patch.speakerColor } : {}),
        ...("ignoreSafeZone" in patch ? { subtitleIgnoreSafeZone: patch.ignoreSafeZone } : {}),
        ...("translation" in patch ? { subtitleTranslation: patch.translation } : {}),
    };
};

/** Replaces the text of a single cue segment. */
export const updateCueText = (segments: SubtitleSegment[], id: string, text: string): SubtitleSegment[] =>
    segments.map((s) => (s.id === id ? { ...s, text } : s));

/** Updates or clears the attached translation string on a single cue segment. */
export const updateCueTranslation = (segments: SubtitleSegment[], id: string, translation: string): SubtitleSegment[] =>
    segments.map((s) => {
        if (s.id !== id) return s;
        if (!translation) {
            const { translation: _omit, ...rest } = s;
            void _omit;
            return rest;
        }
        return { ...s, translation };
    });

/** Toggles speaker label `1 ↔ 2` on a single cue segment. */
export const toggleCueSpeaker = (segments: SubtitleSegment[], id: string): SubtitleSegment[] =>
    segments.map((s) => (s.id === id ? { ...s, speaker: s.speaker === 2 ? 1 : 2 } : s));

/** Clamps and updates a cue's `start` or `end` time and returns a start-sorted array (or `null` when unchanged). */
export const updateCueTiming = (
    segments: SubtitleSegment[],
    id: string,
    field: "start" | "end",
    nextSec: number,
    maxClipDuration?: number
): SubtitleSegment[] | null => {
    const maxDur = maxClipDuration && maxClipDuration > 0 ? maxClipDuration : undefined;
    let changed = false;
    const updated = segments.map((s) => {
        if (s.id !== id) return s;
        if (field === "start") {
            const startCap = maxDur ? Math.max(0, maxDur - 0.1) : undefined;
            const start = round2(startCap !== undefined ? clamp(nextSec, 0, startCap) : Math.max(0, nextSec));
            const rawEnd = Math.max(start + 0.1, s.end);
            const end = round2(maxDur ? Math.min(maxDur, rawEnd) : rawEnd);
            if (start === s.start && end === s.end) return s;
            changed = true;
            return { ...s, start, end };
        }
        const rawEnd = Math.max(s.start + 0.1, Math.max(0, nextSec));
        const end = round2(maxDur ? Math.min(maxDur, rawEnd) : rawEnd);
        if (end === s.end) return s;
        changed = true;
        return { ...s, end };
    });
    return changed ? updated.toSorted((a, b) => a.start - b.start) : null;
};

/** Inserts a new blank cue immediately above or below `id`, returning the inserted segment and sorted list. */
export const insertAdjacentCue = (
    segments: SubtitleSegment[],
    id: string,
    position: "above" | "below",
    maxClipDuration?: number
): { inserted: SubtitleSegment; nextSegments: SubtitleSegment[] } | null => {
    const idx = segments.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const inserted = createAdjacentSubtitle(segments, idx, position, maxClipDuration);
    const insertAt = position === "above" ? idx : idx + 1;
    const nextSegments = [...segments.slice(0, insertAt), inserted, ...segments.slice(insertAt)]
        .toSorted((a, b) => a.start - b.start);
    return { inserted, nextSegments };
};

/** Splits a single cue into a dual-speaker cue, returning the original for row undo history. */
export const splitCueDualAt = (
    segments: SubtitleSegment[],
    id: string
): { original: SubtitleSegment; nextSegments: SubtitleSegment[] } | null => {
    const idx = segments.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const original = segments[idx]!;
    const split = splitCueToDualSpeaker(original);
    return { original, nextSegments: [...segments.slice(0, idx), split, ...segments.slice(idx + 1)] };
};

/** Combines a cue with its immediate successor, returning both originals for row undo history. */
export const combineCueWithNext = (
    segments: SubtitleSegment[],
    id: string,
    combine: (a: SubtitleSegment, b: SubtitleSegment) => SubtitleSegment
): { originals: [SubtitleSegment, SubtitleSegment]; nextSegments: SubtitleSegment[] } | null => {
    const idx = segments.findIndex((s) => s.id === id);
    if (idx < 0 || idx + 1 >= segments.length) return null;
    const first = segments[idx]!;
    const second = segments[idx + 1]!;
    return {
        originals: [first, second],
        nextSegments: [...segments.slice(0, idx), combine(first, second), ...segments.slice(idx + 2)],
    };
};
