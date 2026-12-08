import { clamp, resolveAudioBoundaryModes, resolveSceneFade, type DetectedCropRect, type TimelineScene, type VideoDraft } from "@/types/news";
import { PROGRESS_BAR_HEIGHT_PX } from "@/components/templates/VideoCard/videoCardGeometry";
import { buildAudioFadeFilters, buildSceneFramingPlan, foldPiecewiseTimeExpr } from "./ffmpegFilters";
import type { EmblemSpriteMeta, SlashMotionMeta, SpriteTrackMeta, WordmarkSpriteMeta } from "@/app/admin/utils/exportMotionSprites";

interface SceneFilterContext {
    index: number;
    scenes: TimelineScene[];
    draft: VideoDraft;
    start: number;
    duration: number;
    width: number;
    height: number;
    targetFps: number;
    is45: boolean;
    isImage: boolean;
    srcWidth: number;
    srcHeight: number;
    srcCrop?: DetectedCropRect;
    srcHasAudio: boolean;
    srcIsHdr?: boolean;
    mediaIdx: number;
    overlayLabel: string;
    customLoopVideoSource: string | null;
    customLoopAudioSource: string | null;
    loopTrim: string;
    aLoopTrim: string;
}

export const OV_SCALE_FLAGS = "lanczos+accurate_rnd+full_chroma_int";
export const OVERLAY_OUTPUT_TAIL = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,settb=1/90000";
const HDR_TONEMAP = ",zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p";

const snapEven = (v: number) => Math.max(2, Math.round(v / 2) * 2);

const resolve45ContainGeometry = (srcW: number, srcH: number, canvasW: number, canvasH: number) => {
    const w = Number.isFinite(srcW) && srcW > 0 ? srcW : canvasW;
    const h = Number.isFinite(srcH) && srcH > 0 ? srcH : canvasH;
    const hContain = Math.min(canvasH, Math.round(canvasW / (w / h)));
    return { hContain, scaleFill: Math.max(1.0, canvasH / Math.max(1, hContain)) };
};

const buildScaledCropExpr = (
    W: number, H: number, zoomExpr: string | null, staticZFactor: number, posXExpr: string, panYExpr: string, kbMulExpr = ""
): string => {
    const scalePart = zoomExpr
        ? `scale=w='ceil(${W}*(${zoomExpr})${kbMulExpr}/2)*2':h='ceil(${H}*(${zoomExpr})${kbMulExpr}/2)*2':eval=frame:force_original_aspect_ratio=increase:flags=lanczos`
        : kbMulExpr
            ? `scale=w='ceil(${W}*${staticZFactor > 1.005 ? staticZFactor.toFixed(4) : "1"}${kbMulExpr}/2)*2':h='ceil(${H}*${staticZFactor > 1.005 ? staticZFactor.toFixed(4) : "1"}${kbMulExpr}/2)*2':eval=frame:force_original_aspect_ratio=increase:flags=lanczos`
            : staticZFactor > 1.005
                ? `scale=${snapEven(W * staticZFactor)}:${snapEven(H * staticZFactor)}:force_original_aspect_ratio=increase:flags=lanczos`
                : `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`;
    const cropYExpr = panYExpr === "0.5000" ? `(ih-${H})/2` : `(ih-${H})*(${panYExpr})`;
    return `${scalePart},crop=${W}:${H}:x='(iw-${W})*${posXExpr}':y='${cropYExpr}'`;
};

const buildAmbientSpillFilter = (
    W: number, inputPad: string, outputPad: string, cropH: number, cropY: number, blurW: number, spillH: number, preScale = ""
) => {
    const blurH = snapEven(Math.max(16, spillH / 4));
    const radius = clamp(Math.floor(Math.min(blurW, blurH) / 4), 1, 7);
    return `[${inputPad}]${preScale}crop=${W}:${cropH}:0:${cropY},vflip,scale=${blurW}:${blurH}:flags=bilinear,boxblur=${radius}:2,scale=${W}:${spillH}:flags=bilinear,eq=brightness=-0.22:saturation=1.35[${outputPad}]`;
};

const buildSpriteCropFilter = (inputIdx: number, meta: SpriteTrackMeta, idxExpr: string, outLabel: string): string => {
    const { cellW, cellH, cols, frameCount } = meta;
    const cropExpr = cols >= frameCount
        ? `crop=${cellW}:${cellH}:x='(${idxExpr})*${cellW}':y=0`
        : `crop=${cellW}:${cellH}:x='mod(${idxExpr},${cols})*${cellW}':y='floor((${idxExpr})/${cols})*${cellH}'`;
    return `[${inputIdx}:v]format=rgba,${cropExpr}[${outLabel}]`;
};

const wrapCueWindowExpr = (
    baseExpr: string,
    cues: readonly number[] | undefined,
    duration: number,
    buildFrameExpr: (startStr: string) => string
): string => {
    if (!cues?.length || !Number.isFinite(duration) || duration <= 0) return baseExpr;
    let expr = baseExpr;
    const limit = Math.min(cues.length, 64);
    for (let i = limit - 1; i >= 0; i--) {
        const raw = cues[i];
        if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
        const start = Math.max(0, raw);
        const startStr = start.toFixed(3);
        expr = `if(between(t,${startStr},${(start + duration).toFixed(3)}),${buildFrameExpr(startStr)},${expr})`;
    }
    return expr;
};

const buildEmblemIndexExpr = (meta: EmblemSpriteMeta): string => {
    const maxActive = Math.max(1, meta.frameCount - 1);
    return wrapCueWindowExpr("0", meta.cues, meta.cueDuration, (s) => `min(${maxActive},max(1,floor((t-${s})*${meta.fps})+1))`);
};

const buildWordmarkIndexExpr = (meta: WordmarkSpriteMeta): string => {
    const applySheen = (base: string, cues: readonly number[] | undefined, startIdx: number | undefined): string => {
        if (meta.sheenFrames <= 0 || startIdx === undefined) return base;
        const maxIdx = startIdx + meta.sheenFrames - 1;
        return wrapCueWindowExpr(base, cues, meta.sheenDuration, (s) => `min(${maxIdx},max(${startIdx},${startIdx}+floor((t-${s})*${meta.fps})))`);
    };
    let expr = applySheen(applySheen(String(meta.restIndex), meta.rtlSheenCues, meta.rtlSheenStartIndex), meta.sheenCues, meta.sheenStartIndex);
    if (meta.enableWipe && meta.wipeFrames > 0) {
        const wipeDur = (meta.wipeFrames / meta.fps).toFixed(3);
        expr = `if(lt(t,${wipeDur}),min(${meta.wipeFrames - 1},max(0,floor(t*${meta.fps}))),${expr})`;
    }
    return expr;
};

interface LogoSpritePair {
    emblem?: { inputIdx: number; meta: EmblemSpriteMeta };
    wordmark?: { inputIdx: number; meta: WordmarkSpriteMeta };
}

const appendLogoSprites = (
    inputLabel: string,
    sprites: LogoSpritePair,
    prefix: string,
    enableArg: string,
    filters: string[]
): string => {
    let cur = inputLabel;
    if (sprites.emblem) {
        const { inputIdx, meta } = sprites.emblem;
        const ovLabel = `ov_${prefix}_emb`;
        const outLabel = `v_${prefix}_emb`;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildEmblemIndexExpr(meta), ovLabel),
            `[${cur}][${ovLabel}]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:format=auto:alpha=straight${enableArg}[${outLabel}]`,
        );
        cur = outLabel;
    }
    if (sprites.wordmark) {
        const { inputIdx, meta } = sprites.wordmark;
        const ovLabel = `ov_${prefix}_wm`;
        const outLabel = `v_${prefix}_wm`;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildWordmarkIndexExpr(meta), ovLabel),
            `[${cur}][${ovLabel}]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:format=auto:alpha=straight${enableArg}[${outLabel}]`,
        );
        cur = outLabel;
    }
    return cur;
};

interface GlobalMotionOverlayInputs extends LogoSpritePair {
    slashes?: { inputIdx: number; meta: SlashMotionMeta };
    mainDuration: number;
    hasOutro: boolean;
}

/**
 * Composites global animated brand sprites (`P.` emblem cues, Wordmark wipe/sheen cues, and `//` slash pulse)
 * across all scenes seamlessly, terminating in BT.709 TV `yuv420p` (`AGENTS.md` color invariant).
 */
export const buildGlobalMotionFilters = (
    inputLabel: string,
    motion: GlobalMotionOverlayInputs
): { filters: string[]; outputLabel: string } => {
    const filters: string[] = [];
    const outroCutT = Math.max(0, motion.mainDuration - 0.002).toFixed(4);
    const enableArg = motion.hasOutro ? `:eof_action=pass:enable='lt(t,${outroCutT})'` : "";
    let cur = appendLogoSprites(inputLabel, motion, "mot", enableArg, filters);

    if (motion.slashes) {
        const { inputIdx, meta } = motion.slashes;
        filters.push(
            `[${inputIdx}:v]format=rgba,split=2[sl1_in][sl2_in]`,
            `[sl1_in]geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(0.71+0.29*cos(2*PI*T/2.4))'[sl1_out]`,
            `[sl2_in]geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*if(lt(T,0.16),1,0.71+0.29*cos(2*PI*(T-0.16)/2.4))'[sl2_out]`,
            `[${cur}][sl1_out]overlay=${Math.round(meta.x1)}:${Math.round(meta.y1)}:format=auto:alpha=straight${enableArg}[v_mot_sl1]`,
            `[v_mot_sl1][sl2_out]overlay=${Math.round(meta.x2)}:${Math.round(meta.y2)}:format=auto:alpha=straight${enableArg}[v_mot_sl2]`,
        );
        cur = "v_mot_sl2";
    }

    if (cur !== inputLabel) {
        filters.push(`[${cur}]${OVERLAY_OUTPUT_TAIL}[v_mot_fin]`);
        cur = "v_mot_fin";
    }
    return { filters, outputLabel: cur };
};

/** Composites animated Outro logo & wordmark sprites onto the Outro video stream before its fade-in. */
export const buildOutroMotionFilters = (
    inputLabel: string,
    motion: LogoSpritePair
): { filters: string[]; outputLabel: string } => {
    const filters: string[] = [];
    return { filters, outputLabel: appendLogoSprites(inputLabel, motion, "outro", "", filters) };
};

const shiftFfmpegTimeExpr = (expr: string, offsetSec: number): string =>
    Math.abs(offsetSec) < 0.0001 ? expr : expr.replace(/\bt\b/g, `(t-${offsetSec.toFixed(4)})`);

/** Builds the global FFmpeg `y` expression for the 4px progress bar in 4:5 (tracks below footage and auto-docks at `H - 4` on Fill/Outro). */
export const build45ProgressBarYExpr = (
    draft: VideoDraft,
    sceneGeoms: readonly { start: number; dur: number; srcWidth: number; srcHeight: number }[],
    canvasW: number,
    canvasH: number,
    mainDuration: number,
    hasOutro: boolean
): string => {
    const barMaxY = Math.max(0, canvasH - PROGRESS_BAR_HEIGHT_PX);
    if (!sceneGeoms.length || mainDuration <= 0) return String(barMaxY);

    const formatSpanY = (start: number, dur: number, srcW: number, srcH: number, shiftToGlobal: boolean): string => {
        const { hContain, scaleFill } = resolve45ContainGeometry(srcW, srcH, canvasW, canvasH);
        const plan = buildSceneFramingPlan(draft, start, dur, { is45: true, canvasH, hContain, scaleFill });
        const boxH = plan.boxHInfo!;
        const topY = plan.topYInfo!;
        if (boxH.isConstant && topY.isConstant) {
            return String(Math.round(clamp(topY.minY + boxH.minH, 0, barMaxY)));
        }
        const raw = `round(min(${barMaxY},max(0,(${topY.expr})+(${boxH.expr}))))`;
        return shiftToGlobal ? shiftFfmpegTimeExpr(raw, start) : raw;
    };

    const firstHContain = resolve45ContainGeometry(sceneGeoms[0]!.srcWidth, sceneGeoms[0]!.srcHeight, canvasW, canvasH).hContain;
    const uniformAspect = sceneGeoms.every((g) => resolve45ContainGeometry(g.srcWidth, g.srcHeight, canvasW, canvasH).hContain === firstHContain);

    let mainExpr: string;
    if (uniformAspect) {
        mainExpr = formatSpanY(0, mainDuration, sceneGeoms[0]!.srcWidth, sceneGeoms[0]!.srcHeight, false);
    } else {
        const segs: { end: number; expr: string }[] = [];
        for (const g of sceneGeoms) {
            const expr = formatSpanY(g.start, g.dur, g.srcWidth, g.srcHeight, true);
            const end = g.start + g.dur;
            const prev = segs[segs.length - 1];
            if (prev && prev.expr === expr) prev.end = end;
            else segs.push({ end, expr });
        }
        mainExpr = foldPiecewiseTimeExpr(segs.slice(0, -1), segs[segs.length - 1]!.expr);
    }

    if (hasOutro && mainExpr !== String(barMaxY)) {
        const outroCutT = Math.max(0, mainDuration - 0.002).toFixed(4);
        return `if(lt(t,${outroCutT}),${mainExpr},${barMaxY})`;
    }
    return mainExpr;
};

/** Renders the minimalist 4px trackless gold timeline progress line (top on 9:16, below 4:5 footage auto-docking at bottom, bottom on 16:9/Outro) in native YUV420P. */
export const buildProgressBarFilters = (
    inputLabel: string,
    opts: { width: number; height: number; totalDuration: number; targetFps: number; is916: boolean; yExpr?: string }
): { filters: string[]; outputLabel: string } => {
    const dur = Math.max(0.1, Number.isFinite(opts.totalDuration) ? opts.totalDuration : 0.1);
    const barH = PROGRESS_BAR_HEIGHT_PX;
    const rawY = opts.yExpr ?? (opts.is916 ? "0" : String(Math.max(0, opts.height - barH)));
    const barYArg = /^-?\d+(?:\.\d+)?$/.test(rawY) ? rawY : `'${rawY}'`;
    const durStr = dur.toFixed(3);
    return {
        filters: [
            `color=c=#d1a84b:s=${opts.width}x${barH}:r=${opts.targetFps},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v_pbar_fg]`,
            `[${inputLabel}][v_pbar_fg]overlay=x='-W+round(W*min(1,t/${durStr}))':y=${barYArg}:shortest=1,${OVERLAY_OUTPUT_TAIL}[v_pbar]`,
        ],
        outputLabel: "v_pbar",
    };
};

/** Builds the FFmpeg filtergraph stages for a single scene (4:5 ambient spill or 9:16/16:9 full bleed, fade, overlay, audio). */
export function buildSceneFilterStages(ctx: SceneFilterContext): { filters: string[]; vMap: string; aMap: string } {
    const {
        index: i, scenes, draft, start, duration, width: W, height: H, targetFps,
        is45, isImage, srcWidth, srcHeight, srcHasAudio, srcIsHdr,
        mediaIdx, overlayLabel, customLoopVideoSource, customLoopAudioSource, loopTrim, aLoopTrim,
    } = ctx;

    const dur = Math.max(0.05, Number.isFinite(duration) ? duration : 0.05);
    const durStr = dur.toFixed(3);
    const validCrop = !isImage && ctx.srcCrop
        && Number.isFinite(ctx.srcCrop.width) && Number.isFinite(ctx.srcCrop.height)
        && Number.isFinite(ctx.srcCrop.x) && Number.isFinite(ctx.srcCrop.y)
        && ctx.srcCrop.width >= 64 && ctx.srcCrop.height >= 64
        && ctx.srcCrop.x >= 0 && ctx.srcCrop.y >= 0
        ? ctx.srcCrop
        : undefined;
    const safeSrcW = validCrop ? validCrop.width : (Number.isFinite(srcWidth) && srcWidth > 0 ? srcWidth : W);
    const safeSrcH = validCrop ? validCrop.height : (Number.isFinite(srcHeight) && srcHeight > 0 ? srcHeight : H);
    const matte = `color=c=#000000:s=${W}x${H}:d=${durStr}:r=${targetFps},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`;

    const filters: string[] = [];
    const { hContain, scaleFill } = is45 ? resolve45ContainGeometry(safeSrcW, safeSrcH, W, H) : { hContain: H, scaleFill: 1 };
    const framingPlan = buildSceneFramingPlan(
        draft,
        start,
        dur,
        is45 ? { is45: true, canvasH: H, hContain, scaleFill } : undefined
    );
    const { posXExpr, panYExpr, zoomExpr, staticZoomFactor } = framingPlan;
    const vLabel = `v_base_${i}`;
    const vInputPad = customLoopVideoSource ? `[${customLoopVideoSource}]` : `[${mediaIdx}:${isImage ? "v" : "V"}]`;
    const cropFilter = validCrop ? `,crop=${Math.round(validCrop.width)}:${Math.round(validCrop.height)}:${Math.round(validCrop.x)}:${Math.round(validCrop.y)}` : "";
    const mediaPrep = isImage
        ? `fps=${targetFps},setpts=PTS-STARTPTS`
        : `${loopTrim}fps=${targetFps},setpts=PTS-STARTPTS${cropFilter}${srcIsHdr ? HDR_TONEMAP : ""}`;
    const kbMulExpr = isImage ? `*(1+0.04*min(1,t/${durStr}))` : "";

    if (is45) {
        const scale45Info = framingPlan.scale45Info!;
        const boxHInfo = framingPlan.boxHInfo!;
        const topYInfo = framingPlan.topYInfo!;
        const staticTopY = Math.round(topYInfo.minY);
        const needsTopSpill = topYInfo.maxY > 2;
        const blurW = snapEven(Math.max(32, W / 4));

        if (!boxHInfo.isConstant) {
            const fgScale = `scale=w='ceil(${W}*(${scale45Info.expr})${kbMulExpr}/2)*2':h='ceil(${hContain}*(${scale45Info.expr})${kbMulExpr}/2)*2':eval=frame:force_original_aspect_ratio=increase:flags=lanczos`;
            const fgOverlayY = panYExpr === "0.5000"
                ? `(${topYInfo.expr})-(h-(${boxHInfo.expr}))/2`
                : `(${topYInfo.expr})-(h-(${boxHInfo.expr}))*(${panYExpr})`;
            const fgOverlay = `overlay=x='-(w-${W})*(${posXExpr})':y='${fgOverlayY}'`;

            if (draft.enableAmbientBlur === false) {
                const matteSplitCount = needsTopSpill ? 3 : 2;
                const matteOuts = needsTopSpill ? `[canvas_${i}][bot_bar_${i}][top_bar_${i}]` : `[canvas_${i}][bot_bar_${i}]`;
                filters.push(
                    `${matte},split=${matteSplitCount}${matteOuts}`,
                    `${vInputPad}${mediaPrep},${fgScale}[fg_main_${i}]`,
                    `[canvas_${i}][fg_main_${i}]${fgOverlay}[fg_placed_${i}]`,
                    `[fg_placed_${i}][bot_bar_${i}]overlay=0:'(${topYInfo.expr})+(${boxHInfo.expr})'[${needsTopSpill ? `bot_masked_${i}` : vLabel}]`,
                );
                if (needsTopSpill) filters.push(`[bot_masked_${i}][top_bar_${i}]overlay=0:'(${topYInfo.expr})-${H}'[${vLabel}]`);
            } else {
                const spillSrcH = Math.min(hContain, snapEven(hContain * 0.45));
                const bottomSpillH = snapEven(Math.max(2, H - Math.floor(topYInfo.minY) - Math.floor(boxHInfo.minH) + 2));
                const preScale = `scale=${W}:${hContain}:force_original_aspect_ratio=increase:flags=bilinear`;
                if (needsTopSpill) {
                    const topSpillH = snapEven(Math.ceil(topYInfo.maxY) + 2);
                    // Pre-scale ambient source once, then split into bottom + top spill (50% less pre-scale CPU)
                    filters.push(
                        `${vInputPad}${mediaPrep},split=2[fg_raw_${i}][bg_raw_${i}]`,
                        `[fg_raw_${i}]${fgScale}[fg_main_${i}]`,
                        `${matte}[canvas_${i}]`,
                        `[canvas_${i}][fg_main_${i}]${fgOverlay}[fg_placed_${i}]`,
                        `[bg_raw_${i}]${preScale},split=2[bg_bot_raw_${i}][bg_top_raw_${i}]`,
                        buildAmbientSpillFilter(W, `bg_bot_raw_${i}`, `bg_spill_${i}`, spillSrcH, Math.max(0, hContain - spillSrcH), blurW, bottomSpillH),
                        `[fg_placed_${i}][bg_spill_${i}]overlay=0:'max(0,(${topYInfo.expr})+(${boxHInfo.expr}))'[bg_bot_ready_${i}]`,
                        buildAmbientSpillFilter(W, `bg_top_raw_${i}`, `bg_top_spill_${i}`, spillSrcH, 0, blurW, topSpillH),
                        `[bg_bot_ready_${i}][bg_top_spill_${i}]overlay=0:'(${topYInfo.expr})-${topSpillH}'[${vLabel}]`,
                    );
                } else {
                    filters.push(
                        `${vInputPad}${mediaPrep},split=2[fg_raw_${i}][bg_bot_raw_${i}]`,
                        `[fg_raw_${i}]${fgScale}[fg_main_${i}]`,
                        `${matte}[canvas_${i}]`,
                        `[canvas_${i}][fg_main_${i}]${fgOverlay}[fg_placed_${i}]`,
                        buildAmbientSpillFilter(W, `bg_bot_raw_${i}`, `bg_spill_${i}`, spillSrcH, Math.max(0, hContain - spillSrcH), blurW, bottomSpillH, `${preScale},`),
                        `[fg_placed_${i}][bg_spill_${i}]overlay=0:'max(0,(${topYInfo.expr})+(${boxHInfo.expr}))'[${vLabel}]`,
                    );
                }
            }
        } else {
            const boxH = Math.min(H, snapEven(boxHInfo.minH));
            const fgBox = buildScaledCropExpr(W, boxH, zoomExpr, staticZoomFactor, posXExpr, panYExpr, kbMulExpr);

            if (boxH < H - 2) {
                const fgOverlayY = topYInfo.isConstant ? String(staticTopY) : `'${topYInfo.expr}'`;
                if (draft.enableAmbientBlur === false) {
                    filters.push(`${vInputPad}${mediaPrep},${fgBox}[fg_main_${i}]`, `${matte}[canvas_${i}]`, `[canvas_${i}][fg_main_${i}]overlay=0:${fgOverlayY}[${vLabel}]`);
                } else {
                    const spillSrcH = Math.min(boxH, snapEven(boxH * 0.45));
                    const bottomSpillH = snapEven(Math.max(2, H - Math.floor(topYInfo.minY) - boxH + 2));
                    const botOverlayY = topYInfo.isConstant ? String(Math.max(0, staticTopY + boxH - 2)) : `'max(0,(${topYInfo.expr})+${boxH}-2)'`;
                    filters.push(
                        `${vInputPad}${mediaPrep},${fgBox},split=${needsTopSpill ? 3 : 2}[fg_main_${i}][fg_src_${i}]${needsTopSpill ? `[fg_top_src_${i}]` : ""}`,
                        buildAmbientSpillFilter(W, `fg_src_${i}`, `bg_spill_${i}`, spillSrcH, Math.max(0, boxH - spillSrcH), blurW, bottomSpillH),
                        `${matte}[canvas_${i}]`,
                        `[canvas_${i}][bg_spill_${i}]overlay=0:${botOverlayY}[bg_ready_${i}]`,
                    );
                    if (needsTopSpill) {
                        const topSpillH = snapEven(Math.ceil(topYInfo.maxY) + 2);
                        const topOverlayY = topYInfo.isConstant ? "0" : `'(${topYInfo.expr})+2-${topSpillH}'`;
                        filters.push(
                            buildAmbientSpillFilter(W, `fg_top_src_${i}`, `bg_top_spill_${i}`, spillSrcH, 0, blurW, topSpillH),
                            `[bg_ready_${i}][bg_top_spill_${i}]overlay=0:${topOverlayY}[bg_top_ready_${i}]`,
                            `[bg_top_ready_${i}][fg_main_${i}]overlay=0:${fgOverlayY}[${vLabel}]`,
                        );
                    } else {
                        filters.push(`[bg_ready_${i}][fg_main_${i}]overlay=0:${fgOverlayY}[${vLabel}]`);
                    }
                }
            } else {
                filters.push(`${vInputPad}${mediaPrep},${fgBox}[${vLabel}]`);
            }
        }
    } else if (!zoomExpr && !isImage && safeSrcW === W && safeSrcH === H && staticZoomFactor <= 1.005) {
        // Fast-path: native-resolution video at 100% zoom skips no-op Lanczos scale+crop (20-35% faster + zero resample loss)
        filters.push(`${vInputPad}${mediaPrep},setsar=1[${vLabel}]`);
    } else {
        filters.push(`${vInputPad}${mediaPrep},${buildScaledCropExpr(W, H, zoomExpr, staticZoomFactor, posXExpr, panYExpr, kbMulExpr)}[${vLabel}]`);
    }

    const { inDur, outDur } = resolveSceneFade(scenes, i);
    const fadeColor = "#000000";
    const fadeParts: string[] = [];
    if (inDur > 0.01) fadeParts.push(`fade=t=in:st=0:d=${inDur.toFixed(3)}:color=${fadeColor}`);
    if (outDur > 0.01) fadeParts.push(`fade=t=out:st=${Math.max(0, dur - outDur).toFixed(3)}:d=${outDur.toFixed(3)}:color=${fadeColor}`);
    const vFaded = fadeParts.length ? `v_fad_${i}` : vLabel;
    if (fadeParts.length) filters.push(`[${vLabel}]${fadeParts.join(",")}[${vFaded}]`);

    // Lock all scene branding & editorial overlays at 100% opacity from Frame 0 (zero whole-overlay fade-in)
    filters.push(
        `[${vFaded}][${overlayLabel}]overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1,${OVERLAY_OUTPUT_TAIL}[v_sc_${i}]`,
    );

    const aLabel = `a_sc_${i}`;
    const aInputPad = customLoopAudioSource ? `[${customLoopAudioSource}]` : `[${mediaIdx}:a]`;
    const sceneMuted = Boolean(scenes[i]?.muteAudio);
    const vol = (draft.isMuted || sceneMuted) ? 0 : clamp(Number.isFinite(draft.volume) ? draft.volume! : 1, 0, 1);
    if (isImage || !srcHasAudio || vol === 0) {
        filters.push(`anullsrc=r=48000:cl=stereo:d=${durStr}[${aLabel}]`);
    } else {
        const { inAudioMode, outAudioMode } = resolveAudioBoundaryModes(scenes, i, Boolean(draft.enableOutro));
        const aFades = [
            `${aLoopTrim}asetpts=PTS-STARTPTS`, `aresample=48000`, `aformat=channel_layouts=stereo`,
            ...buildAudioFadeFilters(vol, dur, inDur, outDur, inAudioMode, outAudioMode),
            `apad=whole_dur=${durStr}`, `atrim=0:${durStr}`,
        ];
        filters.push(`${aInputPad}${aFades.join(",")}[${aLabel}]`);
    }

    return { filters, vMap: `[v_sc_${i}]`, aMap: `[${aLabel}]` };
}
