import {
    ensureSortedKeyframes,
    formatTimecode,
    getSceneRoleLabel,
    getVideoGradePresetId,
    type SecondarySubtitleTrack,
    type SubtitleSegment,
    type TimelineScene,
    type VideoAspectRatio,
    type VideoDraft,
    type VideoKeyframe,
} from "@/types/news";
import { generateShortId } from "@/utils/idUtils";
import { toPersistableDraft } from "./videoIngestHelpers";

export const VIDEO_HISTORY_LIMIT = 20;

export interface VideoHistoryEntry {
    id: string;
    label: string;
    timestamp: number;
    snapshot: VideoDraft;
}

export interface VideoHistoryState {
    entries: VideoHistoryEntry[];
    index: number;
}

const deepEqual = (a: unknown, b: unknown): boolean => {
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
        return true;
    }
    if (Array.isArray(b)) return false;
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    let definedA = 0;
    for (const key in objA) {
        if (!Object.hasOwn(objA, key) || objA[key] === undefined) continue;
        definedA++;
        if (!deepEqual(objA[key], objB[key])) return false;
    }
    let definedB = 0;
    for (const key in objB) {
        if (Object.hasOwn(objB, key) && objB[key] !== undefined) definedB++;
    }
    return definedA === definedB;
};

/** Strips bulky transient index arrays before recording a Video undo/redo snapshot. */
export const toVideoHistorySnapshot = (draft: VideoDraft): VideoDraft => toPersistableDraft(draft);

/** Creates a fresh single-entry Video history stack anchored at `"Session start"`. */
export const createInitialVideoHistory = (draft: VideoDraft, timestamp = Date.now()): VideoHistoryState => ({
    entries: [{
        id: "hist-0",
        label: "Session start",
        timestamp,
        snapshot: toVideoHistorySnapshot(draft),
    }],
    index: 0,
});

const describeSceneChange = (prevScenes: TimelineScene[], nextScenes: TimelineScene[]): string | null => {
    const prevById = new Map(prevScenes.map((s) => [s.id, s]));
    const nextById = new Map(nextScenes.map((s) => [s.id, s]));

    for (let i = 0; i < nextScenes.length; i++) {
        const ns = nextScenes[i]!;
        if (!prevById.has(ns.id)) return `Added ${getSceneRoleLabel(nextScenes, i)}`;
    }
    for (let i = 0; i < prevScenes.length; i++) {
        const ps = prevScenes[i]!;
        if (!nextById.has(ps.id)) return `Deleted ${getSceneRoleLabel(prevScenes, i)}`;
    }
    if (prevScenes.length === nextScenes.length && prevScenes.some((ps, i) => nextScenes[i]?.id !== ps.id)) {
        return "Reordered timeline cards";
    }
    for (let i = 0; i < nextScenes.length; i++) {
        const ns = nextScenes[i]!;
        const ps = prevById.get(ns.id);
        if (!ps || deepEqual(ps, ns)) continue;
        const role = getSceneRoleLabel(nextScenes, i);
        if (Boolean(ps.hidden) !== Boolean(ns.hidden)) return `${ns.hidden ? "Hid" : "Showed"} ${role}`;
        if (ps.hookSourceSceneId !== ns.hookSourceSceneId) return `${role} source clip changed`;
        if (ps.duration !== ns.duration) return `${role} duration → ${ns.duration}s`;
        if (ps.clipStartOffset !== ns.clipStartOffset) {
            return ns.clipStartOffset !== undefined ? `${role} in-point → ${formatTimecode(ns.clipStartOffset)}` : `${role} in-point reset`;
        }
        if (Boolean(ps.muteAudio) !== Boolean(ns.muteAudio)) return `${role} audio ${ns.muteAudio ? "muted" : "unmuted"}`;
        if (ps.mediaUrl !== ns.mediaUrl) return ns.mediaUrl ? `${role} B-roll attached` : `${role} reverted to master`;
        if (ps.mediaType !== ns.mediaType) return `${role} mode → ${(ns.mediaType || "video").toUpperCase()}`;
        if (Boolean(ps.fadeIn) !== Boolean(ns.fadeIn) || Boolean(ps.fadeOut) !== Boolean(ns.fadeOut)
            || ps.fadeInPreset !== ns.fadeInPreset || ps.fadeOutPreset !== ns.fadeOutPreset) {
            return `${role} fade updated`;
        }
        if (ps.headingStart !== ns.headingStart || ps.headingEnd !== ns.headingEnd || ps.headingTransition !== ns.headingTransition) {
            return ns.headingStart === undefined && ns.headingEnd === undefined
                ? `${role} heading → FULL CARD`
                : `${role} heading timing updated`;
        }
        if (ps.shareHookText !== ns.shareHookText) return ns.shareHookText === false ? "Un-anchored Re-Hook" : "Anchored Re-Hook";
        if (ps.showSubtitles !== ns.showSubtitles) return `${role} captions ${ns.showSubtitles === false ? "OFF" : "ON"}`;
        if (ps.title !== ns.title) return `${role} headline edited`;
        if (ps.subtitle !== ns.subtitle) return `${role} subtitle edited`;
        return `${role} updated`;
    }
    return null;
};

const describeKeyframeChange = (prevKfs: readonly VideoKeyframe[], nextKfs: readonly VideoKeyframe[]): string | null => {
    if (prevKfs.length > 0 && nextKfs.length === 0) return "Cleared all keyframes";
    const prevById = new Map(prevKfs.map((k) => [k.id, k]));
    const nextById = new Map(nextKfs.map((k) => [k.id, k]));

    const addedCount = nextKfs.filter((k) => !prevById.has(k.id)).length;
    if (addedCount >= 2 || (prevKfs.length > 0 && addedCount === nextKfs.length && nextKfs.length > 0)) {
        return `Keyframes imported (${nextKfs.length})`;
    }
    for (const nk of nextKfs) {
        if (!prevById.has(nk.id)) return `Keyframe added @ ${formatTimecode(nk.time)}`;
    }
    for (const pk of prevKfs) {
        if (!nextById.has(pk.id)) return `Keyframe removed @ ${formatTimecode(pk.time)}`;
    }
    for (const nk of nextKfs) {
        const pk = prevById.get(nk.id);
        if (!pk || deepEqual(pk, nk)) continue;
        if (pk.easing !== nk.easing) return `Keyframe → ${nk.easing === "snap" ? "SNAP" : "GLIDE"}`;
        if (pk.time !== nk.time || pk.pre?.time !== nk.pre?.time) return `Keyframe moved @ ${formatTimecode(nk.time)}`;
        return `Keyframe framing @ ${formatTimecode(nk.time)}`;
    }
    return null;
};

const describeSubtitleChange = (prevSubs: readonly SubtitleSegment[], nextSubs: readonly SubtitleSegment[]): string => {
    if (prevSubs.length === 0 && nextSubs.length > 0) return `Subtitles loaded (${nextSubs.length})`;
    if (prevSubs.length > 0 && nextSubs.length === 0) return "Subtitles cleared";
    const prevIds = new Set(prevSubs.map((s) => s.id));
    if (nextSubs.length > 0 && !nextSubs.some((s) => prevIds.has(s.id))) {
        return `Subtitles replaced (${nextSubs.length})`;
    }
    if (nextSubs.length > prevSubs.length) return "Subtitle line added";
    if (nextSubs.length < prevSubs.length) return "Subtitle line removed";
    return "Subtitle edited";
};

/** Derives a concise human-readable label for a single transition `prev → next` in Video history. */
export const describeVideoDraftDiff = (prev: VideoDraft, next: VideoDraft): string => {
    if (prev.aspectRatio !== next.aspectRatio) return `Aspect ratio → ${next.aspectRatio}`;
    if (!deepEqual(prev.scenes || [], next.scenes || [])) {
        const sceneMsg = describeSceneChange(prev.scenes || [], next.scenes || []);
        if (sceneMsg) return sceneMsg;
    }
    if (!deepEqual(prev.keyframes ?? [], next.keyframes ?? [])) {
        const kfMsg = describeKeyframeChange(prev.keyframes ?? [], next.keyframes ?? []);
        if (kfMsg) return kfMsg;
    }
    if (prev.headline !== next.headline) return "Headline edited";
    if (prev.subtitle !== next.subtitle) return "Subtitle edited";
    if (prev.category !== next.category) return "Category updated";
    if (prev.creditName !== next.creditName || prev.creditPrefix !== next.creditPrefix) return "Footage credit updated";
    if (prev.sourceName !== next.sourceName || prev.sourcePrefix !== next.sourcePrefix) return "Source updated";
    if (prev.enableOutro !== next.enableOutro) return next.enableOutro ? "Outro enabled" : "Outro disabled";
    if (prev.outroDuration !== next.outroDuration) return `Outro duration → ${next.outroDuration}s`;
    if (prev.outroCta !== next.outroCta) return "Outro statement edited";
    if (prev.outroPrompt !== next.outroPrompt) return "Outro CTA edited";
    if (prev.outroKicker !== next.outroKicker) return "Outro kicker edited";
    if (prev.outroFiledUnder !== next.outroFiledUnder) return "Outro tag bar edited";
    if (prev.outroSheen !== next.outroSheen || prev.outroSheenDirection !== next.outroSheenDirection) return "Outro sheen updated";
    if (prev.outroAudioCarry !== next.outroAudioCarry || prev.outroAudioFade !== next.outroAudioFade || prev.outroAudioDuration !== next.outroAudioDuration) return "Outro audio updated";
    if (!deepEqual(prev.subtitles ?? [], next.subtitles ?? [])) return describeSubtitleChange(prev.subtitles ?? [], next.subtitles ?? []);
    if (prev.showSubtitles !== next.showSubtitles || prev.subtitlePosition !== next.subtitlePosition
        || prev.subtitleFontSize !== next.subtitleFontSize || prev.subtitleFont !== next.subtitleFont
        || prev.subtitleBackdrop !== next.subtitleBackdrop || prev.subtitleColor !== next.subtitleColor
        || prev.subtitleBold !== next.subtitleBold || prev.subtitleGrow !== next.subtitleGrow
        || prev.subtitleSpeakerColor !== next.subtitleSpeakerColor || prev.subtitleIgnoreSafeZone !== next.subtitleIgnoreSafeZone
        || !deepEqual(prev.subtitleOffsetYByRatio, next.subtitleOffsetYByRatio)) {
        return "Subtitle style updated";
    }
    if (!deepEqual(prev.secondarySubtitles, next.secondarySubtitles)) {
        if (!prev.secondarySubtitles && next.secondarySubtitles) return "CC 2 added";
        if (prev.secondarySubtitles && !next.secondarySubtitles) return "CC 2 removed";
        if (prev.secondarySubtitles && next.secondarySubtitles
            && !deepEqual(prev.secondarySubtitles.subtitles, next.secondarySubtitles.subtitles)) {
            return `CC 2 · ${describeSubtitleChange(prev.secondarySubtitles.subtitles, next.secondarySubtitles.subtitles)}`;
        }
        return "CC 2 style updated";
    }
    if (!deepEqual(prev.defaultFramingByRatio, next.defaultFramingByRatio)) {
        return "Default framing updated";
    }
    if (prev.headlinePreset !== next.headlinePreset
        || !deepEqual(prev.headingPresets, next.headingPresets)
        || !deepEqual(prev.headingOffsetYByRatio, next.headingOffsetYByRatio)) {
        return "Heading layout updated";
    }
    if (Boolean(prev.cropBlackBars) !== Boolean(next.cropBlackBars)) return `Black-bar crop ${next.cropBlackBars ? "ON" : "OFF"}`;
    if (!deepEqual(prev.cropBarTrim, next.cropBarTrim)) return "Crop bar edge trim updated";
    if (prev.enableAmbientBlur !== next.enableAmbientBlur) return `Ambient blur ${next.enableAmbientBlur === false ? "OFF" : "ON"}`;
    if (Boolean(prev.isMuted) !== Boolean(next.isMuted)) return `Master audio ${next.isMuted ? "muted" : "unmuted"}`;
    if (prev.volume !== next.volume) return `Volume → ${Math.round((next.volume ?? 1) * 100)}%`;
    if (prev.normalizeAudio !== next.normalizeAudio) return `Broadcast LUFS ${next.normalizeAudio === false ? "OFF" : "ON"}`;
    if (prev.gradeGamma !== next.gradeGamma || prev.gradeContrast !== next.gradeContrast || prev.gradeSaturation !== next.gradeSaturation) {
        const preset = getVideoGradePresetId(next);
        if (preset === "original") return "Colour grade reset";
        if (preset === "mobile-pop") return "Grade preset → Mobile Pop";
        return "Colour grade updated";
    }
    if (prev.gradeSharpenMode !== next.gradeSharpenMode || prev.gradeSharpen !== next.gradeSharpen) {
        if ((next.gradeSharpenMode ?? "off") === "off") return "Sharpen → Off";
        if (next.gradeSharpenMode === "auto") return "Sharpen → Auto";
        return "Sharpen adjusted";
    }
    if (prev.enableMotion !== next.enableMotion || prev.enableLogo !== next.enableLogo
        || prev.motionWordmark !== next.motionWordmark || prev.motionText !== next.motionText
        || prev.showProgressBar !== next.showProgressBar || prev.progressBarAnchor !== next.progressBarAnchor
        || !deepEqual(prev.starCues, next.starCues) || !deepEqual(prev.sheenCues, next.sheenCues)
        || prev.sheenDirection !== next.sheenDirection || prev.starMorphDuration !== next.starMorphDuration
        || prev.starHoldDuration !== next.starHoldDuration || prev.starScale !== next.starScale
        || prev.starSpinMode !== next.starSpinMode || prev.starSequence !== next.starSequence
        || prev.starHoldFeel !== next.starHoldFeel) {
        return "Motion & branding updated";
    }
    return "Draft edited";
};

/** Appends a deduplicated labeled snapshot to bounded Video history (`max 20`), truncating any redo tail. */
export const pushVideoHistoryEntry = (
    prev: VideoHistoryState,
    draft: VideoDraft,
    options?: { label?: string; timestamp?: number }
): VideoHistoryState => {
    const snap = toVideoHistorySnapshot(draft);
    const base = prev.entries.slice(0, prev.index + 1);
    const head = base[base.length - 1];
    if (head && deepEqual(head.snapshot, snap)) return prev;
    const label = options?.label ?? (head ? describeVideoDraftDiff(head.snapshot, snap) : "Draft edited");
    const entry: VideoHistoryEntry = {
        id: generateShortId(),
        label,
        timestamp: options?.timestamp ?? Date.now(),
        snapshot: snap,
    };
    const entries = [...base, entry].slice(-VIDEO_HISTORY_LIMIT);
    return { entries, index: entries.length - 1 };
};

const RATIOS: readonly VideoAspectRatio[] = ["9:16", "4:5", "16:9"];
const REVERTABLE_SCALAR_KEYS: readonly (keyof VideoDraft)[] = [
    "category", "headline", "subtitle", "sourceName", "sourcePrefix", "creditName", "creditPrefix",
    "aspectRatio", "headlinePreset", "volume", "isMuted", "normalizeAudio",
    "gradeGamma", "gradeContrast", "gradeSaturation", "gradeSharpenMode", "gradeSharpen",
    "enableOutro", "outroDuration", "outroCta", "outroPrompt", "outroKicker", "outroFiledUnder", "outroSheen", "outroSheenDirection", "outroAudioCarry", "outroAudioFade", "outroAudioDuration",
    "showSubtitles", "subtitlePosition", "subtitleFontSize", "subtitleFont", "subtitleBackdrop", "subtitleColor", "subtitleBold", "subtitleGrow", "subtitleSpeakerColor", "subtitleIgnoreSafeZone", "subtitleTranslation",
    "enableMotion", "enableLogo", "motionWordmark", "motionText", "showProgressBar", "progressBarAnchor",
    "starCues", "sheenCues", "sheenDirection", "starMorphDuration", "starHoldDuration", "starScale",
    "starSpinMode", "starSequence", "starHoldFeel", "enableAmbientBlur", "cropBlackBars", "cropBarTrim",
];
const SCENE_KEY_MAP = {
    title: true, subtitle: true, duration: true, mediaType: true, mediaUrl: true, mediaName: true, mediaDuration: true,
    mediaWidth: true, mediaHeight: true,
    sourceName: true, creditName: true, clipStartOffset: true, exportLoopAnchorOffset: true, hookSourceSceneId: true, fadeOut: true, fadeOutPreset: true,
    fadeIn: true, fadeInPreset: true, showSubtitles: true, shareHookText: true, muteAudio: true, hidden: true,
    headingStart: true, headingEnd: true, headingTransition: true, subtitles: true, secondarySubtitles: true,
} satisfies Record<Exclude<keyof TimelineScene, "id">, true>;
const SCENE_KEYS = Object.keys(SCENE_KEY_MAP) as (keyof typeof SCENE_KEY_MAP)[];

const revertSceneList = (curScenes: TimelineScene[], prevScenes: TimelineScene[], nextScenes: TimelineScene[]): TimelineScene[] => {
    const prevById = new Map(prevScenes.map((s, idx) => [s.id, { scene: s, idx }]));
    const nextById = new Map(nextScenes.map((s) => [s.id, s]));
    const addedIds = new Set(nextScenes.filter((s) => !prevById.has(s.id)).map((s) => s.id));
    const removed = prevScenes.filter((s) => !nextById.has(s.id));

    let out: TimelineScene[] = curScenes.filter((s) => !addedIds.has(s.id));
    if (out.length === 0) out = curScenes.slice(0, 1);

    for (const ps of removed) {
        if (!out.some((s) => s.id === ps.id)) {
            const origIdx = prevById.get(ps.id)?.idx ?? out.length;
            out.splice(Math.min(origIdx, out.length), 0, ps);
        }
    }

    const wasPureOrderShift =
        prevScenes.length === nextScenes.length
        && prevScenes.length === out.length
        && prevScenes.every((ps) => out.some((s) => s.id === ps.id))
        && prevScenes.some((ps, i) => nextScenes[i]?.id !== ps.id);
    if (wasPureOrderShift) {
        const curById = new Map(out.map((s) => [s.id, s]));
        out = prevScenes.map((ps) => curById.get(ps.id)!);
    }

    return out.map((cs) => {
        const pEntry = prevById.get(cs.id);
        const ns = nextById.get(cs.id);
        if (!pEntry || !ns || deepEqual(pEntry.scene, ns)) return cs;
        const patched: TimelineScene = { ...cs };
        for (const key of SCENE_KEYS) {
            if (!deepEqual(pEntry.scene[key], ns[key])) {
                if (pEntry.scene[key] === undefined) delete patched[key];
                else (patched as unknown as Record<string, unknown>)[key] = pEntry.scene[key];
            }
        }
        return patched;
    });
};

const revertKeyframeList = (
    curKfs: readonly VideoKeyframe[] | undefined,
    prevKfs: readonly VideoKeyframe[] | undefined,
    nextKfs: readonly VideoKeyframe[] | undefined
): VideoKeyframe[] | undefined => {
    const pList = prevKfs ?? [];
    const nList = nextKfs ?? [];
    if (deepEqual(pList, nList)) return curKfs ? [...curKfs] : undefined;

    const prevById = new Map(pList.map((k) => [k.id, k]));
    const nextById = new Map(nList.map((k) => [k.id, k]));
    const addedIds = new Set(nList.filter((k) => !prevById.has(k.id)).map((k) => k.id));

    const out: VideoKeyframe[] = (curKfs ?? [])
        .filter((k) => !addedIds.has(k.id))
        .map((ck) => {
            const pk = prevById.get(ck.id);
            const nk = nextById.get(ck.id);
            return pk && nk && !deepEqual(pk, nk) ? pk : ck;
        });

    for (const pk of pList) {
        if (!nextById.has(pk.id) && !out.some((k) => k.id === pk.id)) out.push(pk);
    }
    return [...ensureSortedKeyframes(out)];
};

const revertSubtitleList = (
    curSubs: readonly SubtitleSegment[] | undefined,
    prevSubs: readonly SubtitleSegment[] | undefined,
    nextSubs: readonly SubtitleSegment[] | undefined
): SubtitleSegment[] | undefined => {
    const pList = prevSubs ?? [];
    const nList = nextSubs ?? [];
    if (deepEqual(pList, nList)) return curSubs ? [...curSubs] : undefined;
    if (pList.length === 0 || nList.length === 0) return prevSubs ? [...prevSubs] : undefined;

    const prevById = new Map(pList.map((s) => [s.id, s]));
    const nextById = new Map(nList.map((s) => [s.id, s]));
    const addedIds = new Set(nList.filter((s) => !prevById.has(s.id)).map((s) => s.id));

    const out: SubtitleSegment[] = (curSubs ?? [])
        .filter((s) => !addedIds.has(s.id))
        .map((cs) => {
            const ps = prevById.get(cs.id);
            const ns = nextById.get(cs.id);
            return ps && ns && !deepEqual(ps, ns) ? ps : cs;
        });

    for (const ps of pList) {
        if (!nextById.has(ps.id) && !out.some((s) => s.id === ps.id)) out.push(ps);
    }
    return out.toSorted((a, b) => a.start - b.start);
};

const SECONDARY_TRACK_SCALAR_KEY_MAP = {
    enabled: true, position: true, fontSize: true, font: true, backdrop: true, color: true,
    bold: true, grow: true, speakerColor: true, ignoreSafeZone: true, hideOnMaster: true, translation: true,
} satisfies Record<keyof Omit<SecondarySubtitleTrack, "subtitles" | "offsetYByRatio">, true>;
const SECONDARY_TRACK_SCALAR_KEYS = Object.keys(SECONDARY_TRACK_SCALAR_KEY_MAP) as (keyof typeof SECONDARY_TRACK_SCALAR_KEY_MAP)[];

const revertRatioNumberMap = (
    curMap: Partial<Record<VideoAspectRatio, number>> | undefined,
    prevMap: Partial<Record<VideoAspectRatio, number>> | undefined,
    nextMap: Partial<Record<VideoAspectRatio, number>> | undefined
): Partial<Record<VideoAspectRatio, number>> | undefined => {
    const merged = { ...curMap };
    for (const r of RATIOS) {
        if (!deepEqual(prevMap?.[r], nextMap?.[r])) {
            const prevVal = prevMap?.[r];
            if (prevVal === undefined) delete merged[r];
            else merged[r] = prevVal;
        }
    }
    return Object.keys(merged).length ? merged : undefined;
};

const revertSecondaryTrack = (
    curSec: SecondarySubtitleTrack | undefined,
    prevSec: SecondarySubtitleTrack | undefined,
    nextSec: SecondarySubtitleTrack | undefined
): SecondarySubtitleTrack | undefined => {
    if (!prevSec && nextSec) return undefined;
    if (prevSec && !nextSec) return curSec ?? prevSec;
    if (!prevSec || !nextSec) return curSec;
    if (!curSec) return prevSec;

    const patched: SecondarySubtitleTrack = { ...curSec };
    const patchedRec = patched as unknown as Record<string, unknown>;
    for (const key of SECONDARY_TRACK_SCALAR_KEYS) {
        if (!deepEqual(prevSec[key], nextSec[key])) {
            if (prevSec[key] === undefined) delete patchedRec[key];
            else patchedRec[key] = prevSec[key];
        }
    }
    if (!deepEqual(prevSec.offsetYByRatio, nextSec.offsetYByRatio)) {
        const nextOff = revertRatioNumberMap(curSec.offsetYByRatio, prevSec.offsetYByRatio, nextSec.offsetYByRatio);
        if (nextOff) patched.offsetYByRatio = nextOff;
        else delete patched.offsetYByRatio;
    }
    if (!deepEqual(prevSec.subtitles, nextSec.subtitles)) {
        patched.subtitles = revertSubtitleList(curSec.subtitles, prevSec.subtitles, nextSec.subtitles) ?? [];
    }
    return patched;
};

/** Selectively undoes ONLY the delta introduced between `prevSnap → nextSnap` onto `current`, preserving later unrelated edits. */
export const revertSingleHistoryEdit = (current: VideoDraft, prevSnap: VideoDraft, nextSnap: VideoDraft): VideoDraft => {
    const next: VideoDraft = { ...current };
    const nextRec = next as unknown as Record<string, unknown>;

    for (const key of REVERTABLE_SCALAR_KEYS) {
        if (!deepEqual(prevSnap[key], nextSnap[key])) {
            if (prevSnap[key] === undefined) delete nextRec[key];
            else nextRec[key] = prevSnap[key];
        }
    }

    if (!deepEqual(prevSnap.defaultFramingByRatio, nextSnap.defaultFramingByRatio)) {
        const merged = { ...current.defaultFramingByRatio };
        for (const r of RATIOS) {
            if (!deepEqual(prevSnap.defaultFramingByRatio?.[r], nextSnap.defaultFramingByRatio?.[r])) {
                const prevVal = prevSnap.defaultFramingByRatio?.[r];
                if (prevVal === undefined) delete merged[r];
                else merged[r] = prevVal;
            }
        }
        next.defaultFramingByRatio = merged;
    }

    if (!deepEqual(prevSnap.headingPresets, nextSnap.headingPresets)) {
        const merged = { ...current.headingPresets };
        for (const r of RATIOS) {
            if (!deepEqual(prevSnap.headingPresets?.[r], nextSnap.headingPresets?.[r])) {
                const prevVal = prevSnap.headingPresets?.[r];
                if (prevVal === undefined) delete merged[r];
                else merged[r] = prevVal;
            }
        }
        next.headingPresets = merged;
    }

    if (!deepEqual(prevSnap.headingOffsetYByRatio, nextSnap.headingOffsetYByRatio)) {
        next.headingOffsetYByRatio = revertRatioNumberMap(current.headingOffsetYByRatio, prevSnap.headingOffsetYByRatio, nextSnap.headingOffsetYByRatio);
    }

    if (!deepEqual(prevSnap.subtitleOffsetYByRatio, nextSnap.subtitleOffsetYByRatio)) {
        next.subtitleOffsetYByRatio = revertRatioNumberMap(current.subtitleOffsetYByRatio, prevSnap.subtitleOffsetYByRatio, nextSnap.subtitleOffsetYByRatio);
    }

    if (!deepEqual(prevSnap.scenes || [], nextSnap.scenes || [])) {
        next.scenes = revertSceneList(current.scenes || [], prevSnap.scenes || [], nextSnap.scenes || []);
    }
    if (!deepEqual(prevSnap.keyframes, nextSnap.keyframes)) {
        next.keyframes = revertKeyframeList(current.keyframes, prevSnap.keyframes, nextSnap.keyframes);
    }
    if (!deepEqual(prevSnap.subtitles, nextSnap.subtitles)) {
        next.subtitles = revertSubtitleList(current.subtitles, prevSnap.subtitles, nextSnap.subtitles);
    }
    if (!deepEqual(prevSnap.secondarySubtitles, nextSnap.secondarySubtitles)) {
        next.secondarySubtitles = revertSecondaryTrack(current.secondarySubtitles, prevSnap.secondarySubtitles, nextSnap.secondarySubtitles);
    }

    return next;
};
