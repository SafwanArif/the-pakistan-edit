import type { SceneMediaSpan, SourceFrameIndex, VideoDraft, VideoKeyframe } from "../types/news";
import {
    quantizeToFrame,
    rationalFromFloat,
    rationalToFloat,
    resolveRationalFps,
    stepFrame,
} from "./mediaClock";
import { clamp, findAdjacentVisibleSpan, findSceneSpanAtTime, finiteOr, getActiveSceneAtTime, getSceneMediaSpans, getTimelineStructure, getTotalVideoDuration, resolveEffectiveSceneMedia, wrapMediaToLoopAnchor } from "./sceneTimeline";

/** Parses `HH:MM:SS(.frac)`, `MM:SS(.frac)`, or raw seconds into a non-negative number of seconds. */
export const parseTimeInput = (raw: string): number | null => {
    const clean = raw.trim();
    if (!clean) return null;
    if (clean.includes(":")) {
        const parts = clean.split(":");
        if ((parts.length !== 2 && parts.length !== 3) || parts.some((p) => p.trim() === "")) return null;
        const nums = parts.map((p) => Number(p.trim()));
        if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
        return nums.length === 3 ? nums[0]! * 3600 + nums[1]! * 60 + nums[2]! : nums[0]! * 60 + nums[1]!;
    }
    const val = Number(clean);
    return Number.isFinite(val) && val >= 0 ? val : null;
};

interface ResolvedFraming { zoom: number; posX: number; posY: number; panY?: number; }

type KeyframeSpan =
    | { kind: "constant"; framing: ResolvedFraming }
    | { kind: "glide"; gStart: number; gEnd: number; start: ResolvedFraming; end: ResolvedFraming };

interface MutableKeyframeSpan {
    kind: "constant" | "glide";
    gStart: number; gEnd: number;
    startZoom: number; startPosX: number; startPosY: number; startPanY: number;
    endZoom: number; endPosX: number; endPosY: number; endPanY: number;
}

const SCRATCH_SPAN: MutableKeyframeSpan = {
    kind: "constant", gStart: 0, gEnd: 0,
    startZoom: 100, startPosX: 50, startPosY: 100, startPanY: 50,
    endZoom: 100, endPosX: 50, endPosY: 100, endPanY: 50,
};

const writeConstantSpan = (out: MutableKeyframeSpan, zoom: number, posX: number, posY: number, panY: number): void => {
    out.kind = "constant";
    out.startZoom = zoom;
    out.startPosX = posX;
    out.startPosY = posY;
    out.startPanY = panY;
};

const sortedKeyframesCache = new WeakMap<readonly VideoKeyframe[], readonly VideoKeyframe[]>();
const EMPTY_KEYFRAMES: readonly VideoKeyframe[] = [];

/** Returns finite, time-sorted keyframes with O(1) WeakMap memoization (zero allocation when already sorted). */
export const ensureSortedKeyframes = (keyframes: readonly VideoKeyframe[] | undefined): readonly VideoKeyframe[] => {
    if (!keyframes?.length) return EMPTY_KEYFRAMES;
    const cached = sortedKeyframesCache.get(keyframes);
    if (cached) return cached;
    let alreadySorted = true;
    let hasNonFinite = false;
    for (let i = 0; i < keyframes.length; i++) {
        const t = keyframes[i]!.time;
        if (!Number.isFinite(t)) { hasNonFinite = true; break; }
        if (i > 0 && t < keyframes[i - 1]!.time) alreadySorted = false;
    }
    const sorted = hasNonFinite
        ? keyframes.filter((k) => Number.isFinite(k.time)).sort((a, b) => a.time - b.time)
        : (alreadySorted ? keyframes : [...keyframes].sort((a, b) => a.time - b.time));
    sortedKeyframesCache.set(keyframes, sorted);
    return sorted;
};

/** Single-source zero-allocation interval resolver shared by 120Hz preview and server FFmpeg curves. */
const resolveKeyframeSpanInto = (
    keyframes: readonly VideoKeyframe[] | undefined,
    currentTime: number,
    fbZoom: number, fbX: number, fbY: number, fbPanY: number,
    out: MutableKeyframeSpan
): void => {
    const safeTime = finiteOr(currentTime, 0);
    const sorted = ensureSortedKeyframes(keyframes);
    if (!sorted.length) { writeConstantSpan(out, fbZoom, fbX, fbY, fbPanY); return; }

    const last = sorted[sorted.length - 1]!;
    if (safeTime >= last.time) {
        writeConstantSpan(out, finiteOr(last.zoom, fbZoom), finiteOr(last.posX, fbX), finiteOr(last.posY, fbY), finiteOr(last.panY, fbPanY));
        return;
    }

    let prevTime = 0, prevZoom = fbZoom, prevPosX = fbX, prevPosY = fbY, prevPanY = fbPanY;
    let next = sorted[0]!;
    if (safeTime < next.time) {
        if (next.easing === "snap" && next.pre && next.pre.time === undefined) {
            writeConstantSpan(out, finiteOr(next.pre.zoom, fbZoom), finiteOr(next.pre.posX, fbX), finiteOr(next.pre.posY, fbY), finiteOr(next.pre.panY, fbPanY));
            return;
        }
        if (next.time <= 0) {
            writeConstantSpan(out, finiteOr(next.zoom, fbZoom), finiteOr(next.posX, fbX), finiteOr(next.posY, fbY), finiteOr(next.panY, fbPanY));
            return;
        }
    } else {
        let prevIdx = -1;
        if (sorted.length > 6) {
            let lo = 0, hi = sorted.length - 2;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (sorted[mid]!.time <= safeTime) lo = mid;
                else hi = mid - 1;
            }
            prevIdx = lo;
        } else {
            for (let i = 0; i < sorted.length - 1; i++) {
                if (safeTime >= sorted[i]!.time && safeTime < sorted[i + 1]!.time) { prevIdx = i; break; }
            }
        }
        if (prevIdx >= 0) {
            const p = sorted[prevIdx]!;
            prevTime = p.time;
            prevZoom = finiteOr(p.zoom, fbZoom);
            prevPosX = finiteOr(p.posX, fbX);
            prevPosY = finiteOr(p.posY, fbY);
            prevPanY = finiteOr(p.panY, fbPanY);
            next = sorted[prevIdx + 1]!;
        }
    }

    if (next.time <= prevTime || (next.easing === "snap" && !next.pre)) {
        writeConstantSpan(out, prevZoom, prevPosX, prevPosY, prevPanY);
        return;
    }
    if (safeTime >= next.time) {
        writeConstantSpan(out, finiteOr(next.zoom, fbZoom), finiteOr(next.posX, fbX), finiteOr(next.posY, fbY), finiteOr(next.panY, fbPanY));
        return;
    }

    let gEnd = next.time;
    let targetZoom = finiteOr(next.zoom, fbZoom), targetPosX = finiteOr(next.posX, fbX), targetPosY = finiteOr(next.posY, fbY), targetPanY = finiteOr(next.panY, fbPanY);
    const preTarget = next.easing === "snap" ? next.pre : undefined;
    if (preTarget) {
        const preTime = preTarget.time !== undefined && Number.isFinite(preTarget.time)
            ? clamp(preTarget.time, prevTime, next.time)
            : next.time;
        const preZ = finiteOr(preTarget.zoom, fbZoom), preX = finiteOr(preTarget.posX, fbX), preY = finiteOr(preTarget.posY, fbY), prePanY = finiteOr(preTarget.panY, fbPanY);
        if (safeTime >= preTime) { writeConstantSpan(out, preZ, preX, preY, prePanY); return; }
        gEnd = preTime; targetZoom = preZ; targetPosX = preX; targetPosY = preY; targetPanY = prePanY;
    }

    if (gEnd <= prevTime) { writeConstantSpan(out, targetZoom, targetPosX, targetPosY, targetPanY); return; }

    out.kind = "glide";
    out.gStart = prevTime; out.gEnd = gEnd;
    out.startZoom = prevZoom; out.startPosX = prevPosX; out.startPanY = prevPanY;
    out.startPosY = prevZoom >= 100 && targetZoom < 100 ? targetPosY : prevPosY;
    out.endZoom = targetZoom; out.endPosX = targetPosX; out.endPanY = targetPanY;
    out.endPosY = prevZoom < 100 && targetZoom >= 100 ? prevPosY : targetPosY;
};

/** Canonical keyframe interval resolver for FFmpeg curve generation (`ffmpegFilters.ts`) and tests. */
export const resolveKeyframeSpan = (
    keyframes: readonly VideoKeyframe[] | undefined,
    currentTime: number,
    fallback?: { zoom?: number; posX?: number; posY?: number; panY?: number }
): KeyframeSpan => {
    const fbPanY = finiteOr(fallback?.panY, 50);
    resolveKeyframeSpanInto(keyframes, currentTime, finiteOr(fallback?.zoom, 100), finiteOr(fallback?.posX, 50), finiteOr(fallback?.posY, 100), fbPanY, SCRATCH_SPAN);
    const withPanY = (zoom: number, posX: number, posY: number, panY: number): ResolvedFraming =>
        fallback?.panY !== undefined || Math.abs(panY - 50) >= 0.0005
            ? { zoom, posX, posY, panY }
            : { zoom, posX, posY };
    return SCRATCH_SPAN.kind === "constant"
        ? { kind: "constant", framing: withPanY(SCRATCH_SPAN.startZoom, SCRATCH_SPAN.startPosX, SCRATCH_SPAN.startPosY, SCRATCH_SPAN.startPanY) }
        : {
            kind: "glide", gStart: SCRATCH_SPAN.gStart, gEnd: SCRATCH_SPAN.gEnd,
            start: withPanY(SCRATCH_SPAN.startZoom, SCRATCH_SPAN.startPosX, SCRATCH_SPAN.startPosY, SCRATCH_SPAN.startPanY),
            end: withPanY(SCRATCH_SPAN.endZoom, SCRATCH_SPAN.endPosX, SCRATCH_SPAN.endPosY, SCRATCH_SPAN.endPanY),
        };
};

/** Zero-allocation 120Hz keyframe interpolator writing directly into `out`. */
export const interpolateKeyframeInto = (
    keyframes: readonly VideoKeyframe[] | undefined,
    currentTime: number,
    fallback: ResolvedFraming,
    out: ResolvedFraming
): ResolvedFraming => {
    const safeTime = finiteOr(currentTime, 0);
    const fbPanY = finiteOr(fallback.panY, 50);
    resolveKeyframeSpanInto(keyframes, safeTime, finiteOr(fallback.zoom, 100), finiteOr(fallback.posX, 50), finiteOr(fallback.posY, 100), fbPanY, SCRATCH_SPAN);
    if (SCRATCH_SPAN.kind === "constant") {
        out.zoom = SCRATCH_SPAN.startZoom; out.posX = SCRATCH_SPAN.startPosX; out.posY = SCRATCH_SPAN.startPosY;
        if (out.panY !== undefined || fallback.panY !== undefined || Math.abs(SCRATCH_SPAN.startPanY - 50) >= 0.0005) {
            out.panY = SCRATCH_SPAN.startPanY;
        }
        return out;
    }
    const t = clamp((safeTime - SCRATCH_SPAN.gStart) / (SCRATCH_SPAN.gEnd - SCRATCH_SPAN.gStart), 0, 1);
    const smoothT = (1 - Math.cos(t * Math.PI)) / 2;
    out.zoom = SCRATCH_SPAN.startZoom + (SCRATCH_SPAN.endZoom - SCRATCH_SPAN.startZoom) * smoothT;
    out.posX = SCRATCH_SPAN.startPosX + (SCRATCH_SPAN.endPosX - SCRATCH_SPAN.startPosX) * smoothT;
    out.posY = SCRATCH_SPAN.startPosY + (SCRATCH_SPAN.endPosY - SCRATCH_SPAN.startPosY) * smoothT;
    const nextPanY = SCRATCH_SPAN.startPanY + (SCRATCH_SPAN.endPanY - SCRATCH_SPAN.startPanY) * smoothT;
    if (out.panY !== undefined || fallback.panY !== undefined || Math.abs(SCRATCH_SPAN.startPanY - 50) >= 0.0005 || Math.abs(SCRATCH_SPAN.endPanY - 50) >= 0.0005) {
        out.panY = nextPanY;
    }
    return out;
};

/** Smoothly interpolates Zoom, Pan X, Pos Y, and Pan Y across time-based keyframes using cosine easing. */
export const interpolateKeyframe = (
    keyframes: readonly VideoKeyframe[] | undefined,
    currentTime: number,
    fallback?: { zoom?: number; posX?: number; posY?: number; panY?: number }
): ResolvedFraming => {
    const out: ResolvedFraming = { zoom: 100, posX: 50, posY: 100 };
    return interpolateKeyframeInto(
        keyframes, currentTime,
        {
            zoom: finiteOr(fallback?.zoom, 100),
            posX: finiteOr(fallback?.posX, 50),
            posY: finiteOr(fallback?.posY, 100),
            ...(fallback?.panY !== undefined ? { panY: fallback.panY } : {}),
        },
        out
    );
};

const formatScaledTimecode = (seconds: number, scale: number, fracDigits: number): string => {
    if (!Number.isFinite(seconds) || seconds < 0) return `00:00.${"0".repeat(fracDigits)}`;
    const units = Math.round(seconds * scale);
    const perMin = 60 * scale;
    return `${String(Math.floor(units / perMin)).padStart(2, "0")}:${String(Math.floor((units % perMin) / scale)).padStart(2, "0")}.${String(units % scale).padStart(fracDigits, "0")}`;
};

/** Formats seconds as compact `MM:SS.d` for studio transport, scrubbers, and pills. */
export const formatTimecode = (seconds: number): string => formatScaledTimecode(seconds, 10, 1);

/** Formats seconds as centisecond `MM:SS.dd` for frame-level clip offsets and draggers. */
export const formatCentisecondTimecode = (seconds: number): string => formatScaledTimecode(seconds, 100, 2);

/** Formats seconds as high-precision `MM:SS.ssss` for frame-level keyframe editing. */
export const formatPreciseTimecode = (seconds: number): string => formatScaledTimecode(seconds, 10_000, 4);

/** Snaps a timestamp to the nearest source PTS (for VFR clips) or exact rational frame grid (for CFR clips). */
export const snapTimeToSourceFrame = (time: number, fps: number, sourceFrameIndex?: SourceFrameIndex): number =>
    quantizeToFrame(Math.max(0, finiteOr(time, 0)), rationalFromFloat(fps, 30), sourceFrameIndex);

/** Moves from an exact manual time to the adjacent source frame in the requested direction. */
export const nudgeTimeToFrame = (time: number, deltaFrames: number, fps: number, sourceFrameIndex?: SourceFrameIndex): number =>
    stepFrame(Math.max(0, finiteOr(time, 0)), deltaFrames, rationalFromFloat(fps, 30), sourceFrameIndex);

export interface NativeFrameInfo {
    frameNumber: number;
    mediaTime: number;
    fps: number;
    isVfr: boolean;
}

/** Resolves the exact native frame rate of the ingested master video (preferring rational `fpsNum`/`fpsDen` over fallback 30). */
export const resolveNativeFrameFps = (
    draft: Pick<VideoDraft, "sourceFrameIndex" | "sourceMediaInfo" | "sourceFps">
): number => rationalToFloat(resolveRationalFps(draft));

const stepMediaClock = (
    curMedia: number, deltaFrames: number, fps: number, sourceFrameIndex?: SourceFrameIndex
): NativeFrameInfo => {
    const rat = rationalFromFloat(fps, 30);
    const exactFpsFloat = rationalToFloat(rat);
    const origin = sourceFrameIndex && Number.isFinite(sourceFrameIndex.startTime) && sourceFrameIndex.startTime > 0 && sourceFrameIndex.startTime < 1
        ? sourceFrameIndex.startTime
        : 0;
    const relMedia = Math.max(0, curMedia - origin);
    const isVfr = Boolean(sourceFrameIndex && !sourceFrameIndex.cfr && sourceFrameIndex.pts.length > 0);
    const nextRel = stepFrame(relMedia, deltaFrames, rat, sourceFrameIndex);
    const frameNumber = isVfr && sourceFrameIndex
        ? Math.max(0, sourceFrameIndex.pts.indexOf(nextRel))
        : Math.max(0, Math.round((nextRel * rat.num) / rat.den));
    return {
        frameNumber,
        mediaTime: Math.max(0, Math.round((origin + nextRel) * 1e12) / 1e12),
        fps: exactFpsFloat,
        isVfr,
    };
};

/** Steps a source-clip media timestamp by `deltaFrames` aligned to the exact native PTS/FPS grid. */
export const stepMediaTimeToNativeFrame = (
    mediaTime: number, deltaFrames: number, fps: number, sourceFrameIndex?: SourceFrameIndex
): number => {
    const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
    const safeDelta = Number.isFinite(deltaFrames) ? Math.trunc(deltaFrames) : 0;
    return stepMediaClock(Math.max(0, finiteOr(mediaTime, 0)), safeDelta, safeFps, sourceFrameIndex).mediaTime;
};

const stepMasterSceneFrame = (
    draft: VideoDraft, spans: readonly SceneMediaSpan[], sp: SceneMediaSpan, safeTime: number,
    deltaFrames: number, fps: number, clipDur: number, maxT: number, allowCrossPrev = true
): number => {
    if (deltaFrames < 0 && safeTime <= sp.start + 1e-5) {
        if (allowCrossPrev && sp.idx > 0) {
            const prev = findAdjacentVisibleSpan(spans, sp.idx, -1);
            if (!prev) return sp.start;
            const prevSc = draft.scenes?.[prev.idx];
            if (!resolveEffectiveSceneMedia(draft.scenes, prevSc).isCustomVideo && prevSc?.mediaType !== "image") {
                return stepMasterSceneFrame(draft, spans, prev, Math.max(prev.start, prev.end - 1e-5), deltaFrames, fps, clipDur, maxT, false);
            }
            return clamp(nudgeTimeToFrame(sp.start, deltaFrames, fps), prev.start, prev.end);
        }
        return sp.start;
    }

    const curMedia = wrapMediaTime(draft, safeTime, clipDur);
    const { mediaTime: nextMedia } = stepMediaClock(curMedia, deltaFrames, fps, draft.sourceFrameIndex);
    const nextTime = safeTime + (nextMedia - curMedia);

    if (deltaFrames > 0 && nextTime >= sp.end - 1e-6) return clamp(sp.end, 0, maxT);
    if (deltaFrames < 0 && nextTime < sp.start - 1e-6) return sp.start;
    return clamp(nextTime, 0, maxT);
};

/** Steps `timelineTime` by `deltaFrames` aligned to the active master video's true native frame PTS/FPS grid (even across Hook/Story offsets). */
export const stepTimelineToNativeFrame = (draft: VideoDraft, timelineTime: number, deltaFrames: number): number => {
    const maxT = Math.max(0, getTotalVideoDuration(draft));
    const safeTime = clamp(finiteOr(timelineTime, 0), 0, maxT);
    const delta = Number.isFinite(deltaFrames) ? Math.trunc(deltaFrames) : 0;
    const fps = resolveNativeFrameFps(draft);

    const { scene, isOutro, sceneIndex } = getActiveSceneAtTime(draft, safeTime);
    const spans = getSceneMediaSpans(draft.scenes || []);
    const sp = !isOutro && scene ? spans[sceneIndex] : undefined;

    if (delta === 0) {
        if (sp) {
            if (Math.abs(safeTime - sp.start) <= 0.002) return clamp(sp.start, 0, maxT);
            if (Math.abs(safeTime - sp.end) <= 0.002) return clamp(sp.end, 0, maxT);
        } else if (isOutro) {
            const lastVis = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY);
            if (lastVis && Math.abs(safeTime - lastVis.end) <= 0.002) return clamp(lastVis.end, 0, maxT);
        }
    }

    const hasCustomMedia = resolveEffectiveSceneMedia(draft.scenes, scene).isCustomVideo;
    if (sp && scene && !hasCustomMedia && scene.mediaType !== "image") {
        const clipDur = draft.sourceFrameIndex?.duration || draft.videoDuration || 0;
        return stepMasterSceneFrame(draft, spans, sp, safeTime, delta, fps, clipDur, maxT);
    }
    if (sp && scene && hasCustomMedia) {
        if (delta < 0 && safeTime <= sp.start + 1e-5) {
            const prev = findAdjacentVisibleSpan(spans, sp.idx, -1);
            if (!prev) return sp.start;
            const prevSc = draft.scenes?.[prev.idx];
            if (!resolveEffectiveSceneMedia(draft.scenes, prevSc).isCustomVideo && prevSc?.mediaType !== "image") {
                const clipDur = draft.sourceFrameIndex?.duration || draft.videoDuration || 0;
                return stepMasterSceneFrame(draft, spans, prev, Math.max(prev.start, prev.end - 1e-5), delta, fps, clipDur, maxT, false);
            }
            return clamp(prev.start + nudgeTimeToFrame(Math.max(0, prev.end - prev.start), delta, fps), prev.start, prev.end);
        }
        const local = Math.max(0, safeTime - sp.start);
        const nextTime = sp.start + nudgeTimeToFrame(local, delta, fps);
        if (delta > 0 && nextTime >= sp.end - 1e-6) return clamp(sp.end, 0, maxT);
        if (delta < 0 && nextTime < sp.start - 1e-6) return sp.start;
        return clamp(nextTime, 0, maxT);
    }
    return clamp(nudgeTimeToFrame(safeTime, delta, fps), 0, maxT);
};

/** Snaps `timelineTime` to the nearest native source video frame (or uniform FPS grid on Photo/Outro). */
export const snapTimelineToNativeFrame = (draft: VideoDraft, timelineTime: number): number =>
    stepTimelineToNativeFrame(draft, timelineTime, 0);

/** Returns native source frame index and exact FPS info at `timelineTime` when parked on master video. */
export const getNativeFrameInfo = (draft: VideoDraft, timelineTime: number): NativeFrameInfo | null => {
    if (!draft.videoUrl) return null;
    const maxT = Math.max(0, getTotalVideoDuration(draft));
    const safeTime = clamp(finiteOr(timelineTime, 0), 0, maxT);
    const { scene, isOutro } = getActiveSceneAtTime(draft, safeTime);
    const hasCustomMedia = resolveEffectiveSceneMedia(draft.scenes, scene).isCustomVideo;
    if (isOutro || !scene || scene.mediaType === "image" || hasCustomMedia) return null;
    const fps = resolveNativeFrameFps(draft);
    const clipDur = draft.sourceFrameIndex?.duration || draft.videoDuration || 0;
    const curMedia = wrapMediaTime(draft, safeTime, clipDur);
    return stepMediaClock(curMedia, 0, fps, draft.sourceFrameIndex);
};

/** Maps timeline timecode (seconds) to the underlying video clip timestamp across Hook, Re-Hook, Story, and custom-offset Angles. */
export const timelineTimeToMediaTime = (draft: VideoDraft, timelineTime: number): number => {
    const safeT = Math.max(0, finiteOr(timelineTime, 0));
    const sp = findSceneSpanAtTime(getSceneMediaSpans(draft.scenes || []), safeT);
    return sp ? sp.mediaStart + (safeT - sp.start) : safeT;
};

/** Wraps timeline-mapped media time within the active scene's loop anchor `[anchor, clipDuration]` so excised footage never replays. */
export const wrapMediaTime = (draft: VideoDraft, timelineTime: number, clipDuration: number): number => {
    const safeT = Math.max(0, finiteOr(timelineTime, 0));
    const sp = findSceneSpanAtTime(getSceneMediaSpans(draft.scenes || []), safeT);
    const raw = sp ? sp.mediaStart + (safeT - sp.start) : safeT;
    if (!Number.isFinite(clipDuration) || clipDuration <= 0) return raw;
    return wrapMediaToLoopAnchor(Math.max(0, raw), clipDuration, sp ? sp.loopAnchorStart : 0);
};

/** Maps a native video media timestamp back to timeline currentTime, tracking boundary jump cuts and loop iterations. */
export const mediaTimeToTimelineTime = (
    draft: VideoDraft, mediaTime: number, currentTimelineTime: number, actualClipDuration?: number
): number => {
    const safeMedia = Math.max(0, finiteOr(mediaTime, 0));
    const safeCurrent = Math.max(0, finiteOr(currentTimelineTime, 0));
    const scenes = draft.scenes?.length ? draft.scenes : [];
    if (!scenes.length) return safeMedia;

    const spans = getSceneMediaSpans(scenes);
    const cur = findSceneSpanAtTime(spans, safeCurrent);
    if (!cur) return safeMedia;

    const { hasPreStoryCut } = getTimelineStructure(scenes);
    const prev = findAdjacentVisibleSpan(spans, cur.idx, -1);
    const next = findAdjacentVisibleSpan(spans, cur.idx, 1);

    // Boundary handoff right at the end of a discontinuous scene cut (e.g. Hook->Re-Hook, Re-Hook->Story, Story->Angle)
    if (next) {
        const curMediaEnd = cur.mediaStart + cur.duration;
        const isCutToNext = Math.abs(next.mediaStart - curMediaEnd) > 0.05;
        if (isCutToNext && Math.abs(safeCurrent - cur.end) < 0.25) {
            if (Math.abs(safeMedia - next.mediaStart) < 0.35 && Math.abs(safeMedia - curMediaEnd) > 0.4) {
                return next.start + Math.max(0, safeMedia - next.mediaStart);
            }
        }
    }
    // Boundary hold right at the start of a discontinuous scene so stale pre-cut frames don't snap playhead backward
    if (prev) {
        const prevMediaEnd = prev.mediaStart + prev.duration;
        const isCutFromPrev = Math.abs(cur.mediaStart - prevMediaEnd) > 0.05;
        if (isCutFromPrev && Math.abs(safeCurrent - cur.start) < 0.25) {
            if (Math.abs(safeMedia - prevMediaEnd) < 0.5 && Math.abs(safeMedia - cur.mediaStart) > 0.5) {
                return cur.start;
            }
        }
    }

    if (hasPreStoryCut && cur.isPreStory) {
        const liveDur = actualClipDuration && Number.isFinite(actualClipDuration) && actualClipDuration > 1 ? actualClipDuration : 0;
        const draftDur = draft.videoDuration && Number.isFinite(draft.videoDuration) && draft.videoDuration > 1 ? draft.videoDuration : 0;
        const preClipDur = liveDur || draftDur;
        const wrappedPastEof = preClipDur > cur.mediaStart
            && cur.mediaStart + cur.duration > preClipDur + 0.05
            && safeMedia < cur.mediaStart
            && (safeCurrent - cur.start) >= Math.max(0.5, preClipDur - cur.mediaStart - 0.8);
        const elapsed = wrappedPastEof
            ? (preClipDur - cur.mediaStart) + safeMedia
            : Math.max(0, safeMedia - cur.mediaStart);
        return clamp(cur.start + elapsed, cur.start, cur.end);
    }

    const baseOffset = cur.loopAnchorTimelineStart;
    const mediaAnchor = cur.loopAnchorStart;
    const relMedia = mediaAnchor > 0 ? Math.max(0, safeMedia - mediaAnchor) : safeMedia;
    const prevNarrativeTime = Math.max(0, safeCurrent - baseOffset);
    const liveDur = actualClipDuration && Number.isFinite(actualClipDuration) && actualClipDuration > 1 ? actualClipDuration : 0;
    const draftDur = draft.videoDuration && Number.isFinite(draft.videoDuration) && draft.videoDuration > 1 ? draft.videoDuration : 0;
    const rawClipDur = liveDur || draftDur;
    const clipDur = rawClipDur > 0 ? Math.max(1, rawClipDur - mediaAnchor) : 0;

    if (clipDur > 0) {
        let loopIndex = Math.floor(prevNarrativeTime / clipDur);
        if (prevNarrativeTime % clipDur > clipDur - 0.8 && relMedia < 0.8) loopIndex += 1;
        return baseOffset + loopIndex * clipDur + relMedia;
    }
    return baseOffset + relMedia;
};
