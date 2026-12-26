import { VIDEO_FORMAT_CONFIGS } from "@/config/omnichannel";
import type { HeadingScrimMode } from "@/types/carousel";
import { clamp, evaluateSceneTransition, getActiveSourceCrop, getHeadingOffsetBounds, getTopBoxOffsetY, type DetectedCropRect, type VideoAspectRatio, type VideoDraft, type VideoFraming, type VideoHeadlinePreset } from "@/types/news";

export interface AmbientCropRect { xFrac: number; wFrac: number; yFrac: number; hFrac: number; }
export interface ActiveCropMediaBox { left: number; top: number; width: number; height: number; originX: number; originY: number; }
export interface AmbientVisibilityState { topVisible: boolean; botVisible: boolean; }
export interface Frame45Layout { H_cont: number; effScale: number; containerH: number; panX: number; topY: number; mediaY: number; botInset: number; }
export interface FullBleedLayout { coverW: number; coverH: number; finalScale: number; panX: number; panY: number; }
interface CardDimensions { width: number; height: number; }

export const PROGRESS_BAR_HEIGHT_PX = 4;

/** Computes vertical Y (px) for the 4px gold progress bar: top on 9:16, directly below footage on 4:5 (unless pinned to canvas), bottom on 16:9/Outro. */
export const computeProgressBarY = (
    is916: boolean,
    is45: boolean,
    isOutro: boolean,
    canvasHeight: number,
    topY = 0,
    containerH = canvasHeight,
    pinToCanvasBottom = false
): number => {
    if (is916) return 0;
    const bottomDock = Math.max(0, canvasHeight - PROGRESS_BAR_HEIGHT_PX);
    if (!is45 || isOutro || pinToCanvasBottom) return bottomDock;
    return clamp(topY + containerH, 0, bottomDock);
};

export const sanitizeAspect = (aspect: number): number => (Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9);

/** Resolves initial post-rotation aspect from active crop or `sourceMediaInfo` (`P208`). */
export const getInitialMediaAspect = (draft: Pick<VideoDraft, 'sourceMediaInfo' | 'cropBlackBars' | 'cropBarTrim'>): number => {
    const activeCrop = getActiveSourceCrop(draft);
    if (activeCrop) return sanitizeAspect(activeCrop.width / activeCrop.height);
    const info = draft.sourceMediaInfo;
    return info && info.width > 0 && info.height > 0 ? sanitizeAspect(info.width / info.height) : 16 / 9;
};

/** Resolves initial media aspect for a specific scene, preferring custom/linked scene dims over master media. */
export const getSceneInitialMediaAspect = (
    draft: Pick<VideoDraft, 'videoUrl' | 'sourceMediaInfo' | 'cropBlackBars' | 'cropBarTrim'>,
    resolvedMedia: { mediaUrl?: string; linkedScene?: { mediaWidth?: number; mediaHeight?: number } },
    scene?: { mediaWidth?: number; mediaHeight?: number } | null
): number => {
    const isMaster = !resolvedMedia.mediaUrl || resolvedMedia.mediaUrl === draft.videoUrl;
    if (isMaster) return getInitialMediaAspect(draft);
    const w = resolvedMedia.linkedScene?.mediaWidth ?? scene?.mediaWidth;
    const h = resolvedMedia.linkedScene?.mediaHeight ?? scene?.mediaHeight;
    if (typeof w === "number" && typeof h === "number" && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        return sanitizeAspect(w / h);
    }
    return getInitialMediaAspect({ sourceMediaInfo: draft.sourceMediaInfo, cropBlackBars: false });
};

/** Computes un-scaled CSS box geometry & transformOrigin so `activeCrop` fills `[targetLeft, targetTop, targetWidth, targetHeight]` cleanly. */
export const computeActiveCropMediaBox = (
    targetLeft: number,
    targetTop: number,
    targetWidth: number,
    targetHeight: number,
    anchorCanvasX: number,
    anchorCanvasY: number,
    srcWidth: number,
    srcHeight: number,
    crop?: DetectedCropRect
): ActiveCropMediaBox => {
    if (
        !crop
        || !Number.isFinite(srcWidth) || !Number.isFinite(srcHeight)
        || !Number.isFinite(crop.x) || !Number.isFinite(crop.y)
        || !Number.isFinite(crop.width) || !Number.isFinite(crop.height)
        || srcWidth <= 0 || srcHeight <= 0 || crop.width <= 0 || crop.height <= 0
    ) {
        return {
            left: targetLeft,
            top: targetTop,
            width: targetWidth,
            height: targetHeight,
            originX: anchorCanvasX - targetLeft,
            originY: anchorCanvasY - targetTop,
        };
    }
    const width = targetWidth * (srcWidth / crop.width);
    const height = targetHeight * (srcHeight / crop.height);
    const left = targetLeft - (crop.x / crop.width) * targetWidth;
    const top = targetTop - (crop.y / crop.height) * targetHeight;
    return {
        left,
        top,
        width,
        height,
        originX: anchorCanvasX - left,
        originY: anchorCanvasY - top,
    };
};

/** Evaluates linear gain with transition breath-dip clamped to `[0, 1]`. */
export const computeEffectiveVolume = (draft: VideoDraft, timelineTime: number): number =>
    clamp((draft.volume ?? 1) * evaluateSceneTransition(draft, timelineTime).audioGain, 0, 1);

export const computeKenBurnsMul = (isImage: boolean, time: number, sceneStart: number, sceneDuration: number): number => {
    if (!isImage) return 1;
    const elapsed = Number.isFinite(time) && Number.isFinite(sceneStart) ? time - sceneStart : 0;
    return 1 + 0.04 * clamp(elapsed / (Number.isFinite(sceneDuration) ? Math.max(sceneDuration, 0.1) : 0.1), 0, 1);
};

/** Computes 4:5 letterbox container height (`hContain..canvasH`) for `zoom` (`0..100` interpolates Contain->Fill). */
export const compute45BoxHeight = (zoom: number | undefined, canvasH: number, hContain: number): number =>
    Math.min(canvasH, hContain + (clamp(Number.isFinite(zoom) ? zoom! : 0, 0, 100) / 100) * (canvasH - hContain));

/** Computes 4:5 effective media scale (`>= 1.0`) across `0%..100%` (Contain->Fill) and `100%..200%` (Punch-in). */
export const compute45EffScale = (zoom: number | undefined, scaleFill: number): number => {
    const z = clamp(Number.isFinite(zoom) ? zoom! : 0, 0, 200);
    return (1.0 + (Math.min(100, z) / 100) * (scaleFill - 1.0)) * (z > 100 ? z / 100 : 1);
};

/** Single zero-allocation 4:5 Contain/Fill/Punch framing engine shared 1:1 between React & 120Hz `rAF` PLL. */
export const compute45FrameLayout = (
    dimensions: CardDimensions,
    aspect: number,
    framing: Partial<VideoFraming>,
    kenBurnsMul = 1,
    out?: Frame45Layout
): Frame45Layout => {
    const r = sanitizeAspect(aspect);
    const H_cont = Math.min(dimensions.height, dimensions.width / r);
    const coverH = Math.max(H_cont, dimensions.width / r);
    const scaleFill = Math.max(1.0, dimensions.height / H_cont);
    const kb = Number.isFinite(kenBurnsMul) && kenBurnsMul > 0 ? kenBurnsMul : 1;
    const effScale = compute45EffScale(framing.zoom, scaleFill) * kb;
    const containerH = compute45BoxHeight(framing.zoom, dimensions.height, H_cont);
    const posX = clamp(Number.isFinite(framing.posX) ? framing.posX! : 50, 0, 100);
    const panX = (0.5 - posX / 100) * (effScale - 1) * dimensions.width;
    const topY = getTopBoxOffsetY(framing.posY, dimensions.height, containerH);
    const panYNorm = clamp(Number.isFinite(framing.panY) ? framing.panY! / 100 : 0.5, 0, 1);
    const mediaY = topY - Math.max(0, coverH * effScale - containerH) * panYNorm;
    const botInset = Math.max(0, dimensions.height - topY - containerH);
    const target = out ?? { H_cont: 0, effScale: 1, containerH: 0, panX: 0, topY: 0, mediaY: 0, botInset: 0 };
    target.H_cont = H_cont;
    target.effScale = effScale;
    target.containerH = containerH;
    target.panX = panX;
    target.topY = topY;
    target.mediaY = mediaY;
    target.botInset = botInset;
    return target;
};

export const computeAmbientCropInto = (
    dimensions: CardDimensions,
    H_cont: number,
    containerH: number,
    effScale: number,
    panX: number,
    out: AmbientCropRect,
    panY = 50
): AmbientCropRect => {
    if (effScale <= 1) {
        out.xFrac = 0; out.wFrac = 1; out.yFrac = 0; out.hFrac = 1;
        return out;
    }
    const wFrac = Math.min(1, 1 / effScale);
    const hFrac = Math.min(1, containerH / Math.max(1, H_cont * effScale));
    out.xFrac = clamp(0.5 - panX / (dimensions.width * effScale) - wFrac / 2, 0, 1 - wFrac);
    out.wFrac = wFrac;
    out.yFrac = (1 - hFrac) * clamp(panY / 100, 0, 1);
    out.hFrac = hFrac;
    return out;
};

export const computeFullBleedLayout = (
    dimensions: CardDimensions,
    aspect: number,
    framing: Partial<VideoFraming>,
    kenBurnsMul = 1,
    out?: FullBleedLayout
): FullBleedLayout => {
    const r = sanitizeAspect(aspect);
    const kb = Number.isFinite(kenBurnsMul) && kenBurnsMul > 0 ? kenBurnsMul : 1;
    const zoom = clamp(Number.isFinite(framing.zoom) ? framing.zoom! : 100, 0, 200);
    const finalScale = Math.max(1.0, zoom / 100) * kb;
    const coverH = Math.max(dimensions.height, dimensions.width / r);
    const coverW = coverH * r;
    const posX = clamp(Number.isFinite(framing.posX) ? framing.posX! : 50, 0, 100);
    const panX = (0.5 - posX / 100) * Math.max(0, coverW * finalScale - dimensions.width);
    const panY = (0.5 - clamp(Number.isFinite(framing.panY) ? framing.panY! / 100 : 0.5, 0, 1)) * Math.max(0, coverH * finalScale - dimensions.height);
    const target = out ?? { coverW: 0, coverH: 0, finalScale: 1, panX: 0, panY: 0 };
    target.coverW = coverW;
    target.coverH = coverH;
    target.finalScale = finalScale;
    target.panX = panX;
    target.panY = panY;
    return target;
};

/** Returns true when horizontal `posX` panning has > 1px of slack for the active canvas, source aspect, and zoom. */
export const hasHorizontalPanSlack = (aspectRatio: VideoAspectRatio, mediaAspect: number, zoom: number): boolean => {
    const dims = VIDEO_FORMAT_CONFIGS[aspectRatio] ?? VIDEO_FORMAT_CONFIGS["9:16"];
    if (aspectRatio === "4:5") {
        return compute45FrameLayout(dims, mediaAspect, { zoom }).effScale > 1.005;
    }
    const fb = computeFullBleedLayout(dims, mediaAspect, { zoom });
    return fb.coverW * fb.finalScale - dims.width > 1;
};

/** Returns true when vertical `panY` panning has > 1px of slack (zoom > 100%, or tall clip overflowing vertically). */
export const hasVerticalPanSlack = (aspectRatio: VideoAspectRatio, mediaAspect: number, zoom: number): boolean => {
    const dims = VIDEO_FORMAT_CONFIGS[aspectRatio] ?? VIDEO_FORMAT_CONFIGS["9:16"];
    if (aspectRatio === "4:5") {
        const layout = compute45FrameLayout(dims, mediaAspect, { zoom });
        const coverH = Math.max(layout.H_cont, dims.width / sanitizeAspect(mediaAspect));
        return coverH * layout.effScale - layout.containerH > 1;
    }
    const fb = computeFullBleedLayout(dims, mediaAspect, { zoom });
    return fb.coverH * fb.finalScale - dims.height > 1;
};

export const resolvePresetLayout = (is45: boolean, is916: boolean, preset: VideoHeadlinePreset, offsetY = 0) => {
    const ratio: VideoAspectRatio = is45 ? "4:5" : is916 ? "9:16" : "16:9";
    const { min, max } = getHeadingOffsetBounds(ratio, preset);
    const dy = Math.round(clamp(Number.isFinite(offsetY) ? offsetY : 0, min, max));

    let justify: "flex-start" | "center" | "flex-end";
    let top: number;
    let bottom: number;
    if (is45) {
        if (preset === "center") { justify = "center"; top = 200; bottom = 200; }
        else if (preset === "top") { justify = "flex-start"; top = 200; bottom = 160; }
        else { justify = "flex-end"; top = 160; bottom = 115; }
    } else if (preset === "center") {
        justify = "center";
        top = is916 ? 200 : 100;
        bottom = is916 ? 200 : 100;
    } else if (preset === "top") {
        justify = "flex-start";
        top = is916 ? 390 : 260;
        bottom = 140;
    } else {
        justify = "flex-end";
        top = is916 ? 200 : 120;
        bottom = is916 ? 460 : 125;
    }

    if (preset === "center") { top -= dy; bottom += dy; }
    else if (preset === "top") { top -= dy; }
    else { bottom += dy; }

    return { justify, top: `${top}px`, bottom: `${bottom}px` };
};

const LETTERBOX_SCRIM_CLEAR_PX = 340;

/**
 * In 4:5 SOFT mode, suppresses the heading scrim when an active dark letterbox/ambient bar
 * already covers the headline zone. DEEP always renders; non-4:5 and CENTER never suppress.
 */
export const shouldHide45HeadingScrim = (
    is45: boolean,
    scrimMode: HeadingScrimMode,
    preset: VideoHeadlinePreset,
    offsetY: number,
    topY: number,
    botInset: number
): boolean => {
    if (scrimMode === "off") return true;
    if (!is45 || scrimMode === "deep" || preset === "center") return false;
    const dy = Number.isFinite(offsetY) ? offsetY : 0;
    if (preset === "bottom") return botInset >= LETTERBOX_SCRIM_CLEAR_PX + Math.max(0, dy);
    return topY >= LETTERBOX_SCRIM_CLEAR_PX + Math.max(0, -dy);
};

/** Unified 4:5 scrim visibility helper used by preview, export overlay, and 120Hz loop. */
export const resolve45ScrimState = (
    is45: boolean,
    blurEnabled: boolean,
    scrimMode: HeadingScrimMode,
    preset: VideoHeadlinePreset,
    offsetY: number,
    topY: number,
    botInset: number
): { topScrimHidden: boolean; headingScrimHidden: boolean } => ({
    topScrimHidden: is45 && blurEnabled && topY > 2,
    headingScrimHidden: shouldHide45HeadingScrim(is45, scrimMode, preset, offsetY, topY, botInset),
});
