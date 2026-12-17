import { type VideoDraft, findSceneSpanAtTime, getSceneMediaSpans, getTimelineStructure, hasCustomAngleOffsets } from "@/types/news";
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
export const clampMediaTarget = (targetMediaTime: number, duration: number): number => {
    if (!Number.isFinite(targetMediaTime) || targetMediaTime <= 0) return 0;
    const vDur = Number.isFinite(duration) && duration > 0.05 ? duration : 10;
    return targetMediaTime >= vDur ? Math.max(0, vDur - 0.01) : targetMediaTime;
};

/** Computes the next cut's source-media timestamp so the standby deck can pre-decode frame 0 ahead of time. */
export const getNextCutMediaTarget = (
    draft: VideoDraft,
    activeTime: number,
    isLoopAngle: boolean
): number => {
    const safeActiveTime = Number.isFinite(activeTime) ? Math.max(0, activeTime) : 0;
    const spans = getSceneMediaSpans(draft.scenes || []);
    const curSpan = findSceneSpanAtTime(spans, safeActiveTime);
    if (!curSpan) return 0;
    if (isLoopAngle) return curSpan.mediaStart;

    for (let i = curSpan.idx; i < spans.length - 1; i++) {
        const cur = spans[i]!;
        const next = spans[i + 1]!;
        if (Math.abs(next.mediaStart - (cur.mediaStart + cur.duration)) > 0.05) {
            return next.mediaStart;
        }
    }
    return spans[0]!.mediaStart;
};

/** Pre-parks a paused, muted standby `<video>` at `targetMediaTime` so the upcoming cut swaps with 0ms seek latency. */
export const preParkStandbyDeck = (standby: HTMLVideoElement | null, targetMediaTime: number, toleranceSec = 0.04): void => {
    if (!standby || standby.readyState < 1) return;
    const clamped = clampMediaTarget(targetMediaTime, standby.duration);
    standby.muted = true;
    if (!standby.paused) standby.pause();
    if (!standby.seeking && Math.abs(standby.currentTime - clamped) > toleranceSec) {
        safeSetMediaTime(standby, clamped);
    }
};

/** Returns true if the standby deck has already decoded `targetMediaTime` and can swap in 0ms. */
export const isStandbyReadyAt = (standby: HTMLVideoElement | null, targetMediaTime: number, toleranceSec = 0.04): boolean => {
    if (!standby || standby.readyState < 2 || standby.seeking) return false;
    const clamped = clampMediaTarget(targetMediaTime, standby.duration);
    return Math.abs(standby.currentTime - clamped) <= toleranceSec;
};
