import type { VideoDraft, TimelineScene, VideoKeyframe, StarSpinCue } from "../types/news";
import {
    getSceneFrameGrid,
    quantizeToFrame,
    rationalToFloat,
    resolveExportRationalFps,
    resolveRationalFps,
    type RationalFps,
} from "./mediaClock";

/** Clamps a numeric value inclusively to `[min, max]` (returns `min` on `NaN`, preserves `±Infinity` clamping). */
export const clamp = (val: number, min: number, max: number): number =>
    Number.isNaN(val) ? min : Math.min(Math.max(val, min), max);

/** Returns `v` when finite, otherwise `fb`. */
export const finiteOr = (v: number | undefined, fb: number): number =>
    v !== undefined && Number.isFinite(v) ? v : fb;

const safePosDur = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback;

const safeNonNeg = (v: number | undefined): number =>
    v !== undefined && Number.isFinite(v) && v > 0 ? v : 0;

const floor1 = (v: number): number => Math.floor(v * 10 + 1e-6) / 10;

export const createDefaultTimelineScenes = (): TimelineScene[] => [
    { id: "scene-1", title: "==THE STATE BANK== ANNOUNCES NEW DIGITAL POLICY", subtitle: "Key decisions ratified by the executive council today in Islamabad.", duration: 4, mediaType: "video", fadeOut: true },
    { id: "rehook-1", title: "WAIT — HERE IS ==THE REAL SHIFT==", subtitle: "The overlooked turning point right before the full picture emerged.", duration: 4, mediaType: "video", fadeIn: true, shareHookText: true },
    { id: "scene-2", title: "THE STORY: FULL REPORT", subtitle: "The chronological context and underlying drivers behind this development.", duration: 52, mediaType: "video", fadeIn: true },
];

const timelineStructCache = new WeakMap<readonly TimelineScene[], ReturnType<typeof computeTimelineStructure>>();

const computeTimelineStructure = (scenes: readonly TimelineScene[]) => {
    const hasReHook = Boolean(scenes[1]?.id?.startsWith("rehook-"));
    const candidateStoryIdx = hasReHook ? 2 : 1;
    const storyIdx = scenes.length > candidateStoryIdx ? candidateStoryIdx : -1;
    const hookDur = safePosDur(scenes[0]?.duration, 4);
    const rehookDur = hasReHook ? safePosDur(scenes[1]?.duration, 4) : 0;
    const hookOffset = safeNonNeg(scenes[0]?.clipStartOffset);
    const rehookOffset = hasReHook ? safeNonNeg(scenes[1]?.clipStartOffset) : 0;
    const storyOffset = storyIdx >= 0 ? safeNonNeg(scenes[storyIdx]?.clipStartOffset) : 0;
    return {
        hasReHook, storyIdx, hookDur, rehookDur, preStoryDur: hookDur + rehookDur,
        hookOffset, rehookOffset, storyOffset,
        hasPreStoryCut: hookOffset > 0 || rehookOffset > 0 || storyOffset > 0 || hasReHook,
    };
};

/** Returns unified structural indices, durations, and source offsets for Hook, Re-Hook, and Story (WeakMap-cached). */
export const getTimelineStructure = (scenes: TimelineScene[] = []) => {
    const cached = timelineStructCache.get(scenes);
    if (cached) return cached;
    const computed = computeTimelineStructure(scenes);
    timelineStructCache.set(scenes, computed);
    return computed;
};

type TimelineStruct = ReturnType<typeof getTimelineStructure>;

export interface SceneMediaSpan {
    idx: number;
    start: number;
    end: number;
    duration: number;
    mediaStart: number;
    hasExplicitOffset: boolean;
    isPreStory: boolean;
    /** Loop anchor media timestamp for this scene (nearest explicit offset <= idx down to Story, else Story offset). */
    loopAnchorStart: number;
    /** Timeline start of that loop anchor scene. */
    loopAnchorTimelineStart: number;
}

const sceneMediaSpansCache = new WeakMap<readonly TimelineScene[], SceneMediaSpan[]>();
const EMPTY_SPANS: SceneMediaSpan[] = [];

/** Single-source timeline-to-media span resolver supporting Hook, Re-Hook, Story, and custom-offset Angle cuts (WeakMap-cached). */
export const getSceneMediaSpans = (scenes: TimelineScene[] = []): SceneMediaSpan[] => {
    if (!scenes.length) return EMPTY_SPANS;
    const cached = sceneMediaSpansCache.get(scenes);
    if (cached) return cached;
    const { hasReHook, storyIdx, preStoryDur, hookOffset, rehookOffset, storyOffset, hasPreStoryCut } = getTimelineStructure(scenes);
    const spans: SceneMediaSpan[] = [];
    let elapsed = 0;
    let prevMediaEnd = 0;
    let activeLoopAnchor = hasPreStoryCut ? storyOffset : 0;
    let activeLoopTimelineStart = hasPreStoryCut ? preStoryDur : 0;

    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i]!;
        const duration = safeNonNeg(sc.duration);
        const start = elapsed;
        const end = start + duration;
        elapsed = end;

        const hasExplicitOffset = typeof sc.clipStartOffset === "number" && Number.isFinite(sc.clipStartOffset) && sc.clipStartOffset >= 0;
        const isCustomMedia = Boolean(sc.mediaUrl);
        let mediaStart: number;
        if (isCustomMedia) {
            mediaStart = safeNonNeg(sc.clipStartOffset);
        } else if (i === 0) {
            mediaStart = hookOffset;
        } else if (hasReHook && i === 1) {
            mediaStart = rehookOffset;
        } else if (storyIdx >= 0 && i === storyIdx) {
            mediaStart = hasPreStoryCut ? storyOffset : prevMediaEnd;
            if (hasPreStoryCut) {
                activeLoopAnchor = storyOffset;
                activeLoopTimelineStart = start;
            }
        } else if (hasExplicitOffset) {
            mediaStart = sc.clipStartOffset!;
            activeLoopAnchor = mediaStart;
            activeLoopTimelineStart = start;
        } else {
            mediaStart = prevMediaEnd;
        }

        const isPreStory = storyIdx >= 0 ? i < storyIdx : (i === 0 || (hasReHook && i === 1));
        spans.push({
            idx: i,
            start,
            end,
            duration,
            mediaStart,
            hasExplicitOffset: isCustomMedia ? true : hasExplicitOffset,
            isPreStory,
            loopAnchorStart: isCustomMedia || isPreStory ? mediaStart : activeLoopAnchor,
            loopAnchorTimelineStart: isCustomMedia || isPreStory ? start : activeLoopTimelineStart,
        });
        prevMediaEnd = (isCustomMedia ? prevMediaEnd : mediaStart) + duration;
    }
    sceneMediaSpansCache.set(scenes, spans);
    return spans;
};

/** Finds the scene span covering `t` (clamped to the last span once `t >= last.start`). */
export const findSceneSpanAtTime = (spans: readonly SceneMediaSpan[], t: number): SceneMediaSpan | undefined => {
    for (let i = 0; i < spans.length; i++) {
        const sp = spans[i]!;
        if (t < sp.end || i === spans.length - 1) return sp;
    }
    return undefined;
};

/** Returns true if any scene after Story has an explicit custom `clipStartOffset` jump cut. */
export const hasCustomAngleOffsets = (scenes: TimelineScene[] = []): boolean => {
    const { storyIdx } = getTimelineStructure(scenes);
    const minIdx = storyIdx >= 0 ? storyIdx + 1 : scenes.length;
    for (let i = minIdx; i < scenes.length; i++) {
        const off = scenes[i]?.clipStartOffset;
        if (typeof off === "number" && Number.isFinite(off) && off >= 0) return true;
    }
    return false;
};

/** Returns true when `scene` is a Re-Hook anchored to share 01. The Hook's headline/subheading. */
export const isSharedReHookScene = (scenes: TimelineScene[] | undefined, idx: number): boolean => {
    const s = scenes?.[idx];
    return Boolean(s?.id?.startsWith("rehook-") && s.shareHookText !== false && scenes?.[0]);
};

/** Returns canonical editorial label (`01. HOOK`, `02. RE-HOOK`, `03. STORY`, `NN. ANGLE`) for a scene index. */
export const getSceneRoleLabel = (scenes: TimelineScene[] = [], idx: number): string => {
    if (idx === 0) return "01. HOOK";
    const pad = String(idx + 1).padStart(2, "0");
    const { hasReHook, storyIdx } = getTimelineStructure(scenes);
    if (hasReHook && idx === 1) return "02. RE-HOOK";
    return storyIdx >= 0 && idx === storyIdx ? `${pad}. STORY` : `${pad}. ANGLE`;
};

export const getMasterClipDuration = (draft: Pick<VideoDraft, "videoDuration" | "sourceFrameIndex">): number =>
    safeNonNeg(draft.videoDuration || draft.sourceFrameIndex?.duration);

export const getTotalVideoDuration = (draft: VideoDraft): number =>
    (draft.scenes || []).reduce((acc, s) => acc + safeNonNeg(s.duration), 0)
    + (draft.enableOutro ? safePosDur(draft.outroDuration, 5) : 0);

/** Guarantees every scene in a timeline has a non-empty unique ID (heals legacy persisted drafts). */
export const ensureUniqueSceneIds = (scenes: TimelineScene[]): TimelineScene[] => {
    const usedIds = new Set<string>();
    return scenes.map((s, idx) => {
        const cleanId = typeof s.id === "string" ? s.id.trim() : "";
        let id = cleanId && !usedIds.has(cleanId) ? cleanId : `scene-${idx + 1}`;
        let suffix = 2;
        while (usedIds.has(id)) id = `scene-${idx + 1}-${suffix++}`;
        usedIds.add(id);
        return id === s.id ? s : { ...s, id };
    });
};

/** Preserves 01. Hook and 02. Re-Hook and adapts 03. The Story to the imported clip duration. */
export const calculatePsychologyPacedScenes = (totalClipDuration: number, existingScenes?: TimelineScene[]): TimelineScene[] => {
    const base = ensureUniqueSceneIds(existingScenes?.length ? [...existingScenes] : createDefaultTimelineScenes());
    const { storyIdx } = getTimelineStructure(base);
    const targetIdx = storyIdx >= 0 ? storyIdx : base.length - 1;
    const story = base[targetIdx];
    if (!story) return base;
    const storyDur = Math.max(4, floor1(safeNonNeg(totalClipDuration) - safeNonNeg(story.clipStartOffset)));
    base[targetIdx] = { ...story, duration: storyDur };
    return base;
};

export const autoPadToMonetisationThreshold = (draft: VideoDraft, targetSeconds = 61.5): VideoDraft => {
    const scenes = draft.scenes?.length ? [...draft.scenes] : createDefaultTimelineScenes();
    const { storyIdx } = getTimelineStructure(scenes);
    const targetIdx = storyIdx >= 0 ? storyIdx : scenes.length - 1;
    const targetScene = scenes[targetIdx];
    if (!targetScene) return draft;
    const outroTime = draft.enableOutro ? safePosDur(draft.outroDuration, 5) : 0;
    const otherScenesTime = scenes.reduce((sum, s, i) => (i === targetIdx ? sum : sum + safeNonNeg(s.duration)), 0);
    const neededStoryDur = Math.max(4, Math.round((finiteOr(targetSeconds, 61.5) - outroTime - otherScenesTime) * 10) / 10);
    scenes[targetIdx] = { ...targetScene, duration: Math.max(safeNonNeg(targetScene.duration), neededStoryDur) };
    return applyScenesWithRipple(draft, scenes);
};

/** Canonical mutator for a scene's `clipStartOffset` clamping safely within `clipDuration` and adapting Story duration. */
export const setSceneClipStartOffset = (draft: VideoDraft, sceneIdx: number, nextOffset?: number): VideoDraft => {
    const scenes = [...(draft.scenes || [])];
    const target = scenes[sceneIdx];
    if (!target) return draft;

    const { hasReHook, storyIdx } = getTimelineStructure(scenes);
    const isStory = storyIdx >= 0 && sceneIdx === storyIdx;
    const isHookOrReHook = sceneIdx === 0 || (hasReHook && sceneIdx === 1);
    const clipDur = !target.mediaUrl ? getMasterClipDuration(draft) : 0;
    const prevOffset = safeNonNeg(target.clipStartOffset);

    const copy: TimelineScene = { ...target };
    if (nextOffset === undefined || !Number.isFinite(nextOffset) || nextOffset < 0) {
        delete copy.clipStartOffset;
    } else {
        const maxOffset = clipDur > 0
            ? (isHookOrReHook ? Math.max(0, clipDur - Math.max(0.5, safeNonNeg(target.duration))) : Math.max(0, clipDur - 2))
            : nextOffset;
        copy.clipStartOffset = Math.round(clamp(nextOffset, 0, maxOffset) * 1_000_000) / 1_000_000;
    }

    if (isStory && clipDur > 0) {
        const curDur = safeNonNeg(target.duration);
        const prevAdaptedDur = Math.max(4, floor1(clipDur - prevOffset));
        const nextAdaptedDur = Math.max(4, floor1(clipDur - (copy.clipStartOffset ?? 0)));
        // Keep adapted Story locked to remaining clip length, and always trim overflow so setting Story start never tail-loops
        if (Math.abs(curDur - prevAdaptedDur) <= 0.5 || curDur > nextAdaptedDur) {
            copy.duration = nextAdaptedDur;
        }
    }

    scenes[sceneIdx] = copy;
    return applyScenesWithRipple(draft, scenes);
};

export const getActiveSceneAtTime = (draft: VideoDraft, currentTime: number): { scene: TimelineScene | null; isOutro: boolean; sceneIndex: number } => {
    const scenes = draft.scenes?.length ? draft.scenes : [];
    const spans = getSceneMediaSpans(scenes);
    if (!spans.length) return { scene: null, isOutro: Boolean(draft.enableOutro && finiteOr(currentTime, 0) >= 0), sceneIndex: 0 };
    const safeTime = finiteOr(currentTime, 0);
    if (safeTime < 0) return { scene: scenes[0] ?? null, isOutro: false, sceneIndex: 0 };
    const totalScenesDur = spans[spans.length - 1]!.end;
    if (safeTime >= totalScenesDur) {
        return draft.enableOutro
            ? { scene: null, isOutro: true, sceneIndex: scenes.length }
            : { scene: scenes[scenes.length - 1]!, isOutro: false, sceneIndex: scenes.length - 1 };
    }
    const sp = findSceneSpanAtTime(spans, safeTime)!;
    return { scene: scenes[sp.idx] ?? null, isOutro: false, sceneIndex: sp.idx };
};

export type AudioBoundaryFadeMode = "full" | "breath" | "declick" | "none";

export interface ResolvedSceneFade {
    inEnabled: boolean;
    outEnabled: boolean;
    inPreset: "auto" | "micro" | "editorial";
    outPreset: "auto" | "micro" | "editorial";
    inMode: "micro" | "editorial";
    outMode: "micro" | "editorial";
    rawInDur: number;
    rawOutDur: number;
    inDur: number;
    outDur: number;
}

const MAX_FADE_WINDOW_SEC = 0.2;

const resolveSceneFadeWithStruct = (scenes: TimelineScene[], idx: number, struct: TimelineStruct, anchored: boolean): ResolvedSceneFade => {
    const s = scenes[idx];
    const inPreset = s?.fadeInPreset || "auto";
    const outPreset = s?.fadeOutPreset || "auto";
    const inMode = inPreset === "auto" ? (idx === 1 && anchored ? "micro" : "editorial") : inPreset;
    const outMode = outPreset === "auto" ? (idx === 0 && anchored ? "micro" : "editorial") : outPreset;
    const rawInDur = inMode === "micro" ? 0.08 : 0.18;
    const rawOutDur = outMode === "micro" ? 0.06 : 0.12;
    const inEnabled = s?.fadeIn ?? ((struct.storyIdx >= 0 && idx === struct.storyIdx) || (struct.hasReHook && idx === 1));
    const outEnabled = s?.fadeOut ?? (idx === 0 || (struct.hasReHook && idx === 1));
    const halfDur = safeNonNeg(s?.duration) * 0.5;
    return {
        inEnabled, outEnabled, inPreset, outPreset, inMode, outMode, rawInDur, rawOutDur,
        inDur: inEnabled ? Math.min(rawInDur, halfDur) : 0,
        outDur: outEnabled ? Math.min(rawOutDur, halfDur) : 0,
    };
};

/** Canonical single source of truth for scene fade enablement, preset mode, and clamped durations. */
export const resolveSceneFade = (scenes: TimelineScene[], idx: number): ResolvedSceneFade =>
    resolveSceneFadeWithStruct(scenes, idx, getTimelineStructure(scenes), isSharedReHookScene(scenes, 1));

/** Returns true when the Outro is enabled and can seamlessly carry audio from the final angle card. */
export const canCarryOutroAudio = (draft: VideoDraft): boolean => {
    if (!draft.enableOutro || !draft.outroAudioCarry || !draft.scenes?.length) return false;
    const last = draft.scenes[draft.scenes.length - 1]!;
    return last.mediaType !== "image" && !last.muteAudio && Boolean(last.mediaUrl || draft.videoUrl);
};

/** Resolves the clamped Outro tail-out audio fade duration (seconds; `0` means 15ms de-click only). */
export const resolveOutroAudioFadeSec = (
    draft: Pick<VideoDraft, "outroDuration" | "outroAudioFade">,
    outroDuration?: number
): number => {
    const dur = safePosDur(outroDuration ?? draft.outroDuration, 5);
    const preset = draft.outroAudioFade ?? "fade-1.5";
    if (preset === "hard") return 0;
    if (preset === "fade-3") return Math.min(3, dur * 0.6);
    return Math.min(1.5, dur * 0.45);
};

/** Resolves how many seconds of audio remain before the last angle clip reaches EOF (never looping back to 00:00 mid-Outro). */
export const resolveOutroCarryPlayableDur = (
    draft: VideoDraft,
    outroDuration?: number,
    overrideLastClipDuration?: number
): number => {
    const outroDur = safePosDur(outroDuration ?? draft.outroDuration, 5);
    if (!canCarryOutroAudio(draft)) return 0;
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    const lastScene = scenes[scenes.length - 1];
    const lastSpan = spans[spans.length - 1];
    if (!lastScene || !lastSpan) return 0;

    const fallbackDur = lastScene.mediaUrl ? (lastScene.mediaDuration ?? 0) : getMasterClipDuration(draft);
    const srcDur = overrideLastClipDuration !== undefined && Number.isFinite(overrideLastClipDuration) && overrideLastClipDuration > 0
        ? overrideLastClipDuration
        : (Number.isFinite(fallbackDur) && fallbackDur > 0 ? fallbackDur : 0);
    if (srcDur <= 0) return outroDur;

    const rawEnd = lastSpan.mediaStart + lastSpan.duration;
    const anchor = lastSpan.loopAnchorStart > 0 && lastSpan.loopAnchorStart < srcDur - 0.05 ? lastSpan.loopAnchorStart : 0;
    let endMedia: number;
    if (rawEnd <= srcDur + 1e-4) {
        endMedia = Math.min(srcDur, rawEnd);
    } else if (anchor > 0) {
        const loopLen = Math.max(0.05, srcDur - anchor);
        const rem = (rawEnd - anchor) % loopLen;
        endMedia = rem < 1e-4 ? srcDur : anchor + rem;
    } else {
        const rem = rawEnd % srcDur;
        endMedia = rem < 1e-4 ? srcDur : rem;
    }
    return Math.min(outroDur, Math.max(0, srcDur - endMedia));
};

/** Evaluates linear gain (`0..1`) during the Outro card using the exact FFmpeg `hsin` curve, fading cleanly before natural clip EOF. */
export const evaluateOutroAudioGain = (
    draft: VideoDraft,
    currentTime: number,
    overrideLastClipDuration?: number
): number => {
    if (!canCarryOutroAudio(draft)) return 0;
    const spans = getSceneMediaSpans(draft.scenes || []);
    const scenesEnd = spans[spans.length - 1]?.end ?? 0;
    if (!Number.isFinite(currentTime) || currentTime < scenesEnd) return 1;
    const outroDur = safePosDur(draft.outroDuration, 5);
    const playableDur = resolveOutroCarryPlayableDur(draft, outroDur, overrideLastClipDuration);
    if (playableDur <= 0.01) return 0;
    const elapsed = Math.max(0, currentTime - scenesEnd);
    if (elapsed >= playableDur) return 0;
    const fadeSec = resolveOutroAudioFadeSec(draft, playableDur);
    const effectiveFade = fadeSec > 0.01 ? fadeSec : Math.min(0.015, playableDur);
    const fadeStart = Math.max(0, playableDur - effectiveFade);
    if (elapsed <= fadeStart) return 1;
    const p = clamp((elapsed - fadeStart) / effectiveFade, 0, 1);
    return (1 + Math.cos(p * Math.PI)) / 2;
};

const resolveAudioModesWithStruct = (
    scenes: TimelineScene[], idx: number, enableOutro: boolean, outroAudioCarry: boolean,
    struct: TimelineStruct, anchored: boolean, cur: ResolvedSceneFade
): { inAudioMode: AudioBoundaryFadeMode; outAudioMode: AudioBoundaryFadeMode } => {
    const prevHasAudio = idx > 0 && scenes[idx - 1]?.mediaType !== "image";
    const prevFadeOut = idx > 0 ? resolveSceneFadeWithStruct(scenes, idx - 1, struct, anchored).outEnabled : false;
    const nextHasAudio = idx < scenes.length - 1 && scenes[idx + 1]?.mediaType !== "image";
    const nextFadeIn = idx < scenes.length - 1 ? resolveSceneFadeWithStruct(scenes, idx + 1, struct, anchored).inEnabled : false;
    const isLastWithOutroCarry = idx === scenes.length - 1 && enableOutro && outroAudioCarry;
    return {
        inAudioMode: idx === 0 || !prevHasAudio ? "full" : (cur.inEnabled && prevFadeOut ? "breath" : "declick"),
        outAudioMode: isLastWithOutroCarry
            ? "none"
            : (idx === scenes.length - 1 && !enableOutro) || (idx < scenes.length - 1 && !nextHasAudio)
                ? "full"
                : (cur.outEnabled && (idx === scenes.length - 1 || nextFadeIn) ? "breath" : "declick"),
    };
};

/** Resolves broadcast audio boundary fade modes ('full' | 'breath' | 'declick' | 'none') for a scene. */
export const resolveAudioBoundaryModes = (scenes: TimelineScene[], idx: number, enableOutro = false, outroAudioCarry = false) => {
    const struct = getTimelineStructure(scenes);
    const anchored = isSharedReHookScene(scenes, 1);
    return resolveAudioModesWithStruct(scenes, idx, enableOutro, outroAudioCarry, struct, anchored, resolveSceneFadeWithStruct(scenes, idx, struct, anchored));
};

const NO_TRANSITION: Readonly<{ fade: number; audioGain: number }> = Object.freeze({ fade: 0, audioGain: 1 });

const getBreathDipAudioGain = (fadeIntensity: number, allowFullZero = false): number => {
    const f = clamp(fadeIntensity, 0, 1);
    const oneMinusSq = 1 - f * f;
    return allowFullZero ? oneMinusSq : 0.25 + 0.75 * oneMinusSq;
};

export interface MutableSceneTransition { fade: number; audioGain: number; }

/** Zero-allocation 120Hz transition evaluator writing visual dip intensity and FFmpeg-matched audio gain directly into `out`. */
export const evaluateSceneTransitionInto = (
    draft: VideoDraft,
    currentTime: number,
    out: MutableSceneTransition
): MutableSceneTransition => {
    out.fade = 0;
    out.audioGain = 1;
    const scenes = draft.scenes || [];
    if (!scenes.length || !Number.isFinite(currentTime) || currentTime < 0) return out;
    const spans = getSceneMediaSpans(scenes);
    const lastSpan = spans[spans.length - 1];
    if (!lastSpan || currentTime > lastSpan.end) {
        out.audioGain = canCarryOutroAudio(draft) ? evaluateOutroAudioGain(draft, currentTime) : 0;
        return out;
    }

    const sp = findSceneSpanAtTime(spans, currentTime)!;
    const sceneMuted = Boolean(scenes[sp.idx]?.muteAudio);
    if (sceneMuted) out.audioGain = 0;
    const nearStart = currentTime - sp.start <= MAX_FADE_WINDOW_SEC;
    const nearEnd = sp.end - currentTime <= MAX_FADE_WINDOW_SEC;
    if (!nearStart && !nearEnd) return out;

    const struct = getTimelineStructure(scenes);
    const anchored = isSharedReHookScene(scenes, 1);
    const curFade = resolveSceneFadeWithStruct(scenes, sp.idx, struct, anchored);
    let fade = 0;
    let isInEdge = false;
    if (nearStart && curFade.inDur > 0 && currentTime <= sp.start + curFade.inDur) {
        fade = (1 + Math.cos(((currentTime - sp.start) / curFade.inDur) * Math.PI)) / 2;
        isInEdge = true;
    } else if (nearEnd && curFade.outDur > 0 && currentTime >= sp.end - curFade.outDur) {
        fade = (1 - Math.cos(((currentTime - (sp.end - curFade.outDur)) / curFade.outDur) * Math.PI)) / 2;
    }
    if (fade <= 0.0005) return out;

    const { inAudioMode, outAudioMode } = resolveAudioModesWithStruct(
        scenes, sp.idx, Boolean(draft.enableOutro), canCarryOutroAudio(draft), struct, anchored, curFade
    );
    const mode = isInEdge ? inAudioMode : outAudioMode;
    out.fade = fade;
    out.audioGain = sceneMuted ? 0 : (mode === "full" ? getBreathDipAudioGain(fade, true) : (mode === "breath" ? getBreathDipAudioGain(fade, false) : 1));
    return out;
};

/** Single-pass 120Hz transition evaluator returning visual dip intensity and FFmpeg-matched audio gain (zero-alloc outside edges). */
export const evaluateSceneTransition = (draft: VideoDraft, currentTime: number): Readonly<{ fade: number; audioGain: number }> => {
    const out: MutableSceneTransition = { fade: 0, audioGain: 1 };
    evaluateSceneTransitionInto(draft, currentTime, out);
    return out.fade === 0 && out.audioGain === 1 ? NO_TRANSITION : out;
};

/** Computes broadcast dip-to-black intensity (0..1) across any scene Fade In / Fade Out boundary. */
export const getHookTransitionFade = (draft: VideoDraft, currentTime: number): number =>
    evaluateSceneTransition(draft, currentTime).fade;

interface SceneBoundary {
    id: string;
    idx: number;
    start: number;
    end: number;
    mediaType: "video" | "image";
    mediaUrl?: string;
}

const sceneBoundariesCache = new WeakMap<readonly TimelineScene[], SceneBoundary[]>();
const EMPTY_BOUNDARIES: SceneBoundary[] = [];

export const getSceneBoundaries = (scenes: TimelineScene[] = []): SceneBoundary[] => {
    if (!scenes.length) return EMPTY_BOUNDARIES;
    const cached = sceneBoundariesCache.get(scenes);
    if (cached) return cached;
    let elapsed = 0;
    const bounds = scenes.map((s, idx) => {
        const start = elapsed;
        const end = start + safeNonNeg(s.duration);
        elapsed = end;
        return { id: s.id, idx, start, end, mediaType: s.mediaType || "video", mediaUrl: s.mediaUrl };
    });
    sceneBoundariesCache.set(scenes, bounds);
    return bounds;
};

const roundUs = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

/**
 * NLE ripple-edit for global camera keyframes when scenes are inserted, deleted, or resized.
 * Anchors each keyframe (and snap `pre.time`) to its owning scene's local offset so downstream
 * scenes' keyframes shift automatically instead of drifting onto upstream cuts or Re-Hooks.
 */
export const rippleKeyframesForScenes = (
    keyframes: VideoKeyframe[] | undefined,
    prevScenes: TimelineScene[] = [],
    nextScenes: TimelineScene[] = []
): VideoKeyframe[] | undefined => {
    if (!keyframes?.length) return keyframes;
    const prevBounds = getSceneBoundaries(prevScenes);
    const nextBounds = getSceneBoundaries(nextScenes);
    if (!prevBounds.length || !nextBounds.length) return keyframes;

    if (
        prevBounds.length === nextBounds.length
        && prevBounds.every((pb, i) => {
            const nb = nextBounds[i]!;
            return pb.id === nb.id && Math.abs(pb.start - nb.start) < 1e-6 && Math.abs(pb.end - nb.end) < 1e-6;
        })
    ) {
        return keyframes;
    }

    const nextById = new Map(nextBounds.map((b) => [b.id, b]));
    const prevTotal = prevBounds[prevBounds.length - 1]!.end;
    const nextTotal = nextBounds[nextBounds.length - 1]!.end;

    const findOwningPrevBound = (t: number): SceneBoundary => {
        for (const pb of prevBounds) {
            if (t < pb.end - 1e-6) return pb;
        }
        return prevBounds[prevBounds.length - 1]!;
    };

    const resolveCollapsedTime = (deletedPb: SceneBoundary): number => {
        for (let i = deletedPb.idx - 1; i >= 0; i--) {
            const surviving = nextById.get(prevBounds[i]!.id);
            if (surviving) return surviving.end;
        }
        for (let i = deletedPb.idx + 1; i < prevBounds.length; i++) {
            const surviving = nextById.get(prevBounds[i]!.id);
            if (surviving) return surviving.start;
        }
        return 0;
    };

    const mapTimestamp = (rawTime: number, dropIfOwnedByDeletedScene: boolean): number | null => {
        const safeT = Math.max(0, finiteOr(rawTime, 0));
        if (safeT >= prevTotal - 1e-6) {
            return roundUs(Math.max(0, safeT + (nextTotal - prevTotal)));
        }
        const pb = findOwningPrevBound(safeT);
        const nb = nextById.get(pb.id);
        if (!nb) return dropIfOwnedByDeletedScene ? null : roundUs(resolveCollapsedTime(pb));
        const localOffset = Math.min(Math.max(0, safeT - pb.start), Math.max(0, nb.end - nb.start));
        return roundUs(nb.start + localOffset);
    };

    const mapped: VideoKeyframe[] = [];
    for (const k of keyframes) {
        if (!Number.isFinite(k.time)) continue;
        const nextTime = mapTimestamp(k.time, true);
        if (nextTime === null) continue;
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time)) {
            const mappedPre = mapTimestamp(k.pre.time, false)!;
            mapped.push({ ...k, time: nextTime, pre: { ...k.pre, time: Math.min(nextTime, mappedPre) } });
        } else {
            mapped.push({ ...k, time: nextTime });
        }
    }

    mapped.sort((a, b) => a.time - b.time);
    for (let i = 0; i < mapped.length; i++) {
        const k = mapped[i]!;
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time)) {
            const minPre = i > 0 ? mapped[i - 1]!.time : 0;
            const boundedPre = clamp(k.pre.time, Math.min(minPre, k.time), k.time);
            if (boundedPre !== k.pre.time) mapped[i] = { ...k, pre: { ...k.pre, time: boundedPre } };
        }
    }
    return mapped;
};

/** Updates `draft.scenes` while automatically rippling `draft.keyframes` to follow scene inserts, deletes, and resizes. */
export const applyScenesWithRipple = (draft: VideoDraft, nextScenes: TimelineScene[]): VideoDraft => {
    const nextKeyframes = rippleKeyframesForScenes(draft.keyframes, draft.scenes, nextScenes);
    return nextKeyframes !== draft.keyframes ? { ...draft, scenes: nextScenes, keyframes: nextKeyframes } : { ...draft, scenes: nextScenes };
};

/** NLE ripple-edit for star spin & sheen cues when scenes are inserted, resized, or quantized. */
export const rippleCuesForScenes = (
    cues: StarSpinCue[] | undefined,
    prevScenes: TimelineScene[] = [],
    nextScenes: TimelineScene[] = []
): StarSpinCue[] | undefined => {
    if (!cues?.length) return cues;
    const prevBounds = getSceneBoundaries(prevScenes);
    const nextBounds = getSceneBoundaries(nextScenes);
    if (!prevBounds.length || !nextBounds.length) return cues;
    if (
        prevBounds.length === nextBounds.length
        && prevBounds.every((pb, i) => {
            const nb = nextBounds[i]!;
            return pb.id === nb.id && Math.abs(pb.start - nb.start) < 1e-6 && Math.abs(pb.end - nb.end) < 1e-6;
        })
    ) {
        return cues;
    }

    const nextById = new Map(nextBounds.map((b) => [b.id, b]));
    const prevTotal = prevBounds[prevBounds.length - 1]!.end;
    const nextTotal = nextBounds[nextBounds.length - 1]!.end;

    const mapped: StarSpinCue[] = [];
    for (const cue of cues) {
        if (!Number.isFinite(cue.time)) continue;
        const safeT = Math.max(0, finiteOr(cue.time, 0));
        if (safeT >= prevTotal - 1e-6) {
            mapped.push({ ...cue, time: roundUs(Math.max(0, safeT + (nextTotal - prevTotal))) });
            continue;
        }
        let pb = prevBounds[prevBounds.length - 1]!;
        for (const cand of prevBounds) {
            if (safeT < cand.end - 1e-6) { pb = cand; break; }
        }
        const nb = nextById.get(pb.id);
        if (!nb) continue;
        const localOffset = Math.min(Math.max(0, safeT - pb.start), Math.max(0, nb.end - nb.start));
        mapped.push({ ...cue, time: roundUs(nb.start + localOffset) });
    }
    mapped.sort((a, b) => a.time - b.time);
    return mapped;
};

/** Resolves the single frame-quantized timeline shared by FFmpeg export, motion sprites, and timeline .SRT export. */
export const resolveQuantizedExportTimeline = (
    draft: VideoDraft,
    fpsInput?: RationalFps,
    maxSceneDuration = 300
) => {
    const nativeFps = fpsInput ?? resolveExportRationalFps(resolveRationalFps(draft));
    const grid = getSceneFrameGrid(draft.scenes || [], nativeFps, maxSceneDuration);
    const rippledKeyframes = rippleKeyframesForScenes(draft.keyframes, draft.scenes || [], grid.quantizedScenes);
    const rippledStarCues = rippleCuesForScenes(draft.starCues, draft.scenes || [], grid.quantizedScenes);
    const rippledSheenCues = rippleCuesForScenes(draft.sheenCues, draft.scenes || [], grid.quantizedScenes);
    const exportDraft: VideoDraft = {
        ...draft,
        scenes: grid.quantizedScenes,
        keyframes: rippledKeyframes,
        starCues: rippledStarCues,
        sheenCues: rippledSheenCues,
    };
    return {
        fps: nativeFps,
        fpsFloat: rationalToFloat(nativeFps),
        entries: grid.entries,
        quantizedScenes: grid.quantizedScenes,
        bounds: grid.bounds,
        totalFrames: grid.totalFrames,
        totalDuration: grid.totalDuration,
        exportDraft,
    };
};

export interface BodyMediaSlice {
    timelineStart: number;
    timelineEnd: number;
    mediaStart: number;
    mediaEnd: number;
}

export interface MappedHookSpan {
    timelineStart: number;
    visibleDuration: number;
    inRange: boolean;
}

const areSlicesContiguous = (prev: BodyMediaSlice, next: BodyMediaSlice): boolean =>
    Math.abs(next.timelineStart - prev.timelineEnd) <= 0.05 && Math.abs(next.mediaStart - prev.mediaEnd) <= 0.05;

const MAX_WRAP_SLICES = 256;

/** Appends wrapped timeline-to-media slices for a scene interval over a finite `masterDuration`. */
export const buildWrappedMediaSlices = (
    timelineStart: number,
    duration: number,
    initialMedia: number,
    masterDuration: number,
    loopStart: number,
    out: BodyMediaSlice[] = []
): BodyMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(masterDuration) || masterDuration <= 0) return out;
    let cursorT = timelineStart;
    let remaining = duration;
    let curMedia = initialMedia;
    let guard = 0;
    while (remaining > 0.0005 && ++guard <= MAX_WRAP_SLICES) {
        const take = Math.min(remaining, Math.max(0.001, masterDuration - curMedia));
        out.push({ timelineStart: cursorT, timelineEnd: cursorT + take, mediaStart: curMedia, mediaEnd: curMedia + take });
        cursorT += take;
        remaining -= take;
        curMedia = loopStart;
    }
    return out;
};

/** Builds master-video timeline-to-media slices for body scenes (`03. STORY`, `04. ANGLE`, ...), excluding Hook & Re-Hook. */
export const getBodyMediaSlices = (scenes: TimelineScene[] = [], clipDuration = 0): BodyMediaSlice[] => {
    const { storyIdx, preStoryDur } = getTimelineStructure(scenes);
    if (storyIdx < 0) return [];
    const spans = getSceneMediaSpans(scenes);
    const masterDur = safeNonNeg(clipDuration);
    const slices: BodyMediaSlice[] = [];

    for (let i = storyIdx; i < scenes.length; i++) {
        const sc = scenes[i]!;
        const sp = spans[i];
        if (!sp || sp.duration <= 0 || sc.mediaUrl || (sc.mediaType || "video") !== "video") continue;
        if (masterDur <= 0) {
            slices.push({ timelineStart: sp.start, timelineEnd: sp.end, mediaStart: sp.mediaStart, mediaEnd: sp.mediaStart + sp.duration });
            continue;
        }
        const loopStart = sp.start >= preStoryDur && sp.loopAnchorStart > 0 && sp.loopAnchorStart < masterDur - 0.05
            ? sp.loopAnchorStart
            : 0;
        const initMedia = loopStart > 0
            ? loopStart + (Math.max(0, sp.mediaStart - loopStart) % Math.max(0.05, masterDur - loopStart))
            : Math.max(0, sp.mediaStart) % masterDur;
        buildWrappedMediaSlices(sp.start, sp.duration, initMedia, masterDur, loopStart, slices);
    }
    return slices;
};

/** Maps a Hook/Re-Hook source offset onto body timeline coordinates; parks non-destructively at nearest edge if outside trimmed body. */
export const mapSourceOffsetToBodyTimeline = (
    slices: readonly BodyMediaSlice[],
    sourceOffset: number,
    spanDuration: number
): MappedHookSpan | null => {
    if (!slices.length) return null;
    const safeOffset = safeNonNeg(sourceOffset);
    const safeSpan = safeNonNeg(spanDuration);

    let strictIdx = -1;
    let looseIdx = -1;
    let bestDist = Infinity;
    let bestTimeline = slices[0]!.timelineStart;
    for (let i = 0; i < slices.length; i++) {
        const sl = slices[i]!;
        if (strictIdx < 0 && safeOffset >= sl.mediaStart - 0.001 && safeOffset < sl.mediaEnd - 0.001) {
            strictIdx = i;
            break;
        }
        if (looseIdx < 0 && safeOffset >= sl.mediaStart - 0.001 && safeOffset <= sl.mediaEnd + 0.001) looseIdx = i;
        const dStart = Math.abs(safeOffset - sl.mediaStart);
        if (dStart < bestDist) { bestDist = dStart; bestTimeline = sl.timelineStart; }
        const dEnd = Math.abs(safeOffset - sl.mediaEnd);
        if (dEnd < bestDist) { bestDist = dEnd; bestTimeline = sl.timelineEnd; }
    }

    const matchIdx = strictIdx >= 0 ? strictIdx : looseIdx;
    if (matchIdx < 0) return { timelineStart: bestTimeline, visibleDuration: 0, inRange: false };

    const sl = slices[matchIdx]!;
    const clampedMedia = clamp(safeOffset, sl.mediaStart, sl.mediaEnd);
    const timelineStart = sl.timelineStart + (clampedMedia - sl.mediaStart);
    let visibleDuration = Math.min(safeSpan, Math.max(0, sl.mediaEnd - clampedMedia));
    let prev = sl;
    for (let i = matchIdx + 1; i < slices.length && visibleDuration < safeSpan - 0.0005; i++) {
        const next = slices[i]!;
        if (!areSlicesContiguous(prev, next)) break;
        visibleDuration += Math.min(safeSpan - visibleDuration, next.mediaEnd - next.mediaStart);
        prev = next;
    }
    return { timelineStart, visibleDuration, inRange: true };
};

/** Maps a master-timeline drag coordinate onto the live source-media offset playing at that body position. */
export const mapBodyTimelineToSourceOffset = (
    slices: readonly BodyMediaSlice[],
    timelineTime: number,
    maxOffset: number,
    spanDuration = 0,
    fps?: RationalFps
): number | null => {
    if (!slices.length) return null;
    const safeMax = safeNonNeg(maxOffset);
    const safeSpan = safeNonNeg(spanDuration);
    const first = slices[0]!;
    const last = slices[slices.length - 1]!;

    let tailStartIdx = slices.length - 1;
    while (tailStartIdx > 0 && areSlicesContiguous(slices[tailStartIdx - 1]!, slices[tailStartIdx]!)) {
        tailStartIdx--;
    }
    const maxDragTimeline = Math.max(slices[tailStartIdx]!.timelineStart, last.timelineEnd - safeSpan);
    const clampedT = clamp(finiteOr(timelineTime, first.timelineStart), first.timelineStart, maxDragTimeline);

    let rawMedia = first.mediaStart;
    for (let i = 0; i < slices.length; i++) {
        const sl = slices[i]!;
        if (clampedT >= sl.timelineStart && clampedT <= sl.timelineEnd) {
            rawMedia = sl.mediaStart + (clampedT - sl.timelineStart);
            break;
        }
        const next = slices[i + 1];
        if (next && clampedT > sl.timelineEnd && clampedT < next.timelineStart) {
            rawMedia = clampedT - sl.timelineEnd <= next.timelineStart - clampedT ? sl.mediaEnd : next.mediaStart;
            break;
        }
    }
    const snapped = fps ? quantizeToFrame(rawMedia, fps) : Math.round(rawMedia * 100) / 100;
    return clamp(snapped, 0, safeMax);
};
