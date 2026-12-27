/**
 * Pure playback/seek synchronization decision helpers for `useVideoElementSync`.
 * Keeps the single-coordinator state machine, boundary cuts, and keyframe scrubbing
 * directly unit-testable.
 */
import { findAdjacentVisibleSpan, findSceneSpanAtTime, getBoundaryCutLookahead, getSceneMediaSpans, getTimelineStructure, resolveEffectiveSceneMedia, resolveOutroCarryPlayableDur, resolveRationalFps, type VideoDraft } from "@/types/news";
import { findNearestKeyframe } from "@/app/admin/utils/clientMediaInspector";

/** Explicit single-source playback engine state shared across `useVideoElementSync` and `useSmoothFramingLoop`. */
export type PlaybackEngineState = 'idle' | 'seeking' | 'priming' | 'playing' | 'buffering';

type PlaybackSyncAction = 'outro' | 'scrub' | 'pause-seek' | 'start-play' | 'explicit-play-seek' | 'noop';

interface PlaybackSyncTransitionInput {
    isOutro: boolean;
    isScrubbing: boolean;
    isPlaying: boolean;
    wasPlaying: boolean;
    wasScrubbing: boolean;
    isExplicitSeek: boolean;
}

/** Classifies each React commit into strictly ONE `<video>` sync action so scrub releases never double-seek. */
export const resolvePlaybackSyncAction = (input: PlaybackSyncTransitionInput): PlaybackSyncAction => {
    if (input.isOutro) return 'outro';
    if (input.isScrubbing) return 'scrub';
    if (!input.isPlaying) return 'pause-seek';
    if (!input.wasPlaying || input.wasScrubbing) return 'start-play';
    if (input.isExplicitSeek) return 'explicit-play-seek';
    return 'noop';
};

type BoundaryCutDecision =
    | { kind: 'transition'; nextTimelineTime: number; targetMediaTime: number; sourceSwitch?: boolean }
    | { kind: 'realign'; targetMediaTime: number }
    | null;

const evaluateBoundaryContext = (draft: VideoDraft, activeTime: number, isLoop: boolean) => {
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    if (!spans.length) return null;
    const { hasReHook, storyIdx } = getTimelineStructure(scenes);
    const cur = findSceneSpanAtTime(spans, activeTime);
    if (!cur) return null;
    const next = findAdjacentVisibleSpan(spans, cur.idx, 1);
    const curMediaEnd = cur.mediaStart + cur.duration;
    const isPreStory = storyIdx >= 0 ? cur.idx < storyIdx : (cur.idx === 0 || (hasReHook && cur.idx === 1));
    const effCur = resolveEffectiveSceneMedia(scenes, scenes[cur.idx]);
    const curSrc = effCur.mediaUrl || draft.videoUrl || "";
    const nextSrc = next ? (resolveEffectiveSceneMedia(scenes, scenes[next.idx]).mediaUrl || draft.videoUrl || "") : "";
    const isSourceSwitch = Boolean(next && nextSrc !== curSrc);
    const isDiscontinuousNext = Boolean(next && (isSourceSwitch || Math.abs(next.mediaStart - curMediaEnd) > 0.05));
    const ownedByVideoSync = isDiscontinuousNext || (isPreStory && isLoop);
    return { cur, next, curMediaEnd, isPreStory, effCur, isSourceSwitch, isDiscontinuousNext, ownedByVideoSync };
};

/** Single source of truth for whether `useVideoElementSync.resolveBoundaryCut` exclusively owns loop/cut transitions at `activeTime`. */
export const isPlaybackOwnedByVideoSync = (draft: VideoDraft, activeTime: number, isLoop: boolean): boolean =>
    Boolean(evaluateBoundaryContext(draft, activeTime, isLoop)?.ownedByVideoSync);

/** Evaluates non-contiguous boundary transitions (Hook, Re-Hook, Story, and custom-offset/source-switched Angles) & underflow guards. */
export const resolveBoundaryCut = (
    draft: VideoDraft,
    activeTime: number,
    mediaTime: number,
    isLoop: boolean
): BoundaryCutDecision => {
    const ctx = evaluateBoundaryContext(draft, activeTime, isLoop);
    if (!ctx) return null;
    const { cur, next, curMediaEnd, isPreStory, effCur, isSourceSwitch, isDiscontinuousNext, ownedByVideoSync } = ctx;

    const lookahead = getBoundaryCutLookahead(resolveRationalFps(draft));
    const curClipDur = effCur.mediaUrl ? (effCur.mediaDuration || 0) : (draft.sourceFrameIndex?.duration || draft.videoDuration || 0);
    const isWrappedInScene = curClipDur > 0 && curMediaEnd > curClipDur + 0.05;
    const reachedEnd = isWrappedInScene ? activeTime >= cur.end - lookahead : mediaTime >= curMediaEnd - lookahead;
    if (ownedByVideoSync && reachedEnd) {
        if (isLoop) {
            return { kind: 'transition', nextTimelineTime: cur.start, targetMediaTime: cur.mediaStart };
        }
        if (next && isDiscontinuousNext) {
            return {
                kind: 'transition',
                nextTimelineTime: next.start,
                targetMediaTime: next.mediaStart,
                ...(isSourceSwitch ? { sourceSwitch: true } : {}),
            };
        }
    }

    if (!isPreStory && cur.loopAnchorStart > 0 && mediaTime < cur.loopAnchorStart - 0.15) {
        return { kind: 'realign', targetMediaTime: cur.loopAnchorStart };
    }
    return null;
};

/** `canplay` priming ceiling: 350ms desktop HTTP 206 vs 2500ms compact/touch long-GOP decoders. */
export const getCanPlayTimeoutMs = (isCompactOrTouch: boolean): number => (isCompactOrTouch ? 2500 : 350);

/** Active-drag compact/touch scrub throttle interval (ms) to avoid backlogging long-GOP hardware decoders. */
export const MOBILE_SCRUB_THROTTLE_MS = 100;

/** Snaps active drag targets onto the nearest parsed IDR keyframe (`stss`) when long-GOP keyframe scrubbing is enabled. */
export const resolveScrubSeekTarget = (
    targetSec: number,
    keyframeTimes: readonly number[] | undefined,
    useKeyframeSnap: boolean
): number => {
    const safe = Math.max(0, Number.isFinite(targetSec) ? targetSec : 0);
    return useKeyframeSnap ? (findNearestKeyframe(keyframeTimes, safe) ?? safe) : safe;
};

/** Returns `true` when Outro audio carry has reached the carrying clip's natural EOF. */
export const hasOutroCarryReachedEof = (
    draft: VideoDraft,
    timelineTime: number,
    liveVideoDuration?: number
): boolean => {
    const spans = getSceneMediaSpans(draft.scenes || []);
    const scenesEnd = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY)?.end ?? 0;
    const playableDur = resolveOutroCarryPlayableDur(draft, undefined, liveVideoDuration);
    return timelineTime >= scenesEnd + playableDur - 0.02;
};
