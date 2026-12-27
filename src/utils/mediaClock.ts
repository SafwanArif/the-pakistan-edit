import type { SourceFrameIndex, TimelineScene, VideoDraft } from "../types/news";
import { clamp as clampNum } from "./primitives";

export interface RationalFps {
    num: number;
    den: number;
}

export interface ParsedFrameRate {
    exactFps: number;
    nominalFps: number;
    fpsNum: number;
    fpsDen: number;
    fpsRatio: string;
}

export interface SceneFrameGridEntry {
    id: string;
    idx: number;
    startFrame: number;
    durationFrames: number;
    endFrame: number;
    start: number;
    duration: number;
    audioDuration: number;
    end: number;
    clipStartOffset: number;
    mediaType: "video" | "image";
    mediaUrl?: string;
}

const CANONICAL_RATES: readonly RationalFps[] = [
    { num: 24_000, den: 1001 },
    { num: 24, den: 1 },
    { num: 25, den: 1 },
    { num: 30_000, den: 1001 },
    { num: 30, den: 1 },
    { num: 50, den: 1 },
    { num: 60_000, den: 1001 },
    { num: 60, den: 1 },
    { num: 120_000, den: 1001 },
    { num: 120, den: 1 },
];

const DEFAULT_RATIONAL_FPS: RationalFps = { num: 30, den: 1 };
const FRAME_EPSILON = 1e-4;
const SUB_FRAME_EPSILON = 5e-4;

const gcd = (a: number, b: number): number => {
    let x = Math.abs(Math.round(a));
    let y = Math.abs(Math.round(b));
    while (y !== 0) {
        const t = x % y;
        x = y;
        y = t;
    }
    return x || 1;
};

const reduceRational = (num: number, den: number): RationalFps => {
    if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return DEFAULT_RATIONAL_FPS;
    const g = gcd(num, den);
    return { num: Math.round(num / g), den: Math.round(den / g) };
};

const matchCanonicalRate = (fpsVal: number, tolerance = 0.05): RationalFps | null => {
    let best: RationalFps | null = null;
    let bestDiff = tolerance;
    for (const rate of CANONICAL_RATES) {
        const diff = Math.abs(fpsVal - rate.num / rate.den);
        if (diff <= bestDiff) {
            bestDiff = diff;
            best = rate;
        }
    }
    return best;
};

const parseProbeFraction = (rate?: string): { num: number; den: number; value: number } | null => {
    if (!rate) return null;
    const parts = rate.split("/");
    if (parts.length > 2) return null;
    const num = Number(parts[0]);
    const den = parts[1] !== undefined ? Number(parts[1]) : 1;
    if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
    const value = num / den;
    return value <= 125 ? { num, den, value } : null;
};

/** Snaps a positive float FPS to its canonical broadcast rational (`24000/1001`, `30000/1001`, `60`, etc.) or reduced rational. */
export const rationalFromFloat = (rawFps?: number, fallbackFps = 30): RationalFps => {
    const fps = rawFps !== undefined && Number.isFinite(rawFps) && rawFps > 0 && rawFps <= 240 ? rawFps : fallbackFps;
    const canonical = matchCanonicalRate(fps, 0.05);
    if (canonical) return canonical;
    const nearInt = Math.round(fps);
    if (Math.abs(fps - nearInt) < 0.005 && nearInt >= 1) return { num: nearInt, den: 1 };
    const milli = Math.max(1, Math.round(fps * 1000));
    return reduceRational(milli, 1000);
};

/** Formats a rational frame rate into FFmpeg CLI / filter string form (e.g. `"24000/1001"` or `"30"`). */
export const rationalToFfmpegRate = (fps: RationalFps): string =>
    fps.den === 1 ? String(fps.num) : `${fps.num}/${fps.den}`;

/** Evaluates exact rational FPS as an IEEE-754 float. */
export const rationalToFloat = (fps: RationalFps): number => fps.num / fps.den;

/** Exact duration of a single native video frame in seconds (`den / num`). */
export const frameDurationSec = (fps: RationalFps): number => fps.den / fps.num;

/** Parses `ffprobe` `avg_frame_rate` & `r_frame_rate` into canonical broadcast rationals without dropping NTSC `1001` precision. */
export const parseRationalFps = (avgRate?: string, rRate?: string): ParsedFrameRate => {
    const avg = parseProbeFraction(avgRate);
    const r = parseProbeFraction(rRate);

    let chosen: RationalFps = DEFAULT_RATIONAL_FPS;
    const rCanonical = r ? matchCanonicalRate(r.value, 0.005) : null;
    const avgExactCanonical = avg ? matchCanonicalRate(avg.value, 0.0005) : null;

    if (avgExactCanonical) {
        // Explicit exact NTSC/PAL/film rational in avg_frame_rate (e.g. "30000/1001" vs r_frame_rate "30/1")
        chosen = avgExactCanonical;
    } else if (rCanonical && r && avg && Math.abs(r.value - avg.value) / r.value <= 0.02) {
        // Container-quantized avg_frame_rate (e.g. MKV 23.976338) paired with clean canonical r_frame_rate (24000/1001)
        chosen = rCanonical;
    } else if (avg) {
        chosen = rationalFromFloat(avg.value);
    } else if (r) {
        chosen = rationalFromFloat(r.value);
    }

    const rawVal = chosen.num / chosen.den;
    const exactFps = Math.round(rawVal * 1000) / 1000;
    const nominalFps = Math.abs(exactFps - 23.976) < 0.1 || Math.abs(exactFps - 24) < 0.1 ? 24
        : Math.abs(exactFps - 29.97) < 0.1 || Math.abs(exactFps - 30) < 0.1 ? 30
            : Math.abs(exactFps - 59.94) < 0.1 || Math.abs(exactFps - 60) < 0.1 ? 60
                : clampNum(Math.round(exactFps), 24, 120);

    return {
        exactFps,
        nominalFps,
        fpsNum: chosen.num,
        fpsDen: chosen.den,
        fpsRatio: rationalToFfmpegRate(chosen),
    };
};

/** Caps export FPS at 60fps (preserving `60000/1001` cleanly) to comply with H.264 Level 4.2 & social encoders. */
export const resolveExportRationalFps = (fps: RationalFps): RationalFps => {
    const val = rationalToFloat(fps);
    if (!Number.isFinite(val) || val <= 0) return DEFAULT_RATIONAL_FPS;
    if (val <= 60.05) return fps;
    return fps.den === 1001 ? { num: 60_000, den: 1001 } : { num: 60, den: 1 };
};

/** Resolves the ingested master clip's exact rational native FPS from `fpsNum`/`fpsDen` or fallback floats. */
export const resolveRationalFps = (
    draft?: Pick<VideoDraft, "sourceFrameIndex" | "sourceMediaInfo" | "sourceFps"> | null
): RationalFps => {
    const info = draft?.sourceMediaInfo;
    if (info?.fpsNum && info?.fpsDen && info.fpsNum > 0 && info.fpsDen > 0) {
        return { num: info.fpsNum, den: info.fpsDen };
    }
    const fi = draft?.sourceFrameIndex;
    if (fi?.fpsNum && fi?.fpsDen && fi.fpsNum > 0 && fi.fpsDen > 0) {
        return { num: fi.fpsNum, den: fi.fpsDen };
    }
    const rawFloat = fi?.fps || info?.exactFps || draft?.sourceFps;
    return rationalFromFloat(rawFloat, 30);
};

/** MP4 `mdhd` track timescale (`24000`/`30000`/`60000` for `1001` NTSC rates so every frame is exact `1001` ticks). */
export const fpsToTrackTimescale = (fps: RationalFps): number => (fps.den === 1001 ? fps.num : 90_000);

/** Integer closed-GOP frame count for `gopSeconds` (default 2s, e.g., `48` for `23.976`, `60` for `29.97`). */
export const fpsToGopFrames = (fps: RationalFps, gopSeconds = 2): number =>
    Math.max(1, Math.round(rationalToFloat(fps) * gopSeconds));

/** Converts `sec` to a rational frame index under the given rounding mode with sub-microsecond epsilon protection. */
export const timeToFrame = (
    sec: number,
    fps: RationalFps,
    mode: "nearest" | "floor" | "ceil" = "nearest"
): number => {
    const safeSec = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const scaled = (safeSec * fps.num) / fps.den;
    if (mode === "floor") return Math.max(0, Math.floor(scaled + FRAME_EPSILON));
    if (mode === "ceil") return Math.max(0, Math.ceil(scaled - FRAME_EPSILON));
    return Math.max(0, Math.round(scaled));
};

/** Converts an integer frame index to exact IEEE-754 seconds (`frame * den / num`). */
export const frameToTime = (frame: number, fps: RationalFps): number => {
    const safeFrame = Math.max(0, Number.isFinite(frame) ? frame : 0);
    return (safeFrame * fps.den) / fps.num;
};

/** Snaps `sec` to the nearest native source PTS (for VFR) or exact rational frame grid (for CFR). */
export const quantizeToFrame = (sec: number, fps: RationalFps, sourceFrameIndex?: SourceFrameIndex): number => {
    const safeTime = Math.max(0, Number.isFinite(sec) ? sec : 0);
    if (sourceFrameIndex && !sourceFrameIndex.cfr && sourceFrameIndex.pts.length > 0) {
        const pts = sourceFrameIndex.pts;
        let lo = 0;
        let hi = pts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (pts[mid]! < safeTime) lo = mid + 1;
            else hi = mid;
        }
        const curr = pts[lo]!;
        const prev = lo > 0 ? pts[lo - 1]! : curr;
        return Math.max(0, Math.abs(prev - safeTime) <= Math.abs(curr - safeTime) ? prev : curr);
    }
    return frameToTime(timeToFrame(safeTime, fps, "nearest"), fps);
};

/** Steps `sec` by `deltaFrames` on the true VFR PTS index or exact rational CFR frame grid, returning both frame index and time. */
export const stepFrameWithIndex = (
    sec: number,
    deltaFrames: number,
    fps: RationalFps,
    sourceFrameIndex?: SourceFrameIndex
): { index: number; time: number } => {
    const safeTime = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const safeDelta = Number.isFinite(deltaFrames) ? Math.trunc(deltaFrames) : 0;

    if (sourceFrameIndex && !sourceFrameIndex.cfr && sourceFrameIndex.pts.length > 0) {
        const pts = sourceFrameIndex.pts;
        if (safeDelta === 0) {
            let lo = 0;
            let hi = pts.length - 1;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (pts[mid]! < safeTime) lo = mid + 1;
                else hi = mid;
            }
            const prevIdx = lo > 0 ? lo - 1 : lo;
            const index = Math.abs(pts[prevIdx]! - safeTime) <= Math.abs(pts[lo]! - safeTime) ? prevIdx : lo;
            return { index, time: Math.max(0, pts[index]!) };
        }
        let lo = 0;
        let hi = pts.length - 1;
        let anchor = safeDelta > 0 ? -1 : pts.length;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (safeDelta > 0) {
                if (pts[mid]! <= safeTime + 1e-6) { anchor = mid; lo = mid + 1; }
                else hi = mid - 1;
            } else {
                if (pts[mid]! >= safeTime - 1e-6) { anchor = mid; hi = mid - 1; }
                else lo = mid + 1;
            }
        }
        const index = clampNum(anchor + safeDelta, 0, pts.length - 1);
        return { index, time: Math.max(0, pts[index]!) };
    }

    const index = safeDelta === 0
        ? timeToFrame(safeTime, fps, "nearest")
        : Math.max(0, (safeDelta > 0 ? timeToFrame(safeTime, fps, "floor") : timeToFrame(safeTime, fps, "ceil")) + safeDelta);
    return { index, time: frameToTime(index, fps) };
};

/** Steps `sec` by `deltaFrames` on the true VFR PTS index or exact rational CFR frame grid. */
export const stepFrame = (
    sec: number,
    deltaFrames: number,
    fps: RationalFps,
    sourceFrameIndex?: SourceFrameIndex
): number => stepFrameWithIndex(sec, deltaFrames, fps, sourceFrameIndex).time;

/** Steps `sec` by `deltaUnits` of `1 / divisor` native video frames (default `¼` frame) on an exact rational grid. */
export const stepSubFrame = (
    sec: number,
    deltaUnits: number,
    fps: RationalFps,
    divisor = 4
): number => {
    const safeTime = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const safeDelta = Number.isFinite(deltaUnits) ? Math.trunc(deltaUnits) : 0;
    const safeDiv = Number.isFinite(divisor) && divisor >= 1 ? Math.round(divisor) : 4;
    const subFps: RationalFps = { num: fps.num * safeDiv, den: fps.den };
    const scaled = (safeTime * subFps.num) / subFps.den;
    if (safeDelta === 0) return frameToTime(Math.max(0, Math.round(scaled)), subFps);
    const baseSub = safeDelta > 0
        ? Math.max(0, Math.floor(scaled + SUB_FRAME_EPSILON))
        : Math.max(0, Math.ceil(scaled - SUB_FRAME_EPSILON));
    return frameToTime(Math.max(0, baseSub + safeDelta), subFps);
};

/** Exact audio sample count matching `frameCount` video frames at `sampleRate` Hz (prevents `concat` A/V drift). */
export const getAudioSampleCount = (frameCount: number, fps: RationalFps, sampleRate = 48_000): number =>
    Math.max(1, Math.round((Math.max(1, frameCount) * sampleRate * fps.den) / fps.num));

/** Quantizes a scene list onto an integer frame grid so UI boundaries and FFmpeg `concat` segments never diverge. */
export const getSceneFrameGrid = (
    scenes: readonly TimelineScene[] = [],
    fps: RationalFps,
    maxSceneDuration = 300
): {
    entries: SceneFrameGridEntry[];
    quantizedScenes: TimelineScene[];
    bounds: { id: string; idx: number; start: number; end: number; mediaType: "video" | "image"; mediaUrl?: string }[];
    totalFrames: number;
    totalDuration: number;
} => {
    const entries: SceneFrameGridEntry[] = [];
    const quantizedScenes: TimelineScene[] = [];
    const bounds: { id: string; idx: number; start: number; end: number; mediaType: "video" | "image"; mediaUrl?: string }[] = [];
    const frameDur = frameDurationSec(fps);
    let frameCursor = 0;

    for (let idx = 0; idx < scenes.length; idx++) {
        const s = scenes[idx]!;
        const rawDur = clampNum(s.duration !== undefined && Number.isFinite(s.duration) && s.duration > 0 ? s.duration : 5, 0.5, maxSceneDuration);
        const durationFrames = Math.max(1, timeToFrame(rawDur, fps, "ceil"));
        const startFrame = frameCursor;
        const endFrame = startFrame + durationFrames;
        const start = frameToTime(startFrame, fps);
        const duration = frameToTime(durationFrames, fps);
        const audioDuration = duration - rawDur >= frameDur * 0.12 ? Math.max(0.05, rawDur) : duration;
        const end = frameToTime(endFrame, fps);
        const mediaType = s.mediaType || "video";
        const clipStartOffset = s.clipStartOffset !== undefined && Number.isFinite(s.clipStartOffset) && s.clipStartOffset > 0
            ? Math.round(s.clipStartOffset * 1_000_000) / 1_000_000
            : 0;

        entries.push({
            id: s.id,
            idx,
            startFrame,
            durationFrames,
            endFrame,
            start,
            duration,
            audioDuration,
            end,
            clipStartOffset,
            mediaType,
            mediaUrl: s.mediaUrl,
        });
        quantizedScenes.push({
            ...s,
            duration,
            ...(s.clipStartOffset !== undefined ? { clipStartOffset } : {}),
        });
        bounds.push({ id: s.id, idx, start, end, mediaType, mediaUrl: s.mediaUrl });
        frameCursor = endFrame;
    }

    return {
        entries,
        quantizedScenes,
        bounds,
        totalFrames: frameCursor,
        totalDuration: frameToTime(frameCursor, fps),
    };
};

// Frame-derived tolerances (always strictly sub-frame so ±1 frame stepping stays crisp across 23.976..60+ fps)
export const getKeyframeParkTolerance = (fps: RationalFps): number => 0.45 * frameDurationSec(fps);
export const getSplitPrePostThreshold = (fps: RationalFps): number => 0.5 * frameDurationSec(fps);
export const getBoundaryCutLookahead = (fps: RationalFps): number => 0.5 * frameDurationSec(fps);
export const getStandbyReadyTolerance = (fps: RationalFps): number => 0.45 * frameDurationSec(fps);
export const getPausedFrameBias = (fps: RationalFps): number => clampNum(0.35 * frameDurationSec(fps), 0.002, 0.016);
