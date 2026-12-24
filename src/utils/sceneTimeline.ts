import type { HeadingTransitionStyle, VideoDraft, TimelineScene, VideoKeyframe, StarSpinCue } from "../types/news";
import {
    getSceneFrameGrid,
    quantizeToFrame,
    rationalToFloat,
    resolveExportRationalFps,
    resolveRationalFps,
    type RationalFps,
} from "./mediaClock";

/** Clamps a numeric value inclusively to `[min, max]` (returns `min` on `NaN`, preserves `±Infinity` clamping). */
export const clamp = (val: number, min: number, max: number): number =>
    Number.isNaN(val) ? min : Math.min(Math.max(val, min), max);

/** Returns `v` when finite, otherwise `fb`. */
export const finiteOr = (v: number | undefined, fb: number): number =>
    v !== undefined && Number.isFinite(v) ? v : fb;

const safePosDur = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback;

const safeNonNeg = (v: number | undefined): number =>
    v !== undefined && Number.isFinite(v) && v > 0 ? v : 0;

const floor1 = (v: number): number => Math.floor(v * 10 + 1e-6) / 10;

export const createDefaultTimelineScenes = (): TimelineScene[] => [
    { id: "scene-1", title: "==THE STATE BANK== ANNOUNCES NEW DIGITAL POLICY", subtitle: "Key decisions ratified by the executive council today in Islamabad.", duration: 4, mediaType: "video", fadeOut: true },
    { id: "rehook-1", title: "WAIT — HERE IS ==THE REAL SHIFT==", subtitle: "The overlooked turning point right before the full picture emerged.", duration: 4, mediaType: "video", fadeIn: true, shareHookText: true },
    { id: "scene-2", title: "THE STORY: FULL REPORT", subtitle: "The chronological context and underlying drivers behind this development.", duration: 52, mediaType: "video", fadeIn: true },
];

const timelineStructCache = new WeakMap<readonly TimelineScene[], ReturnType<typeof computeTimelineStructure>>();

/** Resolves the custom-video body scene linked by `scene.hookSourceSceneId` (used when Hook/Re-Hook pulls footage from another uploaded card). */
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
        return {
            mediaUrl: scene.mediaUrl,
            mediaDuration: scene.mediaDuration,
            mediaName: scene.mediaName,
            isCustomVideo: (scene.mediaType || "video") === "video",
        };
    }
    const linkedScene = resolveHookLinkedScene(scenes, scene);
    if (linkedScene) {
        return {
            mediaUrl: linkedScene.mediaUrl,
            mediaDuration: linkedScene.mediaDuration,
            mediaName: linkedScene.mediaName,
            linkedScene,
            isCustomVideo: true,
        };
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

/** Returns the count of visible (non-hidden) scenes in `scenes`. */
export const getVisibleSceneCount = (scenes?: readonly TimelineScene[]): number => {
    if (!scenes?.length) return 0;
    let count = 0;
    for (let i = 0; i < scenes.length; i++) if (!scenes[i]?.hidden) count++;
    return count;
};

/** Returns the last non-hidden scene and its index, or undefined if all scenes are hidden/empty. */
export const getLastVisibleScene = (scenes?: readonly TimelineScene[]): { scene: TimelineScene; idx: number } | undefined => {
    if (!scenes?.length) return undefined;
    for (let i = scenes.length - 1; i >= 0; i--) {
        const sc = scenes[i];
        if (sc && !sc.hidden) return { scene: sc, idx: i };
    }
    return undefined;
};

/** Single source of truth for per-scene max duration during client + server export quantization. */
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

/** Returns unified structural indices, durations, and source offsets for Hook, Re-Hook, and Story (WeakMap-cached). */
export const getTimelineStructure = (scenes: TimelineScene[] = []) => {
    const cached = timelineStructCache.get(scenes);
    if (cached) return cached;
    const computed = computeTimelineStructure(scenes);
    timelineStructCache.set(scenes, computed);
    return computed;
};

type TimelineStruct = ReturnType<typeof getTimelineStructure>;

export interface SceneMediaSpan {
    idx: number;
    start: number;
    end: number;
    duration: number;
    mediaStart: number;
    hasExplicitOffset: boolean;
    isPreStory: boolean;
    /** Loop anchor media timestamp for this scene (nearest explicit offset <= idx down to Story, else Story offset). */
    loopAnchorStart: number;
    /** Timeline start of that loop anchor scene. */
    loopAnchorTimelineStart: number;
    /** True when the scene is non-destructively hidden from the assembled timeline. */
    hidden?: boolean;
}

const sceneMediaSpansCache = new WeakMap<readonly TimelineScene[], SceneMediaSpan[]>();
const EMPTY_SPANS: SceneMediaSpan[] = [];

/** Single-source timeline-to-media span resolver supporting Hook, Re-Hook, Story, custom Angles, and hidden scenes (WeakMap-cached). */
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
        if (sc.hidden) {
            spans.push({
                idx: i,
                start: elapsed,
                end: elapsed,
                duration: 0,
                mediaStart: safeNonNeg(sc.clipStartOffset),
                hasExplicitOffset,
                isPreStory,
                loopAnchorStart: activeLoopAnchor,
                loopAnchorTimelineStart: activeLoopTimelineStart,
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
                activeLoopAnchor = storyOffset;
                activeLoopTimelineStart = start;
            }
        } else if (hasExplicitOffset) {
            mediaStart = sc.clipStartOffset!;
            activeLoopAnchor = typeof sc.exportLoopAnchorOffset === "number" && Number.isFinite(sc.exportLoopAnchorOffset) && sc.exportLoopAnchorOffset >= 0
                ? sc.exportLoopAnchorOffset
                : mediaStart;
            activeLoopTimelineStart = start;
        } else {
            mediaStart = prevMediaEnd;
        }

        spans.push({
            idx: i,
            start,
            end,
            duration,
            mediaStart,
            hasExplicitOffset: isCustomMedia ? true : hasExplicitOffset,
            isPreStory,
            loopAnchorStart: isCustomMedia || isPreStory ? mediaStart : activeLoopAnchor,
            loopAnchorTimelineStart: isCustomMedia || isPreStory ? start : activeLoopTimelineStart,
        });
        prevMediaEnd = (isCustomMedia ? prevMediaEnd : mediaStart) + duration;
    }
    sceneMediaSpansCache.set(scenes, spans);
    return spans;
};

/** Finds the adjacent visible (`!hidden && duration > 0`) span before or after `idx`. */
export const findAdjacentVisibleSpan = (
    spans: readonly SceneMediaSpan[],
    idx: number,
    direction: -1 | 1
): SceneMediaSpan | undefined => {
    for (let i = idx + direction; i >= 0 && i < spans.length; i += direction) {
        const sp = spans[i]!;
        if (!sp.hidden && sp.duration > 0) return sp;
    }
    return undefined;
};

/** Finds the visible scene span covering `t` (clamped to the last visible span once `t >= last.start`). */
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

/** Returns true if any visible scene after Story has an explicit custom `clipStartOffset` jump cut. */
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

/** Returns true when `scene` is a Re-Hook anchored to share 01. The Hook's headline/subheading. */
export const isSharedReHookScene = (scenes: TimelineScene[] | undefined, idx: number): boolean => {
    const s = scenes?.[idx];
    return Boolean(s?.id?.startsWith("rehook-") && s.shareHookText !== false && scenes?.[0]);
};

/** Returns canonical editorial label (`01. HOOK`, `02. RE-HOOK`, `03. STORY`, `NN. ANGLE`) for a scene index. */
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

/** Guarantees every scene in a timeline has a non-empty unique ID (heals legacy persisted drafts). */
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

/** Preserves 01. Hook and 02. Re-Hook and adapts 03. The Story to the imported clip duration. */
export const calculatePsychologyPacedScenes = (totalClipDuration: number, existingScenes?: TimelineScene[]): TimelineScene[] => {
    const base = ensureUniqueSceneIds(existingScenes?.length ? [...existingScenes] : createDefaultTimelineScenes());
    const { storyIdx } = getTimelineStructure(base);
    const targetIdx = storyIdx >= 0 ? storyIdx : base.length - 1;
    const story = base[targetIdx];
    if (!story) return base;
    const storyDur = Math.max(4, floor1(safeNonNeg(totalClipDuration) - safeNonNeg(story.clipStartOffset)));
    base[targetIdx] = { ...story, duration: storyDur };
    return base;
};

export const autoPadToMonetisationThreshold = (draft: VideoDraft, targetSeconds = 61.5): VideoDraft => {
    const scenes = draft.scenes?.length ? [...draft.scenes] : createDefaultTimelineScenes();
    const { storyIdx } = getTimelineStructure(scenes);
    const candidateIdx = storyIdx >= 0 ? storyIdx : scenes.length - 1;
    const targetIdx = !scenes[candidateIdx]?.hidden
        ? candidateIdx
        : (getLastVisibleScene(scenes)?.idx ?? candidateIdx);
    const targetScene = scenes[targetIdx];
    if (!targetScene) return draft;
    const outroTime = draft.enableOutro ? safePosDur(draft.outroDuration, 5) : 0;
    const otherScenesTime = scenes.reduce((sum, s, i) => (i === targetIdx || s.hidden ? sum : sum + safeNonNeg(s.duration)), 0);
    const neededStoryDur = Math.max(4, Math.round((finiteOr(targetSeconds, 61.5) - outroTime - otherScenesTime) * 10) / 10);
    scenes[targetIdx] = { ...targetScene, duration: Math.max(safeNonNeg(targetScene.duration), neededStoryDur) };
    return applyScenesWithRipple(draft, scenes);
};

/** Canonical mutator for a scene's `clipStartOffset` (and optional Hook/Re-Hook `hookSourceSceneId` link) with safe clamping and Story adaptation. */
export const setSceneClipStartOffset = (
    draft: VideoDraft,
    sceneIdx: number,
    nextOffset?: number,
    options?: { hookSourceSceneId?: string | null }
): VideoDraft => {
    const scenes = [...(draft.scenes || [])];
    const target = scenes[sceneIdx];
    if (!target) return draft;

    const { hasReHook, storyIdx } = getTimelineStructure(scenes);
    const isStory = storyIdx >= 0 && sceneIdx === storyIdx;
    const isHookOrReHook = sceneIdx === 0 || (hasReHook && sceneIdx === 1);
    const prevOffset = safeNonNeg(target.clipStartOffset);

    const copy: TimelineScene = { ...target };
    if (isHookOrReHook && options && "hookSourceSceneId" in options) {
        const candidateId = options.hookSourceSceneId;
        const validLinked = candidateId && candidateId !== copy.id
            ? scenes.find((s) => s.id === candidateId && Boolean(s.mediaUrl) && (s.mediaType || "video") === "video")
            : undefined;
        if (validLinked) copy.hookSourceSceneId = validLinked.id;
        else delete copy.hookSourceSceneId;
    }

    const linkedScene = isHookOrReHook && !copy.mediaUrl ? resolveHookLinkedScene(scenes, copy) : undefined;
    const clipDur = copy.mediaUrl
        ? safeNonNeg(copy.mediaDuration)
        : linkedScene
            ? safeNonNeg(linkedScene.mediaDuration)
            : getMasterClipDuration(draft);

    if (nextOffset === undefined || !Number.isFinite(nextOffset) || nextOffset < 0) {
        delete copy.clipStartOffset;
        if (isHookOrReHook) delete copy.hookSourceSceneId;
    } else {
        const maxOffset = clipDur > 0
            ? (isHookOrReHook ? Math.max(0, clipDur - Math.max(0.5, safeNonNeg(copy.duration))) : Math.max(0, clipDur - 2))
            : nextOffset;
        copy.clipStartOffset = Math.round(clamp(nextOffset, 0, maxOffset) * 1_000_000) / 1_000_000;
    }

    if (isStory && !copy.mediaUrl && clipDur > 0) {
        const curDur = safeNonNeg(target.duration);
        const prevAdaptedDur = Math.max(4, floor1(clipDur - prevOffset));
        const nextAdaptedDur = Math.max(4, floor1(clipDur - (copy.clipStartOffset ?? 0)));
        // Keep adapted Story locked to remaining clip length, and always trim overflow so setting Story start never tail-loops
        if (Math.abs(curDur - prevAdaptedDur) <= 0.5 || curDur > nextAdaptedDur) {
            copy.duration = nextAdaptedDur;
        }
    }

    scenes[sceneIdx] = copy;
    return applyScenesWithRipple(draft, scenes);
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

export type AudioBoundaryFadeMode = "full" | "breath" | "declick" | "none";

export interface ResolvedSceneFade {
    inEnabled: boolean;
    outEnabled: boolean;
    inPreset: "auto" | "micro" | "editorial";
    outPreset: "auto" | "micro" | "editorial";
    inMode: "micro" | "editorial";
    outMode: "micro" | "editorial";
    rawInDur: number;
    rawOutDur: number;
    inDur: number;
    outDur: number;
}

const MAX_FADE_WINDOW_SEC = 0.2;

const resolveSceneFadeWithStruct = (scenes: TimelineScene[], idx: number, struct: TimelineStruct, anchored: boolean): ResolvedSceneFade => {
    const s = scenes[idx];
    const inPreset = s?.fadeInPreset || "auto";
    const outPreset = s?.fadeOutPreset || "auto";
    const inMode = inPreset === "auto" ? (idx === 1 && anchored ? "micro" : "editorial") : inPreset;
    const outMode = outPreset === "auto" ? (idx === 0 && anchored ? "micro" : "editorial") : outPreset;
    const rawInDur = inMode === "micro" ? 0.08 : 0.18;
    const rawOutDur = outMode === "micro" ? 0.06 : 0.12;
    const inEnabled = s?.fadeIn ?? ((struct.storyIdx >= 0 && idx === struct.storyIdx) || (struct.hasReHook && idx === 1));
    const outEnabled = s?.fadeOut ?? (idx === 0 || (struct.hasReHook && idx === 1));
    const halfDur = safeNonNeg(s?.duration) * 0.5;
    return {
        inEnabled, outEnabled, inPreset, outPreset, inMode, outMode, rawInDur, rawOutDur,
        inDur: inEnabled ? Math.min(rawInDur, halfDur) : 0,
        outDur: outEnabled ? Math.min(rawOutDur, halfDur) : 0,
    };
};

/** Canonical single source of truth for scene fade enablement, preset mode, and clamped durations. */
export const resolveSceneFade = (scenes: TimelineScene[], idx: number): ResolvedSceneFade =>
    resolveSceneFadeWithStruct(scenes, idx, getTimelineStructure(scenes), isSharedReHookScene(scenes, 1));

/** Returns true when the final visible angle card before the Outro has an unmuted video audio source that can carry into the Outro. */
export const hasOutroAudioSource = (draft: VideoDraft): boolean => {
    if (!draft.enableOutro || !draft.scenes?.length) return false;
    const lastEntry = getLastVisibleScene(draft.scenes);
    if (!lastEntry) return false;
    const last = lastEntry.scene;
    const eff = resolveEffectiveSceneMedia(draft.scenes, last);
    return last.mediaType !== "image" && !last.muteAudio && Boolean(eff.mediaUrl || draft.videoUrl);
};

/** Returns true when the Outro is enabled and actively carrying audio from the final visible angle card. */
export const canCarryOutroAudio = (draft: VideoDraft): boolean =>
    Boolean(draft.outroAudioCarry) && hasOutroAudioSource(draft);

/** Resolves the clamped Outro tail-out audio fade duration (seconds; `0` means 15ms de-click only). */
export const resolveOutroAudioFadeSec = (
    draft: Pick<VideoDraft, "outroDuration" | "outroAudioFade">,
    outroDuration?: number
): number => {
    const dur = safePosDur(outroDuration ?? draft.outroDuration, 5);
    const preset = draft.outroAudioFade ?? "fade-1.5";
    if (preset === "hard") return 0;
    if (preset === "fade-3") return Math.min(3, dur * 0.6);
    return Math.min(1.5, dur * 0.45);
};

/** Resolves the maximum seconds of audio naturally available to carry into the Outro before the Outro ends or the last clip hits EOF. */
export const resolveOutroCarryMaxDur = (
    draft: VideoDraft,
    outroDuration?: number,
    overrideLastClipDuration?: number
): number => {
    const outroDur = safePosDur(outroDuration ?? draft.outroDuration, 5);
    if (!hasOutroAudioSource(draft)) return 0;
    const scenes = draft.scenes || [];
    const spans = getSceneMediaSpans(scenes);
    const lastEntry = getLastVisibleScene(scenes);
    const lastScene = lastEntry?.scene;
    const lastSpan = lastEntry ? spans[lastEntry.idx] : undefined;
    if (!lastScene || !lastSpan) return 0;

    const effLast = resolveEffectiveSceneMedia(scenes, lastScene);
    const fallbackDur = effLast.mediaUrl ? (effLast.mediaDuration ?? 0) : getMasterClipDuration(draft);
    const srcDur = overrideLastClipDuration !== undefined && Number.isFinite(overrideLastClipDuration) && overrideLastClipDuration > 0
        ? overrideLastClipDuration
        : (Number.isFinite(fallbackDur) && fallbackDur > 0 ? fallbackDur : 0);
    if (srcDur <= 0) return outroDur;

    const rawEnd = lastSpan.mediaStart + lastSpan.duration;
    const endMedia = wrapMediaToLoopAnchor(rawEnd, srcDur, lastSpan.loopAnchorStart, { preserveExactEof: true });
    return Math.min(outroDur, Math.max(0, srcDur - endMedia));
};

/** Resolves the effective seconds of audio carried into the Outro, clamped to both natural clip EOF and any user `outroAudioDuration` trim. */
export const resolveOutroCarryPlayableDur = (
    draft: VideoDraft,
    outroDuration?: number,
    overrideLastClipDuration?: number
): number => {
    if (!canCarryOutroAudio(draft)) return 0;
    const maxDur = resolveOutroCarryMaxDur(draft, outroDuration, overrideLastClipDuration);
    if (typeof draft.outroAudioDuration === "number" && Number.isFinite(draft.outroAudioDuration)) {
        return clamp(draft.outroAudioDuration, 0, maxDur);
    }
    return maxDur;
};

/** Evaluates linear gain (`0..1`) during the Outro card using the exact FFmpeg `hsin` curve, fading cleanly before natural clip EOF. */
export const evaluateOutroAudioGain = (
    draft: VideoDraft,
    currentTime: number,
    overrideLastClipDuration?: number
): number => {
    if (!canCarryOutroAudio(draft)) return 0;
    const spans = getSceneMediaSpans(draft.scenes || []);
    const scenesEnd = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY)?.end ?? 0;
    if (!Number.isFinite(currentTime) || currentTime < scenesEnd) return 1;
    const outroDur = safePosDur(draft.outroDuration, 5);
    const playableDur = resolveOutroCarryPlayableDur(draft, outroDur, overrideLastClipDuration);
    if (playableDur <= 0.01) return 0;
    const elapsed = Math.max(0, currentTime - scenesEnd);
    if (elapsed >= playableDur) return 0;
    const fadeSec = resolveOutroAudioFadeSec(draft, playableDur);
    const effectiveFade = fadeSec > 0.01 ? fadeSec : Math.min(0.015, playableDur);
    const fadeStart = Math.max(0, playableDur - effectiveFade);
    if (elapsed <= fadeStart) return 1;
    const p = clamp((elapsed - fadeStart) / effectiveFade, 0, 1);
    return (1 + Math.cos(p * Math.PI)) / 2;
};

const resolveAudioModesWithStruct = (
    scenes: TimelineScene[], idx: number, enableOutro: boolean, outroAudioCarry: boolean,
    struct: TimelineStruct, anchored: boolean, cur: ResolvedSceneFade
): { inAudioMode: AudioBoundaryFadeMode; outAudioMode: AudioBoundaryFadeMode } => {
    let prevIdx = -1;
    for (let p = idx - 1; p >= 0; p--) {
        if (!scenes[p]?.hidden) { prevIdx = p; break; }
    }
    let nextIdx = -1;
    for (let n = idx + 1; n < scenes.length; n++) {
        if (!scenes[n]?.hidden) { nextIdx = n; break; }
    }
    const prevHasAudio = prevIdx >= 0 && scenes[prevIdx]?.mediaType !== "image";
    const prevFadeOut = prevIdx >= 0 ? resolveSceneFadeWithStruct(scenes, prevIdx, struct, anchored).outEnabled : false;
    const nextHasAudio = nextIdx >= 0 && scenes[nextIdx]?.mediaType !== "image";
    const nextFadeIn = nextIdx >= 0 ? resolveSceneFadeWithStruct(scenes, nextIdx, struct, anchored).inEnabled : false;
    const isLastWithOutroCarry = nextIdx < 0 && enableOutro && outroAudioCarry;
    return {
        inAudioMode: prevIdx < 0 || !prevHasAudio ? "full" : (cur.inEnabled && prevFadeOut ? "breath" : "declick"),
        outAudioMode: isLastWithOutroCarry
            ? "none"
            : (nextIdx < 0 && !enableOutro) || (nextIdx >= 0 && !nextHasAudio)
                ? "full"
                : (cur.outEnabled && (nextIdx < 0 || nextFadeIn) ? "breath" : "declick"),
    };
};

/** Resolves broadcast audio boundary fade modes ('full' | 'breath' | 'declick' | 'none') for a scene. */
export const resolveAudioBoundaryModes = (scenes: TimelineScene[], idx: number, enableOutro = false, outroAudioCarry = false) => {
    const struct = getTimelineStructure(scenes);
    const anchored = isSharedReHookScene(scenes, 1);
    return resolveAudioModesWithStruct(scenes, idx, enableOutro, outroAudioCarry, struct, anchored, resolveSceneFadeWithStruct(scenes, idx, struct, anchored));
};

const NO_TRANSITION: Readonly<{ fade: number; audioGain: number }> = Object.freeze({ fade: 0, audioGain: 1 });

const getBreathDipAudioGain = (fadeIntensity: number, allowFullZero = false): number => {
    const f = clamp(fadeIntensity, 0, 1);
    const oneMinusSq = 1 - f * f;
    return allowFullZero ? oneMinusSq : 0.25 + 0.75 * oneMinusSq;
};

export interface MutableSceneTransition { fade: number; audioGain: number; }

/** Zero-allocation 120Hz transition evaluator writing visual dip intensity and FFmpeg-matched audio gain directly into `out`. */
export const evaluateSceneTransitionInto = (
    draft: VideoDraft,
    currentTime: number,
    out: MutableSceneTransition
): MutableSceneTransition => {
    out.fade = 0;
    out.audioGain = 1;
    const scenes = draft.scenes || [];
    if (!scenes.length || !Number.isFinite(currentTime) || currentTime < 0) return out;
    const spans = getSceneMediaSpans(scenes);
    const lastSpan = findSceneSpanAtTime(spans, Number.POSITIVE_INFINITY);
    if (!lastSpan || currentTime > lastSpan.end) {
        out.audioGain = canCarryOutroAudio(draft) ? evaluateOutroAudioGain(draft, currentTime) : 0;
        return out;
    }

    const sp = findSceneSpanAtTime(spans, currentTime)!;
    const sceneMuted = Boolean(scenes[sp.idx]?.muteAudio);
    if (sceneMuted) out.audioGain = 0;
    const nearStart = currentTime - sp.start <= MAX_FADE_WINDOW_SEC;
    const nearEnd = sp.end - currentTime <= MAX_FADE_WINDOW_SEC;
    if (!nearStart && !nearEnd) return out;

    const struct = getTimelineStructure(scenes);
    const anchored = isSharedReHookScene(scenes, 1);
    const curFade = resolveSceneFadeWithStruct(scenes, sp.idx, struct, anchored);
    let fade = 0;
    let isInEdge = false;
    if (nearStart && curFade.inDur > 0 && currentTime <= sp.start + curFade.inDur) {
        fade = (1 + Math.cos(((currentTime - sp.start) / curFade.inDur) * Math.PI)) / 2;
        isInEdge = true;
    } else if (nearEnd && curFade.outDur > 0 && currentTime >= sp.end - curFade.outDur) {
        fade = (1 - Math.cos(((currentTime - (sp.end - curFade.outDur)) / curFade.outDur) * Math.PI)) / 2;
    }
    if (fade <= 0.0005) return out;

    const { inAudioMode, outAudioMode } = resolveAudioModesWithStruct(
        scenes, sp.idx, Boolean(draft.enableOutro), canCarryOutroAudio(draft), struct, anchored, curFade
    );
    const mode = isInEdge ? inAudioMode : outAudioMode;
    out.fade = fade;
    out.audioGain = sceneMuted ? 0 : (mode === "full" ? getBreathDipAudioGain(fade, true) : (mode === "breath" ? getBreathDipAudioGain(fade, false) : 1));
    return out;
};

/** Single-pass 120Hz transition evaluator returning visual dip intensity and FFmpeg-matched audio gain (zero-alloc outside edges). */
export const evaluateSceneTransition = (draft: VideoDraft, currentTime: number): Readonly<{ fade: number; audioGain: number }> => {
    const out: MutableSceneTransition = { fade: 0, audioGain: 1 };
    evaluateSceneTransitionInto(draft, currentTime, out);
    return out.fade === 0 && out.audioGain === 1 ? NO_TRANSITION : out;
};

/** Computes broadcast dip-to-black intensity (0..1) across any scene Fade In / Fade Out boundary. */
export const getHookTransitionFade = (draft: VideoDraft, currentTime: number): number =>
    evaluateSceneTransition(draft, currentTime).fade;

interface SceneBoundary {
    id: string;
    idx: number;
    start: number;
    end: number;
    mediaType: "video" | "image";
    mediaUrl?: string;
    hidden?: boolean;
}

const sceneBoundariesCache = new WeakMap<readonly TimelineScene[], SceneBoundary[]>();
const EMPTY_BOUNDARIES: SceneBoundary[] = [];

export const getSceneBoundaries = (scenes: TimelineScene[] = []): SceneBoundary[] => {
    if (!scenes.length) return EMPTY_BOUNDARIES;
    const cached = sceneBoundariesCache.get(scenes);
    if (cached) return cached;
    let elapsed = 0;
    const bounds = scenes.map((s, idx) => {
        if (s.hidden) {
            return { id: s.id, idx, start: elapsed, end: elapsed, mediaType: s.mediaType || "video", mediaUrl: s.mediaUrl, hidden: true };
        }
        const start = elapsed;
        const end = start + safeNonNeg(s.duration);
        elapsed = end;
        return { id: s.id, idx, start, end, mediaType: s.mediaType || "video", mediaUrl: s.mediaUrl };
    });
    sceneBoundariesCache.set(scenes, bounds);
    return bounds;
};

const roundUs = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

/**
 * NLE ripple-edit for global camera keyframes when scenes are inserted, deleted, or resized.
 * Anchors each keyframe (and snap `pre.time`) to its owning scene's local offset so downstream
 * scenes' keyframes shift automatically instead of drifting onto upstream cuts or Re-Hooks.
 */
const createSceneTimeRippler = (prevScenes: TimelineScene[] = [], nextScenes: TimelineScene[] = []) => {
    const prevBounds = getSceneBoundaries(prevScenes);
    const nextBounds = getSceneBoundaries(nextScenes);
    if (!prevBounds.length || !nextBounds.length) return null;
    if (
        prevBounds.length === nextBounds.length
        && prevBounds.every((pb, i) => {
            const nb = nextBounds[i];
            return nb && pb.id === nb.id && Boolean(pb.hidden) === Boolean(nb.hidden) && Math.abs(pb.start - nb.start) < 1e-6 && Math.abs(pb.end - nb.end) < 1e-6;
        })
    ) {
        return null;
    }

    const nextById = new Map(nextBounds.map((b) => [b.id, b]));
    const lastPrev = prevBounds[prevBounds.length - 1]!;
    const lastNext = nextBounds[nextBounds.length - 1]!;
    const prevTotal = lastPrev.end;
    const nextTotal = lastNext.end;

    const findOwningPrevBound = (t: number): SceneBoundary | undefined => {
        let lastVisible: SceneBoundary | undefined;
        for (const pb of prevBounds) {
            if (pb.hidden || pb.end <= pb.start + 1e-6) continue;
            lastVisible = pb;
            if (t < pb.end - 1e-6) return pb;
        }
        return lastVisible;
    };

    const resolveCollapsedTime = (deletedPb: SceneBoundary): number => {
        for (let i = deletedPb.idx - 1; i >= 0; i--) {
            const surviving = nextById.get(prevBounds[i]!.id);
            if (surviving && !surviving.hidden) return surviving.end;
        }
        for (let i = deletedPb.idx + 1; i < prevBounds.length; i++) {
            const surviving = nextById.get(prevBounds[i]!.id);
            if (surviving && !surviving.hidden) return surviving.start;
        }
        return 0;
    };

    const mapTimestamp = (rawTime: number, dropIfRemoved: boolean, fallbackToLast = false): number | null => {
        const safeT = Math.max(0, finiteOr(rawTime, 0));
        if (safeT >= prevTotal - 1e-6) {
            return roundUs(Math.max(0, safeT + (nextTotal - prevTotal)));
        }
        const pb = findOwningPrevBound(safeT) ?? (fallbackToLast ? lastPrev : undefined);
        if (!pb) return null;
        const nb = nextById.get(pb.id);
        if (!nb || nb.hidden) return dropIfRemoved ? null : roundUs(resolveCollapsedTime(pb));
        const localOffset = Math.min(Math.max(0, safeT - pb.start), Math.max(0, nb.end - nb.start));
        return roundUs(nb.start + localOffset);
    };

    return { mapTimestamp };
};

/**
 * Anchors each keyframe (and snap `pre.time`) to its owning scene's local offset so downstream
 * scenes' keyframes shift automatically instead of drifting onto upstream cuts or Re-Hooks.
 */
export const rippleKeyframesForScenes = (
    keyframes: VideoKeyframe[] | undefined,
    prevScenes: TimelineScene[] = [],
    nextScenes: TimelineScene[] = []
): VideoKeyframe[] | undefined => {
    if (!keyframes?.length) return keyframes;
    const rippler = createSceneTimeRippler(prevScenes, nextScenes);
    if (!rippler) return keyframes;

    const mapped: VideoKeyframe[] = [];
    for (const k of keyframes) {
        if (!Number.isFinite(k.time)) continue;
        const nextTime = rippler.mapTimestamp(k.time, true, true);
        if (nextTime === null) continue;
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time)) {
            const mappedPre = rippler.mapTimestamp(k.pre.time, false, true) ?? nextTime;
            mapped.push({ ...k, time: nextTime, pre: { ...k.pre, time: Math.min(nextTime, mappedPre) } });
        } else {
            mapped.push({ ...k, time: nextTime });
        }
    }

    mapped.sort((a, b) => a.time - b.time);
    for (let i = 0; i < mapped.length; i++) {
        const k = mapped[i]!;
        if (k.easing === "snap" && k.pre?.time !== undefined && Number.isFinite(k.pre.time)) {
            const minPre = i > 0 ? mapped[i - 1]!.time : 0;
            const boundedPre = clamp(k.pre.time, Math.min(minPre, k.time), k.time);
            if (boundedPre !== k.pre.time) mapped[i] = { ...k, pre: { ...k.pre, time: boundedPre } };
        }
    }
    return mapped;
};

/** Updates `draft.scenes` while automatically rippling `keyframes`, `starCues`, and `sheenCues` across scene inserts, deletes, reorders, and resizes. */
export const applyScenesWithRipple = (draft: VideoDraft, nextScenes: TimelineScene[]): VideoDraft => {
    const nextKeyframes = rippleKeyframesForScenes(draft.keyframes, draft.scenes, nextScenes);
    const nextStarCues = rippleCuesForScenes(draft.starCues, draft.scenes, nextScenes);
    const nextSheenCues = rippleCuesForScenes(draft.sheenCues, draft.scenes, nextScenes);
    if (nextKeyframes === draft.keyframes && nextStarCues === draft.starCues && nextSheenCues === draft.sheenCues) {
        return { ...draft, scenes: nextScenes };
    }
    return {
        ...draft,
        scenes: nextScenes,
        ...(nextKeyframes !== draft.keyframes ? { keyframes: nextKeyframes } : {}),
        ...(nextStarCues !== draft.starCues ? { starCues: nextStarCues } : {}),
        ...(nextSheenCues !== draft.sheenCues ? { sheenCues: nextSheenCues } : {}),
    };
};

/** Swaps a body scene (`>= storyIdx`) up or down while locking implicit original Story start offsets and rippling keyframes/cues by scene ID. */
export const moveBodyScene = (draft: VideoDraft, fromIdx: number, direction: -1 | 1): VideoDraft => {
    const scenes = draft.scenes || [];
    const { storyIdx } = getTimelineStructure(scenes);
    const toIdx = fromIdx + direction;
    if (storyIdx < 0 || fromIdx < storyIdx || toIdx < storyIdx || toIdx >= scenes.length) return draft;
    if (scenes[fromIdx]?.hidden || scenes[toIdx]?.hidden) return draft;

    const spans = getSceneMediaSpans(scenes);
    const masterDur = getMasterClipDuration(draft);
    const touchesStory = fromIdx === storyIdx || toIdx === storyIdx;
    const freezeMasterOffset = (sc: TimelineScene, idx: number): TimelineScene => {
        if (sc.mediaUrl || sc.hookSourceSceneId || (sc.mediaType || "video") !== "video" || sc.clipStartOffset !== undefined) {
            return sc;
        }
        const rawStart = spans[idx]?.mediaStart ?? 0;
        const safeStart = masterDur > 2 ? clamp(rawStart, 0, masterDur - 2) : Math.max(0, rawStart);
        return { ...sc, clipStartOffset: Math.round(safeStart * 1_000_000) / 1_000_000 };
    };
    const nextScenes = scenes.map((sc, i) => {
        if (touchesStory && i === storyIdx) {
            return freezeMasterOffset(sc, i);
        }
        return sc;
    });
    const moving = nextScenes[fromIdx]!;
    nextScenes[fromIdx] = nextScenes[toIdx]!;
    nextScenes[toIdx] = moving;
    return applyScenesWithRipple(draft, nextScenes);
};

/** NLE ripple-edit for star spin & sheen cues when scenes are inserted, reordered, resized, or quantized. */
export const rippleCuesForScenes = <T extends StarSpinCue>(
    cues: T[] | undefined,
    prevScenes: TimelineScene[] = [],
    nextScenes: TimelineScene[] = []
): T[] | undefined => {
    if (!cues?.length) return cues;
    const rippler = createSceneTimeRippler(prevScenes, nextScenes);
    if (!rippler) return cues;

    const mapped: T[] = [];
    for (const cue of cues) {
        if (!Number.isFinite(cue.time)) continue;
        const nextTime = rippler.mapTimestamp(cue.time, true, false);
        if (nextTime === null) continue;
        mapped.push({ ...cue, time: nextTime });
    }
    mapped.sort((a, b) => a.time - b.time);
    return mapped;
};

/** Materializes the visible-only scene list for export, inlining linked hidden-card media/subtitles and freezing fades/offsets. */
export const materializeVisibleExportScenes = (scenes: readonly TimelineScene[]): TimelineScene[] => {
    if (!scenes.some((s) => s.hidden)) return scenes as TimelineScene[];
    const origScenes = scenes as TimelineScene[];
    const origStruct = getTimelineStructure(origScenes);
    const origSpans = getSceneMediaSpans(origScenes);
    const origAnchored = isSharedReHookScene(origScenes, 1);
    const out: TimelineScene[] = [];
    let prevVisibleOrigIdx = -1;

    for (let origIdx = 0; origIdx < origScenes.length; origIdx++) {
        const orig = origScenes[origIdx]!;
        if (orig.hidden) continue;
        const newIdx = out.length;
        const copy: TimelineScene = { ...orig };
        delete copy.hidden;

        if (!copy.mediaUrl && copy.hookSourceSceneId) {
            const linked = resolveHookLinkedScene(origScenes, copy);
            if (linked?.hidden) {
                copy.mediaUrl = linked.mediaUrl;
                copy.mediaType = linked.mediaType;
                copy.mediaDuration = linked.mediaDuration;
                copy.mediaName = linked.mediaName;
                copy.subtitles = linked.subtitles;
                copy.secondarySubtitles = linked.secondarySubtitles;
                delete copy.hookSourceSceneId;
            }
        }
        if (origIdx === 1 && origAnchored && origScenes[0]?.hidden) {
            copy.title = origScenes[0].title;
            copy.subtitle = origScenes[0].subtitle;
            if (copy.headingStart === undefined && origScenes[0].headingStart !== undefined) copy.headingStart = origScenes[0].headingStart;
            if (copy.headingEnd === undefined && origScenes[0].headingEnd !== undefined) copy.headingEnd = origScenes[0].headingEnd;
            if (copy.headingTransition === undefined && origScenes[0].headingTransition !== undefined) copy.headingTransition = origScenes[0].headingTransition;
            copy.shareHookText = false;
        }
        const origFade = resolveSceneFade(origScenes, origIdx);
        copy.fadeIn = origFade.inEnabled;
        copy.fadeOut = origFade.outEnabled;
        copy.fadeInPreset = origFade.inMode;
        copy.fadeOutPreset = origFade.outMode;
        const needsOffsetStamp = newIdx === 0
            || prevVisibleOrigIdx !== origIdx - 1
            || (origStruct.storyIdx >= 0 && origIdx === origStruct.storyIdx && origStruct.hasPreStoryCut);
        if (needsOffsetStamp && !copy.mediaUrl && (copy.mediaType || "video") === "video" && copy.clipStartOffset === undefined) {
            const origSpan = origSpans[origIdx];
            copy.clipStartOffset = origSpan?.mediaStart ?? 0;
            if (origSpan && origSpan.loopAnchorStart !== origSpan.mediaStart) {
                copy.exportLoopAnchorOffset = origSpan.loopAnchorStart;
            }
        }
        prevVisibleOrigIdx = origIdx;
        out.push(copy);
    }
    return out;
};

/** Resolves the single frame-quantized timeline shared by FFmpeg export, motion sprites, and timeline .SRT export. */
export const resolveQuantizedExportTimeline = (
    draft: VideoDraft,
    fpsInput?: RationalFps,
    maxSceneDuration = EXPORT_MAX_SCENE_DURATION_SEC
) => {
    const nativeFps = fpsInput ?? resolveExportRationalFps(resolveRationalFps(draft));
    const visibleScenes = materializeVisibleExportScenes(draft.scenes || []);
    const grid = getSceneFrameGrid(visibleScenes, nativeFps, maxSceneDuration);
    const rippledKeyframes = rippleKeyframesForScenes(draft.keyframes, draft.scenes || [], grid.quantizedScenes);
    const rippledStarCues = rippleCuesForScenes(draft.starCues, draft.scenes || [], grid.quantizedScenes);
    const rippledSheenCues = rippleCuesForScenes(draft.sheenCues, draft.scenes || [], grid.quantizedScenes);
    const exportDraft: VideoDraft = {
        ...draft,
        scenes: grid.quantizedScenes,
        keyframes: rippledKeyframes,
        starCues: rippledStarCues,
        sheenCues: rippledSheenCues,
    };
    return {
        fps: nativeFps,
        fpsFloat: rationalToFloat(nativeFps),
        entries: grid.entries,
        quantizedScenes: grid.quantizedScenes,
        bounds: grid.bounds,
        totalFrames: grid.totalFrames,
        totalDuration: grid.totalDuration,
        exportDraft,
    };
};

export interface BodyMediaSlice {
    timelineStart: number;
    timelineEnd: number;
    mediaStart: number;
    mediaEnd: number;
    /** Present when this slice belongs to a custom uploaded video card (`scene.id`) rather than Master. */
    sourceSceneId?: string;
}

export interface HookDragTarget {
    offset: number;
    sourceSceneId?: string;
}

export interface MappedHookSpan {
    timelineStart: number;
    visibleDuration: number;
    inRange: boolean;
}

const areSlicesContiguous = (prev: BodyMediaSlice, next: BodyMediaSlice): boolean =>
    (prev.sourceSceneId ?? undefined) === (next.sourceSceneId ?? undefined)
    && Math.abs(next.timelineStart - prev.timelineEnd) <= 0.05
    && Math.abs(next.mediaStart - prev.mediaEnd) <= 0.05;

/** Generates clean editorial labels / helpers for scene heading & subheading timing. */
export const HEADING_ENTER_DUR_SEC = 0.38;
export const HEADING_EXIT_DUR_SEC = 0.42;
export const HEADING_ENTER_OFFSET_PX = 14;
export const HEADING_EXIT_OFFSET_PX = -10;

export interface ResolvedHeadingTiming {
    isTimed: boolean;
    hasCustomStart: boolean;
    hasCustomEnd: boolean;
    start: number;
    end: number;
    style: HeadingTransitionStyle;
    inDur: number;
    outDur: number;
}

export interface MutableHeadingPresence {
    opacity: number;
    translateY: number;
    visible: boolean;
}

/** Resolves clamped per-scene heading & subheading timing bounds and transition durations (`FULL CARD` when untimed). */
export const resolveSceneHeadingTiming = (
    scene: Pick<TimelineScene, "duration" | "headingStart" | "headingEnd" | "headingTransition"> | null | undefined
): ResolvedHeadingTiming => {
    const sceneDur = safePosDur(scene?.duration, 4);
    const rawStart = typeof scene?.headingStart === "number" && Number.isFinite(scene.headingStart) && scene.headingStart > 0.01
        ? scene.headingStart
        : 0;
    const rawEnd = typeof scene?.headingEnd === "number" && Number.isFinite(scene.headingEnd) && scene.headingEnd > 0
        ? scene.headingEnd
        : undefined;
    const start = clamp(rawStart, 0, Math.max(0, sceneDur - 0.1));
    const end = rawEnd !== undefined ? clamp(rawEnd, start + 0.1, sceneDur) : sceneDur;
    const hasCustomStart = start > 0.01;
    const hasCustomEnd = rawEnd !== undefined && end < sceneDur - 0.01;
    const isTimed = hasCustomStart || hasCustomEnd;
    const style: HeadingTransitionStyle = scene?.headingTransition === "dissolve" || scene?.headingTransition === "cut"
        ? scene.headingTransition
        : "lift";
    const visibleDur = Math.max(0.1, end - start);
    const inDur = hasCustomStart && style !== "cut" ? Math.min(HEADING_ENTER_DUR_SEC, visibleDur * 0.45) : 0;
    const outDur = hasCustomEnd && style !== "cut" ? Math.min(HEADING_EXIT_DUR_SEC, visibleDur * 0.45) : 0;
    return { isTimed, hasCustomStart, hasCustomEnd, start, end, style, inDur, outDur };
};

/** Zero-allocation 120Hz evaluator writing editorial lift / dissolve / cut opacity & Y offset into `out`. */
export const evaluateHeadingPresenceInto = (
    timing: ResolvedHeadingTiming,
    localTime: number,
    out: MutableHeadingPresence
): MutableHeadingPresence => {
    if (!timing.isTimed) {
        out.opacity = 1;
        out.translateY = 0;
        out.visible = true;
        return out;
    }
    const t = Number.isFinite(localTime) ? localTime : 0;
    if (t < timing.start) {
        out.opacity = 0;
        out.translateY = timing.style === "lift" ? HEADING_ENTER_OFFSET_PX : 0;
        out.visible = false;
        return out;
    }
    if (timing.hasCustomEnd && t >= timing.end) {
        out.opacity = 0;
        out.translateY = timing.style === "lift" ? HEADING_EXIT_OFFSET_PX : 0;
        out.visible = false;
        return out;
    }
    if (timing.inDur > 0 && t < timing.start + timing.inDur) {
        const p = clamp((t - timing.start) / timing.inDur, 0, 1);
        const inv = 1 - p;
        out.opacity = p;
        out.translateY = timing.style === "lift" ? HEADING_ENTER_OFFSET_PX * inv * inv * inv : 0;
        out.visible = true;
        return out;
    }
    if (timing.outDur > 0 && t > timing.end - timing.outDur) {
        const p = clamp((t - (timing.end - timing.outDur)) / timing.outDur, 0, 1);
        out.opacity = 1 - p;
        out.translateY = timing.style === "lift" ? HEADING_EXIT_OFFSET_PX * ((1 - Math.cos(p * Math.PI)) / 2) : 0;
        out.visible = true;
        return out;
    }
    out.opacity = 1;
    out.translateY = 0;
    out.visible = true;
    return out;
};

/** Evaluates per-scene heading opacity & vertical lift offset (`px`) at `localTime` (seconds within the card). */
export const evaluateHeadingPresence = (
    scene: Pick<TimelineScene, "duration" | "headingStart" | "headingEnd" | "headingTransition"> | null | undefined,
    localTime: number
): MutableHeadingPresence => evaluateHeadingPresenceInto(resolveSceneHeadingTiming(scene), localTime, { opacity: 1, translateY: 0, visible: true });

const formatCompactSec = (sec: number): string => {
    const r = Math.round(sec * 10) / 10;
    return Number.isInteger(r) ? String(r) : r.toFixed(1);
};

/** Formats a compact human-readable label for a scene's heading window (`"FULL"`, `"0–4.5s"`, `"0.5–4.5s"`, `"1.2s→END"`). */
export const formatHeadingTimingLabel = (
    scene: Pick<TimelineScene, "duration" | "headingStart" | "headingEnd" | "headingTransition"> | null | undefined
): string => {
    const t = resolveSceneHeadingTiming(scene);
    if (!t.isTimed) return "FULL";
    const startStr = formatCompactSec(t.start);
    if (t.hasCustomStart && !t.hasCustomEnd) return `${startStr}s→END`;
    return `${startStr}–${formatCompactSec(t.end)}s`;
};

const MAX_WRAP_SLICES = 256;

/** Appends wrapped timeline-to-media slices for a scene interval over a finite `masterDuration`. */
export const buildWrappedMediaSlices = (
    timelineStart: number,
    duration: number,
    initialMedia: number,
    masterDuration: number,
    loopStart: number,
    out: BodyMediaSlice[] = [],
    sourceSceneId?: string
): BodyMediaSlice[] => {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(masterDuration) || masterDuration <= 0) return out;
    let cursorT = timelineStart;
    let remaining = duration;
    let curMedia = initialMedia;
    let guard = 0;
    while (remaining > 0.0005 && ++guard <= MAX_WRAP_SLICES) {
        const take = Math.min(remaining, Math.max(0.001, masterDuration - curMedia));
        out.push({
            timelineStart: cursorT,
            timelineEnd: cursorT + take,
            mediaStart: curMedia,
            mediaEnd: curMedia + take,
            ...(sourceSceneId ? { sourceSceneId } : {}),
        });
        cursorT += take;
        remaining -= take;
        curMedia = loopStart;
    }
    return out;
};

/** Builds timeline-to-media slices across all body video scenes (Master and custom uploaded angles), excluding Hook, Re-Hook, and still photos. */
export const getBodyMediaSlices = (scenes: TimelineScene[] = [], clipDuration = 0): BodyMediaSlice[] => {
    const { storyIdx, preStoryDur } = getTimelineStructure(scenes);
    if (storyIdx < 0) return [];
    const spans = getSceneMediaSpans(scenes);
    const masterDur = safeNonNeg(clipDuration);
    const slices: BodyMediaSlice[] = [];

    for (let i = storyIdx; i < scenes.length; i++) {
        const sc = scenes[i]!;
        const sp = spans[i];
        if (sc.hidden || !sp || sp.hidden || sp.duration <= 0 || (sc.mediaType || "video") !== "video") continue;
        if (sc.mediaUrl) {
            const customDur = safeNonNeg(sc.mediaDuration);
            const rawStart = safeNonNeg(sc.clipStartOffset);
            if (customDur > 0) {
                const initCustom = rawStart % Math.max(0.05, customDur);
                buildWrappedMediaSlices(sp.start, sp.duration, initCustom, customDur, initCustom, slices, sc.id);
            } else {
                slices.push({
                    timelineStart: sp.start,
                    timelineEnd: sp.end,
                    mediaStart: rawStart,
                    mediaEnd: rawStart + sp.duration,
                    sourceSceneId: sc.id,
                });
            }
            continue;
        }
        if (masterDur <= 0) {
            slices.push({ timelineStart: sp.start, timelineEnd: sp.end, mediaStart: sp.mediaStart, mediaEnd: sp.mediaStart + sp.duration });
            continue;
        }
        const loopStart = sp.start >= preStoryDur && sp.loopAnchorStart > 0 && sp.loopAnchorStart < masterDur - 0.05
            ? sp.loopAnchorStart
            : 0;
        const initMedia = wrapMediaToLoopAnchor(Math.max(0, sp.mediaStart), masterDur, loopStart);
        buildWrappedMediaSlices(sp.start, sp.duration, initMedia, masterDur, loopStart, slices);
    }
    return slices;
};

/** Maps a Hook/Re-Hook source offset (on Master or `sourceSceneId`) onto body timeline coordinates; parks cleanly at nearest matching edge if out of range. */
export const mapSourceOffsetToBodyTimeline = (
    slices: readonly BodyMediaSlice[],
    sourceOffset: number,
    spanDuration: number,
    sourceSceneId?: string
): MappedHookSpan | null => {
    const matching = sourceSceneId
        ? slices.filter((sl) => sl.sourceSceneId === sourceSceneId)
        : slices.filter((sl) => !sl.sourceSceneId);
    if (!matching.length) return null;
    const safeOffset = safeNonNeg(sourceOffset);
    const safeSpan = safeNonNeg(spanDuration);

    let strictIdx = -1;
    let looseIdx = -1;
    let bestDist = Infinity;
    let bestTimeline = matching[0]!.timelineStart;
    for (let i = 0; i < matching.length; i++) {
        const sl = matching[i]!;
        if (strictIdx < 0 && safeOffset >= sl.mediaStart - 0.001 && safeOffset < sl.mediaEnd - 0.001) {
            strictIdx = i;
            break;
        }
        if (looseIdx < 0 && safeOffset >= sl.mediaStart - 0.001 && safeOffset <= sl.mediaEnd + 0.001) looseIdx = i;
        const dStart = Math.abs(safeOffset - sl.mediaStart);
        if (dStart < bestDist) { bestDist = dStart; bestTimeline = sl.timelineStart; }
        const dEnd = Math.abs(safeOffset - sl.mediaEnd);
        if (dEnd < bestDist) { bestDist = dEnd; bestTimeline = sl.timelineEnd; }
    }

    const matchIdx = strictIdx >= 0 ? strictIdx : looseIdx;
    if (matchIdx < 0) return { timelineStart: bestTimeline, visibleDuration: 0, inRange: false };

    const sl = matching[matchIdx]!;
    const clampedMedia = clamp(safeOffset, sl.mediaStart, sl.mediaEnd);
    const timelineStart = sl.timelineStart + (clampedMedia - sl.mediaStart);
    let visibleDuration = Math.min(safeSpan, Math.max(0, sl.mediaEnd - clampedMedia));
    let prev = sl;
    for (let i = matchIdx + 1; i < matching.length && visibleDuration < safeSpan - 0.0005; i++) {
        const next = matching[i]!;
        if (!areSlicesContiguous(prev, next)) break;
        visibleDuration += Math.min(safeSpan - visibleDuration, next.mediaEnd - next.mediaStart);
        prev = next;
    }
    return { timelineStart, visibleDuration, inRange: true };
};

/** Maps a timeline drag coordinate onto either Master or a custom-uploaded body video card (`offset` + optional `sourceSceneId`). */
export const mapBodyTimelineToHookTarget = (
    slices: readonly BodyMediaSlice[],
    timelineTime: number,
    masterMaxOffset: number,
    spanDuration = 0,
    fps?: RationalFps,
    scenes?: readonly TimelineScene[]
): HookDragTarget | null => {
    if (!slices.length) return null;
    const safeMasterMax = safeNonNeg(masterMaxOffset);
    const safeSpan = safeNonNeg(spanDuration);
    const first = slices[0]!;
    const last = slices[slices.length - 1]!;

    let tailStartIdx = slices.length - 1;
    while (tailStartIdx > 0 && areSlicesContiguous(slices[tailStartIdx - 1]!, slices[tailStartIdx]!)) {
        tailStartIdx--;
    }
    const lastCustomDur = last.sourceSceneId
        ? safeNonNeg(scenes?.find((s) => s.id === last.sourceSceneId)?.mediaDuration)
        : 0;
    const maxDragTimeline = !last.sourceSceneId || lastCustomDur > 0
        ? Math.max(slices[tailStartIdx]!.timelineStart, last.timelineEnd - (last.sourceSceneId ? Math.min(safeSpan, Math.max(0, lastCustomDur - slices[tailStartIdx]!.mediaStart)) : safeSpan))
        : last.timelineEnd;
    const clampedT = clamp(finiteOr(timelineTime, first.timelineStart), first.timelineStart, maxDragTimeline);

    let activeSlice = first;
    let rawMedia = first.mediaStart;
    for (let i = 0; i < slices.length; i++) {
        const sl = slices[i]!;
        if (clampedT >= sl.timelineStart && clampedT <= sl.timelineEnd) {
            activeSlice = sl;
            rawMedia = sl.mediaStart + (clampedT - sl.timelineStart);
            break;
        }
        const next = slices[i + 1];
        if (next && clampedT > sl.timelineEnd && clampedT < next.timelineStart) {
            const pickLeft = clampedT - sl.timelineEnd <= next.timelineStart - clampedT;
            activeSlice = pickLeft ? sl : next;
            rawMedia = pickLeft ? sl.mediaEnd : next.mediaStart;
            break;
        }
    }

    const snapped = fps ? quantizeToFrame(rawMedia, fps) : Math.round(rawMedia * 100) / 100;
    if (activeSlice.sourceSceneId) {
        const customDur = safeNonNeg(scenes?.find((s) => s.id === activeSlice.sourceSceneId)?.mediaDuration);
        const customMax = customDur > 0 ? Math.max(0, customDur - safeSpan) : Math.max(0, snapped);
        return {
            offset: clamp(snapped, 0, customMax),
            sourceSceneId: activeSlice.sourceSceneId,
        };
    }
    return { offset: clamp(snapped, 0, safeMasterMax) };
};

/** Maps a master-timeline drag coordinate onto the live source-media offset playing at that body position. */
export const mapBodyTimelineToSourceOffset = (
    slices: readonly BodyMediaSlice[],
    timelineTime: number,
    maxOffset: number,
    spanDuration = 0,
    fps?: RationalFps
): number | null => {
    const masterOnly = slices.filter((sl) => !sl.sourceSceneId);
    const target = mapBodyTimelineToHookTarget(masterOnly.length ? masterOnly : slices, timelineTime, maxOffset, spanDuration, fps);
    return target ? target.offset : null;
};
