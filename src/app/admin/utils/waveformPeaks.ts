import {
    canCarryOutroAudio,
    evaluateOutroAudioGain,
    getMasterClipDuration,
    getSceneMediaSpans,
    getTotalVideoDuration,
    resolveOutroCarryPlayableDur,
    type VideoDraft,
} from "@/types/news";

const samplePeakRangeMax = (
    peaks: readonly number[],
    clipDuration: number,
    mediaStart: number,
    mediaSpan: number,
    loopAnchor = 0
): number => {
    const len = peaks.length;
    if (!len || !Number.isFinite(clipDuration) || clipDuration <= 0 || mediaSpan <= 0) return 0;

    const safeAnchor = Number.isFinite(loopAnchor) && loopAnchor > 0 && loopAnchor < clipDuration - 0.05 ? loopAnchor : 0;
    const loopLen = clipDuration - safeAnchor;
    const wrappedStart = safeAnchor > 0 && mediaStart >= safeAnchor
        ? safeAnchor + ((mediaStart - safeAnchor) % loopLen)
        : ((mediaStart % clipDuration) + clipDuration) % clipDuration;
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
    const tailLen = Math.min(loopLen, end - clipDuration);
    return Math.max(sampleWindow(wrappedStart, clipDuration), sampleWindow(safeAnchor, safeAnchor + tailLen));
};

/** Maps raw clip waveform peaks (`0..1`) onto the assembled Master Timeline bars (Hook/Re-Hook/Story/Angles/Outro). */
export const sampleMasterTimelineWaveform = (
    draft: VideoDraft,
    peaks: readonly number[] | undefined,
    barCount: number
): Float32Array => {
    if (!peaks?.length || barCount <= 0) return new Float32Array(0);
    const totalDur = getTotalVideoDuration(draft);
    const clipDur = getMasterClipDuration(draft);
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    if (totalDur <= 0 || clipDur <= 0 || !spans.length) return new Float32Array(0);

    const out = new Float32Array(barCount);
    const barDur = totalDur / barCount;
    const lastSpan = spans[spans.length - 1]!;
    const totalScenesEnd = lastSpan.end;
    const carryOutroMaster = canCarryOutroAudio(draft) && !scenes[lastSpan.idx]?.mediaUrl;
    const playableOutroDur = carryOutroMaster ? resolveOutroCarryPlayableDur(draft, undefined, clipDur) : 0;
    let spanIdx = 0;

    for (let b = 0; b < barCount; b++) {
        const t0 = b * barDur;
        const t1 = (b + 1) * barDur;
        const tMid = (t0 + t1) * 0.5;
        if (tMid >= totalScenesEnd) {
            if (!carryOutroMaster || (tMid - totalScenesEnd) >= playableOutroDur) {
                out[b] = 0;
                continue;
            }
            const segStart = Math.max(t0, totalScenesEnd);
            const segDur = Math.max(0.01, t1 - segStart);
            const rawMedia = lastSpan.mediaStart + (segStart - lastSpan.start);
            const anchor = lastSpan.loopAnchorStart > 0 && lastSpan.loopAnchorStart < clipDur - 0.05 ? lastSpan.loopAnchorStart : 0;
            const wrappedMedia = anchor > 0 && rawMedia >= anchor
                ? anchor + ((rawMedia - anchor) % (clipDur - anchor))
                : Math.max(0, rawMedia) % clipDur;
            out[b] = samplePeakRangeMax(peaks, clipDur, wrappedMedia, segDur, anchor) * evaluateOutroAudioGain(draft, tMid, clipDur);
            continue;
        }
        while (spanIdx < spans.length - 1 && tMid >= spans[spanIdx]!.end) spanIdx++;
        const sp = spans[spanIdx]!;
        const scene = scenes[sp.idx];
        if (!scene || scene.mediaType === "image" || Boolean(scene.mediaUrl) || Boolean(scene.muteAudio)) {
            out[b] = 0;
            continue;
        }
        const segStart = Math.max(t0, sp.start);
        const segDur = Math.max(0.01, Math.min(t1, sp.end) - segStart);
        const rawMedia = sp.mediaStart + (segStart - sp.start);
        const anchor = sp.loopAnchorStart > 0 && sp.loopAnchorStart < clipDur - 0.05 ? sp.loopAnchorStart : 0;
        const wrappedMedia = anchor > 0 && rawMedia >= anchor
            ? anchor + ((rawMedia - anchor) % (clipDur - anchor))
            : Math.max(0, rawMedia) % clipDur;
        out[b] = samplePeakRangeMax(peaks, clipDur, wrappedMedia, segDur, anchor);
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
    muted = false,
    loopAnchor = 0
): Float32Array => {
    if (muted || !peaks?.length || barCount <= 0 || clipDuration <= 0 || sceneDuration <= 0) {
        return new Float32Array(0);
    }
    const out = new Float32Array(barCount);
    const barDur = sceneDuration / barCount;
    for (let b = 0; b < barCount; b++) {
        out[b] = samplePeakRangeMax(peaks, clipDuration, mediaStart + b * barDur, Math.max(0.01, barDur), loopAnchor);
    }
    return out;
};
