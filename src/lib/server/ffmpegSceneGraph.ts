import {
    HEADING_ENTER_OFFSET_PX, HEADING_EXIT_OFFSET_PX,
    canCarryOutroAudio, clamp, frameDurationSec, frameToTime, getAudioSampleCount, rationalFromFloat, rationalToFfmpegRate,
    resolveAudioBoundaryModes, resolveSceneFade, resolveSceneHeadingTiming, resolveVideoGrade, resolveVideoSharpen, timeToFrame,
    type DetectedCropRect, type RationalFps, type ResolvedHeadingTiming, type TimelineScene, type VideoDraft,
} from "@/types/news";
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
    rationalFps?: RationalFps;
    fpsRatio?: string;
    videoInputPreNormalizedFps?: boolean;
    frameCount?: number;
    sampleCount?: number;
    audioEndSamples?: number;
    is45: boolean;
    isImage: boolean;
    srcWidth: number;
    srcHeight: number;
    srcCrop?: DetectedCropRect;
    srcHasAudio: boolean;
    srcIsHdr?: boolean;
    mediaIdx: number;
    overlayLabel: string;
    headingOverlayLabel?: string;
    carryOutroAudio?: boolean;
    customLoopVideoSource: string | null;
    customLoopAudioSource: string | null;
    loopTrim: string;
    aLoopTrim: string;
}

export const OV_SCALE_FLAGS = "lanczos+accurate_rnd+full_chroma_int";
// 1/120000 yields exact integer ticks/frame for ALL broadcast rates (23.976=5005, 24=5000, 25=4800, 29.97=4004, 30=4000, 50=2400, 59.94=2002, 60=2000)
export const OVERLAY_OUTPUT_TAIL = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,settb=1/120000";
const HDR_TONEMAP = ",zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p";

/** Builds the FFmpeg `eq` colour-grade filter string matching preview SVG linear/gamma/saturate 1:1. */
export const buildVideoGradeFilter = (
    draft: Pick<VideoDraft, "gradeGamma" | "gradeContrast" | "gradeSaturation">
): string => {
    const grade = resolveVideoGrade(draft);
    if (grade.isNeutral) return "";
    const parts: string[] = [];
    if (grade.contrastPct !== 100) parts.push(`contrast=${grade.contrast.toFixed(2)}`);
    if (grade.gammaPct !== 100) parts.push(`gamma=${grade.gamma.toFixed(2)}`);
    if (grade.saturationPct !== 100) parts.push(`saturation=${grade.saturation.toFixed(2)}`);
    return parts.length ? `,eq=${parts.join(":")}` : "";
};

/** Pre-scale `hqdn3d` denoise filter for `≤720p` clips (constant native dims, safe with dynamic 4:5 zoom). */
export const buildVideoDenoiseFilter = (
    draft: Pick<VideoDraft, "gradeSharpenMode" | "gradeSharpen">,
    srcWidth?: number,
    srcHeight?: number,
    isImage = false
): string => {
    if (isImage) return "";
    const sharpen = resolveVideoSharpen(draft, srcWidth, srcHeight);
    return sharpen.isActive && sharpen.denoiseFilter ? `,${sharpen.denoiseFilter}` : "";
};

/** Post-scale Contrast Adaptive Sharpening (`cas`) filter applied on final `W × H` video before overlays. */
export const buildVideoSharpenFilter = (
    draft: Pick<VideoDraft, "gradeSharpenMode" | "gradeSharpen">,
    srcWidth?: number,
    srcHeight?: number,
    isImage = false
): string => {
    if (isImage) return "";
    const sharpen = resolveVideoSharpen(draft, srcWidth, srcHeight);
    return sharpen.isActive && sharpen.casStrength > 0 ? `cas=strength=${sharpen.casStrength.toFixed(2)}` : "";
};

const snapEven = (v: number) => Math.max(2, Math.round(v / 2) * 2);

const resolve45ContainGeometry = (srcW: number, srcH: number, canvasW: number, canvasH: number) => {
    const w = Number.isFinite(srcW) && srcW > 0 ? srcW : canvasW;
    const h = Number.isFinite(srcH) && srcH > 0 ? srcH : canvasH;
    const hContain = Math.min(canvasH, Math.round(canvasW / (w / h)));
    return { hContain, scaleFill: Math.max(1.0, canvasH / Math.max(1, hContain)) };
};

const buildScaledCropExpr = (
    W: number, H: number, srcW: number, srcH: number, zoomExpr: string | null, staticZFactor: number, posXExpr: string, panYExpr: string, kbMulExpr = ""
): string => {
    if (zoomExpr || kbMulExpr) {
        const aspect = Number.isFinite(srcW) && Number.isFinite(srcH) && srcW > 0 && srcH > 0 ? srcW / srcH : W / H;
        const coverH = Math.max(H, W / aspect);
        const coverW = coverH * aspect;
        const zMul = zoomExpr
            ? `(${zoomExpr})${kbMulExpr}`
            : `${staticZFactor > 1.005 ? staticZFactor.toFixed(4) : "1"}${kbMulExpr}`;
        const swExpr = `max(${W},ceil(${coverW.toFixed(4)}*${zMul}/2)*2)`;
        const shExpr = `max(${H},ceil(${coverH.toFixed(4)}*${zMul}/2)*2)`;
        const cropXExpr = `max(0,(${swExpr}-${W})*(${posXExpr}))`;
        const cropYExpr = panYExpr === "0.5000"
            ? `max(0,(${shExpr}-${H})/2)`
            : `max(0,(${shExpr}-${H})*(${panYExpr}))`;
        return `scale=w='${swExpr}':h='${shExpr}':eval=frame:flags=lanczos,crop=${W}:${H}:x='${cropXExpr}':y='${cropYExpr}'`;
    }
    const scalePart = staticZFactor > 1.005
        ? `scale=${snapEven(W * staticZFactor)}:${snapEven(H * staticZFactor)}:force_original_aspect_ratio=increase:flags=lanczos`
        : `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`;
    const cropYExpr = panYExpr === "0.5000" ? `(ih-${H})/2` : `(ih-${H})*(${panYExpr})`;
    return `${scalePart},crop=${W}:${H}:x='(iw-${W})*${posXExpr}':y='${cropYExpr}'`;
};

const AMBIENT_HALO_H = 360;
const AMBIENT_MID_H = 272;
const AMBIENT_NEAR_H = 180;

/**
 * Builds the 1:1 FFmpeg equivalent of `AmbientBlurStack.tsx`:
 * 3-tier progressive Gaussian blur (`far ~72px`, `mid ~24px`, `near ~3px`), multiplicative YUV LUT
 * brightness/saturation, static 1-frame 1px-wide alpha masks (`alphamerge` + native YUV `overlay`),
 * and the `0px -> 210px (52%) -> 360px (100% #000)` black fade scrim, cropped or black-padded to `spillH`.
 */
export const buildAmbientSpillFilter = (
    W: number,
    inputPad: string,
    outputPad: string,
    cropH: number,
    cropY: number | string,
    spillH: number,
    isTop: boolean
): string[] => {
    const p = outputPad;
    const safeSpillH = snapEven(Math.max(2, spillH));
    const cropYArg = typeof cropY === "number" ? String(cropY) : `'${cropY}'`;
    const farW = snapEven(Math.max(32, W / 6));
    const midW = snapEven(Math.max(32, W / 4));
    const nearW = snapEven(Math.max(64, W / 2));

    const dMid = isTop ? `(${AMBIENT_MID_H - 1}-Y)` : "Y";
    const dNear = isTop ? `(${AMBIENT_NEAR_H - 1}-Y)` : "Y";
    const dScrim = isTop ? `(${AMBIENT_HALO_H - 1}-Y)` : "Y";
    const midOverlayY = isTop ? AMBIENT_HALO_H - AMBIENT_MID_H : 0;
    const nearOverlayY = isTop ? AMBIENT_HALO_H - AMBIENT_NEAR_H : 0;

    const tailResize = safeSpillH < AMBIENT_HALO_H
        ? `,crop=${W}:${safeSpillH}:0:${isTop ? AMBIENT_HALO_H - safeSpillH : 0}`
        : safeSpillH > AMBIENT_HALO_H
            ? `,pad=${W}:${safeSpillH}:0:${isTop ? safeSpillH - AMBIENT_HALO_H : 0}:color=black`
            : "";

    return [
        `[${inputPad}]crop=${W}:${cropH}:0:${cropYArg}:exact=1,vflip,split=3[${p}_sf][${p}_sm][${p}_sn]`,
        `[${p}_sf]scale=${farW}:90:flags=bilinear,gblur=sigma=12,scale=${W}:${AMBIENT_HALO_H}:flags=bilinear,lutyuv=y='16+(val-16)*0.55':u='128+(val-128)*1.55':v='128+(val-128)*1.55',format=yuv420p[${p}_far]`,
        `[${p}_sm]scale=${midW}:136:flags=bilinear,gblur=sigma=6,scale=${W}:${AMBIENT_MID_H}:flags=bilinear,lutyuv=y='16+(val-16)*0.75':u='128+(val-128)*1.30':v='128+(val-128)*1.30',format=yuva420p[${p}_my]`,
        `color=c=black:s=1x${AMBIENT_MID_H}:r=1:d=1,format=gray,geq=lum='255*if(lte(${dMid},68),1,max(0,1-(${dMid}-68)/204))',scale=${W}:${AMBIENT_MID_H}:flags=fast_bilinear[${p}_ma]`,
        `[${p}_my][${p}_ma]alphamerge=eof_action=repeat:repeatlast=1[${p}_mid]`,
        `[${p}_far][${p}_mid]overlay=0:${midOverlayY}:format=yuv420[${p}_m1]`,
        `[${p}_sn]scale=${nearW}:90:flags=bilinear,gblur=sigma=1.5,scale=${W}:${AMBIENT_NEAR_H}:flags=bilinear,format=yuva420p[${p}_ny]`,
        `color=c=black:s=1x${AMBIENT_NEAR_H}:r=1:d=1,format=gray,geq=lum='255*if(lte(${dNear},32),1-0.32*(${dNear}/32),if(lte(${dNear},86),0.68-0.44*((${dNear}-32)/54),if(lte(${dNear},162),0.24*(1-(${dNear}-86)/76),0)))',scale=${W}:${AMBIENT_NEAR_H}:flags=fast_bilinear[${p}_na]`,
        `[${p}_ny][${p}_na]alphamerge=eof_action=repeat:repeatlast=1[${p}_near]`,
        `[${p}_m1][${p}_near]overlay=0:${nearOverlayY}:format=yuv420[${p}_m2]`,
        `color=c=#000000:s=${W}x${AMBIENT_HALO_H}:r=1:d=1,scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[${p}_sc]`,
        `color=c=black:s=1x${AMBIENT_HALO_H}:r=1:d=1,format=gray,geq=lum='255*if(lte(${dScrim},210),0.52*(${dScrim}/210),0.52+0.48*min(1,(${dScrim}-210)/150))',scale=${W}:${AMBIENT_HALO_H}:flags=fast_bilinear[${p}_sa]`,
        `[${p}_sc][${p}_sa]alphamerge[${p}_scrim]`,
        `[${p}_m2][${p}_scrim]overlay=0:0:format=yuv420:eof_action=repeat:repeatlast=1${tailResize}[${outputPad}]`,
    ];
};

const buildSpriteCropFilter = (
    inputIdx: number,
    meta: SpriteTrackMeta,
    idxExpr: string,
    outLabel: string,
    loopSpec?: { fpsRatio: string; frameCount: number }
): string => {
    const { cellW, cellH, cols, frameCount } = meta;
    const cropExpr = cols >= frameCount
        ? `crop=${cellW}:${cellH}:x='(${idxExpr})*${cellW}':y=0`
        : `crop=${cellW}:${cellH}:x='mod(${idxExpr},${cols})*${cellW}':y='floor((${idxExpr})/${cols})*${cellH}'`;
    const loopChain = loopSpec
        ? `loop=loop=-1:size=1:start=0,fps=fps=${loopSpec.fpsRatio}:round=near,trim=end_frame=${Math.max(1, loopSpec.frameCount)},setpts=PTS-STARTPTS,`
        : "";
    return `[${inputIdx}:v]format=rgba,${loopChain}${cropExpr}[${outLabel}]`;
};

const buildEmblemIndexExpr = (meta: EmblemSpriteMeta): string => {
    const maxActive = Math.max(1, meta.frameCount - 1);
    const limit = Math.min(meta.cues.length, 64);
    const sorted = meta.cues
        .slice(0, limit)
        .filter((c): c is number => typeof c === "number" && Number.isFinite(c))
        .map((c) => Math.max(0, c))
        .sort((a, b) => a - b);
    let expr = "0";
    // Wrap ascending so the most recently triggered cue sits outermost and overrides earlier overlapping cues
    for (let i = 0; i < sorted.length; i++) {
        const start = sorted[i]!;
        const startStr = start.toFixed(3);
        // Match preview (`local >= 0.005`) so t=0 stays on resting gold dot Frame 0
        const winStartStr = start < 0.005 ? "0.005" : startStr;
        const endStr = (start + meta.cueDuration).toFixed(3);
        expr = `if(gte(t,${winStartStr})*lt(t,${endStr}),min(${maxActive},max(1,floor((t-${startStr})*${meta.fps})+1)),${expr})`;
    }
    return expr;
};

const buildWordmarkIndexExpr = (meta: WordmarkSpriteMeta): string => {
    const combined: Array<{ time: number; startIdx: number }> = [];
    if (meta.sheenFrames > 0) {
        if (meta.sheenStartIndex !== undefined && Array.isArray(meta.sheenCues)) {
            for (const c of meta.sheenCues.slice(0, 64)) {
                if (typeof c === "number" && Number.isFinite(c)) combined.push({ time: Math.max(0, c), startIdx: meta.sheenStartIndex });
            }
        }
        if (meta.rtlSheenStartIndex !== undefined && Array.isArray(meta.rtlSheenCues)) {
            for (const c of meta.rtlSheenCues.slice(0, 64)) {
                if (typeof c === "number" && Number.isFinite(c)) combined.push({ time: Math.max(0, c), startIdx: meta.rtlSheenStartIndex });
            }
        }
    }
    combined.sort((a, b) => a.time - b.time);
    let expr = String(meta.restIndex);
    // Wrap ascending so the most recently triggered sheen cue sits outermost (matches starMorphMath.ts)
    for (let i = 0; i < combined.length; i++) {
        const entry = combined[i]!;
        const startStr = entry.time.toFixed(3);
        const endStr = (entry.time + meta.sheenDuration).toFixed(3);
        const maxIdx = entry.startIdx + meta.sheenFrames - 1;
        expr = `if(gte(t,${startStr})*lt(t,${endStr}),min(${maxIdx},max(${entry.startIdx},${entry.startIdx}+floor((t-${startStr})*${meta.fps}))),${expr})`;
    }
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

const STRAIGHT_ALPHA_OVERLAY_TAIL = "format=auto:alpha=straight";

const buildStaticLoopChain = (fpsRatio: string, frameCount: number): string =>
    `loop=loop=-1:size=1:start=0,fps=fps=${fpsRatio}:round=near,trim=end_frame=${Math.max(1, frameCount)},setpts=PTS-STARTPTS,`;

const appendLogoSprites = (
    inputLabel: string,
    sprites: LogoSpritePair,
    prefix: string,
    enableArg: string,
    filters: string[],
    loopSpec?: { fpsRatio: string; frameCount: number }
): string => {
    let cur = inputLabel;
    if (sprites.emblem) {
        const { inputIdx, meta } = sprites.emblem;
        const ovLabel = `ov_${prefix}_emb`;
        const outLabel = `v_${prefix}_emb`;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildEmblemIndexExpr(meta), ovLabel, loopSpec),
            `[${cur}][${ovLabel}]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:${STRAIGHT_ALPHA_OVERLAY_TAIL}${enableArg}[${outLabel}]`,
        );
        cur = outLabel;
    }
    if (sprites.wordmark) {
        const { inputIdx, meta } = sprites.wordmark;
        const ovLabel = `ov_${prefix}_wm`;
        const outLabel = `v_${prefix}_wm`;
        filters.push(
            buildSpriteCropFilter(inputIdx, meta, buildWordmarkIndexExpr(meta), ovLabel, loopSpec),
            `[${cur}][${ovLabel}]overlay=${Math.round(meta.x)}:${Math.round(meta.y)}:${STRAIGHT_ALPHA_OVERLAY_TAIL}${enableArg}[${outLabel}]`,
        );
        cur = outLabel;
    }
    return cur;
};

interface GlobalMotionOverlayInputs extends LogoSpritePair {
    slashes?: { inputIdx: number; meta: SlashMotionMeta };
    mainDuration: number;
    hasOutro: boolean;
    fpsRatio?: string;
    frameCount?: number;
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
    const loopSpec = motion.fpsRatio && motion.frameCount ? { fpsRatio: motion.fpsRatio, frameCount: motion.frameCount } : undefined;
    let cur = appendLogoSprites(inputLabel, motion, "mot", enableArg, filters, loopSpec);

    if (motion.slashes) {
        const { inputIdx, meta } = motion.slashes;
        const slashLoop = loopSpec ? buildStaticLoopChain(loopSpec.fpsRatio, loopSpec.frameCount) : "";
        filters.push(
            `[${inputIdx}:v]format=rgba,${slashLoop}split=2[sl1_in][sl2_in]`,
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
    motion: LogoSpritePair,
    loopSpec?: { fpsRatio: string; frameCount: number }
): { filters: string[]; outputLabel: string } => {
    const filters: string[] = [];
    return { filters, outputLabel: appendLogoSprites(inputLabel, motion, "outro", "", filters, loopSpec) };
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
    opts: { width: number; height: number; totalDuration: number; targetFps: number; fpsRatio?: string; is916: boolean; yExpr?: string }
): { filters: string[]; outputLabel: string } => {
    const dur = Math.max(0.1, Number.isFinite(opts.totalDuration) ? opts.totalDuration : 0.1);
    const barH = PROGRESS_BAR_HEIGHT_PX;
    const rawY = opts.yExpr ?? (opts.is916 ? "0" : String(Math.max(0, opts.height - barH)));
    const barYArg = /^-?\d+(?:\.\d+)?$/.test(rawY) ? rawY : `'${rawY}'`;
    const durStr = dur.toFixed(6);
    const fpsExpr = opts.fpsRatio || rationalToFfmpegRate(rationalFromFloat(opts.targetFps, 30));
    return {
        filters: [
            `color=c=#d1a84b:s=${opts.width}x${barH}:r=${fpsExpr},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v_pbar_fg]`,
            `[${inputLabel}][v_pbar_fg]overlay=x='-W+round(W*min(1,t/${durStr}))':y=${barYArg}:shortest=1,${OVERLAY_OUTPUT_TAIL}[v_pbar]`,
        ],
        outputLabel: "v_pbar",
    };
};

/** Builds 1:1 FFmpeg alpha + Y-lift filters matching `evaluateHeadingPresenceInto` for timed scene headings. */
export function buildHeadingOverlayFilters(
    baseLabel: string,
    headingLabel: string,
    outLabel: string,
    index: number,
    timing: ResolvedHeadingTiming,
    fpsRatio: string,
    targetFps: number,
    sceneFrames: number
): string[] {
    const startStr = timing.start.toFixed(4);
    const endStr = timing.end.toFixed(4);
    // Half-open [start, end) prevents 1-frame overshoot on cut transitions
    const enableExpr = `gte(t,${startStr})*lt(t,${endStr})`;
    const hasAlphaFade = timing.inDur > 0 || timing.outDur > 0;
    const filters: string[] = [];

    let srcPad = headingLabel;
    if (hasAlphaFade) {
        const animPad = `hd_anim_${index}`;
        const trimFrames = Math.min(Math.max(2, sceneFrames), Math.max(2, Math.ceil((timing.end + 0.15) * targetFps)));
        const fades: string[] = [];
        if (timing.inDur > 0) fades.push(`fade=t=in:st=${startStr}:d=${timing.inDur.toFixed(4)}:alpha=1`);
        if (timing.outDur > 0) fades.push(`fade=t=out:st=${Math.max(0, timing.end - timing.outDur).toFixed(4)}:d=${timing.outDur.toFixed(4)}:alpha=1`);
        filters.push(
            `[${headingLabel}]loop=loop=-1:size=1:start=0,fps=fps=${fpsRatio}:round=near,trim=end_frame=${trimFrames},setpts=PTS-STARTPTS,${fades.join(",")}[${animPad}]`
        );
        srcPad = animPad;
    }

    let yExpr = "0";
    if (timing.style === "lift" && hasAlphaFade) {
        const terms: string[] = [];
        if (timing.inDur > 0) {
            const sInStr = (timing.start + timing.inDur).toFixed(4);
            const inDStr = timing.inDur.toFixed(4);
            terms.push(`between(t,${startStr},${sInStr})*${HEADING_ENTER_OFFSET_PX}*pow(max(0,1-(t-${startStr})/${inDStr}),3)`);
        }
        if (timing.outDur > 0) {
            const eOutStr = Math.max(0, timing.end - timing.outDur).toFixed(4);
            const outDStr = timing.outDur.toFixed(4);
            terms.push(`between(t,${eOutStr},${endStr})*(${HEADING_EXIT_OFFSET_PX})*(1-cos(PI*(t-${eOutStr})/${outDStr}))/2`);
        }
        if (terms.length) yExpr = `'${terms.join("+")}'`;
    }

    const eofTail = hasAlphaFade ? "eof_action=pass" : "eof_action=repeat:repeatlast=1";
    filters.push(`[${baseLabel}][${srcPad}]overlay=x=0:y=${yExpr}:enable='${enableExpr}':format=auto:alpha=straight:${eofTail},${OVERLAY_OUTPUT_TAIL}[${outLabel}]`);
    return filters;
}

/** Builds the FFmpeg filtergraph stages for a single scene (4:5 ambient spill or 9:16/16:9 full bleed, fade, overlay, audio). */
export function buildSceneFilterStages(ctx: SceneFilterContext): { filters: string[]; vMap: string; aMap: string } {
    const {
        index: i, scenes, draft, start, duration, width: W, height: H, targetFps,
        is45, isImage, srcWidth, srcHeight, srcHasAudio, srcIsHdr,
        mediaIdx, overlayLabel, headingOverlayLabel, customLoopVideoSource, customLoopAudioSource, loopTrim, aLoopTrim,
    } = ctx;

    const rationalFps: RationalFps = ctx.rationalFps ?? rationalFromFloat(targetFps, 30);
    const fpsExpr = ctx.fpsRatio || rationalToFfmpegRate(rationalFps);
    const frameCount = ctx.frameCount && ctx.frameCount > 0 ? Math.round(ctx.frameCount) : Math.max(1, timeToFrame(duration, rationalFps, "nearest"));
    const dur = Math.max(0.05, Number.isFinite(duration) ? duration : frameToTime(frameCount, rationalFps));
    const durStr = dur.toFixed(6);
    const sampleCount = ctx.sampleCount && ctx.sampleCount > 0 ? Math.round(ctx.sampleCount) : getAudioSampleCount(frameCount, rationalFps, 48_000);
    const frameDur = frameDurationSec(rationalFps);

    const validCrop = !isImage && ctx.srcCrop
        && Number.isFinite(ctx.srcCrop.width) && Number.isFinite(ctx.srcCrop.height)
        && Number.isFinite(ctx.srcCrop.x) && Number.isFinite(ctx.srcCrop.y)
        && ctx.srcCrop.width >= 64 && ctx.srcCrop.height >= 64
        && ctx.srcCrop.x >= 0 && ctx.srcCrop.y >= 0
        ? ctx.srcCrop
        : undefined;
    const nativeSrcW = Number.isFinite(srcWidth) && srcWidth > 0 ? srcWidth : W;
    const nativeSrcH = Number.isFinite(srcHeight) && srcHeight > 0 ? srcHeight : H;
    const safeSrcW = validCrop ? validCrop.width : nativeSrcW;
    const safeSrcH = validCrop ? validCrop.height : nativeSrcH;
    const matte = `color=c=#000000:s=${W}x${H}:d=${durStr}:r=${fpsExpr},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,trim=end_frame=${frameCount},setpts=PTS-STARTPTS`;

    const filters: string[] = [];
    const { hContain, scaleFill } = is45 ? resolve45ContainGeometry(safeSrcW, safeSrcH, W, H) : { hContain: H, scaleFill: 1 };
    const framingPlan = buildSceneFramingPlan(
        draft,
        start,
        dur,
        is45 ? { is45: true, canvasH: H, hContain, scaleFill, frameDurationSec: frameDur } : { frameDurationSec: frameDur }
    );
    const { posXExpr, panYExpr, zoomExpr, staticZoomFactor } = framingPlan;
    const vLabel = `v_base_${i}`;
    const vInputPad = customLoopVideoSource ? `[${customLoopVideoSource}]` : `[${mediaIdx}:${isImage ? "v" : "V"}]`;
    const cropFilter = validCrop ? `,crop=${Math.round(validCrop.width)}:${Math.round(validCrop.height)}:${Math.round(validCrop.x)}:${Math.round(validCrop.y)}:exact=1` : "";
    const gradeFilter = buildVideoGradeFilter(draft);
    const resolvedSharpen = isImage ? null : resolveVideoSharpen(draft, nativeSrcW, nativeSrcH);
    const denoiseFilter = resolvedSharpen?.isActive && resolvedSharpen.denoiseFilter ? `,${resolvedSharpen.denoiseFilter}` : "";
    const sharpenFilter = resolvedSharpen?.isActive && resolvedSharpen.casStrength > 0 ? `,cas=strength=${resolvedSharpen.casStrength.toFixed(2)}` : "";
    // Always setpts=PTS-STARTPTS BEFORE fps=round=near, then hard-cap at exact frameCount for zero concat drift
    const mediaPrep = isImage
        ? `fps=fps=${fpsExpr}:round=near,trim=end_frame=${frameCount},setpts=PTS-STARTPTS${gradeFilter}`
        : `${loopTrim}setpts=PTS-STARTPTS,${ctx.videoInputPreNormalizedFps ? "tpad=stop_mode=clone:stop_duration=0.25," : `fps=fps=${fpsExpr}:round=near,`}trim=end_frame=${frameCount},setpts=PTS-STARTPTS${cropFilter}${srcIsHdr ? HDR_TONEMAP : ""}${denoiseFilter}${gradeFilter}`;
    const kbMulExpr = isImage ? `*(1+0.04*min(1,t/${durStr}))` : "";

    if (is45) {
        const scale45Info = framingPlan.scale45Info!;
        const boxHInfo = framingPlan.boxHInfo!;
        const topYInfo = framingPlan.topYInfo!;
        const staticTopY = Math.round(topYInfo.minY);
        const needsTopSpill = topYInfo.maxY > 2;

        if (!boxHInfo.isConstant) {
            const fgScale = `scale=w='ceil(${W}*(${scale45Info.expr})${kbMulExpr}/2)*2':h='ceil(${hContain}*(${scale45Info.expr})${kbMulExpr}/2)*2':eval=frame:force_original_aspect_ratio=increase:flags=lanczos`;
            const fgOverlayY = panYExpr === "0.5000"
                ? `round((${topYInfo.expr})-(h-(${boxHInfo.expr}))/2)`
                : `round((${topYInfo.expr})-(h-(${boxHInfo.expr}))*(${panYExpr}))`;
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
                const spillSrcH = snapEven(Math.max(2, Math.min(Math.floor(boxHInfo.minH), Math.round(hContain * 0.45))));
                const maxCropY = Math.max(0, H - spillSrcH);
                const botCropYExpr = `max(0,min(${maxCropY},round((${topYInfo.expr})+(${boxHInfo.expr}))-${spillSrcH}-2))`;
                const topCropYExpr = `max(0,min(${maxCropY},round(${topYInfo.expr})+2))`;
                const bottomSpillH = snapEven(Math.max(2, H - Math.floor(topYInfo.minY) - Math.floor(boxHInfo.minH) + 2));
                const botOverlayYExpr = `max(0,round((${topYInfo.expr})+(${boxHInfo.expr}))-if(gte(round((${topYInfo.expr})+(${boxHInfo.expr})),${H}),0,1))`;
                const splitOutputs = needsTopSpill ? `[fg_placed_${i}][bg_bot_raw_${i}][bg_top_raw_${i}]` : `[fg_placed_${i}][bg_bot_raw_${i}]`;
                filters.push(
                    `${vInputPad}${mediaPrep},${fgScale}[fg_main_${i}]`,
                    `${matte}[canvas_${i}]`,
                    `[canvas_${i}][fg_main_${i}]${fgOverlay},split=${needsTopSpill ? 3 : 2}${splitOutputs}`,
                    ...buildAmbientSpillFilter(W, `bg_bot_raw_${i}`, `bg_spill_${i}`, spillSrcH, botCropYExpr, bottomSpillH, false),
                    `[fg_placed_${i}][bg_spill_${i}]overlay=0:'${botOverlayYExpr}'[${needsTopSpill ? `bg_bot_ready_${i}` : vLabel}]`,
                );
                if (needsTopSpill) {
                    const topSpillH = snapEven(Math.ceil(topYInfo.maxY) + 2);
                    const topOverlayYExpr = `round(${topYInfo.expr})+if(gt(round(${topYInfo.expr}),0),1,0)-${topSpillH}`;
                    filters.push(
                        ...buildAmbientSpillFilter(W, `bg_top_raw_${i}`, `bg_top_spill_${i}`, spillSrcH, topCropYExpr, topSpillH, true),
                        `[bg_bot_ready_${i}][bg_top_spill_${i}]overlay=0:'${topOverlayYExpr}'[${vLabel}]`,
                    );
                }
            }
        } else {
            const boxH = Math.min(H, snapEven(boxHInfo.minH));
            const fgBox = buildScaledCropExpr(W, boxH, safeSrcW, safeSrcH, zoomExpr, staticZoomFactor, posXExpr, panYExpr, kbMulExpr);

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
                        ...buildAmbientSpillFilter(W, `fg_src_${i}`, `bg_spill_${i}`, spillSrcH, Math.max(0, boxH - spillSrcH), bottomSpillH, false),
                        `${matte}[canvas_${i}]`,
                        `[canvas_${i}][bg_spill_${i}]overlay=0:${botOverlayY}[bg_ready_${i}]`,
                    );
                    if (needsTopSpill) {
                        const topSpillH = snapEven(Math.ceil(topYInfo.maxY) + 2);
                        const topOverlayY = topYInfo.isConstant ? "0" : `'(${topYInfo.expr})+2-${topSpillH}'`;
                        filters.push(
                            ...buildAmbientSpillFilter(W, `fg_top_src_${i}`, `bg_top_spill_${i}`, spillSrcH, 0, topSpillH, true),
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
        filters.push(`${vInputPad}${mediaPrep},${buildScaledCropExpr(W, H, safeSrcW, safeSrcH, zoomExpr, staticZoomFactor, posXExpr, panYExpr, kbMulExpr)}[${vLabel}]`);
    }

    const vSharp = sharpenFilter ? `v_shp_${i}` : vLabel;
    if (sharpenFilter) filters.push(`[${vLabel}]${sharpenFilter}[${vSharp}]`);

    const { inDur, outDur } = resolveSceneFade(scenes, i);
    const fadeColor = "#000000";
    const fadeParts: string[] = [];
    if (inDur > 0.01) fadeParts.push(`fade=t=in:st=0:d=${inDur.toFixed(3)}:color=${fadeColor}`);
    if (outDur > 0.01) fadeParts.push(`fade=t=out:st=${Math.max(0, dur - outDur).toFixed(3)}:d=${outDur.toFixed(3)}:color=${fadeColor}`);
    const vFaded = fadeParts.length ? `v_fad_${i}` : vSharp;
    if (fadeParts.length) filters.push(`[${vSharp}]${fadeParts.join(",")}[${vFaded}]`);

    // Composite chrome/scrim underneath optional heading layer (matches preview z-index: topScrim z-6 < heading z-9)
    if (headingOverlayLabel) {
        const vChr = `v_chr_${i}`;
        const headingTiming = resolveSceneHeadingTiming(scenes[i]);
        filters.push(`[${vFaded}][${overlayLabel}]overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1[${vChr}]`);
        if (headingTiming.isTimed) {
            filters.push(
                ...buildHeadingOverlayFilters(vChr, headingOverlayLabel, `v_sc_${i}`, i, headingTiming, fpsExpr, targetFps, frameCount),
            );
        } else {
            // Always consume headingOverlayLabel even if timing falls back to static (prevents unconnected pad crash)
            filters.push(
                `[${vChr}][${headingOverlayLabel}]overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1,${OVERLAY_OUTPUT_TAIL}[v_sc_${i}]`,
            );
        }
    } else {
        filters.push(
            `[${vFaded}][${overlayLabel}]overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1,${OVERLAY_OUTPUT_TAIL}[v_sc_${i}]`,
        );
    }

    const aLabel = `a_sc_${i}`;
    const aInputPad = customLoopAudioSource ? `[${customLoopAudioSource}]` : `[${mediaIdx}:a]`;
    const sceneMuted = Boolean(scenes[i]?.muteAudio);
    const vol = (draft.isMuted || sceneMuted) ? 0 : clamp(Number.isFinite(draft.volume) ? draft.volume! : 1, 0, 1);
    if (isImage || !srcHasAudio || vol === 0) {
        filters.push(`anullsrc=r=48000:cl=stereo:d=${durStr},atrim=end_sample=${sampleCount}[${aLabel}]`);
    } else {
        const { inAudioMode, outAudioMode } = resolveAudioBoundaryModes(
            scenes, i, Boolean(draft.enableOutro), ctx.carryOutroAudio ?? canCarryOutroAudio(draft)
        );
        const effectiveAudioSamples = ctx.audioEndSamples !== undefined
            && Number.isFinite(ctx.audioEndSamples)
            && ctx.audioEndSamples > 0
            && ctx.audioEndSamples < sampleCount
            && !ctx.carryOutroAudio
            ? Math.max(1, Math.round(ctx.audioEndSamples))
            : sampleCount;
        const audioFadeDur = effectiveAudioSamples < sampleCount ? effectiveAudioSamples / 48_000 : dur;
        const aFades = [
            `${aLoopTrim}asetpts=PTS-STARTPTS`, `aresample=48000:resampler=soxr`, `aformat=channel_layouts=stereo`,
            ...buildAudioFadeFilters(vol, audioFadeDur, inDur, outDur, inAudioMode, outAudioMode),
            ...(effectiveAudioSamples < sampleCount ? [`atrim=end_sample=${effectiveAudioSamples}`] : []),
            `apad=whole_len=${sampleCount}`, `atrim=end_sample=${sampleCount}`, `asetpts=PTS-STARTPTS`,
        ];
        filters.push(`${aInputPad}${aFades.join(",")}[${aLabel}]`);
    }

    return { filters, vMap: `[v_sc_${i}]`, aMap: `[${aLabel}]` };
}

/** True when a multi-pass looped scene needs an `[a_loop_src_i]` audio concat pad. */
export const shouldAllocateLoopAudioPad = (opts: {
    hasAudio: boolean;
    exportAudioVol: number;
    sceneMuted?: boolean;
    carryOutroFromThisScene: boolean;
}): boolean => Boolean(opts.hasAudio && opts.exportAudioVol > 0 && !opts.sceneMuted && !opts.carryOutroFromThisScene);

const isValidSprite = (m: unknown): m is SpriteTrackMeta => {
    const s = m as Partial<SpriteTrackMeta> | null | undefined;
    return Boolean(
        s && typeof s === "object"
        && Number.isFinite(s.x) && Number.isFinite(s.y)
        && Number.isFinite(s.cellW) && (s.cellW ?? 0) >= 2 && (s.cellW ?? 0) <= 8192
        && Number.isFinite(s.cellH) && (s.cellH ?? 0) >= 2 && (s.cellH ?? 0) <= 8192
        && Number.isInteger(s.cols) && (s.cols ?? 0) >= 1 && (s.cols ?? 0) <= 4096
        && Number.isInteger(s.frameCount) && (s.frameCount ?? 0) >= 1 && (s.frameCount ?? 0) <= 4096
        && Number.isFinite(s.fps) && (s.fps ?? 0) >= 1 && (s.fps ?? 0) <= 120
    );
};

const isValidCueList = (cues: unknown): cues is number[] =>
    Array.isArray(cues) && cues.length <= 64 && cues.every((c) => typeof c === "number" && Number.isFinite(c) && c >= 0);

/** Validates emblem sprite metadata sent in an export motion manifest. */
export const isValidEmblemMeta = (m: unknown): m is EmblemSpriteMeta => {
    const e = m as Partial<EmblemSpriteMeta> | null | undefined;
    return isValidSprite(m) && Boolean(e && typeof e.cueDuration === "number" && Number.isFinite(e.cueDuration) && e.cueDuration > 0 && e.cueDuration <= 30 && isValidCueList(e.cues));
};

/** Validates wordmark sprite metadata and bounds-checks `sheenStartIndex` / `rtlSheenStartIndex`. */
export const isValidWordmarkMeta = (m: unknown): m is WordmarkSpriteMeta => {
    const w = m as Partial<WordmarkSpriteMeta> | null | undefined;
    if (!isValidSprite(m) || !w || typeof w.frameCount !== "number") return false;
    const fc = w.frameCount;
    const validIndex = (idx: unknown): idx is number =>
        typeof idx === "number" && Number.isInteger(idx) && idx >= 0
        && (w.sheenFrames === 0 ? idx <= fc : idx + (w.sheenFrames ?? 0) <= fc);
    return (
        typeof w.restIndex === "number" && Number.isInteger(w.restIndex) && w.restIndex >= 0 && w.restIndex < fc
        && typeof w.wipeFrames === "number" && Number.isInteger(w.wipeFrames) && w.wipeFrames >= 0 && w.wipeFrames <= fc
        && typeof w.sheenFrames === "number" && Number.isInteger(w.sheenFrames) && w.sheenFrames >= 0 && w.sheenFrames <= fc
        && (w.sheenStartIndex === undefined || validIndex(w.sheenStartIndex))
        && (w.rtlSheenStartIndex === undefined || validIndex(w.rtlSheenStartIndex))
        && typeof w.sheenDuration === "number" && Number.isFinite(w.sheenDuration) && w.sheenDuration >= 0 && w.sheenDuration <= 30
        && isValidCueList(w.sheenCues)
        && (w.rtlSheenCues === undefined || isValidCueList(w.rtlSheenCues))
    );
};

/** Validates slash vector motion metadata sent in an export motion manifest. */
export const isValidSlashMeta = (m: unknown): m is SlashMotionMeta => {
    const s = m as Partial<SlashMotionMeta> | null | undefined;
    return Boolean(
        s && typeof s === "object"
        && Number.isFinite(s.x1) && Number.isFinite(s.y1)
        && Number.isFinite(s.x2) && Number.isFinite(s.y2)
        && Number.isFinite(s.w) && (s.w ?? 0) >= 2 && (s.w ?? 0) <= 8192
        && Number.isFinite(s.h) && (s.h ?? 0) >= 2 && (s.h ?? 0) <= 8192
    );
};
