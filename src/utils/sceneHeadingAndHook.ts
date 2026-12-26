import type { HeadingTransitionStyle, TimelineScene } from "../types/news";
import { quantizeToFrame, type RationalFps } from "./mediaClock";
import { clamp, finiteOr, safeNonNeg, safePosDur } from "./primitives";
import { getSceneMediaSpans, getTimelineStructure, wrapMediaToLoopAnchor } from "./sceneTimeline";

export interface BodyMediaSlice {
    timelineStart: number;
    timelineEnd: number;
    mediaStart: number;
    mediaEnd: number;
    sourceSceneId?: string;
}

export interface HookDragTarget {
    offset: number;
    sourceSceneId?: string;
}

export interface MappedHookSpan {
    timelineStart: number;
    visibleDuration: number;
    inRange: boolean;
}

const areSlicesContiguous = (prev: BodyMediaSlice, next: BodyMediaSlice): boolean =>
    (prev.sourceSceneId ?? undefined) === (next.sourceSceneId ?? undefined)
    && Math.abs(next.timelineStart - prev.timelineEnd) <= 0.05
    && Math.abs(next.mediaStart - prev.mediaEnd) <= 0.05;

export const HEADING_ENTER_DUR_SEC = 0.38;
export const HEADING_EXIT_DUR_SEC = 0.42;
export const HEADING_ENTER_OFFSET_PX = 14;
export const HEADING_EXIT_OFFSET_PX = -10;

export interface ResolvedHeadingTiming {
    isTimed: boolean;
    hasCustomStart: boolean;
    hasCustomEnd: boolean;
    start: number;
    end: number;
    style: HeadingTransitionStyle;
    inDur: number;
    outDur: number;
}

export interface MutableHeadingPresence {
    opacity: number;
    translateY: number;
    visible: boolean;
}

export const resolveSceneHeadingTiming = (
    scene: Pick<TimelineScene, "duration" | "headingStart" | "headingEnd" | "headingTransition"> | null | undefined
): ResolvedHeadingTiming => {
    const sceneDur = safePosDur(scene?.duration, 4);
    const rawStart = typeof scene?.headingStart === "number" && Number.isFinite(scene.headingStart) && scene.headingStart > 0.01 ? scene.headingStart : 0;
    const rawEnd = typeof scene?.headingEnd === "number" && Number.isFinite(scene.headingEnd) && scene.headingEnd > 0 ? scene.headingEnd : undefined;
    const start = clamp(rawStart, 0, Math.max(0, sceneDur - 0.1));
    const end = rawEnd !== undefined ? clamp(rawEnd, start + 0.1, sceneDur) : sceneDur;
    const hasCustomStart = start > 0.01;
    const hasCustomEnd = rawEnd !== undefined && end < sceneDur - 0.01;
    const isTimed = hasCustomStart || hasCustomEnd;
    const style: HeadingTransitionStyle = scene?.headingTransition === "dissolve" || scene?.headingTransition === "cut" ? scene.headingTransition : "lift";
    const visibleDur = Math.max(0.1, end - start);
    const inDur = hasCustomStart && style !== "cut" ? Math.min(HEADING_ENTER_DUR_SEC, visibleDur * 0.45) : 0;
    const outDur = hasCustomEnd && style !== "cut" ? Math.min(HEADING_EXIT_DUR_SEC, visibleDur * 0.45) : 0;
    return { isTimed, hasCustomStart, hasCustomEnd, start, end, style, inDur, outDur };
};

export const evaluateHeadingPresenceInto = (
    timing: ResolvedHeadingTiming, localTime: number, out: MutableHeadingPresence
): MutableHeadingPresence => {
    if (!timing.isTimed) { out.opacity = 1; out.translateY = 0; out.visible = true; return out; }
    const t = Number.isFinite(localTime) ? localTime : 0;
    if (t < timing.start) { out.opacity = 0; out.translateY = timing.style === "lift" ? HEADING_ENTER_OFFSET_PX : 0; out.visible = false; return out; }
    if (timing.hasCustomEnd && t >= timing.end) { out.opacity = 0; out.translateY = timing.style === "lift" ? HEADING_EXIT_OFFSET_PX : 0; out.visible = false; return out; }
    if (timing.inDur > 0 && t < timing.start + timing.inDur) {
        const p = clamp((t - timing.start) / timing.inDur, 0, 1);
        const inv = 1 - p;
        out.opacity = p; out.translateY = timing.style === "lift" ? HEADING_ENTER_OFFSET_PX * inv * inv * inv : 0; out.visible = true; return out;
    }
    if (timing.outDur > 0 && t > timing.end - timing.outDur) {
        const p = clamp((t - (timing.end - timing.outDur)) / timing.outDur, 0, 1);
        out.opacity = 1 - p; out.translateY = timing.style === "lift" ? HEADING_EXIT_OFFSET_PX * ((1 - Math.cos(p * Math.PI)) / 2) : 0; out.visible = true; return out;
    }
    out.opacity = 1; out.translateY = 0; out.visible = true; return out;
};

export const evaluateHeadingPresence = (
    scene: Pick<TimelineScene, "duration" | "headingStart" | "headingEnd" | "headingTransition"> | null | undefined,
    localTime: number
): MutableHeadingPresence => evaluateHeadingPresenceInto(resolveSceneHeadingTiming(scene), localTime, { opacity: 1, translateY: 0, visible: true });

const formatCompactSec = (sec: number): string => {
    const r = Math.round(sec * 10) / 10;
    return Number.isInteger(r) ? String(r) : r.toFixed(1);
};

export const formatHeadingTimingLabel = (
    scene: Pick<TimelineScene, "duration" | "headingStart" | "headingEnd" | "headingTransition"> | null | undefined
): string => {
    const t = resolveSceneHeadingTiming(scene);
    if (!t.isTimed) return "FULL";
    const startStr = formatCompactSec(t.start);
    return t.hasCustomStart && !t.hasCustomEnd ? `${startStr}s→END` : `${startStr}–${formatCompactSec(t.end)}s`;
};

const MAX_WRAP_SLICES = 256;

export const buildWrappedMediaSlices = (
    timelineStart: number, duration: number, initialMedia: number, masterDuration: number, loopStart: number,
    out: BodyMediaSlice[] = [], sourceSceneId?: string
): BodyMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(masterDuration) || masterDuration <= 0) return out;
    let cursorT = timelineStart, remaining = duration, curMedia = initialMedia, guard = 0;
    while (remaining > 0.0005 && ++guard <= MAX_WRAP_SLICES) {
        const take = Math.min(remaining, Math.max(0.001, masterDuration - curMedia));
        out.push({
            timelineStart: cursorT, timelineEnd: cursorT + take,
            mediaStart: curMedia, mediaEnd: curMedia + take,
            ...(sourceSceneId ? { sourceSceneId } : {}),
        });
        cursorT += take; remaining -= take; curMedia = loopStart;
    }
    return out;
};

export const getBodyMediaSlices = (scenes: TimelineScene[] = [], clipDuration = 0): BodyMediaSlice[] => {
    const { storyIdx, preStoryDur } = getTimelineStructure(scenes);
    if (storyIdx < 0) return [];
    const spans = getSceneMediaSpans(scenes);
    const masterDur = safeNonNeg(clipDuration);
    const slices: BodyMediaSlice[] = [];

    for (let i = storyIdx; i < scenes.length; i++) {
        const sc = scenes[i]!, sp = spans[i];
        if (sc.hidden || !sp || sp.hidden || sp.duration <= 0 || (sc.mediaType || "video") !== "video") continue;
        if (sc.mediaUrl) {
            const customDur = safeNonNeg(sc.mediaDuration), rawStart = safeNonNeg(sc.clipStartOffset);
            if (customDur > 0) {
                const initCustom = rawStart % Math.max(0.05, customDur);
                buildWrappedMediaSlices(sp.start, sp.duration, initCustom, customDur, initCustom, slices, sc.id);
            } else {
                slices.push({ timelineStart: sp.start, timelineEnd: sp.end, mediaStart: rawStart, mediaEnd: rawStart + sp.duration, sourceSceneId: sc.id });
            }
            continue;
        }
        if (masterDur <= 0) {
            slices.push({ timelineStart: sp.start, timelineEnd: sp.end, mediaStart: sp.mediaStart, mediaEnd: sp.mediaStart + sp.duration });
            continue;
        }
        const loopStart = sp.start >= preStoryDur && sp.loopAnchorStart > 0 && sp.loopAnchorStart < masterDur - 0.05 ? sp.loopAnchorStart : 0;
        buildWrappedMediaSlices(sp.start, sp.duration, wrapMediaToLoopAnchor(Math.max(0, sp.mediaStart), masterDur, loopStart), masterDur, loopStart, slices);
    }
    return slices;
};

export const mapSourceOffsetToBodyTimeline = (
    slices: readonly BodyMediaSlice[], sourceOffset: number, spanDuration: number, sourceSceneId?: string
): MappedHookSpan | null => {
    const matching = sourceSceneId ? slices.filter((sl) => sl.sourceSceneId === sourceSceneId) : slices.filter((sl) => !sl.sourceSceneId);
    if (!matching.length) return null;
    const safeOffset = safeNonNeg(sourceOffset), safeSpan = safeNonNeg(spanDuration);
    let strictIdx = -1, looseIdx = -1, bestDist = Infinity, bestTimeline = matching[0]!.timelineStart;
    for (let i = 0; i < matching.length; i++) {
        const sl = matching[i]!;
        if (strictIdx < 0 && safeOffset >= sl.mediaStart - 0.001 && safeOffset < sl.mediaEnd - 0.001) { strictIdx = i; break; }
        if (looseIdx < 0 && safeOffset >= sl.mediaStart - 0.001 && safeOffset <= sl.mediaEnd + 0.001) looseIdx = i;
        const dStart = Math.abs(safeOffset - sl.mediaStart);
        if (dStart < bestDist) { bestDist = dStart; bestTimeline = sl.timelineStart; }
        const dEnd = Math.abs(safeOffset - sl.mediaEnd);
        if (dEnd < bestDist) { bestDist = dEnd; bestTimeline = sl.timelineEnd; }
    }
    const matchIdx = strictIdx >= 0 ? strictIdx : looseIdx;
    if (matchIdx < 0) return { timelineStart: bestTimeline, visibleDuration: 0, inRange: false };

    const sl = matching[matchIdx]!;
    const clampedMedia = clamp(safeOffset, sl.mediaStart, sl.mediaEnd);
    const timelineStart = sl.timelineStart + (clampedMedia - sl.mediaStart);
    let visibleDuration = Math.min(safeSpan, Math.max(0, sl.mediaEnd - clampedMedia));
    let prev = sl;
    for (let i = matchIdx + 1; i < matching.length && visibleDuration < safeSpan - 0.0005; i++) {
        const next = matching[i]!;
        if (!areSlicesContiguous(prev, next)) break;
        visibleDuration += Math.min(safeSpan - visibleDuration, next.mediaEnd - next.mediaStart);
        prev = next;
    }
    return { timelineStart, visibleDuration, inRange: true };
};

export const mapBodyTimelineToHookTarget = (
    slices: readonly BodyMediaSlice[], timelineTime: number, masterMaxOffset: number, spanDuration = 0, fps?: RationalFps, scenes?: readonly TimelineScene[]
): HookDragTarget | null => {
    if (!slices.length) return null;
    const safeMasterMax = safeNonNeg(masterMaxOffset), safeSpan = safeNonNeg(spanDuration);
    const first = slices[0]!, last = slices[slices.length - 1]!;
    let tailStartIdx = slices.length - 1;
    while (tailStartIdx > 0 && areSlicesContiguous(slices[tailStartIdx - 1]!, slices[tailStartIdx]!)) tailStartIdx--;
    const lastCustomDur = last.sourceSceneId ? safeNonNeg(scenes?.find((s) => s.id === last.sourceSceneId)?.mediaDuration) : 0;
    const maxDragTimeline = !last.sourceSceneId || lastCustomDur > 0
        ? Math.max(slices[tailStartIdx]!.timelineStart, last.timelineEnd - (last.sourceSceneId ? Math.min(safeSpan, Math.max(0, lastCustomDur - slices[tailStartIdx]!.mediaStart)) : safeSpan))
        : last.timelineEnd;
    const clampedT = clamp(finiteOr(timelineTime, first.timelineStart), first.timelineStart, maxDragTimeline);

    let activeSlice = first, rawMedia = first.mediaStart;
    for (let i = 0; i < slices.length; i++) {
        const sl = slices[i]!;
        if (clampedT >= sl.timelineStart && clampedT <= sl.timelineEnd) {
            activeSlice = sl; rawMedia = sl.mediaStart + (clampedT - sl.timelineStart); break;
        }
        const next = slices[i + 1];
        if (next && clampedT > sl.timelineEnd && clampedT < next.timelineStart) {
            const pickLeft = clampedT - sl.timelineEnd <= next.timelineStart - clampedT;
            activeSlice = pickLeft ? sl : next; rawMedia = pickLeft ? sl.mediaEnd : next.mediaStart; break;
        }
    }

    const snapped = fps ? quantizeToFrame(rawMedia, fps) : Math.round(rawMedia * 100) / 100;
    if (activeSlice.sourceSceneId) {
        const customDur = safeNonNeg(scenes?.find((s) => s.id === activeSlice.sourceSceneId)?.mediaDuration);
        const customMax = customDur > 0 ? Math.max(0, customDur - safeSpan) : Math.max(0, snapped);
        return { offset: clamp(snapped, 0, customMax), sourceSceneId: activeSlice.sourceSceneId };
    }
    return { offset: clamp(snapped, 0, safeMasterMax) };
};
