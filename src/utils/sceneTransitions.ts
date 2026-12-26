import type { TimelineScene, VideoDraft } from "../types/news";
import { clamp, safeNonNeg, safePosDur } from "./primitives";
import {
    findSceneSpanAtTime,
    getLastVisibleScene,
    getMasterClipDuration,
    getSceneMediaSpans,
    getTimelineStructure,
    isSharedReHookScene,
    resolveEffectiveSceneMedia,
    wrapMediaToLoopAnchor,
    type TimelineStruct,
} from "./sceneTimeline";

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

export const resolveSceneFade = (scenes: TimelineScene[], idx: number): ResolvedSceneFade =>
    resolveSceneFadeWithStruct(scenes, idx, getTimelineStructure(scenes), isSharedReHookScene(scenes, 1));

export const hasOutroAudioSource = (draft: VideoDraft): boolean => {
    if (!draft.enableOutro || !draft.scenes?.length) return false;
    const lastEntry = getLastVisibleScene(draft.scenes);
    if (!lastEntry) return false;
    const last = lastEntry.scene;
    const eff = resolveEffectiveSceneMedia(draft.scenes, last);
    return last.mediaType !== "image" && !last.muteAudio && Boolean(eff.mediaUrl || draft.videoUrl);
};

export const canCarryOutroAudio = (draft: VideoDraft): boolean =>
    Boolean(draft.outroAudioCarry) && hasOutroAudioSource(draft);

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

export const resolveOutroCarryMaxDur = (
    draft: VideoDraft,
    outroDuration?: number,
    overrideLastClipDuration?: number
): number => {
    const outroDur = safePosDur(outroDuration ?? draft.outroDuration, 5);
    if (!hasOutroAudioSource(draft)) return 0;
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    const lastEntry = getLastVisibleScene(scenes);
    const lastScene = lastEntry?.scene;
    const lastSpan = lastEntry ? spans[lastEntry.idx] : undefined;
    if (!lastScene || !lastSpan) return 0;

    const effLast = resolveEffectiveSceneMedia(scenes, lastScene);
    const fallbackDur = effLast.mediaUrl ? (effLast.mediaDuration ?? 0) : getMasterClipDuration(draft);
    const srcDur = overrideLastClipDuration !== undefined && Number.isFinite(overrideLastClipDuration) && overrideLastClipDuration > 0
        ? overrideLastClipDuration
        : (Number.isFinite(fallbackDur) && fallbackDur > 0 ? fallbackDur : 0);
    if (srcDur <= 0) return outroDur;

    const endMedia = wrapMediaToLoopAnchor(lastSpan.mediaStart + lastSpan.duration, srcDur, lastSpan.loopAnchorStart, { preserveExactEof: true });
    return Math.min(outroDur, Math.max(0, srcDur - endMedia));
};

export const resolveOutroCarryPlayableDur = (
    draft: VideoDraft,
    outroDuration?: number,
    overrideLastClipDuration?: number
): number => {
    if (!canCarryOutroAudio(draft)) return 0;
    const maxDur = resolveOutroCarryMaxDur(draft, outroDuration, overrideLastClipDuration);
    if (typeof draft.outroAudioDuration === "number" && Number.isFinite(draft.outroAudioDuration)) {
        return clamp(draft.outroAudioDuration, 0, maxDur);
    }
    return maxDur;
};

export const evaluateOutroAudioGain = (
    draft: VideoDraft,
    currentTime: number,
    overrideLastClipDuration?: number
): number => {
    if (!canCarryOutroAudio(draft)) return 0;
    const spans = getSceneMediaSpans(draft.scenes || []);
    const scenesEnd = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY)?.end ?? 0;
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

const resolveNeighborIdx = (scenes: TimelineScene[], idx: number, dir: -1 | 1): number => {
    for (let i = idx + dir; i >= 0 && i < scenes.length; i += dir) {
        if (!scenes[i]?.hidden) return i;
    }
    return -1;
};

const resolveAudioModesWithStruct = (
    scenes: TimelineScene[], idx: number, enableOutro: boolean, outroAudioCarry: boolean,
    struct: TimelineStruct, anchored: boolean, cur: ResolvedSceneFade
): { inAudioMode: AudioBoundaryFadeMode; outAudioMode: AudioBoundaryFadeMode } => {
    const prevIdx = resolveNeighborIdx(scenes, idx, -1);
    const nextIdx = resolveNeighborIdx(scenes, idx, 1);
    const prevHasAudio = prevIdx >= 0 && scenes[prevIdx]?.mediaType !== "image";
    const prevFadeOut = prevIdx >= 0 ? resolveSceneFadeWithStruct(scenes, prevIdx, struct, anchored).outEnabled : false;
    const nextHasAudio = nextIdx >= 0 && scenes[nextIdx]?.mediaType !== "image";
    const nextFadeIn = nextIdx >= 0 ? resolveSceneFadeWithStruct(scenes, nextIdx, struct, anchored).inEnabled : false;
    const isLastWithOutroCarry = nextIdx < 0 && enableOutro && outroAudioCarry;
    return {
        inAudioMode: prevIdx < 0 || !prevHasAudio ? "full" : (cur.inEnabled && prevFadeOut ? "breath" : "declick"),
        outAudioMode: isLastWithOutroCarry
            ? "none"
            : (nextIdx < 0 && !enableOutro) || (nextIdx >= 0 && !nextHasAudio)
                ? "full"
                : (cur.outEnabled && (nextIdx < 0 || nextFadeIn) ? "breath" : "declick"),
    };
};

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
    const lastSpan = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY);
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

export const evaluateSceneTransition = (draft: VideoDraft, currentTime: number): Readonly<{ fade: number; audioGain: number }> => {
    const out: MutableSceneTransition = { fade: 0, audioGain: 1 };
    evaluateSceneTransitionInto(draft, currentTime, out);
    return out.fade === 0 && out.audioGain === 1 ? NO_TRANSITION : out;
};

export const getHookTransitionFade = (draft: VideoDraft, currentTime: number): number =>
    evaluateSceneTransition(draft, currentTime).fade;
