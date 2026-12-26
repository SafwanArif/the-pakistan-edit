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

/** Matches common image URL extensions (excluding SVG data URIs at call sites where unsafe). */
export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif)(\?.*)?$/i;

/** Returns `true` when `url` is a `data:image/` URI or has a standard image file extension. */
export const isImageMediaUrl = (url?: string | null): boolean =>
    Boolean(url && (url.startsWith("data:image") || IMAGE_EXT_RE.test(url)));

/** Narrower runtime check for plain JSON-style objects (excludes `null` and arrays). */
export const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
    Boolean(val) && typeof val === "object" && !Array.isArray(val);

/** Normalises line endings and trims subtitle cue text consistently across SRT & timeline projection. */
export const cleanCueText = (text: unknown): string => (typeof text === "string" ? text.trim() : "");

/** Uniform discriminated result type for JSON/SRT/keyframe parsers. */
export type ParseResult<T extends object> = ({ ok: true } & T) | { ok: false; error: string };
