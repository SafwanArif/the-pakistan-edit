import { type Draft, type SlideAsset, type TimelineScene, type VideoDraft, DEFAULT_OUTRO_PROMPT, getActiveSceneAtTime, isSharedReHookScene } from "@/types/news";

type CoreField = "headline" | "category" | "summary" | "image" | "imageCredit" | "sourceName" | "sourcePrefix" | "creditPrefix";
type ExtraSlideField = "heading" | "content" | "source" | "sourcePrefix";
type SlideAssetField = keyof SlideAsset;

const CORE_FIELDS = new Set<string>(["headline", "category", "summary", "image", "imageCredit", "sourceName", "sourcePrefix", "creditPrefix"]);
const SLIDE_ASSET_FIELDS = new Set<string>(["image", "imageWidth", "imageHeight", "imageCredit", "creditPrefix", "imageZoom", "imagePosX", "imagePosY", "imagePosY_Square", "snapMode", "scrim"]);
const EXTRA_SLIDE_PATH_RE = /^extra-([a-zA-Z]+)-(\d+)$/;
const SLIDE_ASSET_PATH_RE = /^slide-(\d+)-([a-zA-Z_]+)$/;
const VIDEO_PREFIX_RE = /^video-/;

const EXTRA_FIELD_KEY: Record<ExtraSlideField, "heading" | "content" | "sourceName" | "sourcePrefix"> = {
    heading: "heading",
    content: "content",
    source: "sourceName",
    sourcePrefix: "sourcePrefix",
};

type DraftPath = CoreField | `extra-${ExtraSlideField}-${number}` | `slide-${number}-${SlideAssetField}` | string;

const normalizeSlideNum = (n: number): number | null =>
    Number.isFinite(n) && n >= 1 ? Math.trunc(n) : null;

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

type ParsedDraftPath =
    | { kind: "core"; field: keyof Draft }
    | { kind: "extra"; prop: "heading" | "content" | "sourceName" | "sourcePrefix"; index: number }
    | { kind: "slide"; slideNum: number; field: SlideAssetField }
    | null;

const parseDraftPath = (path: DraftPath): ParsedDraftPath => {
    if (!path) return null;
    if (CORE_FIELDS.has(path)) return { kind: "core", field: path as keyof Draft };
    const extraMatch = path.match(EXTRA_SLIDE_PATH_RE);
    if (extraMatch && Object.hasOwn(EXTRA_FIELD_KEY, extraMatch[1]!)) {
        return { kind: "extra", prop: EXTRA_FIELD_KEY[extraMatch[1]! as ExtraSlideField], index: parseInt(extraMatch[2]!, 10) };
    }
    const slideMatch = path.match(SLIDE_ASSET_PATH_RE);
    if (slideMatch) {
        const slideNum = normalizeSlideNum(parseInt(slideMatch[1]!, 10));
        const field = slideMatch[2]!;
        if (slideNum !== null && SLIDE_ASSET_FIELDS.has(field)) return { kind: "slide", slideNum, field: field as SlideAssetField };
    }
    return null;
};

/** Resolves and immutably updates structured paths within the Carousel Draft model. */
export const DraftResolver = {
    get: (path: DraftPath, draft: Draft): string | number | undefined => {
        const parsed = parseDraftPath(path);
        if (!parsed) return "";
        if (parsed.kind === "core") return (draft[parsed.field] as string | number | undefined) ?? "";
        if (parsed.kind === "extra") {
            const slide = draft.extraSlides?.[parsed.index];
            if (!slide) return "";
            return parsed.prop === "sourcePrefix" ? (slide.sourcePrefix || "SOURCE:") : (slide[parsed.prop] ?? "");
        }
        if (parsed.slideNum === 1) return (draft[parsed.field as keyof Draft] as string | number | undefined) ?? "";
        return (draft.slideAssets?.[parsed.slideNum]?.[parsed.field] as string | number | undefined) ?? "";
    },

    set: (path: DraftPath, value: string | number, draft: Draft): Draft => {
        const parsed = parseDraftPath(path);
        if (!parsed) return draft;
        if (parsed.kind === "core") return { ...draft, [parsed.field]: value };
        if (parsed.kind === "extra") {
            const extraSlides = [...(draft.extraSlides || [])];
            if (parsed.index < 0 || parsed.index > extraSlides.length) return draft;
            extraSlides[parsed.index] = { ...(extraSlides[parsed.index] || { heading: "", content: "" }), [parsed.prop]: value as string };
            return { ...draft, extraSlides };
        }
        return DraftResolver.patchSlide(parsed.slideNum, { [parsed.field]: value } as Partial<SlideAsset>, draft);
    },

    /** Atomically patches multiple asset/framing fields for a single Carousel slide in one immutable update. */
    patchSlide: (slideNum: number, patch: Partial<SlideAsset>, draft: Draft): Draft => {
        const safeSlide = normalizeSlideNum(slideNum);
        if (safeSlide === null) return draft;
        if (safeSlide === 1) return { ...draft, ...patch };
        return {
            ...draft,
            slideAssets: {
                ...(draft.slideAssets || {}),
                [safeSlide]: { ...(draft.slideAssets?.[safeSlide] || {}), ...patch },
            },
        };
    },
};

/** Resolves effective per-slide asset and focal properties with Slide 1 fallback inheritance (`P127`). */
export const getEffectiveSlideAsset = (step: number, draft: Draft): SlideAsset => {
    const safeStep = normalizeSlideNum(step) ?? 1;
    const asset: SlideAsset = safeStep === 1 ? {} : { ...draft.slideAssets?.[safeStep] };

    if (!asset.image) {
        asset.image = draft.image;
        asset.imageWidth = draft.imageWidth;
        asset.imageHeight = draft.imageHeight;
    }

    asset.imageCredit = asset.imageCredit ?? draft.imageCredit;
    asset.creditPrefix = asset.creditPrefix ?? draft.creditPrefix;
    asset.imageZoom = asset.imageZoom ?? draft.imageZoom;
    asset.imagePosX = asset.imagePosX ?? draft.imagePosX;
    asset.imagePosY = asset.imagePosY ?? draft.imagePosY;
    asset.imagePosY_Square = asset.imagePosY_Square ?? draft.imagePosY_Square;
    asset.snapMode = asset.snapMode ?? draft.snapMode;
    asset.scrim = asset.scrim ?? draft.scrim;
    return asset;
};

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
