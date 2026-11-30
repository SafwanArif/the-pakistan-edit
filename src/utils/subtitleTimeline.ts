import type { VideoAspectRatio, VideoDraft, SubtitleSegment, TimelineScene } from "../types/news";
import { finiteOr, getSceneBoundaries, getSceneMediaSpans, getTimelineStructure, getTotalVideoDuration } from "./sceneTimeline";
import { timelineTimeToMediaTime, wrapMediaTime } from "./videoTimeline";

export const MIN_PROJECTED_CUE_SEC = 0.05;

const SUBTITLE_MARGIN_V = {
    // 4:5 top-anchored (ASS \an8) in uniform 50px steps (330 / 280 / 230px from 1350px bottom):
    // high (1020px) -> under 0% zoom, middle (1070px) -> under 20–25% zoom, bottom (1120px) -> 30px under 30% zoom
    "4:5": { bottom: 1120, middle: 1070, high: 1020 },
    // 9:16 & 16:9 stay bottom-anchored (ASS \an2) to guard a hard floor above footer / TikTok bottom chrome
    "9:16": { bottom: 245, middle: 340, high: 435 },
    "16:9": { bottom: 150, middle: 215, high: 280 },
} as const;

export interface SubtitleVerticalLayout {
    anchor: "top" | "bottom";
    marginPx: number;
    assAlignment: 8 | 2;
}

/** Ratio-aware horizontal caption safe margins (px): centered on 4:5 (clears TikTok right rail) & 16:9; asymmetric on 9:16. */
export const getSubtitleHorizontalMargins = (aspectRatio?: VideoAspectRatio): { left: number; right: number } => {
    if (aspectRatio === "4:5") return { left: 110, right: 110 };
    if (aspectRatio === "16:9") return { left: 96, right: 96 };
    return { left: 60, right: 140 };
};

/** Single canonical vertical caption anchor & offset shared 1:1 between live preview and FFmpeg `libass`. */
export const getSubtitleVerticalLayout = (
    aspectRatio?: VideoAspectRatio,
    position?: "bottom" | "middle" | "high" | string
): SubtitleVerticalLayout => {
    const ratioKey: VideoAspectRatio = aspectRatio === "4:5" || aspectRatio === "16:9" ? aspectRatio : "9:16";
    const posKey = position === "high" || position === "middle" ? position : "bottom";
    const isTopAnchored = ratioKey === "4:5";
    return {
        anchor: isTopAnchored ? "top" : "bottom",
        marginPx: SUBTITLE_MARGIN_V[ratioKey][posKey],
        assAlignment: isTopAnchored ? 8 : 2,
    };
};

/** Single canonical vertical caption offset (px: from top on 4:5, from bottom on 9:16 & 16:9). */
export const getSubtitleVerticalMargin = (aspectRatio?: VideoAspectRatio, position?: "bottom" | "middle" | "high" | string): number =>
    getSubtitleVerticalLayout(aspectRatio, position).marginPx;

/** Resolves whether master subtitles should render on `scene` (defaults OFF on custom B-roll/photo scenes unless explicitly opted in). */
export const shouldShowSceneSubtitles = (
    scene: Pick<TimelineScene, "mediaUrl" | "mediaType" | "showSubtitles"> | null | undefined,
    globalCcOn: boolean
): boolean => {
    if (!scene) return globalCcOn;
    if (scene.showSubtitles !== undefined) return scene.showSubtitles;
    return Boolean(scene.mediaUrl) || scene.mediaType === "image" ? false : globalCcOn;
};

/** Triggers a browser file download for a Blob and revokes the temporary object URL after 10s. */
export const downloadBlob = (blob: Blob, filename: string): void => {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

const sortedSubtitleCache = new WeakMap<readonly SubtitleSegment[], { sorted: boolean; maxDur: number }>();

const getSubtitleArrayMeta = (subtitles: readonly SubtitleSegment[]): { sorted: boolean; maxDur: number } => {
    const cached = sortedSubtitleCache.get(subtitles);
    if (cached !== undefined) return cached;
    let sorted = true;
    let maxDur = 0;
    for (let i = 0; i < subtitles.length; i++) {
        const seg = subtitles[i]!;
        if (!Number.isFinite(seg.start) || (i > 0 && seg.start < subtitles[i - 1]!.start)) sorted = false;
        if (Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end > seg.start) {
            const d = seg.end - seg.start;
            if (d > maxDur) maxDur = d;
        }
    }
    const meta = { sorted, maxDur };
    sortedSubtitleCache.set(subtitles, meta);
    return meta;
};

const cleanCueText = (text: unknown): string => (typeof text === "string" ? text.trim() : "");

/** Finds the active non-empty subtitle cue at `mediaTime` using `[start, end)` with 2ms tolerance (O(log N) when sorted). */
export const findSubtitleAtMediaTime = (subtitles: readonly SubtitleSegment[] | undefined, mediaTime: number): SubtitleSegment | undefined => {
    if (!subtitles?.length || !Number.isFinite(mediaTime)) return undefined;
    const t = mediaTime + 0.002;
    const isMatch = (seg: SubtitleSegment): boolean =>
        Number.isFinite(seg.start) && Number.isFinite(seg.end) && t >= seg.start && t < seg.end && cleanCueText(seg.text).length > 0;
    if (subtitles.length > 8) {
        const meta = getSubtitleArrayMeta(subtitles);
        if (meta.sorted) {
            let lo = 0, hi = subtitles.length - 1;
            while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (subtitles[mid]!.start <= t) lo = mid; else hi = mid - 1; }
            for (let i = lo; i >= 0; i--) {
                const cand = subtitles[i]!;
                if (isMatch(cand)) return cand;
                if (t - cand.start > meta.maxDur) break;
            }
            return undefined;
        }
    }
    for (let i = 0; i < subtitles.length; i++) {
        const seg = subtitles[i]!;
        if (isMatch(seg)) return seg;
    }
    return undefined;
};

export interface SceneMediaSlice {
    timelineStart: number;
    mediaStart: number;
    mediaEnd: number;
}

const roundMs = (sec: number): number => Math.round(sec * 1000) / 1000;
const MAX_WRAP_SLICES = 256;

/** Single canonical wrapped media-slice generator shared by projection, card captions, and timeline jumps. */
export const resolveSceneMediaSlices = (
    draft: VideoDraft,
    timelineStart: number,
    duration: number,
    masterDuration: number,
    loopAnchorStart: number,
    preStoryDur: number
): SceneMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    if (!Number.isFinite(masterDuration) || masterDuration <= 0) {
        const mediaStart = timelineTimeToMediaTime(draft, timelineStart);
        return [{ timelineStart, mediaStart, mediaEnd: mediaStart + duration }];
    }
    const loopStart = timelineStart >= preStoryDur && loopAnchorStart > 0 && loopAnchorStart < masterDuration - 0.5 ? loopAnchorStart : 0;
    const slices: SceneMediaSlice[] = [];
    let cursorTimeline = timelineStart;
    let remaining = duration;
    let curMedia = wrapMediaTime(draft, timelineStart, masterDuration);
    let guard = 0;
    while (remaining > 0.0005 && ++guard <= MAX_WRAP_SLICES) {
        const take = Math.min(remaining, Math.max(0.001, masterDuration - curMedia));
        slices.push({ timelineStart: cursorTimeline, mediaStart: curMedia, mediaEnd: curMedia + take });
        cursorTimeline += take;
        remaining -= take;
        curMedia = loopStart;
    }
    return slices;
};

/** Maps a source-media subtitle start timestamp to its timeline seek position across visible (including wrapped/opted-in) scenes. */
export const getMediaSubtitleTimelineTime = (draft: VideoDraft, mediaStart: number): number => {
    const safeStart = Math.max(0, finiteOr(mediaStart, 0));
    const scenes = draft.scenes || [];
    const bounds = getSceneBoundaries(scenes);
    const spans = getSceneMediaSpans(scenes);
    const { preStoryDur, hasReHook, hookOffset, rehookOffset, storyOffset } = getTimelineStructure(scenes);
    const masterDuration = finiteOr(draft.videoDuration, 0);
    const globalCcOn = draft.showSubtitles !== false;
    const isCustom = (sc: TimelineScene | undefined) => Boolean(sc?.mediaUrl) || sc?.mediaType === "image";

    let fallbackMatch: number | null = null;
    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        const b = bounds[i];
        if (!b) continue;
        const visible = shouldShowSceneSubtitles(sc, globalCcOn);
        if (!visible && isCustom(sc)) continue;
        const slices = resolveSceneMediaSlices(draft, b.start, b.end - b.start, masterDuration, spans[i]?.loopAnchorStart ?? 0, preStoryDur);
        for (const sl of slices) {
            if (safeStart >= sl.mediaStart && safeStart < sl.mediaEnd) {
                const target = sl.timelineStart + (safeStart - sl.mediaStart);
                if (visible) return target;
                if (fallbackMatch === null) fallbackMatch = target;
            }
        }
    }
    if (fallbackMatch !== null) return fallbackMatch;

    const totalDur = getTotalVideoDuration(draft);
    const clampToTimeline = (t: number) => (totalDur > 0 ? Math.min(Math.max(0, t), Math.max(0, totalDur - 0.05)) : Math.max(0, t));
    if (!(hookOffset > 0 || rehookOffset > 0 || storyOffset > 0 || hasReHook)) return clampToTimeline(safeStart);
    return clampToTimeline(preStoryDur + Math.max(0, safeStart - storyOffset));
};

/** Single canonical timeline subtitle projector shared by FFmpeg `.ASS` burn-in, `.SRT` export, and studio jumps. */
export const projectSubtitlesToTimeline = (
    draft: VideoDraft,
    options?: { scenes?: TimelineScene[]; bounds?: { start: number; end: number }[]; masterDuration?: number; minCueDuration?: number }
): SubtitleSegment[] => {
    const rawSubs = draft.subtitles || [];
    if (!rawSubs.length) return [];
    const subs = getSubtitleArrayMeta(rawSubs).sorted
        ? rawSubs
        : [...rawSubs].filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end)).sort((a, b) => a.start - b.start);

    const scenes = options?.scenes ?? draft.scenes ?? [];
    const globalCcOn = draft.showSubtitles !== false;
    if (!scenes.length) {
        return globalCcOn
            ? subs
                .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && cleanCueText(s.text).length > 0)
                .map((s) => ({ ...s, text: cleanCueText(s.text) }))
            : [];
    }

    const effectiveDraft = options?.scenes ? { ...draft, scenes } : draft;
    const bounds = options?.bounds ?? getSceneBoundaries(scenes);
    const rawMaster = options?.masterDuration ?? (draft.videoDuration || 0);
    const masterDuration = Number.isFinite(rawMaster) && rawMaster > 0 ? rawMaster : 0;
    const minCueDuration = options?.minCueDuration ?? 0;
    const { preStoryDur } = getTimelineStructure(scenes);
    const spans = getSceneMediaSpans(scenes);
    const projected: SubtitleSegment[] = [];

    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i]!, b = bounds[i];
        if (!b || !Number.isFinite(b.start) || !Number.isFinite(b.end)) continue;
        const dur = b.end - b.start;
        if (!Number.isFinite(dur) || dur <= 0 || !shouldShowSceneSubtitles(sc, globalCcOn)) continue;

        const slices = resolveSceneMediaSlices(effectiveDraft, b.start, dur, masterDuration, spans[i]?.loopAnchorStart ?? 0, preStoryDur);
        for (const slice of slices) {
            for (let sIdx = 0; sIdx < subs.length; sIdx++) {
                const seg = subs[sIdx]!;
                if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end <= slice.mediaStart || seg.start >= slice.mediaEnd) continue;
                const cleanText = cleanCueText(seg.text);
                if (!cleanText) continue;
                const tStart = roundMs(slice.timelineStart + (Math.max(seg.start, slice.mediaStart) - slice.mediaStart));
                const tEnd = roundMs(slice.timelineStart + (Math.min(seg.end, slice.mediaEnd) - slice.mediaStart));
                if (tEnd - tStart < minCueDuration || tEnd <= tStart) continue;

                const prev = projected[projected.length - 1];
                if (prev && prev.text === cleanText && prev.speaker === seg.speaker && Math.abs(tStart - prev.end) <= 0.01) prev.end = tEnd;
                else projected.push({ id: seg.id, start: tStart, end: tEnd, text: cleanText, ...(seg.speaker ? { speaker: seg.speaker } : {}) });
            }
        }
    }
    return projected;
};

/** O(N) interval-overlap resolver returning master subtitles whose media window intersects `[startSec, endSec)`. */
export const getSceneSubtitles = (draft: VideoDraft, startSec: number, endSec: number): SubtitleSegment[] => {
    const subs = draft.subtitles || [];
    if (!subs.length || endSec <= startSec) return [];
    const scenes = draft.scenes || [];
    const { preStoryDur } = getTimelineStructure(scenes);
    const spans = getSceneMediaSpans(scenes);
    const activeSpan = spans.find((sp, idx) => startSec < sp.end || idx === spans.length - 1);
    const slices = resolveSceneMediaSlices(draft, startSec, endSec - startSec, finiteOr(draft.videoDuration, 0), activeSpan?.loopAnchorStart ?? 0, preStoryDur);
    return subs.filter((seg) => slices.some((sl) => seg.end > sl.mediaStart && seg.start < sl.mediaEnd));
};

/** Returns sorted timeline timestamps (in seconds) for all subtitle cues visible on-screen. */
export const getActiveSubtitleTimelineTimes = (draft: VideoDraft): number[] => {
    const projected = projectSubtitlesToTimeline(draft, { minCueDuration: MIN_PROJECTED_CUE_SEC });
    return projected.length ? Array.from(new Set(projected.map((c) => c.start))).sort((a, b) => a - b) : [];
};

const toSrtTime = (sec: number): string => {
    const msTotal = Math.max(0, Math.round(finiteOr(sec, 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(msTotal % 1000).padStart(3, "0")}`;
};

export const buildSrtContent = (segments: SubtitleSegment[]): string =>
    segments
        .filter((seg) => Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end > seg.start && cleanCueText(seg.text).length > 0)
        .map((seg, i) => `${i + 1}\n${toSrtTime(seg.start)} --> ${toSrtTime(seg.end)}\n${cleanCueText(seg.text)}\n`)
        .join("\n");

/** Builds timeline-aligned `.SRT` subtitles matching Hook/Re-Hook/Story cuts and per-scene CC toggles. */
export const buildTimelineSrtContent = (draft: VideoDraft): string => {
    if (!draft.scenes?.length) return buildSrtContent(draft.subtitles || []);
    const projected = projectSubtitlesToTimeline(
        draft.showSubtitles === false ? { ...draft, showSubtitles: true } : draft,
        { minCueDuration: MIN_PROJECTED_CUE_SEC }
    );
    return buildSrtContent(projected);
};

export const downloadSrtFile = (draft: VideoDraft): void => {
    if (!draft.subtitles?.length) return;
    const baseName = (draft.videoName || "the-pakistan-edit").replace(/\.[^.]+$/, "").trim() || "the-pakistan-edit";
    downloadBlob(new Blob([buildTimelineSrtContent(draft)], { type: "text/plain;charset=utf-8" }), `${baseName}.srt`);
};
