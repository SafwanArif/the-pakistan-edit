import { type VideoDraft, findSceneSpanAtTime, getSceneMediaSpans, getTimelineStructure, hasCustomAngleOffsets, resolveEffectiveSceneMedia } from "@/types/news";
import { safeSetMediaTime } from "./mediaAsyncHelpers";

/**
 * Enables the pre-parked standby deck on desktop for non-contiguous Hook/Re-Hook/Story/Angle cuts while keeping
 * mobile/touch devices on a single warm `<video>` decoder so the mobile OS audio sink avoids cold-unmute swap delay.
 */
export const shouldUseStandbyDeck = (draft: VideoDraft, isCompactOrTouch: boolean): boolean => {
    if (isCompactOrTouch) return false;
    const scenes = draft.scenes || [];
    return getTimelineStructure(scenes).hasPreStoryCut || hasCustomAngleOffsets(scenes);
};

/** Safely clamps/wraps a source-media seek timestamp inside `[0, duration - 0.01]`. */
export const clampMediaTarget = (targetMediaTime: number, duration: number, fallbackDurationSec?: number): number => {
    if (!Number.isFinite(targetMediaTime) || targetMediaTime <= 0) return 0;
    const resolvedDur = Number.isFinite(duration) && duration > 0.05
        ? duration
        : (fallbackDurationSec !== undefined && Number.isFinite(fallbackDurationSec) && fallbackDurationSec > 0.05 ? fallbackDurationSec : 10);
    return targetMediaTime >= resolvedDur ? Math.max(0, resolvedDur - 0.01) : targetMediaTime;
};

/** Computes the next cut's source-media timestamp so the standby deck can pre-decode frame 0 ahead of time. */
export const getNextCutMediaTarget = (
    draft: VideoDraft,
    activeTime: number,
    isLoopAngle: boolean
): number => {
    const safeActiveTime = Number.isFinite(activeTime) ? Math.max(0, activeTime) : 0;
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    const visibleSpans = spans.filter((sp) => !sp.hidden && sp.duration > 0);
    const curSpan = findSceneSpanAtTime(spans, safeActiveTime);
    if (!curSpan || !visibleSpans.length) return 0;
    if (isLoopAngle) return curSpan.mediaStart;

    const curPos = visibleSpans.findIndex((sp) => sp.idx === curSpan.idx);
    const curSrc = resolveEffectiveSceneMedia(scenes, scenes[curSpan.idx]).mediaUrl || draft.videoUrl || "";
    let iterSrc = curSrc;
    for (let i = Math.max(0, curPos); i < visibleSpans.length - 1; i++) {
        if (iterSrc !== curSrc) break;
        const cur = visibleSpans[i]!;
        const next = visibleSpans[i + 1]!;
        const nextSrc = resolveEffectiveSceneMedia(scenes, scenes[next.idx]).mediaUrl || draft.videoUrl || "";
        iterSrc = nextSrc;
        if (nextSrc !== curSrc) continue;
        if (Math.abs(next.mediaStart - (cur.mediaStart + cur.duration)) > 0.05) {
            return next.mediaStart;
        }
    }
    const first = visibleSpans[0]!;
    const firstSrc = resolveEffectiveSceneMedia(scenes, scenes[first.idx]).mediaUrl || draft.videoUrl || "";
    return firstSrc === curSrc ? first.mediaStart : curSpan.mediaStart;
};

/** Pre-parks a paused, muted standby `<video>` at `targetMediaTime` so the upcoming cut swaps with 0ms seek latency. */
export const preParkStandbyDeck = (standby: HTMLVideoElement | null, targetMediaTime: number, toleranceSec = 0.04, fallbackDurationSec?: number): void => {
    if (!standby || standby.readyState < 1) return;
    const clamped = clampMediaTarget(targetMediaTime, standby.duration, fallbackDurationSec);
    standby.muted = true;
    if (!standby.paused) standby.pause();
    if (!standby.seeking && Math.abs(standby.currentTime - clamped) > toleranceSec) {
        safeSetMediaTime(standby, clamped);
    }
};

/** Returns true if the standby deck has already decoded `targetMediaTime` and can swap in 0ms. */
export const isStandbyReadyAt = (standby: HTMLVideoElement | null, targetMediaTime: number, toleranceSec = 0.04, fallbackDurationSec?: number): boolean => {
    if (!standby || standby.readyState < 2 || standby.seeking) return false;
    const clamped = clampMediaTarget(targetMediaTime, standby.duration, fallbackDurationSec);
    return Math.abs(standby.currentTime - clamped) <= toleranceSec;
};
