import { clamp, getDefaultVideoFraming, interpolateKeyframe, resolveAudioBoundaryModes, resolveSceneFade, type TimelineScene, type VideoDraft } from "@/types/news";
import { PROGRESS_BAR_HEIGHT_PX } from "@/components/templates/VideoCard/videoCardGeometry";
import { buildAudioFadeFilters, buildSceneFramingPlan } from "./ffmpegFilters";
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
    srcHasAudio: boolean;
    srcIsHdr?: boolean;
    mediaIdx: number;
    overlayIdx?: number;
    overlayLabel?: string;
    customLoopVideoSource: string | null;
    customLoopAudioSource: string | null;
    loopTrim: string;
    aLoopTrim: string;
}

export const OV_SCALE_FLAGS = "lanczos+accurate_rnd+full_chroma_int";
const OVERLAY_OUTPUT_TAIL = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,settb=1/90000";
const HDR_TONEMAP = ",zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p";

const snapEven = (v: number) => Math.max(2, Math.round(v / 2) * 2);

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

const buildEmblemIndexExpr = (meta: EmblemSpriteMeta): string => {
    const maxActive = Math.max(1, meta.frameCount - 1);
    let expr = "0";
    for (let i = meta.cues.length - 1; i >= 0; i--) {
        const start = Math.max(0, meta.cues[i]!);
        const end = start + meta.cueDuration;
        const frameIdx = `min(${maxActive},max(1,floor((t-${start.toFixed(3)})*${meta.fps})+1))`;
        expr = `if(between(t,${start.toFixed(3)},${end.toFixed(3)}),${frameIdx},${expr})`;
    }
    return expr;
};

const buildWordmarkIndexExpr = (meta: WordmarkSpriteMeta): string => {
    let expr = String(meta.restIndex);
    const applySheenTrack = (cues: readonly number[] | undefined, startIdx: number | undefined) => {
        if (meta.sheenFrames <= 0 || !cues?.length || startIdx === undefined) return;
        const sheenMax = startIdx + meta.sheenFrames - 1;
        for (let i = cues.length - 1; i >= 0; i--) {
            const start = Math.max(0, cues[i]!);
            const end = start + meta.sheenDuration;
            const sIdx = `min(${sheenMax},max(${startIdx},${startIdx}+floor((t-${start.toFixed(3)})*${meta.fps})))`;
            expr = `if(between(t,${start.toFixed(3)},${end.toFixed(3)}),${sIdx},${expr})`;
        }
    };
    applySheenTrack(meta.rtlSheenCues, meta.rtlSheenStartIndex);
    applySheenTrack(meta.sheenCues, meta.sheenStartIndex);
    if (meta.enableWipe && meta.wipeFrames > 0) {
        const wipeDur = (meta.wipeFrames / meta.fps).toFixed(3);
        const wipeMax = meta.wipeFrames - 1;
        const wIdx = `min(${wipeMax},max(0,floor(t*${meta.fps})))`;
        expr = `if(lt(t,${wipeDur}),${wIdx},${expr})`;
    }
    return expr;
};

export interface GlobalMotionOverlayInputs {
    emblem?: { inputIdx: number; meta: EmblemSpriteMeta };
    wordmark?: { inputIdx: number; meta: WordmarkSpriteMeta };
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
    let cur = inputLabel;
    const enableArg = motion.hasOutro ? `:eof_action=pass:enable='lt(t,${motion.mainDuration.toFixed(3)})'` : "";

    if (motion.emblem) {
        const { inputIdx, meta } = motion.emblem;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildEmblemIndexExpr(meta), "ov_emblem"),
            `[${cur}][ov_emblem]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:format=auto:alpha=straight${enableArg}[v_mot_emb]`,
        );
        cur = "v_mot_emb";
    }

    if (motion.wordmark) {
        const { inputIdx, meta } = motion.wordmark;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildWordmarkIndexExpr(meta), "ov_wordmark"),
            `[${cur}][ov_wordmark]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:format=auto:alpha=straight${enableArg}[v_mot_wm]`,
        );
        cur = "v_mot_wm";
    }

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
    motion: {
        emblem?: { inputIdx: number; meta: EmblemSpriteMeta };
        wordmark?: { inputIdx: number; meta: WordmarkSpriteMeta };
    }
): { filters: string[]; outputLabel: string } => {
    const filters: string[] = [];
    let cur = inputLabel;
    if (motion.emblem) {
        const { inputIdx, meta } = motion.emblem;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildEmblemIndexExpr(meta), "ov_outro_emb"),
            `[${cur}][ov_outro_emb]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:format=auto:alpha=straight[v_outro_emb]`,
        );
        cur = "v_outro_emb";
    }
    if (motion.wordmark) {
        const { inputIdx, meta } = motion.wordmark;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildWordmarkIndexExpr(meta), "ov_outro_wm"),
            `[${cur}][ov_outro_wm]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:format=auto:alpha=straight[v_outro_wm]`,
        );
        cur = "v_outro_wm";
    }
    return { filters, outputLabel: cur };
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

    const resolveContainH = (srcW: number, srcH: number): number => {
        const w = Number.isFinite(srcW) && srcW > 0 ? srcW : canvasW;
        const h = Number.isFinite(srcH) && srcH > 0 ? srcH : canvasH;
        return Math.min(canvasH, Math.round(canvasW / (w / h)));
    };
    const formatSpanY = (start: number, dur: number, hContain: number, shiftToGlobal: boolean): string => {
        const scaleFill = Math.max(1.0, canvasH / Math.max(1, hContain));
        const plan = buildSceneFramingPlan(draft, start, dur, { is45: true, canvasH, hContain, scaleFill });
        const boxH = plan.boxHInfo!;
        const topY = plan.topYInfo!;
        if (boxH.isConstant && topY.isConstant) {
            return String(Math.round(clamp(topY.minY + boxH.minH, 0, barMaxY)));
        }
        const raw = `round(min(${barMaxY},max(0,(${topY.expr})+(${boxH.expr}))))`;
        return shiftToGlobal ? shiftFfmpegTimeExpr(raw, start) : raw;
    };

    const firstHContain = resolveContainH(sceneGeoms[0]!.srcWidth, sceneGeoms[0]!.srcHeight);
    const uniformAspect = sceneGeoms.every((g) => resolveContainH(g.srcWidth, g.srcHeight) === firstHContain);

    let mainExpr: string;
    if (uniformAspect) {
        mainExpr = formatSpanY(0, mainDuration, firstHContain, false);
    } else {
        const segs: { end: number; expr: string }[] = [];
        for (const g of sceneGeoms) {
            const expr = formatSpanY(g.start, g.dur, resolveContainH(g.srcWidth, g.srcHeight), true);
            const end = g.start + g.dur;
            const prev = segs[segs.length - 1];
            if (prev && prev.expr === expr) prev.end = end;
            else segs.push({ end, expr });
        }
        mainExpr = segs[segs.length - 1]!.expr;
        for (let idx = segs.length - 2; idx >= 0; idx--) {
            mainExpr = `if(lt(t,${segs[idx]!.end.toFixed(4)}),${segs[idx]!.expr},${mainExpr})`;
        }
    }

    if (hasOutro && mainExpr !== String(barMaxY)) {
        return `if(lt(t,${mainDuration.toFixed(4)}),${mainExpr},${barMaxY})`;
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
        mediaIdx, overlayIdx: ovIdx, overlayLabel, customLoopVideoSource, customLoopAudioSource, loopTrim, aLoopTrim,
    } = ctx;

    const dur = Math.max(0.05, Number.isFinite(duration) ? duration : 0.05);
    const durStr = dur.toFixed(3);
    const safeSrcW = Number.isFinite(srcWidth) && srcWidth > 0 ? srcWidth : W;
    const safeSrcH = Number.isFinite(srcHeight) && srcHeight > 0 ? srcHeight : H;
    const matte = `color=c=#000000:s=${W}x${H}:d=${durStr}:r=${targetFps}`;

    const filters: string[] = [];
    const hContain = is45 ? Math.min(H, Math.round(W / (safeSrcW / safeSrcH))) : H;
    const scaleFill = is45 ? Math.max(1.0, H / Math.max(1, hContain)) : 1;
    const framingPlan = buildSceneFramingPlan(
        draft,
        start,
        dur,
        is45 ? { is45: true, canvasH: H, hContain, scaleFill } : undefined
    );
    const { posXExpr, zoomExpr } = framingPlan;
    const vLabel = `v_base_${i}`;
    const vInputPad = customLoopVideoSource ? `[${customLoopVideoSource}]` : `[${mediaIdx}:v]`;
    const mediaPrep = isImage
        ? `fps=${targetFps},setpts=PTS-STARTPTS`
        : `${loopTrim}fps=${targetFps},setpts=PTS-STARTPTS${srcIsHdr ? HDR_TONEMAP : ""}`;
    const kenBurns = (cropH: number) => isImage
        ? `,scale=w='ceil(iw*(1+0.04*min(1,t/${durStr}))/2)*2':h='ceil(ih*(1+0.04*min(1,t/${durStr}))/2)*2':eval=frame:flags=lanczos,crop=${W}:${cropH}:x='(iw-${W})/2':y='(ih-${cropH})/2'`
        : "";

    if (is45) {
        const scale45Info = framingPlan.scale45Info!;
        const boxHInfo = framingPlan.boxHInfo!;
        const topYInfo = framingPlan.topYInfo!;
        const staticTopY = Math.round(topYInfo.minY);
        const needsTopSpill = topYInfo.maxY > 2;
        const blurW = snapEven(Math.max(32, W / 4));

        if (!boxHInfo.isConstant) {
            const kb = isImage ? `*(1+0.04*min(1,t/${durStr}))` : "";
            const fgScale = `scale=w='ceil(${W}*(${scale45Info.expr})${kb}/2)*2':h='ceil(${hContain}*(${scale45Info.expr})${kb}/2)*2':eval=frame:force_original_aspect_ratio=increase:flags=lanczos`;
            const fgOverlay = `overlay=x='-(w-${W})*(${posXExpr})':y='(${topYInfo.expr})-(h-(${boxHInfo.expr}))/2'`;

            if (draft.enableAmbientBlur === false) {
                filters.push(`${vInputPad}${mediaPrep},${fgScale}[fg_main_${i}]`, `${matte}[canvas_${i}]`, `[canvas_${i}][fg_main_${i}]${fgOverlay}[fg_placed_${i}]`);
                filters.push(`${matte}[bot_bar_${i}]`, `[fg_placed_${i}][bot_bar_${i}]overlay=0:'(${topYInfo.expr})+(${boxHInfo.expr})'[${needsTopSpill ? `bot_masked_${i}` : vLabel}]`);
                if (needsTopSpill) filters.push(`${matte}[top_bar_${i}]`, `[bot_masked_${i}][top_bar_${i}]overlay=0:'(${topYInfo.expr})-${H}'[${vLabel}]`);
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
                        `[fg_placed_${i}][bg_spill_${i}]overlay=0:'max(0,(${topYInfo.expr})+(${boxHInfo.expr})-2)'[bg_bot_ready_${i}]`,
                        buildAmbientSpillFilter(W, `bg_top_raw_${i}`, `bg_top_spill_${i}`, spillSrcH, 0, blurW, topSpillH),
                        `[bg_bot_ready_${i}][bg_top_spill_${i}]overlay=0:'(${topYInfo.expr})+2-${topSpillH}'[${vLabel}]`,
                    );
                } else {
                    filters.push(
                        `${vInputPad}${mediaPrep},split=2[fg_raw_${i}][bg_bot_raw_${i}]`,
                        `[fg_raw_${i}]${fgScale}[fg_main_${i}]`,
                        `${matte}[canvas_${i}]`,
                        `[canvas_${i}][fg_main_${i}]${fgOverlay}[fg_placed_${i}]`,
                        buildAmbientSpillFilter(W, `bg_bot_raw_${i}`, `bg_spill_${i}`, spillSrcH, Math.max(0, hContain - spillSrcH), blurW, bottomSpillH, `${preScale},`),
                        `[fg_placed_${i}][bg_spill_${i}]overlay=0:'max(0,(${topYInfo.expr})+(${boxHInfo.expr})-2)'[${vLabel}]`,
                    );
                }
            }
        } else {
            const boxH = Math.min(H, snapEven(boxHInfo.minH));
            const staticFraming = interpolateKeyframe(draft.keyframes, start + dur * 0.5, getDefaultVideoFraming(draft, draft.aspectRatio));
            const staticZFactor = Math.max(1.0, (Number.isFinite(staticFraming.zoom) ? staticFraming.zoom : 0) / 100);
            const scalePart = zoomExpr
                ? `scale=w='ceil(${W}*${zoomExpr}/2)*2':h='ceil(${boxH}*${zoomExpr}/2)*2':eval=frame:force_original_aspect_ratio=increase:flags=lanczos`
                : staticZFactor > 1.005
                    ? `scale=${snapEven(W * staticZFactor)}:${snapEven(boxH * staticZFactor)}:force_original_aspect_ratio=increase:flags=lanczos`
                    : `scale=${W}:${boxH}:force_original_aspect_ratio=increase:flags=lanczos`;
            const fgBox = `${scalePart},crop=${W}:${boxH}:x='(iw-${W})*${posXExpr}':y='(ih-${boxH})/2'${kenBurns(boxH)}`;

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
    } else if (zoomExpr) {
        filters.push(`${vInputPad}${mediaPrep},scale=w='ceil(${W}*${zoomExpr}/2)*2':h='ceil(${H}*${zoomExpr}/2)*2':eval=frame:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}:x='(iw-${W})*${posXExpr}':y='(ih-${H})/2'${kenBurns(H)}[${vLabel}]`);
    } else {
        const framing = interpolateKeyframe(draft.keyframes, start + dur * 0.5, getDefaultVideoFraming(draft, draft.aspectRatio));
        const zFactor = Math.max(1.0, (Number.isFinite(framing.zoom) ? framing.zoom : 100) / 100);
        // Fast-path: native-resolution video at 100% zoom skips no-op Lanczos scale+crop (20-35% faster + zero resample loss)
        if (!isImage && safeSrcW === W && safeSrcH === H && zFactor <= 1.005) {
            filters.push(`${vInputPad}${mediaPrep},setsar=1[${vLabel}]`);
        } else {
            filters.push(`${vInputPad}${mediaPrep},scale=${snapEven(W * zFactor)}:${snapEven(H * zFactor)}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}:x='(iw-${W})*${posXExpr}':y='(ih-${H})/2'${kenBurns(H)}[${vLabel}]`);
        }
    }

    const { inDur, outDur } = resolveSceneFade(scenes, i);
    const fadeColor = "#000000";
    const fadeParts: string[] = [];
    if (inDur > 0.01) fadeParts.push(`fade=t=in:st=0:d=${inDur.toFixed(3)}:color=${fadeColor}`);
    if (outDur > 0.01) fadeParts.push(`fade=t=out:st=${Math.max(0, dur - outDur).toFixed(3)}:d=${outDur.toFixed(3)}:color=${fadeColor}`);
    const vFaded = fadeParts.length ? `v_fad_${i}` : vLabel;
    if (fadeParts.length) filters.push(`[${vLabel}]${fadeParts.join(",")}[${vFaded}]`);

    // Lock all scene branding & editorial overlays at 100% opacity from Frame 0 (zero whole-overlay fade-in)
    if (overlayLabel) {
        filters.push(
            `[${vFaded}][${overlayLabel}]overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1,${OVERLAY_OUTPUT_TAIL}[v_sc_${i}]`,
        );
    } else {
        filters.push(
            `[${ovIdx}:v]scale=${W}:${H}:flags=${OV_SCALE_FLAGS},format=rgba[ov_sc_${i}]`,
            `[${vFaded}][ov_sc_${i}]overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1,${OVERLAY_OUTPUT_TAIL}[v_sc_${i}]`,
        );
    }

    const aLabel = `a_sc_${i}`;
    const aInputPad = customLoopAudioSource ? `[${customLoopAudioSource}]` : `[${mediaIdx}:a]`;
    const vol = draft.isMuted ? 0 : clamp(Number.isFinite(draft.volume) ? draft.volume! : 1, 0, 1);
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
