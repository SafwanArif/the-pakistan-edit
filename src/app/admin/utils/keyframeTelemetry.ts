import {
    clamp,
    ensureSortedKeyframes,
    getKeyframeParkTolerance,
    getSplitPrePostThreshold,
    type RationalFps,
    type VideoKeyframe,
} from "@/types/news";

const PRE_COLOR = "var(--ui-pre)";
const ACCENT_COLOR = "var(--ui-accent)";
const NEUTRAL_COLOR = "var(--ui-text-dim)";

const BLEND_COLORS: readonly string[] = Array.from({ length: 11 }, (_, step) =>
    `color-mix(in oklch, ${ACCENT_COLOR} ${step * 10}%, ${PRE_COLOR})`
);

/** Returns continuous camera-state CSS color for the live framing telemetry readout. */
export function getKeyframeTelemetryTint(
    keyframes: readonly VideoKeyframe[] | undefined,
    time: number,
    editSide: "pre" | "post",
    parkedIndexOrSnap: number | boolean,
    preSorted = false
): string {
    if (!keyframes?.length || !Number.isFinite(time)) return NEUTRAL_COLOR;
    const sorted = preSorted ? keyframes : ensureSortedKeyframes(keyframes);
    if (!sorted.length) return NEUTRAL_COLOR;

    const isParkedSnap = typeof parkedIndexOrSnap === "boolean"
        ? parkedIndexOrSnap
        : parkedIndexOrSnap >= 0 && keyframes[parkedIndexOrSnap]?.easing === "snap";
    if (isParkedSnap) return editSide === "pre" ? PRE_COLOR : ACCENT_COLOR;

    const first = sorted[0]!;
    if (time < first.time) {
        return first.easing === "snap" && first.pre?.time !== undefined && time >= first.pre.time ? PRE_COLOR : NEUTRAL_COLOR;
    }

    for (let i = 0; i < sorted.length - 1; i++) {
        const prev = sorted[i]!;
        const next = sorted[i + 1]!;
        if (time >= prev.time && time < next.time) {
            if (next.easing === "snap") {
                if (next.pre?.time !== undefined && time >= next.pre.time) return PRE_COLOR;
                return prev.easing === "snap" ? PRE_COLOR : ACCENT_COLOR;
            }
            if (prev.easing === "snap") {
                const span = Math.max(0.001, next.time - prev.time);
                const step = Math.round(clamp((time - prev.time) / span, 0, 1) * 10);
                return BLEND_COLORS[step] ?? ACCENT_COLOR;
            }
            return ACCENT_COLOR;
        }
    }

    return ACCENT_COLOR;
}

interface KeyframeJumpStop {
    time: number;
    side: "pre" | "post";
}

/** Resolves ordered prev/next keyframe jump targets (including split PRE/POST stops and wrap-around). */
export function resolveKeyframeJumpStop(
    keyframes: readonly VideoKeyframe[] | undefined,
    activeTime: number,
    direction: "prev" | "next",
    tolerance?: number,
    preSorted = false,
    fps?: RationalFps
): KeyframeJumpStop | null {
    if (!keyframes?.length) return null;
    const resolvedTol = tolerance ?? (fps ? getKeyframeParkTolerance(fps) : 0.06);
    const splitGap = fps ? getSplitPrePostThreshold(fps) : 0.01;
    const safeTime = Number.isFinite(activeTime) ? activeTime : 0;
    const sorted = preSorted ? keyframes : ensureSortedKeyframes(keyframes);
    const stops: KeyframeJumpStop[] = [];
    for (const k of sorted) {
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time) && k.pre.time >= 0 && k.pre.time < k.time - splitGap) {
            stops.push({ time: k.pre.time, side: "pre" }, { time: k.time, side: "post" });
        } else {
            stops.push({ time: k.time, side: "post" });
        }
    }
    stops.sort((a, b) => a.time - b.time);
    if (!stops.length) return null;
    if (direction === "prev") {
        for (let i = stops.length - 1; i >= 0; i--) {
            const s = stops[i]!;
            const nextStop = stops[i + 1];
            const effTol = nextStop ? Math.min(resolvedTol, Math.max(0.001, (nextStop.time - s.time) * 0.45)) : resolvedTol;
            if (s.time < safeTime - effTol) return s;
        }
        return stops[stops.length - 1] ?? null;
    }
    for (let i = 0; i < stops.length; i++) {
        const s = stops[i]!;
        const prevStop = stops[i - 1];
        const effTol = prevStop ? Math.min(resolvedTol, Math.max(0.001, (s.time - prevStop.time) * 0.45)) : resolvedTol;
        if (s.time > safeTime + effTol) return s;
    }
    return stops[0] ?? null;
}
