import {
    applyUrduDefaultsIfTransitioned,
    clamp,
    createAdjacentSubtitle,
    hasUrduScriptInSubtitles,
    isUrduFontId,
    round2,
    splitCueToDualSpeaker,
    type SubtitleSegment,
    type TimelineScene,
    type TranscribeLanguageMode,
    type VideoDraft,
} from "@/types/news";
import type { SubtitleStylePatch } from "../components/SubtitleStyleDeck";

/** Switches subtitle font/color/bold preset cleanly between English & Urdu/Punjabi styles. */
export const applyTrackLanguageStyle = (
    targetDraft: VideoDraft,
    mode: TranscribeLanguageMode
): VideoDraft => {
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

/** Applies updated cue segments to either Master or a scoped custom-clip scene with Urdu/EN style sync. */
export const applySubtitleTrackSegments = (
    draft: VideoDraft,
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
            ? applyTrackLanguageStyle(nextDraft, preferredLang)
            : nextDraft;
        return applyUrduDefaultsIfTransitioned(withLang, prevSubs, nextSubs);
    };

    if (opts?.activeCustomEntry) {
        const scenes = draft.scenes || [];
        const targetIdx = opts.activeCustomEntry.idx;
        const targetScene = scenes[targetIdx];
        if (!targetScene) return draft;
        const nextScene = { ...targetScene };
        if (enableTrack && nextScene.showSubtitles === false) delete nextScene.showSubtitles;
        nextScene.subtitles = nextSubs.length ? nextSubs : undefined;
        const nextScenes = [...scenes];
        nextScenes[targetIdx] = nextScene;
        return finalize({
            ...draft,
            scenes: nextScenes,
            ...(enableTrack ? { showSubtitles: true } : {}),
        });
    }

    return finalize({
        ...draft,
        subtitles: nextSubs,
        ...(enableTrack ? { showSubtitles: true } : {}),
    });
};

/** Applies style overrides cleanly to subtitle draft fields. */
export const applySubtitleTrackStyle = (
    draft: VideoDraft,
    patch: SubtitleStylePatch
): VideoDraft => ({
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
});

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
