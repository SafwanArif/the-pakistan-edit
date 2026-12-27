import type { PlaybackSyncProfile, SourceFrameIndex, SourceMediaInfo } from "@/types/news";

/** Binary-searches the nearest IDR keyframe timestamp in `keyframeTimes` (returns `null` when unavailable). */
export const findNearestKeyframe = (keyframeTimes: readonly number[] | undefined, targetSec: number): number | null => {
    if (!keyframeTimes || keyframeTimes.length === 0) return null;
    const safeTarget = Math.max(0, Number.isFinite(targetSec) ? targetSec : 0);
    let lo = 0;
    let hi = keyframeTimes.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (keyframeTimes[mid]! < safeTarget) lo = mid + 1;
        else hi = mid;
    }
    const curr = keyframeTimes[lo]!;
    const prev = lo > 0 ? keyframeTimes[lo - 1]! : curr;
    return Math.abs(prev - safeTarget) <= Math.abs(curr - safeTarget) ? prev : curr;
};

/** Converts server-indexed `SourceFrameIndex` (0-based frame indices) into sorted keyframe timestamps in seconds. */
export const extractKeyframeTimesFromFrameIndex = (frameIndex: SourceFrameIndex | undefined): number[] | undefined => {
    if (!frameIndex?.keyframes?.length) return undefined;
    const rawFps = frameIndex.fps > 0 ? frameIndex.fps : frameIndex.nominalFps;
    const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 0;
    const times: number[] = [];
    for (const rawIdx of frameIndex.keyframes) {
        if (!Number.isFinite(rawIdx) || rawIdx < 0) continue;
        const frameIdx = Math.trunc(rawIdx);
        let t: number | undefined;
        if (!frameIndex.cfr && frameIndex.pts && frameIdx < frameIndex.pts.length) {
            const ptsVal = frameIndex.pts[frameIdx];
            if (ptsVal !== undefined && Number.isFinite(ptsVal)) t = ptsVal;
        }
        if (t === undefined && fps > 0) t = frameIdx / fps;
        if (t !== undefined && Number.isFinite(t)) {
            const rounded = Math.max(0, Math.round(t * 1000) / 1000);
            if (times.length === 0 || rounded > times[times.length - 1]!) times.push(rounded);
        }
    }
    return times.length > 0 ? times : undefined;
};

/** Classifies a clip + runtime environment into a deterministic playback sync strategy (`decoupled-audio-lock`, `keyframe-scrub`, or `standard`). */
export const classifyPlaybackProfile = (
    mediaInfo: SourceMediaInfo | undefined,
    isCompactOrTouch: boolean,
    isBlobUrl: boolean
): PlaybackSyncProfile => {
    const hasAudio = mediaInfo?.hasAudio !== false;
    const codec = (mediaInfo?.videoCodec || "").toLowerCase();
    const isAv1 = codec === "av1" || codec.startsWith("av01");
    const isHevc = codec === "hevc" || codec === "h265" || codec.startsWith("hvc1") || codec.startsWith("hev1");
    const isHighRes = (mediaInfo?.width ?? 0) >= 2560 || (mediaInfo?.height ?? 0) >= 2160;
    const maxGop = mediaInfo?.maxGopSec ?? 0;
    const isTailMoovLarge = mediaInfo?.moovBeforeMdat === false && (mediaInfo?.fileSize ?? 0) >= 20 * 1024 * 1024;
    const hasAvDelta = Math.abs(mediaInfo?.avDurationDeltaSec ?? 0) > 0.5;
    const isFragmented = mediaInfo?.isFragmented === true;

    if (mediaInfo?.hasPreviewProxy && !isBlobUrl) return "standard";

    if ((isCompactOrTouch || isBlobUrl) && hasAudio) {
        if (isAv1 || isHevc || isHighRes || maxGop >= 3.5 || isTailMoovLarge || hasAvDelta || isFragmented) return "decoupled-audio-lock";
        if (isCompactOrTouch && isBlobUrl && !mediaInfo) return "decoupled-audio-lock";
    }
    if (maxGop > 2.5 || isAv1 || isHighRes) return "keyframe-scrub";
    return "standard";
};
