import {
    AudioBoundaryFadeMode, clamp, ensureSortedKeyframes, VideoDraft, TimelineScene, SUBTITLE_FONT_OPTIONS,
    getTopBoxOffsetY, interpolateKeyframe, resolveKeyframeSpan, resolveSubtitleFontSize, getDefaultVideoFraming,
    type VideoFraming, type VideoKeyframe,
} from "@/types/news";
import { getSubtitleHorizontalMargins, getSubtitleVerticalLayout, MIN_PROJECTED_CUE_SEC, projectSubtitlesToTimeline } from "@/utils/subtitleTimeline";
import { getDualSpeakerLines, SPEAKER_2_ASS_BGR } from "@/utils/subtitleEditorial";

const formatAssTime = (sec: number): string => {
    const csTotal = Math.round((Number.isFinite(sec) ? Math.max(0, sec) : 0) * 100);
    const h = Math.floor(csTotal / 360000);
    const m = Math.floor((csTotal % 360000) / 6000);
    const s = Math.floor((csTotal % 6000) / 100);
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(csTotal % 100).padStart(2, "0")}`;
};

const escapeAssText = (text: string): string =>
    text.replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}").replace(/\r?\n/g, "\\N");

/** Escapes a local file path for FFmpeg's `ass=` filter argument (cross-platform Windows/POSIX). */
export const escapeFfmpegFilterPath = (filePath: string): string =>
    filePath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");

const compute45BoxHeight = (zoom: number | undefined, canvasH: number, hContain: number): number =>
    Math.min(canvasH, hContain + (clamp(Number.isFinite(zoom) ? zoom! : 0, 0, 100) / 100) * (canvasH - hContain));

const compute45EffScale = (zoom: number, scaleFill: number): number => {
    const z = clamp(Number.isFinite(zoom) ? zoom : 0, 0, 200);
    return (1.0 + (Math.min(100, z) / 100) * (scaleFill - 1.0)) * (z > 100 ? z / 100 : 1);
};

const collectSceneBoundaries = (sortedKfs: readonly VideoKeyframe[], sceneStart: number, safeDur: number): number[] => {
    const raw: number[] = [0, safeDur];
    for (const kf of sortedKfs) {
        if (kf.easing === "snap" && kf.pre?.time !== undefined && Number.isFinite(kf.pre.time) && kf.pre.time < kf.time) {
            const preLocal = kf.pre.time - sceneStart;
            if (preLocal > 0.001 && preLocal < safeDur - 0.001) raw.push(preLocal);
        }
        const postLocal = kf.time - sceneStart;
        if (postLocal > 0.001 && postLocal < safeDur - 0.001) raw.push(postLocal);
    }
    raw.sort((a, b) => a - b);
    const deduped: number[] = [raw[0]!];
    for (let i = 1; i < raw.length; i++) {
        if (raw[i]! - deduped[deduped.length - 1]! > 0.001) deduped.push(raw[i]!);
    }
    if (deduped[deduped.length - 1]! < safeDur - 0.0005) deduped.push(safeDur);
    else deduped[deduped.length - 1] = safeDur;
    return deduped;
};

interface ChannelExpr { isConstant: boolean; expr: string; minV: number; maxV: number; }

/** Builds an exact piecewise FFmpeg `t` expression for a linear channel (`zoom`, `posX`, or `posY`) over pre-computed boundaries. */
const buildChannelExpr = (
    sortedKfs: readonly VideoKeyframe[],
    boundaries: readonly number[],
    fallback: VideoFraming,
    sceneStart: number,
    safeDur: number,
    selectValue: (f: { zoom: number; posX: number; posY: number }) => number,
    minDelta: number
): ChannelExpr => {
    const segments: { end: number; expr: string; minV: number; maxV: number; isConst: boolean }[] = [];
    let globalMin = Infinity;
    let globalMax = -Infinity;

    for (let i = 0; i < boundaries.length - 1; i++) {
        const aT = boundaries[i]!;
        const bT = boundaries[i + 1]!;
        const span = Math.max(0.001, bT - aT);
        const startVal = selectValue(interpolateKeyframe(sortedKfs, sceneStart + aT + Math.min(0.0005, span * 0.1), fallback));
        const endVal = selectValue(interpolateKeyframe(sortedKfs, sceneStart + bT - Math.min(0.0005, span * 0.1), fallback));
        const isConst = Math.abs(endVal - startVal) < 0.0005;

        let expr: string;
        if (isConst) {
            expr = startVal.toFixed(4);
        } else {
            const resolved = resolveKeyframeSpan(sortedKfs, sceneStart + (aT + bT) * 0.5, fallback);
            const gStartVal = resolved.kind === "glide" ? selectValue(resolved.start) : startVal;
            const gEndVal = resolved.kind === "glide" ? selectValue(resolved.end) : endVal;
            if (resolved.kind === "glide" && Math.abs(gEndVal - gStartVal) >= 0.0005) {
                const gSpan = Math.max(0.001, resolved.gEnd - resolved.gStart);
                expr = `(${gStartVal.toFixed(4)}+(${(gEndVal - gStartVal).toFixed(4)})*0.5*(1-cos(PI*(t+(${(sceneStart - resolved.gStart).toFixed(4)}))/${gSpan.toFixed(4)})))`;
            } else {
                expr = `(${startVal.toFixed(4)}+(${(endVal - startVal).toFixed(4)})*0.5*(1-cos(PI*(t-${aT.toFixed(4)})/${span.toFixed(4)})))`;
            }
        }
        const minV = isConst ? startVal : Math.min(startVal, endVal);
        const maxV = isConst ? startVal : Math.max(startVal, endVal);
        if (minV < globalMin) globalMin = minV;
        if (maxV > globalMax) globalMax = maxV;

        const prev = segments[segments.length - 1];
        if (isConst && prev?.isConst && prev.expr === expr) prev.end = bT;
        else segments.push({ end: bT, expr, minV, maxV, isConst });
    }

    const endVal = selectValue(interpolateKeyframe(sortedKfs, sceneStart + safeDur, fallback));
    if (globalMax - globalMin < minDelta && Math.abs(endVal - globalMin) < minDelta) {
        return { isConstant: true, expr: segments[0]!.expr, minV: globalMin, maxV: globalMax };
    }

    let expr = endVal.toFixed(4);
    for (let i = segments.length - 1; i >= 0; i--) {
        const seg = segments[i]!;
        if (i === segments.length - 1 && seg.isConst && Math.abs(endVal - seg.minV) < 0.0005) { expr = seg.expr; continue; }
        expr = `if(lt(t,${seg.end.toFixed(4)}),${seg.expr},${expr})`;
    }
    return { isConstant: false, expr, minV: Math.min(globalMin, endVal), maxV: Math.max(globalMax, endVal) };
};

const selectZoom = (f: { zoom: number }) => clamp(Number.isFinite(f.zoom) ? f.zoom : 0, 0, 200);
const selectPosXNorm = (f: { posX: number }) => clamp((Number.isFinite(f.posX) ? f.posX : 50) / 100, 0, 1);
const selectPosY = (f: { posY: number }) => clamp(Number.isFinite(f.posY) ? f.posY : 100, 0, 100);

const deriveZoomFactorExpr = (zInfo: ChannelExpr): string | null => {
    const minF = Math.max(1.0, zInfo.minV / 100);
    const maxF = Math.max(1.0, zInfo.maxV / 100);
    if (zInfo.isConstant || maxF - minF < 0.005) return null;
    return zInfo.minV >= 100 ? `((${zInfo.expr})/100)` : `max(1,(${zInfo.expr})/100)`;
};

const derive45ScaleExpr = (zInfo: ChannelExpr, scaleFill: number) => {
    const minV = compute45EffScale(zInfo.minV, scaleFill);
    const maxV = compute45EffScale(zInfo.maxV, scaleFill);
    if (zInfo.isConstant || maxV - minV < 0.005) return { isConstant: true, expr: minV.toFixed(4), minV, maxV };
    const expr = zInfo.maxV <= 100
        ? `(1+((${zInfo.expr})/100)*${(scaleFill - 1).toFixed(4)})`
        : zInfo.minV >= 100
            ? `(${scaleFill.toFixed(4)}*((${zInfo.expr})/100))`
            : `((1+(min(100,(${zInfo.expr}))/100)*${(scaleFill - 1).toFixed(4)})*(max(100,(${zInfo.expr}))/100))`;
    return { isConstant: false, expr, minV, maxV };
};

const derive45BoxHExpr = (zInfo: ChannelExpr, canvasH: number, hContain: number) => {
    const minH = compute45BoxHeight(zInfo.minV, canvasH, hContain);
    const maxH = compute45BoxHeight(zInfo.maxV, canvasH, hContain);
    if (zInfo.isConstant || maxH - minH < 0.5) return { isConstant: true, expr: minH.toFixed(4), minH, maxH };
    const deltaH = Math.max(0, canvasH - hContain);
    const expr = zInfo.maxV <= 100
        ? `(${hContain.toFixed(4)}+((${zInfo.expr})/100)*${deltaH.toFixed(4)})`
        : `(${hContain.toFixed(4)}+(min(100,(${zInfo.expr}))/100)*${deltaH.toFixed(4)})`;
    return { isConstant: false, expr, minH, maxH };
};

const deriveTopOffsetYExpr = (
    sortedKfs: readonly VideoKeyframe[],
    boundaries: readonly number[],
    fallback: VideoFraming,
    sceneStart: number,
    safeDur: number,
    yInfo: ChannelExpr,
    boxInfo: { isConstant: boolean; expr: string; minH: number; maxH: number },
    canvasH: number,
    hContain: number
) => {
    if (boxInfo.isConstant) {
        const maxTop = Math.max(0, canvasH - boxInfo.minH);
        const minY = ((100 - yInfo.maxV) / 100) * maxTop;
        const maxY = ((100 - yInfo.minV) / 100) * maxTop;
        if (yInfo.isConstant || maxY - minY < 0.5) return { isConstant: true, expr: minY.toFixed(4), minY, maxY };
        return { isConstant: false, expr: `(((100-(${yInfo.expr}))/100)*${maxTop.toFixed(4)})`, minY, maxY };
    }
    if (yInfo.isConstant) {
        const factor = (100 - yInfo.minV) / 100;
        const minY = factor * Math.max(0, canvasH - boxInfo.maxH);
        const maxY = factor * Math.max(0, canvasH - boxInfo.minH);
        if (maxY - minY < 0.5) return { isConstant: true, expr: minY.toFixed(4), minY, maxY };
        return { isConstant: false, expr: `(${factor.toFixed(4)}*max(0,${canvasH.toFixed(4)}-(${boxInfo.expr})))`, minY, maxY };
    }

    // Both zoom (boxH) and posY glide simultaneously: sample interior points per segment for true quadratic-arc [minY, maxY]
    let minY = Infinity;
    let maxY = -Infinity;
    const sampleAt = (t: number) => {
        const f = interpolateKeyframe(sortedKfs, sceneStart + t, fallback);
        const y = getTopBoxOffsetY(f.posY, canvasH, compute45BoxHeight(f.zoom, canvasH, hContain));
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    };
    for (let i = 0; i < boundaries.length - 1; i++) {
        const aT = boundaries[i]!;
        const bT = boundaries[i + 1]!;
        const eps = Math.min(0.0005, (bT - aT) * 0.1);
        sampleAt(aT + eps);
        for (let step = 1; step < 16; step++) sampleAt(aT + ((bT - aT) * step) / 16);
        sampleAt(bT - eps);
    }
    sampleAt(safeDur);
    if (maxY - minY < 0.5) return { isConstant: true, expr: minY.toFixed(4), minY, maxY };
    return {
        isConstant: false,
        expr: `(((100-(${yInfo.expr}))/100)*max(0,${canvasH.toFixed(4)}-(${boxInfo.expr})))`,
        minY,
        maxY,
    };
};

const prepareSceneContext = (draft: VideoDraft, sceneStart: number, dur: number) => {
    const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 0.001;
    const sortedKfs = ensureSortedKeyframes(draft.keyframes);
    const boundaries = collectSceneBoundaries(sortedKfs, sceneStart, safeDur);
    const fallback = getDefaultVideoFraming(draft, draft.aspectRatio);
    return { safeDur, sortedKfs, boundaries, fallback };
};

/** Single-pass scene framing expression planner shared by `ffmpegSceneGraph.ts` (computes zoom/pan/posY curves once per scene). */
export const buildSceneFramingPlan = (
    draft: VideoDraft,
    sceneStart: number,
    dur: number,
    opts?: { is45: true; canvasH: number; hContain: number; scaleFill: number }
) => {
    const { safeDur, sortedKfs, boundaries, fallback } = prepareSceneContext(draft, sceneStart, dur);
    const posXExpr = buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectPosXNorm, 0.003).expr;
    const zInfo = buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectZoom, 0.05);

    if (!opts?.is45) {
        return { posXExpr, zoomExpr: deriveZoomFactorExpr(zInfo), scale45Info: null, boxHInfo: null, topYInfo: null };
    }
    const scale45Info = derive45ScaleExpr(zInfo, opts.scaleFill);
    const boxHInfo = derive45BoxHExpr(zInfo, opts.canvasH, opts.hContain);
    const yInfo = buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectPosY, 0.05);
    const topYInfo = deriveTopOffsetYExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, yInfo, boxHInfo, opts.canvasH, opts.hContain);
    const zoomExpr = boxHInfo.isConstant ? deriveZoomFactorExpr(zInfo) : null;
    return { posXExpr, zoomExpr, scale45Info, boxHInfo, topYInfo };
};

/** Builds a piecewise FFmpeg `t` expression for `posXNorm` (`0..1`) across a scene. */
export const buildPosXNormExpr = (draft: VideoDraft, sceneStart: number, dur: number): string => {
    const { safeDur, sortedKfs, boundaries, fallback } = prepareSceneContext(draft, sceneStart, dur);
    return buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectPosXNorm, 0.003).expr;
};

/** Builds a piecewise FFmpeg `t` expression for `zoomFactor` (`>= 1.0`), or `null` when constant. */
export const buildZoomFactorExpr = (draft: VideoDraft, sceneStart: number, dur: number): string | null => {
    const { safeDur, sortedKfs, boundaries, fallback } = prepareSceneContext(draft, sceneStart, dur);
    return deriveZoomFactorExpr(buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectZoom, 0.05));
};

/** Builds an exact algebraic FFmpeg `t` expression for 4:5 effective scale (`>= 1.0`) across `0%..200%` zooms. */
export const build45ScaleExpr = (draft: VideoDraft, sceneStart: number, dur: number, scaleFill: number) => {
    const { safeDur, sortedKfs, boundaries, fallback } = prepareSceneContext(draft, sceneStart, dur);
    return derive45ScaleExpr(buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectZoom, 0.05), scaleFill);
};

/** Builds an exact algebraic FFmpeg `t` expression for 4:5 letterbox container height (`hContain..canvasH`). */
export const build45BoxHExpr = (draft: VideoDraft, sceneStart: number, dur: number, canvasH: number, hContain: number) => {
    const { safeDur, sortedKfs, boundaries, fallback } = prepareSceneContext(draft, sceneStart, dur);
    return derive45BoxHExpr(buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectZoom, 0.05), canvasH, hContain);
};

/** Builds an exact algebraic FFmpeg `t` expression for 4:5 vertical `topOffsetY` (px) and its `[minY, maxY]` range. */
export const buildTopOffsetYExpr = (draft: VideoDraft, sceneStart: number, dur: number, canvasH: number, boxHOrContainH: number, dynamic45 = false) => {
    const { safeDur, sortedKfs, boundaries, fallback } = prepareSceneContext(draft, sceneStart, dur);
    const yInfo = buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectPosY, 0.05);
    const boxInfo = dynamic45
        ? derive45BoxHExpr(buildChannelExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, selectZoom, 0.05), canvasH, boxHOrContainH)
        : { isConstant: true, expr: boxHOrContainH.toFixed(4), minH: boxHOrContainH, maxH: boxHOrContainH };
    return deriveTopOffsetYExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, yInfo, boxInfo, canvasH, boxHOrContainH);
};

const ASS_BACKDROP_PRESETS: Record<string, readonly [string, string, number, number, number]> = {
    none: ["&H80000000", "&H66000000", 1, 1, 0.5],
    shadow: ["&H20000000", "&H90000000", 1, 2.6, 2.2],
    glass: ["&H78000000", "&H78000000", 3, 14, 0],
    pill: ["&H24000000", "&HC8000000", 3, 14, 0],
};

/** Generates an `.ass` subtitle script aligned to exported timeline scene boundaries. */
export const buildAssSubtitles = (
    draft: VideoDraft, scenes: TimelineScene[], bounds: { start: number; end: number }[],
    W: number, H: number, is45: boolean, is916: boolean, masterDuration: number
): string | null => {
    if (!draft.subtitles?.length) return null;
    const projected = projectSubtitlesToTimeline(draft, { scenes, bounds, masterDuration, minCueDuration: MIN_PROJECTED_CUE_SEC });
    if (!projected.length) return null;

    const ratioKey = is45 ? "4:5" : is916 ? "9:16" : "16:9";
    const { marginPx: marginV, assAlignment } = getSubtitleVerticalLayout(ratioKey, draft.subtitlePosition);
    const { left: marginL, right: marginR } = getSubtitleHorizontalMargins(ratioKey);
    const fontOpt = SUBTITLE_FONT_OPTIONS[draft.subtitleFont || "plus-jakarta"] ?? SUBTITLE_FONT_OPTIONS["plus-jakarta"];
    const cssFontSize = resolveSubtitleFontSize(draft);
    // Calibrate CSS em-square px -> libass (usWinAscent + usWinDescent) metric for 1:1 visual parity
    const fontSize = Math.round(cssFontSize * fontOpt.assScale);
    const fontName = fontOpt.assName;
    const [outlineColor, backColor, borderStyle, outline, shadow] =
        ASS_BACKDROP_PRESETS[draft.subtitleBackdrop || "pill"] ?? ASS_BACKDROP_PRESETS.pill!;
    const playResX = Number.isFinite(W) && W > 0 ? Math.round(W) : 1080;
    const playResY = Number.isFinite(H) && H > 0 ? Math.round(H) : 1920;

    const speakerColorOn = draft.subtitleSpeakerColor !== false;
    const formatCueText = (text: string, speaker?: 1 | 2): string => {
        const dualLines = getDualSpeakerLines(text);
        if (dualLines) {
            return dualLines.map((line, idx) =>
                speakerColorOn && idx > 0 ? `{\\c${SPEAKER_2_ASS_BGR}}${escapeAssText(line)}` : escapeAssText(line)
            ).join("\\N");
        }
        const escaped = escapeAssText(text);
        return speakerColorOn && speaker === 2 ? `{\\c${SPEAKER_2_ASS_BGR}}${escaped}` : escaped;
    };

    return [
        "[Script Info]",
        "ScriptType: v4.00+",
        `PlayResX: ${playResX}`,
        `PlayResY: ${playResY}`,
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        `Style: Default,${fontName},${fontSize},&H00FFFFFF,&H00FFFFFF,${outlineColor},${backColor},-1,0,0,0,100,100,0.4,0,${borderStyle},${outline},${shadow},${assAlignment},${marginL},${marginR},${marginV},1`,
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        ...projected.map((cue) => `Dialogue: 0,${formatAssTime(cue.start)},${formatAssTime(cue.end)},Default,,0,0,0,,${formatCueText(cue.text, cue.speaker)}`),
        "",
    ].join("\n");
};

/** Builds FFmpeg audio fade filters (`full` equal-power hsin, `breath` -12dB J-cut dip, `declick` 15ms micro-ramp). */
export const buildAudioFadeFilters = (
    vol: number, dur: number, inDur: number, outDur: number,
    inMode: AudioBoundaryFadeMode, outMode: AudioBoundaryFadeMode
): string[] => {
    const safeVol = Number.isFinite(vol) ? clamp(vol, 0, 2) : 1;
    const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 0;
    const safeIn = Number.isFinite(inDur) && inDur > 0 ? inDur : 0;
    const safeOut = Number.isFinite(outDur) && outDur > 0 ? outDur : 0;
    const filters: string[] = Math.abs(safeVol - 1) >= 0.001 ? [`volume=${safeVol.toFixed(3)}`] : [];

    if (inMode === "full" && safeIn > 0.01) {
        filters.push(`afade=t=in:st=0:d=${safeIn.toFixed(3)}:curve=hsin`);
    } else if (inMode === "breath" && safeIn > 0.01) {
        filters.push(`volume='0.25+0.75*(1-pow(0.5*(1+cos(PI*min(1,t/${safeIn.toFixed(3)}))),2))':eval=frame:enable='lt(t,${safeIn.toFixed(3)})'`);
    } else if (inMode === "declick" && safeDur > 0.05) {
        filters.push(`afade=t=in:st=0:d=0.015:curve=hsin`);
    }

    if (outMode === "full" && safeOut > 0.01) {
        filters.push(`afade=t=out:st=${Math.max(0, safeDur - safeOut).toFixed(3)}:d=${safeOut.toFixed(3)}:curve=hsin`);
    } else if (outMode === "breath" && safeOut > 0.01) {
        const outStart = Math.max(0, safeDur - safeOut).toFixed(3);
        filters.push(`volume='0.25+0.75*(1-pow(0.5*(1-cos(PI*max(0,min(1,(t-${outStart})/${safeOut.toFixed(3)})))),2))':eval=frame:enable='gte(t,${outStart})'`);
    } else if (outMode === "declick" && safeDur > 0.05) {
        filters.push(`afade=t=out:st=${Math.max(0, safeDur - 0.015).toFixed(3)}:d=0.015:curve=hsin`);
    }

    return filters;
};
