import {
    SUBTITLE_FONT_OPTIONS,
    URDU_SCRIPT_RE,
    type SubtitleFontId,
    type SubtitleSegment,
} from "@/types/news";
import type { FillerSuggestion } from "@/utils/subtitleEditorial";
import { isUrduFontId } from "@/utils/subtitleLayout";

export const NASTALIQ_TRIPLE_SPACE = "   ";
export const NO_INK_LEFT = 32767;
export const NO_INK_RIGHT = -32768;

const MAX_CACHE_ENTRIES = 512;
const INK_ALPHA_THRESHOLD = 24;
const CSS_VAR_RE = /var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g;
const SINGLE_SPACE_RE = /(?<=\S) (?=\S)/g;

interface WordContourProfile {
    height: number;
    leftProfile: Int16Array;
    rightProfile: Int16Array;
}

/**
 * Computes the exact minimum 2D Euclidean pixel distance between the rightmost ink of the
 * preceding RTL word (positioned at `spaceAdv` to the right of the following word's logical
 * origin) and the leftmost ink of the following RTL word across rows within `verticalRadius`.
 *
 * Returns a negative/zero value when ink touches or overlaps horizontally within `verticalRadius`,
 * or `Infinity` when either word contains no ink pixels.
 */
export const compute2dContourClearance = (
    leftWordRightProfile: Int16Array,
    rightWordLeftProfile: Int16Array,
    spaceAdv: number,
    verticalRadius: number
): number => {
    const h = Math.min(leftWordRightProfile.length, rightWordLeftProfile.length);
    let minDist = Number.POSITIVE_INFINITY;
    const maxDy = Math.max(0, Math.round(verticalRadius));

    for (let y1 = 0; y1 < h; y1++) {
        const lEdge = rightWordLeftProfile[y1]!;
        if (lEdge === NO_INK_LEFT) continue;
        const yStart = Math.max(0, y1 - maxDy);
        const yEnd = Math.min(h - 1, y1 + maxDy);
        for (let y2 = yStart; y2 <= yEnd; y2++) {
            const rEdge = leftWordRightProfile[y2]!;
            if (rEdge === NO_INK_RIGHT) continue;
            const dx = spaceAdv + lEdge - rEdge;
            const dist = dx <= 0 ? dx : Math.hypot(dx, Math.abs(y2 - y1));
            if (dist < minDist) minDist = dist;
        }
    }
    return minDist;
};

/** Builds a non-destructive `spacing` suggestion replacing only flagged single-space offsets with `replacement`. */
export const buildNastaliqSpacingSuggestion = (
    seg: SubtitleSegment,
    tightSpaceIndices: readonly number[],
    replacement: string = NASTALIQ_TRIPLE_SPACE
): FillerSuggestion | null => {
    const beforeText = typeof seg.text === "string" ? seg.text.replace(/\r\n?/g, "\n").trim() : "";
    if (!beforeText || tightSpaceIndices.length === 0) return null;

    const validIndices = [...new Set(tightSpaceIndices)]
        .filter((idx) => idx > 0 && idx < beforeText.length - 1 && beforeText[idx] === " ")
        .sort((a, b) => a - b);
    if (!validIndices.length) return null;

    let afterText = "";
    let cursor = 0;
    for (const idx of validIndices) {
        afterText += beforeText.slice(cursor, idx) + replacement;
        cursor = idx + 1;
    }
    afterText += beforeText.slice(cursor);
    if (afterText === beforeText) return null;

    return {
        segmentId: seg.id,
        start: seg.start,
        beforeText,
        afterText,
        ranges: validIndices.map((idx) => ({ start: idx, end: idx + 1 })),
        kind: "spacing",
    };
};

const resolveCssFontFamily = (cssFamily: string): string => {
    if (typeof document === "undefined" || typeof getComputedStyle !== "function") return cssFamily;
    const rootStyle = getComputedStyle(document.documentElement);
    return cssFamily.replace(CSS_VAR_RE, (_m, varName: string) => rootStyle.getPropertyValue(varName).trim() || "sans-serif");
};

const extractPrimaryFamily = (resolvedFamily: string): string =>
    resolvedFamily.split(",")[0]?.trim() || "sans-serif";

/** Returns true when the primary font family for `cssFamily` is loaded in `document.fonts`. */
export const isNastaliqFontLoaded = (cssFamily: string, weight: number, fontSizePx: number): boolean => {
    if (typeof document === "undefined" || !document.fonts?.check) return false;
    const primary = extractPrimaryFamily(resolveCssFontFamily(cssFamily));
    try {
        return document.fonts.check(`${weight} ${fontSizePx}px ${primary}`);
    } catch {
        return false;
    }
};

/** Loads the primary Nastaliq font family for `sampleText` before scanning word contours. */
export const ensureNastaliqFontLoaded = async (
    cssFamily: string,
    weight: number,
    fontSizePx: number,
    sampleText: string
): Promise<boolean> => {
    if (typeof document === "undefined" || !document.fonts?.load) return false;
    const primary = extractPrimaryFamily(resolveCssFontFamily(cssFamily));
    try {
        const loaded = await document.fonts.load(`${weight} ${fontSizePx}px ${primary}`, sampleText);
        return loaded.length > 0 || isNastaliqFontLoaded(cssFamily, weight, fontSizePx);
    } catch {
        return false;
    }
};

let scanCanvas: HTMLCanvasElement | null = null;
let scanCtx: CanvasRenderingContext2D | null = null;
const profileCache = new Map<string, WordContourProfile>();
const spaceAdvCache = new Map<string, number>();

const getScanContext = (): CanvasRenderingContext2D | null => {
    if (typeof document === "undefined") return null;
    if (!scanCanvas) {
        scanCanvas = document.createElement("canvas");
        scanCtx = scanCanvas.getContext("2d", { willReadFrequently: true });
    }
    return scanCtx;
};

const measureSpaceAdvance = (ctx: CanvasRenderingContext2D, fontSpec: string): number => {
    const cached = spaceAdvCache.get(fontSpec);
    if (cached !== undefined) return cached;
    ctx.font = fontSpec;
    ctx.direction = "rtl";
    const adv = Math.max(0, ctx.measureText("\u0627 \u0627").width - ctx.measureText("\u0627\u0627").width);
    const resolved = adv > 0 ? adv : ctx.measureText(" ").width;
    spaceAdvCache.set(fontSpec, resolved);
    return resolved;
};

const measureWordContour = (
    ctx: CanvasRenderingContext2D,
    canvas: HTMLCanvasElement,
    word: string,
    fontSpec: string,
    fontSizePx: number
): WordContourProfile | null => {
    const cacheKey = `${fontSpec}|${word}`;
    const cached = profileCache.get(cacheKey);
    if (cached) return cached;

    const padX = Math.ceil(fontSizePx * 1.5);
    const padTop = Math.ceil(fontSizePx * 2.2);
    const padBottom = Math.ceil(fontSizePx * 1.6);

    ctx.font = fontSpec;
    ctx.direction = "rtl";
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    const advance = Math.max(0, ctx.measureText(word).width);
    const width = Math.max(1, Math.ceil(advance + padX * 2));
    const height = Math.max(1, Math.ceil(padTop + padBottom));

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    // Resizing a canvas resets its 2D context state
    ctx.clearRect(0, 0, width, height);
    ctx.font = fontSpec;
    ctx.direction = "rtl";
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#ffffff";

    // Draw with logical right edge at `originX` (logical span: [originX - advance, originX])
    const originX = Math.round(padX + advance);
    ctx.fillText(word, originX, padTop);

    const { data } = ctx.getImageData(0, 0, width, height);
    const leftProfile = new Int16Array(height);
    const rightProfile = new Int16Array(height);
    leftProfile.fill(NO_INK_LEFT);
    rightProfile.fill(NO_INK_RIGHT);

    for (let y = 0; y < height; y++) {
        const rowOffset = y * width * 4;
        let minX = width;
        let maxX = -1;
        for (let x = 0; x < width; x++) {
            if ((data[rowOffset + x * 4 + 3] ?? 0) >= INK_ALPHA_THRESHOLD) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
            }
        }
        if (maxX >= minX) {
            leftProfile[y] = Math.round(minX - (originX - advance));
            rightProfile[y] = Math.round(maxX + 1 - originX);
        }
    }

    const profile: WordContourProfile = { height, leftProfile, rightProfile };
    if (profileCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = profileCache.keys().next().value;
        if (oldestKey !== undefined) profileCache.delete(oldestKey);
    }
    profileCache.set(cacheKey, profile);
    return profile;
};

/**
 * Non-destructively scans Urdu subtitle cues rendered in `Noto Nastaliq Urdu` using a 2D
 * row-by-row ink contour check to flag single-space boundaries where adjacent words pinch
 * visually at matching heights (e.g. `ں پ`), while ignoring airy diagonal overhangs (e.g. `ر ک`)
 * and already-spaced pairs (`"  "` / `"   "`).
 */
export const scanNastaliqTightSpacing = (
    segments: readonly SubtitleSegment[],
    opts: { fontId: SubtitleFontId; fontSizePx: number; bold: boolean }
): FillerSuggestion[] => {
    if (!segments.length || typeof document === "undefined") return [];
    if (isUrduFontId(opts.fontId) && opts.fontId !== "noto-nastaliq") return [];

    const cssFamily = SUBTITLE_FONT_OPTIONS["noto-nastaliq"].cssFamily;
    const weight = opts.bold ? 700 : 400;
    const fontSizePx = opts.fontSizePx;
    if (!Number.isFinite(fontSizePx) || fontSizePx <= 0) return [];
    if (!isNastaliqFontLoaded(cssFamily, weight, fontSizePx)) return [];

    const ctx = getScanContext();
    if (!ctx || !scanCanvas) return [];

    const resolvedFamily = resolveCssFontFamily(cssFamily);
    const fontSpec = `${weight} ${fontSizePx}px ${resolvedFamily}`;
    const spaceAdv = measureSpaceAdvance(ctx, fontSpec);
    const verticalRadius = Math.max(2, Math.round(fontSizePx * 0.08));
    const minClearancePx = fontSizePx * 0.095;

    const out: FillerSuggestion[] = [];
    for (const seg of segments) {
        const beforeText = typeof seg.text === "string" ? seg.text.replace(/\r\n?/g, "\n").trim() : "";
        if (!beforeText || !beforeText.includes(" ") || !URDU_SCRIPT_RE.test(beforeText)) continue;

        const tightIndices: number[] = [];
        let lineOffset = 0;
        for (const line of beforeText.split("\n")) {
            for (const m of line.matchAll(SINGLE_SPACE_RE)) {
                const spacePos = m.index ?? -1;
                if (spacePos <= 0 || spacePos >= line.length - 1) continue;

                // Extract the adjacent whitespace-delimited words before (RTL-right) & after (RTL-left) this single space
                const prevStart = line.lastIndexOf(" ", spacePos - 1) + 1;
                const nextSpace = line.indexOf(" ", spacePos + 1);
                const nextEnd = nextSpace === -1 ? line.length : nextSpace;
                const wordBefore = line.slice(prevStart, spacePos);
                const wordAfter = line.slice(spacePos + 1, nextEnd);
                if (!wordBefore || !wordAfter) continue;
                if (!URDU_SCRIPT_RE.test(wordBefore) || !URDU_SCRIPT_RE.test(wordAfter)) continue;

                const rightContour = measureWordContour(ctx, scanCanvas, wordBefore, fontSpec, fontSizePx);
                const leftContour = measureWordContour(ctx, scanCanvas, wordAfter, fontSpec, fontSizePx);
                if (!rightContour || !leftContour) continue;

                const clearance = compute2dContourClearance(
                    leftContour.rightProfile,
                    rightContour.leftProfile,
                    spaceAdv,
                    verticalRadius
                );
                if (clearance < minClearancePx) {
                    tightIndices.push(lineOffset + spacePos);
                }
            }
            lineOffset += line.length + 1;
        }

        const suggestion = buildNastaliqSpacingSuggestion(seg, tightIndices);
        if (suggestion) out.push(suggestion);
    }
    return out;
};
