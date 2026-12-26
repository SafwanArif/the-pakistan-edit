import type { TimelineScene, VideoDraft } from "../types/news";
import { clamp, finiteOr, floor1, safeNonNeg, safePosDur } from "./primitives";

export { clamp, finiteOr };

export const createDefaultTimelineScenes = (): TimelineScene[] => [
    { id: "scene-1", title: "==THE STATE BANK== ANNOUNCES NEW DIGITAL POLICY", subtitle: "Key decisions ratified by the executive council today in Islamabad.", duration: 4, mediaType: "video", fadeOut: true },
    { id: "rehook-1", title: "WAIT — HERE IS ==THE REAL SHIFT==", subtitle: "The overlooked turning point right before the full picture emerged.", duration: 4, mediaType: "video", fadeIn: true, shareHookText: true },
    { id: "scene-2", title: "THE STORY: FULL REPORT", subtitle: "The chronological context and underlying drivers behind this development.", duration: 52, mediaType: "video", fadeIn: true },
];

const timelineStructCache = new WeakMap<readonly TimelineScene[], ReturnType<typeof computeTimelineStructure>>();

/** Resolves the custom-video body scene linked by `scene.hookSourceSceneId`. */
export const resolveHookLinkedScene = (
    scenes: readonly TimelineScene[] | undefined,
    scene: Pick<TimelineScene, "mediaUrl" | "hookSourceSceneId"> & { id?: string } | null | undefined
): TimelineScene | undefined => {
    if (!scenes?.length || !scene || scene.mediaUrl || !scene.hookSourceSceneId || scene.hookSourceSceneId === scene.id) {
        return undefined;
    }
    const target = scenes.find((s) => s.id === scene.hookSourceSceneId);
    return target && Boolean(target.mediaUrl) && (target.mediaType || "video") === "video" ? target : undefined;
};

/** Resolves the effective media descriptor for a scene (own `mediaUrl` -> linked `hookSourceSceneId` clip -> Master video). */
export const resolveEffectiveSceneMedia = (
    scenes: readonly TimelineScene[] | undefined,
    scene: TimelineScene | null | undefined
): { mediaUrl?: string; mediaDuration?: number; mediaName?: string; linkedScene?: TimelineScene; isCustomVideo: boolean } => {
    if (!scene) return { isCustomVideo: false };
    if (scene.mediaUrl) {
        return { mediaUrl: scene.mediaUrl, mediaDuration: scene.mediaDuration, mediaName: scene.mediaName, isCustomVideo: (scene.mediaType || "video") === "video" };
    }
    const linkedScene = resolveHookLinkedScene(scenes, scene);
    if (linkedScene) {
        return { mediaUrl: linkedScene.mediaUrl, mediaDuration: linkedScene.mediaDuration, mediaName: linkedScene.mediaName, linkedScene, isCustomVideo: true };
    }
    return { isCustomVideo: false };
};

/** Pure canonical loop-wrapping primitive mapping raw media time into `[safeAnchor, duration]` (or exact EOF when requested). */
export const wrapMediaToLoopAnchor = (
    rawTime: number,
    duration: number,
    loopAnchor = 0,
    options?: { preserveExactEof?: boolean }
): number => {
    const safeRaw = Number.isFinite(rawTime) ? rawTime : 0;
    if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, safeRaw);
    const safeAnchor = Number.isFinite(loopAnchor) && loopAnchor > 0 && loopAnchor < duration - 0.05 ? loopAnchor : 0;
    if (options?.preserveExactEof) {
        if (safeRaw >= 0 && safeRaw <= duration + 1e-4) return Math.min(duration, safeRaw);
        const span = safeAnchor > 0 ? Math.max(0.05, duration - safeAnchor) : duration;
        const rem = safeAnchor > 0 ? (safeRaw - safeAnchor) % span : safeRaw % span;
        if (rem >= 0 && rem < 1e-4) return duration;
        return safeAnchor > 0 ? safeAnchor + Math.max(0, rem) : ((rem % span) + span) % span;
    }
    if (safeAnchor > 0 && safeRaw >= safeAnchor) {
        const span = Math.max(0.05, duration - safeAnchor);
        return safeAnchor + ((safeRaw - safeAnchor) % span);
    }
    return ((safeRaw % duration) + duration) % duration;
};

export const getVisibleSceneCount = (scenes?: readonly TimelineScene[]): number => {
    if (!scenes?.length) return 0;
    let count = 0;
    for (let i = 0; i < scenes.length; i++) if (!scenes[i]?.hidden) count++;
    return count;
};

export const getLastVisibleScene = (scenes?: readonly TimelineScene[]): { scene: TimelineScene; idx: number } | undefined => {
    if (!scenes?.length) return undefined;
    for (let i = scenes.length - 1; i >= 0; i--) {
        const sc = scenes[i];
        if (sc && !sc.hidden) return { scene: sc, idx: i };
    }
    return undefined;
};

export const EXPORT_MAX_SCENE_DURATION_SEC = 300;

const computeTimelineStructure = (scenes: readonly TimelineScene[]) => {
    const hasReHook = Boolean(scenes[1]?.id?.startsWith("rehook-"));
    const candidateStoryIdx = hasReHook ? 2 : 1;
    const storyIdx = scenes.length > candidateStoryIdx ? candidateStoryIdx : -1;
    const storyScene = storyIdx >= 0 ? scenes[storyIdx] : undefined;
    const isStoryMasterVideo = Boolean(
        storyScene && !storyScene.hidden && !storyScene.mediaUrl && !storyScene.hookSourceSceneId
        && (storyScene.mediaType || "video") === "video"
    );
    const hookDur = scenes[0]?.hidden ? 0 : safePosDur(scenes[0]?.duration, 4);
    const rehookDur = hasReHook && !scenes[1]?.hidden ? safePosDur(scenes[1]?.duration, 4) : 0;
    const hookOffset = scenes[0]?.hidden ? 0 : safeNonNeg(scenes[0]?.clipStartOffset);
    const rehookOffset = hasReHook && !scenes[1]?.hidden ? safeNonNeg(scenes[1]?.clipStartOffset) : 0;
    const storyOffset = isStoryMasterVideo ? safeNonNeg(storyScene?.clipStartOffset) : 0;
    const storyHasExplicitOffset = isStoryMasterVideo
        && typeof storyScene?.clipStartOffset === "number"
        && Number.isFinite(storyScene.clipStartOffset)
        && storyScene.clipStartOffset >= 0;
    const hasHookLinkedMedia = Boolean(
        (!scenes[0]?.hidden && (scenes[0]?.hookSourceSceneId || scenes[0]?.mediaUrl || (scenes[0]?.mediaType || "video") === "image"))
        || (hasReHook && !scenes[1]?.hidden && (scenes[1]?.hookSourceSceneId || scenes[1]?.mediaUrl || (scenes[1]?.mediaType || "video") === "image"))
    );
    return {
        hasReHook, storyIdx, hookDur, rehookDur, preStoryDur: hookDur + rehookDur,
        hookOffset, rehookOffset, storyOffset,
        hasPreStoryCut: hookOffset > 0 || rehookOffset > 0 || storyOffset > 0 || storyHasExplicitOffset || (hasReHook && !scenes[1]?.hidden) || hasHookLinkedMedia,
    };
};

export const getTimelineStructure = (scenes: TimelineScene[] = []) => {
    const cached = timelineStructCache.get(scenes);
    if (cached) return cached;
    const computed = computeTimelineStructure(scenes);
    timelineStructCache.set(scenes, computed);
    return computed;
};

export type TimelineStruct = ReturnType<typeof getTimelineStructure>;

export interface SceneMediaSpan {
    id: string;
    idx: number;
    start: number;
    end: number;
    duration: number;
    mediaStart: number;
    mediaType: "video" | "image";
    mediaUrl?: string;
    hasExplicitOffset: boolean;
    isPreStory: boolean;
    loopAnchorStart: number;
    loopAnchorTimelineStart: number;
    hidden?: boolean;
}

const sceneMediaSpansCache = new WeakMap<readonly TimelineScene[], SceneMediaSpan[]>();
const EMPTY_SPANS: SceneMediaSpan[] = [];

/** Single-source timeline-to-media span resolver (WeakMap-cached). */
export const getSceneMediaSpans = (scenes: TimelineScene[] = []): SceneMediaSpan[] => {
    if (!scenes.length) return EMPTY_SPANS;
    const cached = sceneMediaSpansCache.get(scenes);
    if (cached) return cached;
    const { hasReHook, storyIdx, preStoryDur, hookOffset, rehookOffset, storyOffset, hasPreStoryCut } = getTimelineStructure(scenes);
    const spans: SceneMediaSpan[] = [];
    let elapsed = 0;
    let prevMediaEnd = 0;
    let activeLoopAnchor = hasPreStoryCut ? storyOffset : 0;
    let activeLoopTimelineStart = hasPreStoryCut ? preStoryDur : 0;

    for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i]!;
        const isPreStory = storyIdx >= 0 ? i < storyIdx : (i === 0 || (hasReHook && i === 1));
        const hasExplicitOffset = typeof sc.clipStartOffset === "number" && Number.isFinite(sc.clipStartOffset) && sc.clipStartOffset >= 0;
        const mediaType = sc.mediaType || "video";
        if (sc.hidden) {
            spans.push({
                id: sc.id, idx: i, start: elapsed, end: elapsed, duration: 0,
                mediaStart: safeNonNeg(sc.clipStartOffset), mediaType, mediaUrl: sc.mediaUrl,
                hasExplicitOffset, isPreStory,
                loopAnchorStart: activeLoopAnchor, loopAnchorTimelineStart: activeLoopTimelineStart,
                hidden: true,
            });
            continue;
        }
        const duration = safeNonNeg(sc.duration);
        const start = elapsed;
        const end = start + duration;
        elapsed = end;

        const linkedHook = !sc.mediaUrl ? resolveHookLinkedScene(scenes, sc) : undefined;
        const isCustomMedia = Boolean(sc.mediaUrl || linkedHook);
        let mediaStart: number;
        if (isCustomMedia) {
            mediaStart = safeNonNeg(sc.clipStartOffset);
        } else if (i === 0) {
            mediaStart = hookOffset;
        } else if (hasReHook && i === 1) {
            mediaStart = rehookOffset;
        } else if (storyIdx >= 0 && i === storyIdx) {
            const useStoryOffset = hasPreStoryCut || hasExplicitOffset;
            mediaStart = useStoryOffset ? storyOffset : prevMediaEnd;
            if (useStoryOffset) {
                activeLoopAnchor = typeof sc.exportLoopAnchorOffset === "number" && Number.isFinite(sc.exportLoopAnchorOffset) && sc.exportLoopAnchorOffset >= 0
                    ? sc.exportLoopAnchorOffset : storyOffset;
                activeLoopTimelineStart = start;
            }
        } else if (hasExplicitOffset) {
            mediaStart = sc.clipStartOffset!;
            activeLoopAnchor = typeof sc.exportLoopAnchorOffset === "number" && Number.isFinite(sc.exportLoopAnchorOffset) && sc.exportLoopAnchorOffset >= 0
                ? sc.exportLoopAnchorOffset : mediaStart;
            activeLoopTimelineStart = start;
        } else {
            mediaStart = prevMediaEnd;
        }

        spans.push({
            id: sc.id, idx: i, start, end, duration, mediaStart, mediaType, mediaUrl: sc.mediaUrl,
            hasExplicitOffset: isCustomMedia ? true : hasExplicitOffset, isPreStory,
            loopAnchorStart: isCustomMedia || isPreStory ? mediaStart : activeLoopAnchor,
            loopAnchorTimelineStart: isCustomMedia || isPreStory ? start : activeLoopTimelineStart,
        });
        prevMediaEnd = (isCustomMedia ? prevMediaEnd : mediaStart) + duration;
    }
    sceneMediaSpansCache.set(scenes, spans);
    return spans;
};

/** Unified alias over `getSceneMediaSpans` — eliminates duplicate boundary cache and pass. */
export const getSceneBoundaries = (scenes: TimelineScene[] = []): SceneMediaSpan[] => getSceneMediaSpans(scenes);

export const findAdjacentVisibleSpan = (
    spans: readonly SceneMediaSpan[], idx: number, direction: -1 | 1
): SceneMediaSpan | undefined => {
    for (let i = idx + direction; i >= 0 && i < spans.length; i += direction) {
        const sp = spans[i]!;
        if (!sp.hidden && sp.duration > 0) return sp;
    }
    return undefined;
};

export const findSceneSpanAtTime = (spans: readonly SceneMediaSpan[], t: number): SceneMediaSpan | undefined => {
    let lastVisible: SceneMediaSpan | undefined;
    for (let i = 0; i < spans.length; i++) {
        const sp = spans[i]!;
        if (sp.hidden || sp.duration <= 0) continue;
        lastVisible = sp;
        if (t < sp.end) return sp;
    }
    return lastVisible;
};

export const hasCustomAngleOffsets = (scenes: TimelineScene[] = []): boolean => {
    const { storyIdx } = getTimelineStructure(scenes);
    const minIdx = storyIdx >= 0 ? storyIdx + 1 : scenes.length;
    for (let i = minIdx; i < scenes.length; i++) {
        if (scenes[i]?.hidden) continue;
        const off = scenes[i]?.clipStartOffset;
        if (typeof off === "number" && Number.isFinite(off) && off >= 0) return true;
    }
    return false;
};

export const isSharedReHookScene = (scenes: TimelineScene[] | undefined, idx: number): boolean => {
    const s = scenes?.[idx];
    return Boolean(s?.id?.startsWith("rehook-") && s.shareHookText !== false && scenes?.[0]);
};

export const resolveEffectiveHeadingScene = (
    scenes: TimelineScene[] | undefined, sceneIndex: number
): TimelineScene | undefined => {
    const sc = scenes?.[sceneIndex];
    if (!sc) return undefined;
    if (sceneIndex === 1 && isSharedReHookScene(scenes, 1) && scenes?.[0]?.hidden) {
        const h0 = scenes[0];
        if (
            (sc.headingStart === undefined && h0.headingStart !== undefined)
            || (sc.headingEnd === undefined && h0.headingEnd !== undefined)
            || (sc.headingTransition === undefined && h0.headingTransition !== undefined)
        ) {
            return {
                ...sc,
                headingStart: sc.headingStart ?? h0.headingStart,
                headingEnd: sc.headingEnd ?? h0.headingEnd,
                headingTransition: sc.headingTransition ?? h0.headingTransition,
            };
        }
    }
    return sc;
};

export const getSceneRoleLabel = (scenes: TimelineScene[] = [], idx: number): string => {
    if (idx === 0) return "01. HOOK";
    const pad = String(idx + 1).padStart(2, "0");
    const { hasReHook, storyIdx } = getTimelineStructure(scenes);
    if (hasReHook && idx === 1) return "02. RE-HOOK";
    return storyIdx >= 0 && idx === storyIdx ? `${pad}. STORY` : `${pad}. ANGLE`;
};

export const getMasterClipDuration = (draft: Pick<VideoDraft, "videoDuration" | "sourceFrameIndex">): number =>
    safeNonNeg(draft.videoDuration || draft.sourceFrameIndex?.duration);

export const getTotalVideoDuration = (draft: VideoDraft): number =>
    (draft.scenes || []).reduce((acc, s) => acc + (s.hidden ? 0 : safeNonNeg(s.duration)), 0)
    + (draft.enableOutro ? safePosDur(draft.outroDuration, 5) : 0);

export const ensureUniqueSceneIds = (scenes: TimelineScene[]): TimelineScene[] => {
    const usedIds = new Set<string>();
    return scenes.map((s, idx) => {
        const cleanId = typeof s.id === "string" ? s.id.trim() : "";
        let id = cleanId && !usedIds.has(cleanId) ? cleanId : `scene-${idx + 1}`;
        let suffix = 2;
        while (usedIds.has(id)) id = `scene-${idx + 1}-${suffix++}`;
        usedIds.add(id);
        return id === s.id ? s : { ...s, id };
    });
};

export const calculatePsychologyPacedScenes = (totalClipDuration: number, existingScenes?: TimelineScene[]): TimelineScene[] => {
    const base = ensureUniqueSceneIds(existingScenes?.length ? [...existingScenes] : createDefaultTimelineScenes());
    const { storyIdx } = getTimelineStructure(base);
    const targetIdx = storyIdx >= 0 ? storyIdx : base.length - 1;
    const story = base[targetIdx];
    if (!story) return base;
    base[targetIdx] = { ...story, duration: Math.max(4, floor1(safeNonNeg(totalClipDuration) - safeNonNeg(story.clipStartOffset))) };
    return base;
};

export const getActiveSceneAtTime = (draft: VideoDraft, currentTime: number): { scene: TimelineScene | null; isOutro: boolean; sceneIndex: number } => {
    const scenes = draft.scenes?.length ? draft.scenes : [];
    const spans = getSceneMediaSpans(scenes);
    const lastVisible = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY);
    if (!lastVisible) return { scene: null, isOutro: Boolean(draft.enableOutro && finiteOr(currentTime, 0) >= 0), sceneIndex: 0 };
    const safeTime = finiteOr(currentTime, 0);
    if (safeTime < 0) {
        const firstVisible = findSceneSpanAtTime(spans, 0)!;
        return { scene: scenes[firstVisible.idx] ?? null, isOutro: false, sceneIndex: firstVisible.idx };
    }
    if (safeTime >= lastVisible.end) {
        return draft.enableOutro
            ? { scene: null, isOutro: true, sceneIndex: scenes.length }
            : { scene: scenes[lastVisible.idx]!, isOutro: false, sceneIndex: lastVisible.idx };
    }
    const sp = findSceneSpanAtTime(spans, safeTime)!;
    return { scene: scenes[sp.idx] ?? null, isOutro: false, sceneIndex: sp.idx };
};
