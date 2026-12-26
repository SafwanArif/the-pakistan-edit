import type { StarSpinCue, TimelineScene, VideoDraft, VideoKeyframe } from "../types/news";
import { getSceneFrameGrid, rationalToFloat, resolveExportRationalFps, resolveRationalFps, type RationalFps } from "./mediaClock";
import { clamp, finiteOr, floor1, roundUs, safeNonNeg, safePosDur } from "./primitives";
import {
    createDefaultTimelineScenes,
    EXPORT_MAX_SCENE_DURATION_SEC,
    getLastVisibleScene,
    getMasterClipDuration,
    getSceneBoundaries,
    getSceneMediaSpans,
    getTimelineStructure,
    isSharedReHookScene,
    resolveHookLinkedScene,
    type SceneMediaSpan,
} from "./sceneTimeline";
import { resolveSceneFade } from "./sceneTransitions";

/** Shared helper ensuring snap `pre.time` values remain bounded within sorted adjacent keyframes. */
export const clampSortedKeyframePreTimes = (sorted: VideoKeyframe[]): VideoKeyframe[] => {
    for (let i = 0; i < sorted.length; i++) {
        const k = sorted[i]!;
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time)) {
            const minPre = i > 0 ? sorted[i - 1]!.time : 0;
            const boundedPre = clamp(k.pre.time, Math.min(minPre, k.time), k.time);
            if (boundedPre !== k.pre.time) sorted[i] = { ...k, pre: { ...k.pre, time: boundedPre } };
        }
    }
    return sorted;
};

const createSceneTimeRippler = (prevScenes: TimelineScene[] = [], nextScenes: TimelineScene[] = []) => {
    const prevBounds = getSceneBoundaries(prevScenes);
    const nextBounds = getSceneBoundaries(nextScenes);
    if (!prevBounds.length || !nextBounds.length) return null;
    if (
        prevBounds.length === nextBounds.length
        && prevBounds.every((pb, i) => {
            const nb = nextBounds[i];
            return nb && pb.id === nb.id && Boolean(pb.hidden) === Boolean(nb.hidden) && Math.abs(pb.start - nb.start) < 1e-6 && Math.abs(pb.end - nb.end) < 1e-6;
        })
    ) {
        return null;
    }

    const nextById = new Map(nextBounds.map((b) => [b.id, b]));
    const lastPrev = prevBounds[prevBounds.length - 1]!;
    const lastNext = nextBounds[nextBounds.length - 1]!;
    const prevTotal = lastPrev.end;
    const nextTotal = lastNext.end;

    const findOwningPrevBound = (t: number): SceneMediaSpan | undefined => {
        let lastVisible: SceneMediaSpan | undefined;
        for (const pb of prevBounds) {
            if (pb.hidden || pb.end <= pb.start + 1e-6) continue;
            lastVisible = pb;
            if (t < pb.end - 1e-6) return pb;
        }
        return lastVisible;
    };

    const resolveCollapsedTime = (deletedPb: SceneMediaSpan): number => {
        for (let i = deletedPb.idx - 1; i >= 0; i--) {
            const surviving = nextById.get(prevBounds[i]!.id);
            if (surviving && !surviving.hidden) return surviving.end;
        }
        for (let i = deletedPb.idx + 1; i < prevBounds.length; i++) {
            const surviving = nextById.get(prevBounds[i]!.id);
            if (surviving && !surviving.hidden) return surviving.start;
        }
        return 0;
    };

    const mapTimestamp = (rawTime: number, dropIfRemoved: boolean, fallbackToLast = false): number | null => {
        const safeT = Math.max(0, finiteOr(rawTime, 0));
        if (safeT >= prevTotal - 1e-6) return roundUs(Math.max(0, safeT + (nextTotal - prevTotal)));
        const pb = findOwningPrevBound(safeT) ?? (fallbackToLast ? lastPrev : undefined);
        if (!pb) return null;
        const nb = nextById.get(pb.id);
        if (!nb || nb.hidden) return dropIfRemoved ? null : roundUs(resolveCollapsedTime(pb));
        const localOffset = Math.min(Math.max(0, safeT - pb.start), Math.max(0, nb.end - nb.start));
        return roundUs(nb.start + localOffset);
    };

    return { mapTimestamp };
};

export const rippleKeyframesForScenes = (
    keyframes: VideoKeyframe[] | undefined,
    prevScenes: TimelineScene[] = [],
    nextScenes: TimelineScene[] = []
): VideoKeyframe[] | undefined => {
    if (!keyframes?.length) return keyframes;
    const rippler = createSceneTimeRippler(prevScenes, nextScenes);
    if (!rippler) return keyframes;

    const mapped: VideoKeyframe[] = [];
    for (const k of keyframes) {
        if (!Number.isFinite(k.time)) continue;
        const nextTime = rippler.mapTimestamp(k.time, true, true);
        if (nextTime === null) continue;
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time)) {
            const mappedPre = rippler.mapTimestamp(k.pre.time, false, true) ?? nextTime;
            mapped.push({ ...k, time: nextTime, pre: { ...k.pre, time: Math.min(nextTime, mappedPre) } });
        } else {
            mapped.push({ ...k, time: nextTime });
        }
    }

    mapped.sort((a, b) => a.time - b.time);
    return clampSortedKeyframePreTimes(mapped);
};

export const rippleCuesForScenes = <T extends StarSpinCue>(
    cues: T[] | undefined,
    prevScenes: TimelineScene[] = [],
    nextScenes: TimelineScene[] = []
): T[] | undefined => {
    if (!cues?.length) return cues;
    const rippler = createSceneTimeRippler(prevScenes, nextScenes);
    if (!rippler) return cues;

    const mapped: T[] = [];
    for (const cue of cues) {
        if (!Number.isFinite(cue.time)) continue;
        const nextTime = rippler.mapTimestamp(cue.time, true, false);
        if (nextTime === null) continue;
        mapped.push({ ...cue, time: nextTime });
    }
    mapped.sort((a, b) => a.time - b.time);
    return mapped;
};

export const applyScenesWithRipple = (draft: VideoDraft, nextScenes: TimelineScene[]): VideoDraft => {
    const nextKeyframes = rippleKeyframesForScenes(draft.keyframes, draft.scenes, nextScenes);
    const nextStarCues = rippleCuesForScenes(draft.starCues, draft.scenes, nextScenes);
    const nextSheenCues = rippleCuesForScenes(draft.sheenCues, draft.scenes, nextScenes);
    if (nextKeyframes === draft.keyframes && nextStarCues === draft.starCues && nextSheenCues === draft.sheenCues) {
        return { ...draft, scenes: nextScenes };
    }
    return {
        ...draft,
        scenes: nextScenes,
        ...(nextKeyframes !== draft.keyframes ? { keyframes: nextKeyframes } : {}),
        ...(nextStarCues !== draft.starCues ? { starCues: nextStarCues } : {}),
        ...(nextSheenCues !== draft.sheenCues ? { sheenCues: nextSheenCues } : {}),
    };
};

export const autoPadToMonetisationThreshold = (draft: VideoDraft, targetSeconds = 61.5): VideoDraft => {
    const scenes = draft.scenes?.length ? [...draft.scenes] : createDefaultTimelineScenes();
    const { storyIdx } = getTimelineStructure(scenes);
    const candidateIdx = storyIdx >= 0 ? storyIdx : scenes.length - 1;
    const targetIdx = !scenes[candidateIdx]?.hidden ? candidateIdx : (getLastVisibleScene(scenes)?.idx ?? candidateIdx);
    const targetScene = scenes[targetIdx];
    if (!targetScene) return draft;
    const outroTime = draft.enableOutro ? safePosDur(draft.outroDuration, 5) : 0;
    const otherScenesTime = scenes.reduce((sum, s, i) => (i === targetIdx || s.hidden ? sum : sum + safeNonNeg(s.duration)), 0);
    const neededStoryDur = Math.max(4, Math.round((finiteOr(targetSeconds, 61.5) - outroTime - otherScenesTime) * 10) / 10);
    scenes[targetIdx] = { ...targetScene, duration: Math.max(safeNonNeg(targetScene.duration), neededStoryDur) };
    return applyScenesWithRipple(draft, scenes);
};

export const setSceneClipStartOffset = (
    draft: VideoDraft,
    sceneIdx: number,
    nextOffset?: number,
    options?: { hookSourceSceneId?: string | null }
): VideoDraft => {
    const scenes = [...(draft.scenes || [])];
    const target = scenes[sceneIdx];
    if (!target) return draft;

    const { hasReHook, storyIdx } = getTimelineStructure(scenes);
    const isStory = storyIdx >= 0 && sceneIdx === storyIdx;
    const isHookOrReHook = sceneIdx === 0 || (hasReHook && sceneIdx === 1);
    const prevOffset = safeNonNeg(target.clipStartOffset);

    const copy: TimelineScene = { ...target };
    if (isHookOrReHook && options && "hookSourceSceneId" in options) {
        const candidateId = options.hookSourceSceneId;
        const validLinked = candidateId && candidateId !== copy.id
            ? scenes.find((s) => s.id === candidateId && Boolean(s.mediaUrl) && (s.mediaType || "video") === "video")
            : undefined;
        if (validLinked) copy.hookSourceSceneId = validLinked.id;
        else delete copy.hookSourceSceneId;
    }

    const linkedScene = isHookOrReHook && !copy.mediaUrl ? resolveHookLinkedScene(scenes, copy) : undefined;
    const clipDur = copy.mediaUrl
        ? safeNonNeg(copy.mediaDuration)
        : linkedScene ? safeNonNeg(linkedScene.mediaDuration) : getMasterClipDuration(draft);

    if (nextOffset === undefined || !Number.isFinite(nextOffset) || nextOffset < 0) {
        delete copy.clipStartOffset;
        if (isHookOrReHook) delete copy.hookSourceSceneId;
    } else {
        const maxOffset = clipDur > 0
            ? (isHookOrReHook ? Math.max(0, clipDur - Math.max(0.5, safeNonNeg(copy.duration))) : Math.max(0, clipDur - 2))
            : nextOffset;
        copy.clipStartOffset = roundUs(clamp(nextOffset, 0, maxOffset));
    }

    if (isStory && !copy.mediaUrl && clipDur > 0) {
        const curDur = safeNonNeg(target.duration);
        const prevAdaptedDur = Math.max(4, floor1(clipDur - prevOffset));
        const nextAdaptedDur = Math.max(4, floor1(clipDur - (copy.clipStartOffset ?? 0)));
        if (Math.abs(curDur - prevAdaptedDur) <= 0.5 || curDur > nextAdaptedDur) {
            copy.duration = nextAdaptedDur;
        }
    }

    scenes[sceneIdx] = copy;
    return applyScenesWithRipple(draft, scenes);
};

export const moveBodyScene = (draft: VideoDraft, fromIdx: number, direction: -1 | 1): VideoDraft => {
    const scenes = draft.scenes || [];
    const { storyIdx } = getTimelineStructure(scenes);
    const toIdx = fromIdx + direction;
    if (storyIdx < 0 || fromIdx < storyIdx || toIdx < storyIdx || toIdx >= scenes.length) return draft;
    if (scenes[fromIdx]?.hidden || scenes[toIdx]?.hidden) return draft;

    const spans = getSceneMediaSpans(scenes);
    const masterDur = getMasterClipDuration(draft);
    const touchesStory = fromIdx === storyIdx || toIdx === storyIdx;
    const freezeMasterOffset = (sc: TimelineScene, idx: number): TimelineScene => {
        if (sc.mediaUrl || sc.hookSourceSceneId || (sc.mediaType || "video") !== "video" || sc.clipStartOffset !== undefined) return sc;
        const rawStart = spans[idx]?.mediaStart ?? 0;
        const safeStart = masterDur > 2 ? clamp(rawStart, 0, masterDur - 2) : Math.max(0, rawStart);
        return { ...sc, clipStartOffset: roundUs(safeStart) };
    };
    const nextScenes = scenes.map((sc, i) => (touchesStory && i === storyIdx ? freezeMasterOffset(sc, i) : sc));
    const moving = nextScenes[fromIdx]!;
    nextScenes[fromIdx] = nextScenes[toIdx]!;
    nextScenes[toIdx] = moving;
    return applyScenesWithRipple(draft, nextScenes);
};

export const materializeVisibleExportScenes = (scenes: readonly TimelineScene[]): TimelineScene[] => {
    if (!scenes.some((s) => s.hidden)) return scenes as TimelineScene[];
    const origScenes = scenes as TimelineScene[];
    const origStruct = getTimelineStructure(origScenes);
    const origSpans = getSceneMediaSpans(origScenes);
    const origAnchored = isSharedReHookScene(origScenes, 1);
    const out: TimelineScene[] = [];
    let prevVisibleOrigIdx = -1;

    for (let origIdx = 0; origIdx < origScenes.length; origIdx++) {
        const orig = origScenes[origIdx]!;
        if (orig.hidden) continue;
        const newIdx = out.length;
        const copy: TimelineScene = { ...orig };
        delete copy.hidden;

        if (!copy.mediaUrl && copy.hookSourceSceneId) {
            const linked = resolveHookLinkedScene(origScenes, copy);
            if (linked?.hidden) {
                copy.mediaUrl = linked.mediaUrl;
                copy.mediaType = linked.mediaType;
                copy.mediaDuration = linked.mediaDuration;
                copy.mediaName = linked.mediaName;
                copy.mediaWidth = linked.mediaWidth;
                copy.mediaHeight = linked.mediaHeight;
                copy.subtitles = linked.subtitles;
                copy.secondarySubtitles = linked.secondarySubtitles;
                delete copy.hookSourceSceneId;
            }
        }
        if (origIdx === 1 && origAnchored && origScenes[0]?.hidden) {
            copy.title = origScenes[0].title;
            copy.subtitle = origScenes[0].subtitle;
            if (copy.headingStart === undefined && origScenes[0].headingStart !== undefined) copy.headingStart = origScenes[0].headingStart;
            if (copy.headingEnd === undefined && origScenes[0].headingEnd !== undefined) copy.headingEnd = origScenes[0].headingEnd;
            if (copy.headingTransition === undefined && origScenes[0].headingTransition !== undefined) copy.headingTransition = origScenes[0].headingTransition;
            copy.shareHookText = false;
        }
        const origFade = resolveSceneFade(origScenes, origIdx);
        copy.fadeIn = origFade.inEnabled;
        copy.fadeOut = origFade.outEnabled;
        copy.fadeInPreset = origFade.inMode;
        copy.fadeOutPreset = origFade.outMode;
        const isMaterializedSpecialSlot = newIdx === 0
            || newIdx === 1
            || (newIdx === 2 && Boolean(out[1]?.id?.startsWith("rehook-")));
        const needsOffsetStamp = isMaterializedSpecialSlot
            || prevVisibleOrigIdx !== origIdx - 1
            || (origStruct.storyIdx >= 0 && origIdx === origStruct.storyIdx && origStruct.hasPreStoryCut);
        if (needsOffsetStamp && !copy.mediaUrl && (copy.mediaType || "video") === "video" && copy.clipStartOffset === undefined) {
            const origSpan = origSpans[origIdx];
            copy.clipStartOffset = origSpan?.mediaStart ?? 0;
            if (origSpan && origSpan.loopAnchorStart !== origSpan.mediaStart) {
                copy.exportLoopAnchorOffset = origSpan.loopAnchorStart;
            }
        }
        prevVisibleOrigIdx = origIdx;
        out.push(copy);
    }
    return out;
};

export const resolveQuantizedExportTimeline = (
    draft: VideoDraft,
    fpsInput?: RationalFps,
    maxSceneDuration = EXPORT_MAX_SCENE_DURATION_SEC
) => {
    const nativeFps = fpsInput ?? resolveExportRationalFps(resolveRationalFps(draft));
    const visibleScenes = materializeVisibleExportScenes(draft.scenes || []);
    const grid = getSceneFrameGrid(visibleScenes, nativeFps, maxSceneDuration);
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
