import { getSplitPrePostThreshold, type RationalFps } from "./mediaClock";
import { is45LetterboxZoom, type VideoAspectRatio, type VideoDraft, type VideoFraming, type VideoKeyframe, type VideoKeyframeState } from "../types/news";
import { generateShortId } from "./idUtils";
import { clamp, finiteOr } from "./sceneTimeline";
import { downloadBlob, getVideoExportBaseName } from "./subtitleTimeline";
import { ensureSortedKeyframes, interpolateKeyframe, snapTimelineToNativeFrame } from "./videoTimeline";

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
    for (let i = 0; i < keyframes.length; i++) {
        const k = keyframes[i]!;
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time)) {
            const minPre = i > 0 ? keyframes[i - 1]!.time : 0;
            const boundedPre = clamp(k.pre.time, Math.min(minPre, k.time), k.time);
            if (boundedPre !== k.pre.time) keyframes[i] = { ...k, pre: { ...k.pre, time: boundedPre } };
        }
    }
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

export const KEYFRAMES_JSON_SCHEMA = "tpe.keyframes" as const;
export const KEYFRAMES_JSON_VERSION = 1 as const;
export const MAX_KEYFRAMES_JSON_BYTES = 1024 * 1024;
export const MAX_KEYFRAMES_COUNT = 500;

const ALLOWED_KF_KEYS = new Set(["id", "time", "zoom", "posX", "posY", "panY", "easing", "pre"]);
const ALLOWED_PRE_KEYS = new Set(["time", "zoom", "posX", "posY", "panY"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface KeyframesJsonDocument {
    schema: typeof KEYFRAMES_JSON_SCHEMA;
    version: typeof KEYFRAMES_JSON_VERSION;
    aspectRatio: VideoAspectRatio;
    exportedAt: string;
    keyframes: readonly VideoKeyframe[];
}

/** Serializes the draft's keyframes into a versioned `.JSON` document. */
export const serializeKeyframesJson = (draft: Pick<VideoDraft, "aspectRatio" | "keyframes">): string => {
    const doc: KeyframesJsonDocument = {
        schema: KEYFRAMES_JSON_SCHEMA,
        version: KEYFRAMES_JSON_VERSION,
        aspectRatio: draft.aspectRatio,
        exportedAt: new Date().toISOString(),
        keyframes: ensureSortedKeyframes(draft.keyframes),
    };
    return JSON.stringify(doc, null, 2);
};

/** Downloads the draft's keyframes as a reusable `.json` file. */
export const downloadKeyframesJsonFile = (draft: Pick<VideoDraft, "aspectRatio" | "keyframes" | "videoName">): void => {
    if (!draft.keyframes?.length) return;
    downloadBlob(
        new Blob([serializeKeyframesJson(draft)], { type: "application/json;charset=utf-8" }),
        `${getVideoExportBaseName(draft)}-keyframes.json`
    );
};

const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
    Boolean(val) && typeof val === "object" && !Array.isArray(val);

const hasForbiddenKey = (obj: Record<string, unknown>): boolean =>
    Object.keys(obj).some((k) => FORBIDDEN_PROTO_KEYS.has(k));

const validatePercent = (val: unknown): number | null =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= 100 ? val : null;

const validateZoom = (val: unknown, aspectRatio: VideoAspectRatio): number | null => {
    const minZoom = aspectRatio === "4:5" ? 0 : 100;
    return typeof val === "number" && Number.isFinite(val) && val >= minZoom && val <= 200 ? val : null;
};

/** Parses and validates a versioned keyframe `.JSON` file (or bare array) with strict schema & safety guards. */
export const parseKeyframesJson = (
    raw: string,
    opts: { aspectRatio: VideoAspectRatio; maxDuration?: number }
): { ok: true; keyframes: VideoKeyframe[]; warnings: string[] } | { ok: false; error: string } => {
    if (typeof raw !== "string") return { ok: false, error: "Invalid keyframe file." };
    if (raw.length > MAX_KEYFRAMES_JSON_BYTES) return { ok: false, error: "Keyframe .JSON file exceeds 1 MB limit." };

    let parsed: unknown;
    try {
        // Guard against __proto__ pollution in JSON keys before constructing nested objects
        if (/["'](?:__proto__|constructor|prototype)["']\s*:/i.test(raw)) {
            return { ok: false, error: "Keyframe .JSON contains forbidden property names." };
        }
        parsed = JSON.parse(raw);
    } catch {
        return { ok: false, error: "Invalid JSON syntax in keyframe file." };
    }

    const warnings: string[] = [];
    let rawItems: unknown;

    if (Array.isArray(parsed)) {
        rawItems = parsed;
    } else if (isPlainRecord(parsed)) {
        if (hasForbiddenKey(parsed)) return { ok: false, error: "Keyframe .JSON contains forbidden property names." };
        if (parsed.schema !== KEYFRAMES_JSON_SCHEMA) {
            return { ok: false, error: `Unsupported keyframe schema "${String(parsed.schema ?? "missing")}". Expected "${KEYFRAMES_JSON_SCHEMA}".` };
        }
        if (parsed.version !== KEYFRAMES_JSON_VERSION) {
            return { ok: false, error: `Unsupported keyframe schema version (${String(parsed.version ?? "missing")}).` };
        }
        if (parsed.aspectRatio !== undefined && parsed.aspectRatio !== opts.aspectRatio) {
            warnings.push(`Imported keyframes were authored for ${String(parsed.aspectRatio)} (active canvas is ${opts.aspectRatio}).`);
        }
        rawItems = parsed.keyframes;
    } else {
        return { ok: false, error: "Keyframe .JSON must be an object or array." };
    }

    if (!Array.isArray(rawItems) || rawItems.length === 0) {
        return { ok: false, error: "Keyframe .JSON contains no keyframes." };
    }
    if (rawItems.length > MAX_KEYFRAMES_COUNT) {
        return { ok: false, error: `Keyframe .JSON exceeds ${MAX_KEYFRAMES_COUNT} keyframes limit.` };
    }

    const maxDur = opts.maxDuration !== undefined && Number.isFinite(opts.maxDuration) && opts.maxDuration > 0
        ? opts.maxDuration
        : undefined;
    const validated: VideoKeyframe[] = [];

    for (let i = 0; i < rawItems.length; i++) {
        const item = rawItems[i];
        if (!isPlainRecord(item) || hasForbiddenKey(item)) {
            return { ok: false, error: `Keyframe #${i + 1} is not a valid object.` };
        }
        for (const k of Object.keys(item)) {
            if (!ALLOWED_KF_KEYS.has(k)) {
                return { ok: false, error: `Keyframe #${i + 1} contains unknown field "${k}".` };
            }
        }

        const rawTime = item.time;
        if (typeof rawTime !== "number" || !Number.isFinite(rawTime) || rawTime < 0) {
            return { ok: false, error: `Keyframe #${i + 1} has an invalid time.` };
        }
        if (maxDur !== undefined && rawTime > maxDur + 0.05) {
            return { ok: false, error: `Keyframe #${i + 1} (${rawTime.toFixed(2)}s) exceeds timeline duration (${maxDur.toFixed(2)}s).` };
        }
        const time = maxDur !== undefined && rawTime > maxDur ? maxDur : rawTime;

        const zoom = validateZoom(item.zoom, opts.aspectRatio);
        if (zoom === null) {
            return { ok: false, error: `Keyframe #${i + 1} has invalid zoom for ${opts.aspectRatio}.` };
        }
        const posX = validatePercent(item.posX);
        if (posX === null) {
            return { ok: false, error: `Keyframe #${i + 1} has invalid posX (must be 0..100).` };
        }

        let posY: number | undefined;
        if (item.posY !== undefined) {
            const py = validatePercent(item.posY);
            if (py === null) return { ok: false, error: `Keyframe #${i + 1} has invalid posY.` };
            posY = py;
        }
        let panY: number | undefined;
        if (item.panY !== undefined) {
            const pay = validatePercent(item.panY);
            if (pay === null) return { ok: false, error: `Keyframe #${i + 1} has invalid panY.` };
            panY = pay;
        }

        const easing = item.easing;
        if (easing !== undefined && easing !== "smooth" && easing !== "snap") {
            return { ok: false, error: `Keyframe #${i + 1} has invalid easing "${String(easing)}".` };
        }
        if (easing !== "snap" && item.pre !== undefined) {
            return { ok: false, error: `Keyframe #${i + 1} cannot define "pre" unless easing is "snap".` };
        }

        let preState: VideoKeyframeState | undefined;
        if (easing === "snap" && item.pre !== undefined) {
            if (!isPlainRecord(item.pre) || hasForbiddenKey(item.pre)) {
                return { ok: false, error: `Keyframe #${i + 1} has malformed "pre" framing.` };
            }
            for (const k of Object.keys(item.pre)) {
                if (!ALLOWED_PRE_KEYS.has(k)) {
                    return { ok: false, error: `Keyframe #${i + 1} "pre" contains unknown field "${k}".` };
                }
            }
            const preZoom = validateZoom(item.pre.zoom, opts.aspectRatio);
            const prePosX = validatePercent(item.pre.posX);
            if (preZoom === null || prePosX === null) {
                return { ok: false, error: `Keyframe #${i + 1} has invalid "pre" zoom or posX.` };
            }
            let prePosY: number | undefined;
            if (item.pre.posY !== undefined) {
                const v = validatePercent(item.pre.posY);
                if (v === null) return { ok: false, error: `Keyframe #${i + 1} has invalid "pre.posY".` };
                prePosY = v;
            }
            let prePanY: number | undefined;
            if (item.pre.panY !== undefined) {
                const v = validatePercent(item.pre.panY);
                if (v === null) return { ok: false, error: `Keyframe #${i + 1} has invalid "pre.panY".` };
                prePanY = v;
            }
            let preTime: number | undefined;
            if (item.pre.time !== undefined) {
                if (typeof item.pre.time !== "number" || !Number.isFinite(item.pre.time) || item.pre.time < 0 || item.pre.time > time) {
                    return { ok: false, error: `Keyframe #${i + 1} has invalid "pre.time" (must be 0..${time.toFixed(3)}s).` };
                }
                preTime = item.pre.time;
            }
            preState = {
                ...(preTime !== undefined ? { time: preTime } : {}),
                zoom: preZoom,
                posX: prePosX,
                ...(prePosY !== undefined ? { posY: prePosY } : {}),
                ...(prePanY !== undefined ? { panY: prePanY } : {}),
            };
        }

        const freshId = `kf-${generateShortId()}`;
        const base = {
            id: freshId,
            time,
            zoom,
            posX,
            ...(posY !== undefined ? { posY } : {}),
            ...(panY !== undefined ? { panY } : {}),
        };
        validated.push(easing === "snap" ? { ...base, easing: "snap", ...(preState ? { pre: preState } : {}) } : { ...base, easing: "smooth" });
    }

    validated.sort((a, b) => a.time - b.time);
    for (let i = 1; i < validated.length; i++) {
        const prev = validated[i - 1]!;
        const curr = validated[i]!;
        if (Math.abs(curr.time - prev.time) < 0.001) {
            return { ok: false, error: `Duplicate keyframe timestamp near ${curr.time.toFixed(3)}s.` };
        }
        if (curr.easing === "snap" && curr.pre?.time !== undefined && curr.pre.time < prev.time - 1e-6) {
            return { ok: false, error: `Snap keyframe at ${curr.time.toFixed(3)}s has PRE time (${curr.pre.time.toFixed(3)}s) before previous keyframe.` };
        }
    }

    return { ok: true, keyframes: validated, warnings };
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
        const rawId = typeof k.id === "string" && k.id.trim() ? k.id.trim() : `kf-${i + 1}`;
        let id = rawId;
        let suffix = 2;
        while (seenIds.has(id)) id = `${rawId}-${suffix++}`;
        seenIds.add(id);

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
    return clean;
};
