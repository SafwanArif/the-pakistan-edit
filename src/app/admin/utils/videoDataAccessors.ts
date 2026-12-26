import { DEFAULT_OUTRO_PROMPT, getActiveSceneAtTime, isSharedReHookScene, type TimelineScene, type VideoDraft } from "@/types/news";

const VIDEO_PREFIX_RE = /^video-/;

const patchSceneAt = (
    draft: VideoDraft,
    index: number,
    patch: Partial<TimelineScene>,
    rootPatch?: Partial<VideoDraft>
): VideoDraft => {
    const scenes = [...(draft.scenes || [])];
    if (scenes[index]) scenes[index] = { ...scenes[index]!, ...patch };
    return { ...draft, scenes, ...rootPatch };
};

const patchSceneFieldOrRoot = (
    draft: VideoDraft,
    scene: TimelineScene | null | undefined,
    sceneIndex: number,
    field: "sourceName" | "creditName",
    value: string
): VideoDraft =>
    scene?.[field]
        ? patchSceneAt(draft, sceneIndex, { [field]: value }, sceneIndex === 0 ? { [field]: value } : undefined)
        : { ...draft, [field]: value };

/** Resolves and immutably updates scene-aware fields within the VideoDraft model. */
export const VideoDraftResolver = {
    get: (path: string, draft: VideoDraft, currentTime = 0): string => {
        if (!path) return "";
        const cleanPath = path.replace(VIDEO_PREFIX_RE, "");
        const safeTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
        const { scene, sceneIndex, isOutro } = getActiveSceneAtTime(draft, safeTime);
        const textScene = isSharedReHookScene(draft.scenes, sceneIndex) ? (draft.scenes?.[0] ?? scene) : scene;

        if (cleanPath === "category") return draft.category ?? "";
        if (cleanPath === "headline") return isOutro ? (draft.outroCta ?? "") : (textScene ? textScene.title : (draft.headline ?? ""));
        if (cleanPath === "subtitle") return isOutro ? (draft.outroPrompt ?? DEFAULT_OUTRO_PROMPT) : (textScene ? (textScene.subtitle ?? "") : (draft.subtitle ?? ""));
        if (cleanPath === "sourceName") return scene?.sourceName || (draft.sourceName ?? "");
        if (cleanPath === "creditName") return scene?.creditName || (draft.creditName ?? "");
        if (cleanPath === "outroCta") return draft.outroCta ?? "";
        return "";
    },

    set: (path: string, value: string, draft: VideoDraft, currentTime = 0): VideoDraft => {
        const cleanPath = path.replace(VIDEO_PREFIX_RE, "");
        const safeTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
        const { scene, sceneIndex, isOutro } = getActiveSceneAtTime(draft, safeTime);

        if (cleanPath === "category") return { ...draft, category: value };
        if (cleanPath === "outroCta") return { ...draft, outroCta: value };
        if (cleanPath === "headline") {
            if (isOutro) return { ...draft, outroCta: value };
            const targetIdx = isSharedReHookScene(draft.scenes, sceneIndex) ? 0 : sceneIndex;
            if (targetIdx < 0) return { ...draft, headline: value };
            return patchSceneAt(draft, targetIdx, { title: value }, targetIdx === 0 ? { headline: value } : undefined);
        }
        if (cleanPath === "subtitle") {
            if (isOutro) return { ...draft, outroPrompt: value };
            const targetIdx = isSharedReHookScene(draft.scenes, sceneIndex) ? 0 : sceneIndex;
            if (targetIdx < 0) return { ...draft, subtitle: value };
            return patchSceneAt(draft, targetIdx, { subtitle: value }, targetIdx === 0 ? { subtitle: value } : undefined);
        }
        if (cleanPath === "sourceName" || cleanPath === "creditName") {
            return patchSceneFieldOrRoot(draft, scene, sceneIndex, cleanPath, value);
        }
        return draft;
    },
};
