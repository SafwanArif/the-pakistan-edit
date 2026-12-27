import type { SubtitleSegment, TimelineScene, VideoDraft } from "../types/news";
import { cleanCueText, finiteOr, roundMs } from "./primitives";
import { buildWrappedMediaSlices } from "./sceneHeadingAndHook";
import { findSceneSpanAtTime, getMasterClipDuration, getSceneMediaSpans, getTimelineStructure, getTotalVideoDuration, resolveHookLinkedScene, wrapMediaToLoopAnchor } from "./sceneTimeline";
import { isCustomVideoScene, MIN_PROJECTED_CUE_SEC, shouldShowSceneSubtitles } from "./subtitleLayout";
import { timelineTimeToMediaTime, wrapMediaTime } from "./videoTimeline";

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

const hasCueContent = (seg: Pick<SubtitleSegment, "text" | "translation">): boolean =>
    cleanCueText(seg.text).length > 0 || cleanCueText(seg.translation ?? "").length > 0;

/** Finds the active non-empty subtitle cue (or TR-only cue) at `mediaTime` using `[start, end)` with 2ms tolerance (O(log N) when sorted). */
export const findSubtitleAtMediaTime = (subtitles: readonly SubtitleSegment[] | undefined, mediaTime: number): SubtitleSegment | undefined => {
    if (!subtitles?.length || !Number.isFinite(mediaTime)) return undefined;
    const t = mediaTime + 0.002;
    const isMatch = (seg: SubtitleSegment): boolean =>
        Number.isFinite(seg.start) && Number.isFinite(seg.end) && t >= seg.start && t < seg.end && hasCueContent(seg);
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
    return subtitles.findLast(isMatch);
};

export interface SceneMediaSlice {
    timelineStart: number;
    mediaStart: number;
    mediaEnd: number;
}

/** Single canonical wrapped media-slice generator shared by projection, card captions, and timeline jumps. */
export const resolveSceneMediaSlices = (
    draft: VideoDraft,
    timelineStart: number,
    duration: number,
    masterDuration: number,
    loopAnchorStart: number
): SceneMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    if (!Number.isFinite(masterDuration) || masterDuration <= 0) {
        const mediaStart = timelineTimeToMediaTime(draft, timelineStart);
        return [{ timelineStart, mediaStart, mediaEnd: mediaStart + duration }];
    }
    const loopStart = loopAnchorStart > 0 && loopAnchorStart < masterDuration - 0.05 ? loopAnchorStart : 0;
    return buildWrappedMediaSlices(timelineStart, duration, wrapMediaTime(draft, timelineStart, masterDuration), masterDuration, loopStart);
};

const safeNonNeg = (v: number | undefined): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;

/** Builds local source-media slices for a custom uploaded video card (wrapped against `mediaDuration` if known). */
export const resolveCustomSceneMediaSlices = (
    timelineStart: number,
    duration: number,
    clipStartOffset?: number,
    mediaDuration?: number
): SceneMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0) return [];
    const safeOffset = safeNonNeg(clipStartOffset);
    if (!mediaDuration || !Number.isFinite(mediaDuration) || mediaDuration <= 0) {
        return [{ timelineStart, mediaStart: safeOffset, mediaEnd: safeOffset + duration }];
    }
    const loopAnchor = safeOffset > 0 && safeOffset < mediaDuration - 0.05 ? safeOffset : 0;
    const wrappedStart = wrapMediaToLoopAnchor(safeOffset, mediaDuration, 0);
    return buildWrappedMediaSlices(timelineStart, duration, wrappedStart, mediaDuration, loopAnchor);
};

/** Resolves the active subtitle cue and its mapped media clock at `timelineTime` for both preview and playback clock. */
export const resolveActiveSubtitleAtTime = (
    draft: VideoDraft,
    timelineTime: number,
    activeScene: TimelineScene | null | undefined,
    sceneIndex: number,
    isOutro: boolean,
    bounds?: readonly { start: number; end: number }[]
): { subtitles: readonly SubtitleSegment[]; mediaTime: number; cue: SubtitleSegment | undefined } | null => {
    if (isOutro || !activeScene) return null;
    const customSubSource = isCustomVideoScene(activeScene)
        ? activeScene
        : resolveHookLinkedScene(draft.scenes, activeScene);
    const subtitles = customSubSource ? (customSubSource.subtitles || []) : (draft.subtitles || []);
    if (!subtitles.length || !shouldShowSceneSubtitles(activeScene, draft.showSubtitles !== false, draft.scenes)) return null;
    const mediaTime = customSubSource
        ? getSceneLocalMediaTime({ ...activeScene, mediaDuration: customSubSource.mediaDuration }, timelineTime, bounds?.[sceneIndex]?.start ?? 0)
        : wrapMediaTime(draft, timelineTime, getMasterClipDuration(draft));
    return { subtitles, mediaTime, cue: findSubtitleAtMediaTime(subtitles, mediaTime) };
};

/** Maps timeline seconds to a custom uploaded video card's own local media clock (`00:00 -> clip end`). */
export const getSceneLocalMediaTime = (
    scene: Pick<TimelineScene, "clipStartOffset" | "mediaDuration">,
    timelineTime: number,
    sceneStart: number
): number => {
    const elapsed = Math.max(0, finiteOr(timelineTime, 0) - finiteOr(sceneStart, 0));
    const startOff = safeNonNeg(scene.clipStartOffset);
    const dur = scene.mediaDuration;
    if (dur && Number.isFinite(dur) && dur > 0) {
        return wrapMediaToLoopAnchor(startOff + elapsed, dur, startOff);
    }
    return startOff + elapsed;
};

/** Maps a source-media subtitle start timestamp to its timeline seek position across Master or a scoped custom-clip card. */
export const getMediaSubtitleTimelineTime = (
    draft: VideoDraft,
    mediaStart: number,
    scopeSceneId?: string | null
): number => {
    const safeStart = Math.max(0, finiteOr(mediaStart, 0));
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    const bounds = spans;
    const { preStoryDur, storyOffset, hasPreStoryCut } = getTimelineStructure(scenes);
    const masterDuration = getMasterClipDuration(draft);
    const globalCcOn = draft.showSubtitles !== false;

    if (scopeSceneId) {
        const idx = scenes.findIndex((s) => s.id === scopeSceneId);
        const sc = idx >= 0 ? scenes[idx] : undefined;
        const b = idx >= 0 ? bounds[idx] : undefined;
        if (sc && b && isCustomVideoScene(sc)) {
            const mapCustomSliceTime = (targetScene: TimelineScene, targetBounds: { start: number; end: number }): number => {
                const slices = resolveCustomSceneMediaSlices(targetBounds.start, targetBounds.end - targetBounds.start, targetScene.clipStartOffset, sc.mediaDuration);
                for (const sl of slices) {
                    if (safeStart >= sl.mediaStart && safeStart < sl.mediaEnd) return sl.timelineStart + (safeStart - sl.mediaStart);
                }
                const startOff = safeNonNeg(targetScene.clipStartOffset);
                return Math.min(Math.max(targetBounds.start, targetBounds.end - 0.05), targetBounds.start + Math.max(0, safeStart - startOff));
            };
            if (!sc.hidden) return mapCustomSliceTime(sc, b);
            for (let i = 0; i < scenes.length; i++) {
                const s = scenes[i];
                const sb = bounds[i];
                if (!s || !sb || s.hidden || resolveHookLinkedScene(scenes, s)?.id !== scopeSceneId) continue;
                return mapCustomSliceTime(s, sb);
            }
        }
    }

    let fallbackMatch: number | null = null;
    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        const b = bounds[i];
        if (!b || sc?.hidden || isCustomVideoScene(sc)) continue;
        const isPhoto = sc?.mediaType === "image" || Boolean(sc?.mediaUrl);
        const visible = shouldShowSceneSubtitles(sc, globalCcOn);
        if (!visible && isPhoto) continue;
        const slices = resolveSceneMediaSlices(draft, b.start, b.end - b.start, masterDuration, spans[i]?.loopAnchorStart ?? 0);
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
    if (!hasPreStoryCut) return clampToTimeline(safeStart);
    return clampToTimeline(preStoryDur + Math.max(0, safeStart - storyOffset));
};

const normalizeCueListOrder = (rawSubs: readonly SubtitleSegment[]): readonly SubtitleSegment[] =>
    getSubtitleArrayMeta(rawSubs).sorted
        ? rawSubs
        : rawSubs.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end)).toSorted((a, b) => a.start - b.start);

/** Projects subtitle cues across Master + custom-video scenes into one unified timeline. */
export const projectSubtitleListToTimeline = (
    draft: VideoDraft,
    rawSubs: readonly SubtitleSegment[],
    trackEnabled: boolean,
    options?: {
        scenes?: TimelineScene[];
        bounds?: { start: number; end: number }[];
        masterDuration?: number;
        minCueDuration?: number;
    }
): SubtitleSegment[] => {
    const scenes = options?.scenes ?? draft.scenes ?? [];
    const hasCustomCues = scenes.some((sc) => isCustomVideoScene(sc) && Boolean(sc.subtitles?.length));
    if (!rawSubs.length && !hasCustomCues) return [];

    const masterSubs = rawSubs.length ? normalizeCueListOrder(rawSubs) : [];
    if (!scenes.length) {
        return trackEnabled
            ? masterSubs
                .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && hasCueContent(s))
                .map((s) => {
                    const cleanedTrans = s.translation ? cleanCueText(s.translation) : "";
                    return {
                        ...s,
                        text: cleanCueText(s.text),
                        ...(cleanedTrans ? { translation: cleanedTrans } : {}),
                    };
                })
            : [];
    }

    const effectiveDraft = options?.scenes ? { ...draft, scenes } : draft;
    const spans = getSceneMediaSpans(scenes);
    const bounds = options?.bounds ?? spans;
    const rawMaster = options?.masterDuration ?? getMasterClipDuration(draft);
    const masterDuration = Number.isFinite(rawMaster) && rawMaster > 0 ? rawMaster : 0;
    const minCueDuration = options?.minCueDuration ?? 0;
    const projected: SubtitleSegment[] = [];

    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i]!, b = bounds[i];
        if (!b || sc.hidden || !Number.isFinite(b.start) || !Number.isFinite(b.end)) continue;
        const dur = b.end - b.start;
        if (!Number.isFinite(dur) || dur <= 0 || !shouldShowSceneSubtitles(sc, trackEnabled, scenes)) continue;

        const ownCustomVid = isCustomVideoScene(sc);
        const linkedCustom = !ownCustomVid ? resolveHookLinkedScene(scenes, sc) : undefined;
        const subOwner = ownCustomVid ? sc : linkedCustom;
        const rawSceneSubs = subOwner ? subOwner.subtitles : masterSubs;
        if (!rawSceneSubs?.length) continue;

        const subs = subOwner ? normalizeCueListOrder(rawSceneSubs) : masterSubs;
        const slices = subOwner
            ? resolveCustomSceneMediaSlices(b.start, dur, sc.clipStartOffset, subOwner.mediaDuration)
            : resolveSceneMediaSlices(effectiveDraft, b.start, dur, masterDuration, spans[i]?.loopAnchorStart ?? 0);

        for (const slice of slices) {
            for (let sIdx = 0; sIdx < subs.length; sIdx++) {
                const seg = subs[sIdx]!;
                if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end <= slice.mediaStart || seg.start >= slice.mediaEnd) continue;
                const cleanText = cleanCueText(seg.text);
                const cleanTrans = seg.translation ? cleanCueText(seg.translation) : "";
                if (!cleanText && !cleanTrans) continue;
                const tStart = roundMs(slice.timelineStart + (Math.max(seg.start, slice.mediaStart) - slice.mediaStart));
                const tEnd = roundMs(slice.timelineStart + (Math.min(seg.end, slice.mediaEnd) - slice.mediaStart));
                if (tEnd <= tStart) continue;

                const prev = projected[projected.length - 1];
                if (prev && prev.text === cleanText && (prev.translation ?? "") === cleanTrans && prev.speaker === seg.speaker && Math.abs(tStart - prev.end) <= 0.01) {
                    prev.end = tEnd;
                    continue;
                }
                if (prev && prev.end > tStart) {
                    prev.end = tStart;
                    if (prev.end <= prev.start) projected.pop();
                }
                projected.push({
                    id: seg.id,
                    start: tStart,
                    end: tEnd,
                    text: cleanText,
                    ...(cleanTrans ? { translation: cleanTrans } : {}),
                    ...(seg.speaker ? { speaker: seg.speaker } : {}),
                });
            }
        }
    }
    return minCueDuration > 0 ? projected.filter((cue) => cue.end - cue.start >= minCueDuration) : projected;
};

/** Single canonical timeline subtitle projector shared by FFmpeg `.ASS` burn-in, `.SRT` export, and studio jumps. */
export const projectSubtitlesToTimeline = (
    draft: VideoDraft,
    options?: { scenes?: TimelineScene[]; bounds?: { start: number; end: number }[]; masterDuration?: number; minCueDuration?: number }
): SubtitleSegment[] =>
    projectSubtitleListToTimeline(draft, draft.subtitles || [], draft.showSubtitles !== false, options);

/** Resolves the subtitle track owner for any scene. */
export const resolveSceneSubtitleOwner = (
    scenes: readonly TimelineScene[] | undefined,
    scene: TimelineScene | null | undefined
): TimelineScene | undefined => {
    if (!scene) return undefined;
    if (isCustomVideoScene(scene)) return scene;
    const linked = scenes ? resolveHookLinkedScene(scenes, scene) : undefined;
    return linked && isCustomVideoScene(linked) ? linked : undefined;
};

/** O(N) interval-overlap resolver returning the subtitles for the scene at `startSec`. */
export const getSceneSubtitles = (draft: VideoDraft, startSec: number, endSec: number): SubtitleSegment[] => {
    if (endSec <= startSec) return [];
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    const activeSpan = findSceneSpanAtTime(spans, startSec);
    const sc = activeSpan ? scenes[activeSpan.idx] : undefined;

    const owner = resolveSceneSubtitleOwner(scenes, sc);
    if (sc && owner) {
        const subs = owner.subtitles || [];
        if (!subs.length) return [];
        const slices = resolveCustomSceneMediaSlices(startSec, endSec - startSec, sc.clipStartOffset, owner.mediaDuration);
        return subs.filter((seg) => slices.some((sl) => seg.end > sl.mediaStart && seg.start < sl.mediaEnd));
    }
    if (sc?.mediaType === "image" && sc.showSubtitles !== true) return [];

    const subs = draft.subtitles || [];
    if (!subs.length) return [];
    const slices = resolveSceneMediaSlices(draft, startSec, endSec - startSec, getMasterClipDuration(draft), activeSpan?.loopAnchorStart ?? 0);
    return subs.filter((seg) => slices.some((sl) => seg.end > sl.mediaStart && seg.start < sl.mediaEnd));
};

/** Returns sorted timeline timestamps (in seconds) for all subtitle cues visible on-screen. */
export const getActiveSubtitleTimelineTimes = (draft: VideoDraft): number[] => {
    const projected = projectSubtitleListToTimeline(draft, draft.subtitles || [], draft.showSubtitles !== false, { minCueDuration: MIN_PROJECTED_CUE_SEC });
    if (!projected.length) return [];
    const times = new Set<number>();
    for (const c of projected) times.add(c.start);
    return [...times].toSorted((a, b) => a - b);
};
