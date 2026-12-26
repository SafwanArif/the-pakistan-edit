export type HeadingScrimMode = "off" | "soft" | "deep";
export const DEFAULT_HEADING_SCRIM: HeadingScrimMode = "soft";

export const resolveHeadingScrim = (mode?: HeadingScrimMode): HeadingScrimMode =>
    mode === "off" || mode === "deep" ? mode : DEFAULT_HEADING_SCRIM;

export const HEADING_SCRIM_OPTIONS: readonly { mode: HeadingScrimMode; label: string; title: string }[] = [
    { mode: "off", label: "OFF", title: "No scrim behind heading" },
    { mode: "soft", label: "SOFT", title: "Soft scrim behind heading (default)" },
    { mode: "deep", label: "DEEP", title: "Deep scrim for bright/white backgrounds" },
];

export interface SlideAsset {
    image?: string;
    imagePosX?: number;
    imagePosY?: number;
    imagePosY_Square?: number;
    imageZoom?: number;
    snapMode?: "height" | "width" | "grid";
    scrim?: HeadingScrimMode;
    imageWidth?: number;
    imageHeight?: number;
    imageCredit?: string;
    creditPrefix?: string;
}

export interface Draft extends SlideAsset {
    headline: string;
    category: string;
    summary?: string;
    sourceName?: string;
    sourcePrefix?: string;
    extraSlides: { heading: string; content: string; sourceName?: string; sourcePrefix?: string }[];
    slideAssets?: Record<number, SlideAsset>;
}

export type PostMode = "carousel" | "video";

export const createDefaultDraft = (): Draft => ({
    headline: "", category: "ECONOMY", summary: "", sourceName: "", sourcePrefix: "SOURCE:",
    image: "", imagePosX: 50, imagePosY: 50, imageZoom: 100, snapMode: "height",
    imageCredit: "", creditPrefix: "PHOTO:",
    extraSlides: [{ heading: "", content: "", sourceName: "", sourcePrefix: "SOURCE:" }],
    slideAssets: {},
});

export const getSlideCount = (draft: Draft): number => {
    const count = draft.summary?.trim() ? 2 : 1;
    if (Array.isArray(draft.extraSlides)) {
        const lastIdx = draft.extraSlides.findLastIndex((s) => Boolean(s?.content?.trim() || s?.heading?.trim()));
        if (lastIdx >= 0) return Math.max(count, lastIdx + 3);
    }
    return count;
};
