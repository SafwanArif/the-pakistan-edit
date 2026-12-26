import { clamp, finiteOr } from "./primitives";
import type { StarHoldFeel, StarSequenceMode, StarSpinCue, StarSpinMode } from "../types/news";

type EmblemShape = "dot" | "star" | "crescent";

export const DEFAULT_STAR_CUES: readonly StarSpinCue[] = [{ id: "star-0", time: 0 }];

export type SheenDirection = "ltr" | "rtl";

export interface LogoMotionConfig {
    enableLogo?: boolean;
    enableWordmark?: boolean;
    starCues?: readonly StarSpinCue[];
    sheenCues?: readonly StarSpinCue[];
    sheenDirection?: SheenDirection;
    morphDuration?: number;
    holdDuration?: number;
    starScale?: number;
    spinMode?: StarSpinMode;
    sequence?: StarSequenceMode;
    holdFeel?: StarHoldFeel;
    previewNonce?: number;
    sheenPreviewNonce?: number;
}

export const WORDMARK_WIPE_DURATION = 0.62;
export const WORDMARK_SHEEN_DURATION = 0.70;

/** Evaluates staggered horizontal wipe reveal progress (`0..1`) for `PAKISTAN` and `EDIT` wordmark lines. */
export const evaluateWordmarkWipe = (elapsed: number): { p1: number; p2: number } => {
    const safeT = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
    if (safeT >= WORDMARK_WIPE_DURATION) return { p1: 1, p2: 1 };
    return {
        p1: easeOutQuart(clamp01((safeT - 0.18) / 0.30)),
        p2: easeOutQuart(clamp01((safeT - 0.32) / 0.30)),
    };
};

/** Returns the Outro timestamp right after the P. Star/Crescent animation completes (or after the wipe if Logo motion is off). */
export const getOutroSheenTime = (
    cfg?: Pick<LogoMotionConfig, "enableLogo" | "morphDuration" | "holdDuration" | "sequence">
): number => {
    if (cfg?.enableLogo === false) return WORDMARK_WIPE_DURATION;
    const morphDur = clamp(finiteOr(cfg?.morphDuration, 0.45), 0.15, 2.0);
    const holdDur = clamp(finiteOr(cfg?.holdDuration, 0.5), 0, 5.0);
    return Math.round(getCueTotalDuration(morphDur, holdDur, cfg?.sequence ?? "star-crescent") * 100) / 100;
};

const sortedCuesCache = new WeakMap<readonly StarSpinCue[], readonly StarSpinCue[]>();
const getSortedCues = (cues: readonly StarSpinCue[]): readonly StarSpinCue[] => {
    if (cues.length <= 1) return cues;
    const cached = sortedCuesCache.get(cues);
    if (cached) return cached;
    let isSorted = true;
    for (let i = 1; i < cues.length; i++) {
        if (cues[i]!.time < cues[i - 1]!.time) { isSorted = false; break; }
    }
    const result = isSorted ? cues : cues.slice().sort((a, b) => a.time - b.time);
    sortedCuesCache.set(cues, result);
    return result;
};

/** Evaluates active gold sheen sweep progress (`0..1`, or `-1` when at rest) and per-cue direction across `sheenCues`. */
export const getWordmarkSheenState = (
    elapsed: number,
    sheenCues?: readonly StarSpinCue[],
    fallbackDir: SheenDirection = "ltr"
): { progress: number; direction: SheenDirection } => {
    if (!Number.isFinite(elapsed) || !sheenCues?.length) return { progress: -1, direction: fallbackDir };
    const ordered = getSortedCues(sheenCues);
    for (let i = ordered.length - 1; i >= 0; i--) {
        const cue = ordered[i]!;
        const local = elapsed - cue.time;
        if (local >= 0 && local < WORDMARK_SHEEN_DURATION) {
            return { progress: easeInOutCubic(local / WORDMARK_SHEEN_DURATION), direction: cue.direction ?? fallbackDir };
        }
    }
    return { progress: -1, direction: fallbackDir };
};

interface EmblemCueState {
    shapeA: EmblemShape;
    shapeB: EmblemShape;
    mix: number;
    expandFactor: number;
    angleDeg: number;
}

const easeOutCubic = (t: number): number => { const u = 1 - t; return 1 - u * u * u; };
const easeOutQuart = (t: number): number => { const u = 1 - t; return 1 - u * u * u * u; };
export const easeInOutCubic = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const clamp01 = (v: number): number => clamp(v, 0, 1);

const OPEN_COS = Math.cos(-Math.PI / 4);
const OPEN_SIN = Math.sin(-Math.PI / 4);

/** Normalizes logo emblem motion parameters once for live SVG preview and FFmpeg sprite export. */
export const resolveLogoMotionParams = (cfg?: LogoMotionConfig) => ({
    morphDur: clamp(finiteOr(cfg?.morphDuration, 0.45), 0.15, 2.0),
    holdDur: clamp(finiteOr(cfg?.holdDuration, 0.5), 0, 5.0),
    starScale: clamp(finiteOr(cfg?.starScale, 100), 50, 200),
    spinMode: cfg?.spinMode ?? "ccw" as StarSpinMode,
    sequence: cfg?.sequence ?? "star-crescent" as StarSequenceMode,
    holdFeel: cfg?.holdFeel ?? "drift" as StarHoldFeel,
});

export const CIRCLE_PATH_R3 = "M 0 -3 A 3 3 0 1 1 0 3 A 3 3 0 1 1 0 -3 Z";
const DOT_BASE_X = 32;
const DOT_BASE_Y = 39;
const DOT_RADIUS = 3;
const STAR_OUTER_RADIUS = 4.45;
const STAR_INNER_RADIUS = 1.70;
const CIRCLE_BEZIER_K = (4 / 3) * Math.tan(Math.PI / 20);
const SEG_COUNT = 10;

// Each 10-segment closed cubic Bézier shape is stored as 60 floats: 10 * [x, y, c1x, c1y, c2x, c2y]
const DOT_SHAPE = new Float64Array(SEG_COUNT * 6);
const STAR_SHAPE = new Float64Array(SEG_COUNT * 6);
const CRESCENT_SHAPE = new Float64Array(SEG_COUNT * 6);
const CRESCENT_DOT_SHAPE = new Float64Array(SEG_COUNT * 6);

const writeArcSegments = (
    buf: Float64Array, startSeg: number, cx: number, cy: number, radius: number, startAngle: number, step: number, k: number
) => {
    const h = radius * k;
    for (let s = 0; s < 5; s++) {
        const a0 = startAngle + s * step, a1 = startAngle + (s + 1) * step;
        const x0 = cx + radius * Math.cos(a0), y0 = cy + radius * Math.sin(a0);
        const x1 = cx + radius * Math.cos(a1), y1 = cy + radius * Math.sin(a1);
        const base = (startSeg + s) * 6;
        buf[base] = x0; buf[base + 1] = y0;
        buf[base + 2] = x0 - h * Math.sin(a0); buf[base + 3] = y0 + h * Math.cos(a0);
        buf[base + 4] = x1 + h * Math.sin(a1); buf[base + 5] = y1 - h * Math.cos(a1);
    }
};

const initBaseShapes = () => {
    const angles = Array.from({ length: SEG_COUNT }, (_, k) => -Math.PI / 2 + (k * Math.PI) / 5);
    const dotH = DOT_RADIUS * CIRCLE_BEZIER_K;
    for (let k = 0; k < SEG_COUNT; k++) {
        const j = (k + 1) % SEG_COUNT;
        const cosK = Math.cos(angles[k]!), sinK = Math.sin(angles[k]!);
        const cosJ = Math.cos(angles[j]!), sinJ = Math.sin(angles[j]!);
        const base = k * 6;

        DOT_SHAPE[base] = DOT_RADIUS * cosK; DOT_SHAPE[base + 1] = DOT_RADIUS * sinK;
        DOT_SHAPE[base + 2] = DOT_RADIUS * cosK - dotH * sinK; DOT_SHAPE[base + 3] = DOT_RADIUS * sinK + dotH * cosK;
        DOT_SHAPE[base + 4] = DOT_RADIUS * cosJ + dotH * sinJ; DOT_SHAPE[base + 5] = DOT_RADIUS * sinJ - dotH * cosJ;

        const rk = (k & 1) === 0 ? STAR_OUTER_RADIUS : STAR_INNER_RADIUS;
        const rj = (j & 1) === 0 ? STAR_OUTER_RADIUS : STAR_INNER_RADIUS;
        STAR_SHAPE[base] = rk * cosK; STAR_SHAPE[base + 1] = rk * sinK;
        STAR_SHAPE[base + 2] = rk * cosK; STAR_SHAPE[base + 3] = rk * sinK;
        STAR_SHAPE[base + 4] = rj * cosJ; STAR_SHAPE[base + 5] = rj * sinJ;
    }

    const R = STAR_OUTER_RADIUS, r = R * 0.86, d = R * 0.30, openAngle = -Math.PI / 4;
    const cx = d * Math.cos(openAngle), cy = d * Math.sin(openAngle);
    const theta = Math.acos(clamp((R * R + d * d - r * r) / (2 * R * d), -1, 1));
    const outerA = openAngle + theta, outerB = openAngle - theta;

    const innerB = Math.atan2(R * Math.sin(outerB) - cy, R * Math.cos(outerB) - cx);
    let innerA = Math.atan2(R * Math.sin(outerA) - cy, R * Math.cos(outerA) - cx);
    while (innerA > innerB) innerA -= Math.PI * 2;
    const innerStep = (innerA - innerB) / 5;
    writeArcSegments(CRESCENT_SHAPE, 0, cx, cy, r, innerB, innerStep, (4 / 3) * Math.tan(innerStep / 4));

    const outerStep = (outerB + Math.PI * 2 - outerA) / 5;
    writeArcSegments(CRESCENT_SHAPE, 5, 0, 0, R, outerA, outerStep, (4 / 3) * Math.tan(outerStep / 4));

    // Angularly matched dot target keeps horn anchors fixed on the circle (radial waxing-moon close with zero twist)
    const dotInnerStep = (outerA - outerB) / 5;
    writeArcSegments(CRESCENT_DOT_SHAPE, 0, 0, 0, DOT_RADIUS, outerB, dotInnerStep, (4 / 3) * Math.tan(dotInnerStep / 4));
    writeArcSegments(CRESCENT_DOT_SHAPE, 5, 0, 0, DOT_RADIUS, outerA, outerStep, (4 / 3) * Math.tan(outerStep / 4));
};
initBaseShapes();

const getShapeBuffer = (shape: EmblemShape, peer: EmblemShape): Float64Array =>
    shape === "star" ? STAR_SHAPE : shape === "crescent" ? CRESCENT_SHAPE : peer === "crescent" ? CRESCENT_DOT_SHAPE : DOT_SHAPE;

/** Morphs seamlessly between any two 10-segment emblem shapes (`dot`, `star`, `crescent`) with zero array allocations. */
export const buildLogoEmblemPath = (shapeA: EmblemShape, shapeB: EmblemShape, mix: number, scalePct = 100): string => {
    if (!Number.isFinite(mix)) return CIRCLE_PATH_R3;
    const t = clamp01(mix);
    if ((shapeA === "dot" && t <= 0.001) || (shapeB === "dot" && t >= 0.999) || (shapeA === "dot" && shapeB === "dot")) return CIRCLE_PATH_R3;
    const scaleMul = clamp(finiteOr(scalePct, 100), 50, 200) / 100;
    const sA = shapeA === "dot" ? 1 : scaleMul;
    const sB = shapeB === "dot" ? 1 : scaleMul;
    const bufA = getShapeBuffer(shapeA, shapeB);
    const bufB = getShapeBuffer(shapeB, shapeA);

    const isCrescentClose = shapeA === "crescent" && shapeB === "dot";
    const morphT = isCrescentClose ? clamp01(t / 0.84) : t;
    const inv = 1 - morphT;
    // Convex surface-tension swell eliminates flat mid-morph D-pinch while locking horn tips (k=0,5) strictly radial
    const swellAmp = isCrescentClose
        ? Math.sin(Math.PI * morphT) * morphT * 0.6 * DOT_RADIUS * (sA * inv + sB * morphT)
        : 0;
    const settleP = isCrescentClose && t > 0.66 ? (t - 0.66) / 0.34 : 0;
    const settleSin = settleP > 0 ? Math.sin(settleP * Math.PI) : 0;
    const settleMul = 1 - 0.065 * settleSin * settleSin;
    const wA = sA * inv * settleMul;
    const wB = sB * morphT * settleMul;
    const swMul = swellAmp * settleMul;

    let d = `M ${(bufA[0]! * wA + bufB[0]! * wB).toFixed(3)} ${(bufA[1]! * wA + bufB[1]! * wB).toFixed(3)}`;
    for (let k = 0; k < SEG_COUNT; k++) {
        const b = k * 6, nb = ((k + 1) % SEG_COUNT) * 6;
        const isValley = swMul > 0 && k < 5;
        const sw1 = isValley ? swMul * Math.sin(((k + 1 / 3) / 5) * Math.PI) : 0;
        const sw2 = isValley ? swMul * Math.sin(((k + 2 / 3) / 5) * Math.PI) : 0;
        const swJ = isValley && k < 4 ? swMul * Math.sin(((k + 1) / 5) * Math.PI) : 0;
        const c1x = (bufA[b + 2]! * wA + bufB[b + 2]! * wB + sw1 * OPEN_COS).toFixed(3);
        const c1y = (bufA[b + 3]! * wA + bufB[b + 3]! * wB + sw1 * OPEN_SIN).toFixed(3);
        const c2x = (bufA[b + 4]! * wA + bufB[b + 4]! * wB + sw2 * OPEN_COS).toFixed(3);
        const c2y = (bufA[b + 5]! * wA + bufB[b + 5]! * wB + sw2 * OPEN_SIN).toFixed(3);
        const xj = (bufA[nb]! * wA + bufB[nb]! * wB + swJ * OPEN_COS).toFixed(3);
        const yj = (bufA[nb + 1]! * wA + bufB[nb + 1]! * wB + swJ * OPEN_SIN).toFixed(3);
        d += ` C ${c1x} ${c1y} ${c2x} ${c2y} ${xj} ${yj}`;
    }
    return `${d} Z`;
};

/** Computes the vertical lift (in SVG units) keeping the expanding emblem's bottom anchored on y=42. */
export const getStarDotLiftY = (expandFactor: number, scalePct = 100): number => {
    const m = clamp01(finiteOr(expandFactor, 0));
    const scaleMul = clamp(finiteOr(scalePct, 100), 50, 200) / 100;
    return Math.max(0, (STAR_OUTER_RADIUS * scaleMul - DOT_RADIUS) * m);
};

/** Returns SVG transform lifting the expanding emblem so its lowest point stays anchored on y=42. */
export const getStarDotTransform = (expandFactor: number, angleDeg: number, scalePct = 100): string => {
    const safeAngle = finiteOr(angleDeg, 0);
    const liftY = getStarDotLiftY(expandFactor, scalePct);
    const base = liftY > 0.001 ? `translate(${DOT_BASE_X} ${(DOT_BASE_Y - liftY).toFixed(3)})` : `translate(${DOT_BASE_X} ${DOT_BASE_Y})`;
    return Math.abs(safeAngle) > 0.01 ? `${base} rotate(${safeAngle.toFixed(2)})` : base;
};

/** Returns the total duration in seconds of a single emblem cue for the chosen sequence mode. */
export const getCueTotalDuration = (morphDur: number, holdDur: number, sequence: StarSequenceMode = "star-crescent"): number => {
    if (!Number.isFinite(morphDur) || !Number.isFinite(holdDur) || morphDur <= 0 || holdDur < 0) return 0;
    return sequence === "star-crescent" ? morphDur * 3 + holdDur * 2 : morphDur * 2 + holdDur;
};

export const REST_CUE_STATE: Readonly<EmblemCueState> = Object.freeze({
    shapeA: "dot", shapeB: "dot", mix: 0, expandFactor: 0, angleDeg: 0,
});

const evalThreeBeat = (
    localElapsed: number, morphDur: number, holdDur: number, shape: "star" | "crescent", a1: number, a2: number, a3: number
): EmblemCueState => {
    if (localElapsed < morphDur) {
        const e = easeInOutCubic(localElapsed / morphDur);
        return { shapeA: "dot", shapeB: shape, mix: e, expandFactor: e, angleDeg: a1 * e };
    }
    if (localElapsed < morphDur + holdDur) {
        const u = holdDur > 0 ? clamp01((localElapsed - morphDur) / holdDur) : 0;
        const angleMix = shape === "crescent" ? easeOutCubic(u) : u;
        return { shapeA: shape, shapeB: shape, mix: 1, expandFactor: 1, angleDeg: a1 + (a2 - a1) * angleMix };
    }
    const u = clamp01((localElapsed - morphDur - holdDur) / morphDur);
    const e = easeInOutCubic(u);
    const expandFactor = shape === "crescent" ? 1 - easeInOutCubic(clamp01(u / 0.82)) : 1 - e;
    return { shapeA: shape, shapeB: "dot", mix: e, expandFactor, angleDeg: a2 + (a3 - a2) * e };
};

/** Evaluates a single P. dot -> star (-> crescent) -> dot cue cycle. */
export const evaluateEmblemCue = (
    localElapsed: number, morphDur: number, holdDur: number,
    spinMode: StarSpinMode = "ccw", sequence: StarSequenceMode = "star-crescent", holdFeel: StarHoldFeel = "drift"
): EmblemCueState => {
    const total = getCueTotalDuration(morphDur, holdDur, sequence);
    if (!Number.isFinite(localElapsed) || total <= 0 || localElapsed <= 0 || localElapsed >= total) return REST_CUE_STATE;

    const dir = spinMode === "ccw" ? -1 : 1;
    const driftDeg = holdFeel === "still" ? 0 : (spinMode === "cw-2x" ? 24 : 18);
    const crescentEnd = dir * (spinMode === "cw-2x" ? 720 : 360);
    const isStill = holdFeel === "still";
    // Crescent arrives at Turkish flag orientation (3:00, +45°) and settles with easeOutCubic onto exact Pakistani flag (1:30, 0° mod 360°) BEFORE the liquid close starts
    const cStart = isStill ? crescentEnd : (dir < 0 ? crescentEnd + 45 : crescentEnd);
    const cHoldEnd = isStill ? crescentEnd : (dir < 0 ? crescentEnd : crescentEnd + driftDeg);

    if (sequence === "star-crescent") {
        const starTarget = spinMode === "cw-2x" ? 288 : (spinMode === "cw-1x" ? 144 : 126);
        const a1 = dir * starTarget, a2 = a1 + dir * driftDeg;
        const t1 = morphDur, t2 = t1 + holdDur, t3 = t2 + morphDur, t4 = t3 + holdDur;

        if (localElapsed < t1) { const e = easeInOutCubic(localElapsed / morphDur); return { shapeA: "dot", shapeB: "star", mix: e, expandFactor: e, angleDeg: a1 * e }; }
        if (localElapsed < t2) { const u = holdDur > 0 ? (localElapsed - t1) / holdDur : 0; return { shapeA: "star", shapeB: "star", mix: 1, expandFactor: 1, angleDeg: a1 + (a2 - a1) * u }; }
        if (localElapsed < t3) { const e = easeInOutCubic((localElapsed - t2) / morphDur); return { shapeA: "star", shapeB: "crescent", mix: e, expandFactor: 1, angleDeg: a2 + (cStart - a2) * e }; }
        if (localElapsed < t4) {
            const u = holdDur > 0 ? clamp01((localElapsed - t3) / holdDur) : 0;
            return { shapeA: "crescent", shapeB: "crescent", mix: 1, expandFactor: 1, angleDeg: cStart + (cHoldEnd - cStart) * easeOutCubic(u) };
        }
        const u = clamp01((localElapsed - t4) / morphDur);
        const e = easeInOutCubic(u);
        const expandFactor = 1 - easeInOutCubic(clamp01(u / 0.82));
        return { shapeA: "crescent", shapeB: "dot", mix: e, expandFactor, angleDeg: cHoldEnd };
    }

    if (sequence === "crescent-only") {
        return evalThreeBeat(localElapsed, morphDur, holdDur, "crescent", cStart, cHoldEnd, cHoldEnd);
    }

    const a1 = spinMode === "cw-1x" ? 144 : spinMode === "cw-2x" ? 288 : spinMode === "ccw" ? -126 : 126;
    const holdDelta = holdFeel === "still" ? 0 : (spinMode === "cw-2x" ? 72 : spinMode === "cw-1x" ? 0 : dir * 18);
    const a3 = spinMode === "cw-1x" ? 288 : spinMode === "cw-2x" ? 648 : spinMode === "ccw" ? -288 : 288;
    return evalThreeBeat(localElapsed, morphDur, holdDur, "star", a1, a1 + holdDelta, a3);
};

/** Resolves the active emblem cue state across all scheduled cues for the current playback time. */
export const getLogoEmblemState = (elapsed: number, cfg?: LogoMotionConfig): EmblemCueState => {
    if (!Number.isFinite(elapsed) || cfg?.enableLogo === false) return REST_CUE_STATE;
    const cues = cfg?.starCues ?? DEFAULT_STAR_CUES;
    if (!cues.length) return REST_CUE_STATE;
    const { morphDur, holdDur, spinMode, sequence, holdFeel } = resolveLogoMotionParams(cfg);
    const total = getCueTotalDuration(morphDur, holdDur, sequence);

    const ordered = getSortedCues(cues);
    for (let i = ordered.length - 1; i >= 0; i--) {
        const local = elapsed - ordered[i]!.time;
        if (local >= 0.005 && local < total) return evaluateEmblemCue(local, morphDur, holdDur, spinMode, sequence, holdFeel);
    }
    return REST_CUE_STATE;
};
