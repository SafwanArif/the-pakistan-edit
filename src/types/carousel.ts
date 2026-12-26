export type HeadingScrimMode = "off" | "soft" | "deep";
export const DEFAULT_HEADING_SCRIM: HeadingScrimMode = "soft";

export const resolveHeadingScrim = (mode?: HeadingScrimMode): HeadingScrimMode =>
    mode === "off" || mode === "deep" ? mode : DEFAULT_HEADING_SCRIM;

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
        for (let i = draft.extraSlides.length - 1; i >= 0; i--) {
            const slide = draft.extraSlides[i];
            if (slide?.content?.trim() || slide?.heading?.trim()) return Math.max(count, i + 3);
        }
    }
    return count;
};
