import { getSplitPrePostThreshold, type RationalFps } from "./mediaClock";
import type { VideoAspectRatio, VideoDraft, VideoFraming, VideoKeyframe, VideoKeyframeState } from "../types/news";
import { is45LetterboxZoom } from "./videoFraming";
import { dedupeId, generateShortId } from "./idUtils";
import { clamp, finiteOr, isPlainRecord } from "./primitives";
import { clampSortedKeyframePreTimes } from "./sceneRipple";
import { interpolateKeyframe, snapTimelineToNativeFrame } from "./videoTimeline";

/** Shared playhead proximity tolerance (seconds) for keyframe parking when FPS is omitted. */
export const KEYFRAME_PARK_TOLERANCE_SEC = 0.05;

/** Finds the closest parked keyframe at `time` (within `tolerance`) and infers SNAP `PRE` vs `POST`. */
export const findParkedKeyframe = (
    keyframes: readonly VideoKeyframe[] | undefined, time: number, tolerance = KEYFRAME_PARK_TOLERANCE_SEC, fps?: RationalFps
): { index: number; inferredSide: "pre" | "post" | null } => {
    if (!keyframes?.length || !Number.isFinite(time)) return { index: -1, inferredSide: null };
    const splitGap = fps ? getSplitPrePostThreshold(fps) : 0.01;
    let bestIdx = -1, bestDist = tolerance, bestSide: "pre" | "post" | null = null;

    for (let i = 0; i < keyframes.length; i++) {
        const k = keyframes[i]!;
        const postDist = Math.abs(k.time - time);
        const preTime = k.easing === "snap" ? k.pre?.time : undefined;
        const preDist = preTime !== undefined && Number.isFinite(preTime) ? Math.abs(preTime - time) : Infinity;
        const minDist = Math.min(postDist, preDist);
        if (minDist < bestDist) {
            bestDist = minDist;
            bestIdx = i;
            bestSide = k.easing === "snap" && preTime !== undefined && Number.isFinite(preTime) && Math.abs(k.time - preTime) >= splitGap
                ? (preDist < postDist ? "pre" : "post")
                : null;
        }
    }
    if (bestIdx >= 0) return { index: bestIdx, inferredSide: bestSide };

    // Keep split SNAP keyframes parked across their entire PRE -> POST hold span
    for (let i = 0; i < keyframes.length; i++) {
        const k = keyframes[i]!;
        const preTime = k.easing === "snap" ? k.pre?.time : undefined;
        if (preTime !== undefined && Number.isFinite(preTime) && k.time - preTime >= splitGap && time > preTime && time < k.time) {
            return { index: i, inferredSide: "pre" };
        }
    }
    return { index: -1, inferredSide: null };
};

/** Inserts or updates a keyframe at `activeDisplayTime`, deduplicating exact frame-snapped timestamp collisions. */
export const upsertKeyframe = (
    draft: VideoDraft,
    opts: {
        activeDisplayTime: number; existingIndex: number; effectiveEditSide: "pre" | "post";
        activeFraming: { zoom: number; posX: number; posY: number; panY?: number }; isLetterboxActive: boolean; kind?: "smooth" | "snap";
    }
): { keyframes: VideoKeyframe[]; nextEditSide?: "pre" | "post"; seekTime?: number } => {
    const kind = opts.kind ?? "snap";
    const keyframes: VideoKeyframe[] = draft.keyframes ? [...draft.keyframes] : [];
    const roundedTime = snapTimelineToNativeFrame(draft, opts.activeDisplayTime);
    const zoom = finiteOr(opts.activeFraming.zoom, 100);
    const posX = finiteOr(opts.activeFraming.posX, 50);
    const nextPosY = opts.isLetterboxActive ? finiteOr(opts.activeFraming.posY, 100) : undefined;
    const rawPanY = finiteOr(opts.activeFraming.panY, 50);
    const nextPanY = Math.abs(rawPanY - 50) >= 0.05 ? rawPanY : undefined;

    const targetIndex = opts.existingIndex >= 0 && opts.existingIndex < keyframes.length
        ? opts.existingIndex
        : keyframes.findIndex((k) => Math.abs(k.time - roundedTime) < 0.001);

    if (targetIndex >= 0) {
        const curr = keyframes[targetIndex]!;
        keyframes[targetIndex] = curr.easing === "snap" && opts.effectiveEditSide === "pre"
            ? { ...curr, easing: "snap", pre: { ...curr.pre, zoom, posX, posY: nextPosY, panY: nextPanY } }
            : { ...curr, zoom, posX, posY: nextPosY, panY: nextPanY };
        return { keyframes };
    }

    const base = { zoom, posX, posY: nextPosY, ...(nextPanY !== undefined ? { panY: nextPanY } : {}) };
    const id = `kf-${generateShortId()}`;
    keyframes.push(kind === "snap" ? { id, time: roundedTime, ...base, easing: "snap", pre: { ...base } } : { id, time: roundedTime, ...base, easing: "smooth" });
    keyframes.sort((a, b) => a.time - b.time);
    return { keyframes, nextEditSide: kind === "snap" ? "post" : undefined, seekTime: roundedTime };
};

/** Moves a keyframe's `PRE` or `POST` timestamp safely without inverting across adjacent keyframes. */
export const updateKeyframeTime = (
    draft: VideoDraft,
    opts: { existingIndex: number; nextRawTime: number; side: "pre" | "post"; quantizeToFrame?: boolean; duration: number; defaultFraming: VideoFraming }
): { keyframes: VideoKeyframe[]; seekTime: number } | null => {
    if (opts.existingIndex < 0 || !draft.keyframes?.[opts.existingIndex] || !Number.isFinite(opts.nextRawTime)) return null;
    const maxT = Number.isFinite(opts.duration) && opts.duration > 0 ? opts.duration : Math.max(opts.nextRawTime, 60);
    const hasVfrPts = Boolean(draft.sourceFrameIndex && !draft.sourceFrameIndex.cfr && draft.sourceFrameIndex.pts.length > 0);
    const clamped = opts.quantizeToFrame
        ? (hasVfrPts ? clamp(opts.nextRawTime, 0, maxT) : clamp(snapTimelineToNativeFrame(draft, opts.nextRawTime), 0, maxT))
        : clamp(Math.round(opts.nextRawTime * 10000) / 10000, 0, maxT);

    const keyframes = [...draft.keyframes];
    const curr = keyframes[opts.existingIndex]!;
    let prevKfTime = 0;
    for (let i = 0; i < keyframes.length; i++) {
        if (i === opts.existingIndex) continue;
        const kt = keyframes[i]!.time;
        if (Number.isFinite(kt) && kt <= curr.time && kt > prevKfTime) prevKfTime = kt;
    }

    if (curr.easing === "snap" && opts.side === "pre") {
        const preClamped = clamp(clamped, Math.min(prevKfTime, curr.time), curr.time);
        const basePre = curr.pre ?? interpolateKeyframe(draft.keyframes, Math.max(0, curr.time - 0.001), opts.defaultFraming);
        keyframes[opts.existingIndex] = { ...curr, easing: "snap", pre: { ...basePre, time: preClamped } };
        return { keyframes, seekTime: preClamped };
    }

    const postClamped = curr.easing === "snap" && curr.pre?.time !== undefined && Number.isFinite(curr.pre.time) ? Math.max(curr.pre.time, clamped) : clamped;
    keyframes[opts.existingIndex] = { ...curr, time: postClamped };
    keyframes.sort((a, b) => a.time - b.time);
    clampSortedKeyframePreTimes(keyframes);
    return { keyframes, seekTime: postClamped };
};

/** Toggles a parked keyframe cleanly between `smooth` and `snap`, initializing `pre` on `GLIDE -> SNAP`. */
export const toggleKeyframeEasing = (draft: VideoDraft, existingIndex: number): VideoKeyframe[] | null => {
    if (existingIndex < 0 || !draft.keyframes?.[existingIndex]) return null;
    const keyframes = [...draft.keyframes];
    const curr = keyframes[existingIndex]!;
    keyframes[existingIndex] = curr.easing === "snap"
        ? { ...curr, easing: "smooth", pre: undefined }
        : { ...curr, easing: "snap", pre: curr.pre ?? { zoom: curr.zoom, posX: curr.posX, posY: curr.posY, ...(curr.panY !== undefined ? { panY: curr.panY } : {}) } };
    return keyframes;
};

/** Updates zoom, pan X, pos Y, or pan Y on a parked keyframe (keeping `PRE` and `POST` strictly independent). */
export const updateKeyframeFraming = (
    draft: VideoDraft,
    opts: {
        existingIndex: number; effectiveEditSide: "pre" | "post"; field: "zoom" | "posX" | "posY" | "panY"; val: number;
        activeFraming: { zoom: number; posX: number; posY: number; panY?: number }; defaultFraming: VideoFraming;
        isTopBox45: boolean; isLetterboxActive: boolean;
    }
): VideoKeyframe[] | null => {
    if (!Number.isFinite(opts.val) || (opts.field === "posY" && !opts.isLetterboxActive)) return null;
    if (opts.existingIndex < 0 || !draft.keyframes?.[opts.existingIndex]) return null;

    const keyframes = [...draft.keyframes];
    const curr = keyframes[opts.existingIndex]!;
    const nextZoom = opts.field === "zoom" ? opts.val : opts.activeFraming.zoom;
    const fillAfterChange = !is45LetterboxZoom(opts.isTopBox45 ? "4:5" : "9:16", nextZoom);

    if (curr.easing === "snap" && opts.effectiveEditSide === "pre") {
        const basePre = curr.pre ?? interpolateKeyframe(draft.keyframes, Math.max(0, curr.time - 0.001), opts.defaultFraming);
        const nextPre = { ...basePre, [opts.field]: opts.val };
        const finalPre = fillAfterChange
            ? {
                ...(curr.pre?.time !== undefined ? { time: curr.pre.time } : {}),
                zoom: nextPre.zoom,
                posX: nextPre.posX,
                ...(nextPre.panY !== undefined ? { panY: nextPre.panY } : {}),
            }
            : nextPre;
        keyframes[opts.existingIndex] = { ...curr, easing: "snap", pre: finalPre };
    } else {
        const updated: VideoKeyframe = { ...curr, [opts.field]: opts.val };
        keyframes[opts.existingIndex] = fillAfterChange ? { ...updated, posY: undefined } : updated;
    }
    return keyframes;
};

/** Sanitizes persisted/hydrated keyframes (drops non-finite entries, clamps ranges, strips `pre` off non-snap keyframes). */
export const sanitizeHydratedKeyframes = (
    raw: unknown,
    aspectRatio: VideoAspectRatio
): VideoKeyframe[] => {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const minZoom = aspectRatio === "4:5" ? 0 : 100;
    const seenIds = new Set<string>();
    const clean: VideoKeyframe[] = [];

    for (let i = 0; i < raw.length; i++) {
        const k = raw[i];
        if (!isPlainRecord(k) || typeof k.time !== "number" || !Number.isFinite(k.time) || typeof k.zoom !== "number" || !Number.isFinite(k.zoom) || typeof k.posX !== "number" || !Number.isFinite(k.posX)) {
            continue;
        }
        const time = Math.max(0, k.time);
        const zoom = clamp(k.zoom, minZoom, 200);
        const posX = clamp(k.posX, 0, 100);
        const posY = typeof k.posY === "number" && Number.isFinite(k.posY) ? clamp(k.posY, 0, 100) : undefined;
        const panY = typeof k.panY === "number" && Number.isFinite(k.panY) ? clamp(k.panY, 0, 100) : undefined;
        const id = dedupeId(seenIds, k.id, `kf-${i + 1}`);

        if (k.easing === "snap") {
            let pre: VideoKeyframeState | undefined;
            if (isPlainRecord(k.pre) && typeof k.pre.zoom === "number" && Number.isFinite(k.pre.zoom) && typeof k.pre.posX === "number" && Number.isFinite(k.pre.posX)) {
                const preTime = typeof k.pre.time === "number" && Number.isFinite(k.pre.time) ? clamp(k.pre.time, 0, time) : undefined;
                pre = {
                    ...(preTime !== undefined ? { time: preTime } : {}),
                    zoom: clamp(k.pre.zoom, minZoom, 200),
                    posX: clamp(k.pre.posX, 0, 100),
                    ...(typeof k.pre.posY === "number" && Number.isFinite(k.pre.posY) ? { posY: clamp(k.pre.posY, 0, 100) } : {}),
                    ...(typeof k.pre.panY === "number" && Number.isFinite(k.pre.panY) ? { panY: clamp(k.pre.panY, 0, 100) } : {}),
                };
            }
            clean.push({ id, time, zoom, posX, ...(posY !== undefined ? { posY } : {}), ...(panY !== undefined ? { panY } : {}), easing: "snap", ...(pre ? { pre } : {}) });
        } else {
            clean.push({ id, time, zoom, posX, ...(posY !== undefined ? { posY } : {}), ...(panY !== undefined ? { panY } : {}), easing: "smooth" });
        }
    }
    clean.sort((a, b) => a.time - b.time);
    return clampSortedKeyframePreTimes(clean);
};
