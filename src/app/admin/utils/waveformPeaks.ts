import {
    getActiveSceneAtTime,
    getSceneMediaSpans,
    getTotalVideoDuration,
    wrapMediaTime,
    type VideoDraft,
} from "@/types/news";

const samplePeakRangeMax = (
    peaks: readonly number[],
    clipDuration: number,
    mediaStart: number,
    mediaSpan: number
): number => {
    const len = peaks.length;
    if (!len || !Number.isFinite(clipDuration) || clipDuration <= 0 || mediaSpan <= 0) return 0;

    const wrappedStart = ((mediaStart % clipDuration) + clipDuration) % clipDuration;
    const span = Math.min(clipDuration, mediaSpan);
    const sampleWindow = (winStart: number, winEnd: number): number => {
        const i0 = Math.max(0, Math.min(len - 1, Math.floor((winStart / clipDuration) * len)));
        const i1 = Math.max(i0, Math.min(len - 1, Math.floor(((winEnd - 1e-6) / clipDuration) * len)));
        let maxVal = 0;
        for (let i = i0; i <= i1; i++) {
            const v = peaks[i] ?? 0;
            if (v > maxVal) maxVal = v;
        }
        return maxVal;
    };

    const end = wrappedStart + span;
    if (end <= clipDuration) return sampleWindow(wrappedStart, end);
    return Math.max(sampleWindow(wrappedStart, clipDuration), sampleWindow(0, end - clipDuration));
};

/** Maps raw clip waveform peaks (`0..1`) onto the assembled Master Timeline bars (Hook/Re-Hook/Story/Angles/Outro). */
export const sampleMasterTimelineWaveform = (
    draft: VideoDraft,
    peaks: readonly number[] | undefined,
    barCount: number
): Float32Array => {
    if (!peaks?.length || barCount <= 0) return new Float32Array(0);
    const totalDur = getTotalVideoDuration(draft);
    const clipDur = draft.sourceFrameIndex?.duration || draft.videoDuration || 0;
    const spans = getSceneMediaSpans(draft.scenes || []);
    if (totalDur <= 0 || clipDur <= 0 || !spans.length) return new Float32Array(0);

    const out = new Float32Array(barCount);
    const barDur = totalDur / barCount;
    for (let b = 0; b < barCount; b++) {
        const t0 = b * barDur;
        const t1 = (b + 1) * barDur;
        const tMid = (t0 + t1) * 0.5;
        const { scene, isOutro } = getActiveSceneAtTime(draft, tMid);
        if (isOutro || !scene || scene.mediaType === "image" || Boolean(scene.mediaUrl) || Boolean(scene.muteAudio)) {
            out[b] = 0;
            continue;
        }
        const m0 = wrapMediaTime(draft, t0, clipDur);
        out[b] = samplePeakRangeMax(peaks, clipDur, m0, Math.max(0.01, t1 - t0));
    }
    return out;
};

/** Maps raw clip waveform peaks (`0..1`) onto a single Scene Card scrubber slice `[mediaStart, mediaStart + sceneDuration]`. */
export const sampleSceneTimelineWaveform = (
    peaks: readonly number[] | undefined,
    clipDuration: number,
    mediaStart: number,
    sceneDuration: number,
    barCount: number,
    muted = false
): Float32Array => {
    if (muted || !peaks?.length || barCount <= 0 || clipDuration <= 0 || sceneDuration <= 0) {
        return new Float32Array(0);
    }
    const out = new Float32Array(barCount);
    const barDur = sceneDuration / barCount;
    for (let b = 0; b < barCount; b++) {
        out[b] = samplePeakRangeMax(peaks, clipDuration, mediaStart + b * barDur, Math.max(0.01, barDur));
    }
    return out;
};
