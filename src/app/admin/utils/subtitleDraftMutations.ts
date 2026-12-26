import {
    applyUrduDefaultsIfTransitioned,
    createSecondarySubtitleTrackFromPrimary,
    hasUrduScriptInSubtitles,
    isUrduFontId,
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
