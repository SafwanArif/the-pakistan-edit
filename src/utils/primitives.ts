/** Clamps a numeric value inclusively to `[min, max]` (returns `min` on `NaN`, preserves `±Infinity` clamping). */
export const clamp = (val: number, min: number, max: number): number =>
    Number.isNaN(val) ? min : Math.min(Math.max(val, min), max);

/** Returns `v` when finite, otherwise `fb`. */
export const finiteOr = (v: number | undefined, fb: number): number =>
    v !== undefined && Number.isFinite(v) ? v : fb;

/** Returns `v` when finite and positive, otherwise `0`. */
export const safeNonNeg = (v: number | undefined): number =>
    v !== undefined && Number.isFinite(v) && v > 0 ? v : 0;

/** Returns `v` when finite and positive, otherwise `fallback`. */
export const safePosDur = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback;

export const round1 = (n: number): number => Math.round(n * 10) / 10;
export const round2 = (n: number): number => Math.round(n * 100) / 100;
export const roundMs = (n: number): number => Math.round(n * 1000) / 1000;
export const roundUs = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;
export const floor1 = (v: number): number => Math.floor(v * 10 + 1e-6) / 10;

/** Shared matcher for Arabic/Urdu script codepoints (`U+0600..U+06FF`). */
export const URDU_SCRIPT_RE = /[\u0600-\u06FF]/;
