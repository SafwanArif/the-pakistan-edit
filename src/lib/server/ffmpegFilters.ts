import {
    type AudioBoundaryFadeMode, clamp, ensureSortedKeyframes, type SubtitleBackdropId, type VideoDraft, type TimelineScene, SUBTITLE_FONT_OPTIONS,
    SUBTITLE_COLOR_OPTIONS, getTopBoxOffsetY, interpolateKeyframe, resolveKeyframeSpan, resolveSubtitleFontSize, getDefaultVideoFraming,
    type VideoFraming, type VideoKeyframe,
} from "@/types/news";
import { compute45BoxHeight, compute45EffScale } from "@/components/templates/VideoCard/videoCardGeometry";
import {
    getPrimarySubtitleTrack, getSecondarySubtitleTrack, getSubtitleHorizontalMargins, getSubtitleOffsetY,
    getSubtitleTranslationVerticalLayout, getSubtitleVerticalLayout, isCustomVideoScene, isUrduFontId,
    MIN_PROJECTED_CUE_SEC, projectSubtitleListToTimeline, type ResolvedSubtitleTrack,
} from "@/utils/subtitleTimeline";
import { getDualSpeakerLines, SPEAKER_2_ASS_BGR } from "@/utils/subtitleEditorial";

const formatAssTimeCs = (csTotal: number): string => {
    const safeCs = Math.max(0, Math.round(csTotal));
    const h = Math.floor(safeCs / 360000);
    const m = Math.floor((safeCs % 360000) / 6000);
    const s = Math.floor((safeCs % 6000) / 100);
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(safeCs % 100).padStart(2, "0")}`;
};

const formatAssTimeFloor = (sec: number): string =>
    formatAssTimeCs(Math.floor((Number.isFinite(sec) ? Math.max(0, sec) : 0) * 100 + 1e-6));

const escapeAssText = (text: string): string =>
    text.replace(/\\/g, "\\\u2060").replace(/\{/g, "\\{").replace(/\}/g, "\\}").replace(/\r\n?/g, "\\N").replace(/\n/g, "\\N");

/** Escapes a local file path for FFmpeg's `ass=` filter argument (cross-platform Windows/POSIX). */
export const escapeFfmpegFilterPath = (filePath: string): string =>
    filePath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "'\\\\\\''");

const collectSceneBoundaries = (
    sortedKfs: readonly VideoKeyframe[],
    sceneStart: number,
    safeDur: number
): { boundaries: number[]; snapCutLocals: Set<number> } => {
    const raw: number[] = [0, safeDur];
    const snapCutLocals = new Set<number>();
    for (const kf of sortedKfs) {
        if (kf.easing === "snap" && kf.pre?.time !== undefined && Number.isFinite(kf.pre.time) && kf.pre.time < kf.time) {
            const preLocal = kf.pre.time - sceneStart;
            if (preLocal > 0.001 && preLocal < safeDur - 0.001) raw.push(preLocal);
        }
        const postLocal = kf.time - sceneStart;
        if (postLocal > 0.001 && postLocal < safeDur - 0.001) {
            raw.push(postLocal);
            if (kf.easing === "snap") snapCutLocals.add(postLocal);
        }
    }
    raw.sort((a, b) => a - b);
    const deduped: number[] = [raw[0]!];
    for (let i = 1; i < raw.length; i++) {
        if (raw[i]! - deduped[deduped.length - 1]! > 0.001) deduped.push(raw[i]!);
    }
    if (deduped[deduped.length - 1]! < safeDur - 0.0005) deduped.push(safeDur);
    else deduped[deduped.length - 1] = safeDur;
    return { boundaries: deduped.length < 2 ? [0, safeDur] : deduped, snapCutLocals };
};

interface ChannelExpr { isConstant: boolean; expr: string; minV: number; maxV: number; }
interface SegmentSample {
    aT: number; bT: number; span: number;
    startFrame: VideoFraming; endFrame: VideoFraming;
    resolved: ReturnType<typeof resolveKeyframeSpan>;
}

const formatCosineEaseExpr = (startVal: number, endVal: number, timeOffsetExpr: string, span: number): string =>
    `(${startVal.toFixed(4)}+(${(endVal - startVal).toFixed(4)})*0.5*(1-cos(PI*${timeOffsetExpr}/${span.toFixed(4)})))`;

/** Folds ordered `{ end, expr }` intervals into a nested right-associative FFmpeg `if(lt(t,...),...)` expression. */
export const foldPiecewiseTimeExpr = (
    segments: readonly { end: number; expr: string; isSnapCut?: boolean }[],
    tailExpr: string,
    frameDurationSec = 0
): string => {
    let expr = tailExpr;
    const halfFrame = Number.isFinite(frameDurationSec) && frameDurationSec > 0 ? frameDurationSec * 0.5 : 0;
    for (let i = segments.length - 1; i >= 0; i--) {
        const seg = segments[i]!;
        const shifted = seg.isSnapCut && halfFrame > 0;
        const tVal = shifted ? Math.max(0, seg.end - halfFrame) : seg.end;
        expr = `if(lt(t,${shifted ? tVal.toFixed(6) : tVal.toFixed(4)}),${seg.expr},${expr})`;
    }
    return expr;
};

const sampleSceneSegments = (
    sortedKfs: readonly VideoKeyframe[],
    boundaries: readonly number[],
    fallback: VideoFraming,
    sceneStart: number,
    safeDur: number
): { samples: SegmentSample[]; endFrame: VideoFraming } => {
    const samples: SegmentSample[] = [];
    for (let i = 0; i < boundaries.length - 1; i++) {
        const aT = boundaries[i]!;
        const bT = boundaries[i + 1]!;
        const span = Math.max(0.001, bT - aT);
        const eps = Math.min(0.0005, span * 0.1);
        samples.push({
            aT, bT, span,
            startFrame: interpolateKeyframe(sortedKfs, sceneStart + aT + eps, fallback),
            endFrame: interpolateKeyframe(sortedKfs, sceneStart + bT - eps, fallback),
            resolved: resolveKeyframeSpan(sortedKfs, sceneStart + (aT + bT) * 0.5, fallback),
        });
    }
    const endFrame = samples[samples.length - 1]?.endFrame
        ?? interpolateKeyframe(sortedKfs, sceneStart + Math.max(0, safeDur - Math.min(0.0005, safeDur * 0.1)), fallback);
    return { samples, endFrame };
};

/** Projects a single-pass `SegmentSample[]` into a piecewise FFmpeg `t` expression for `zoom`, `posX`, or `posY`. */
const buildChannelExprFromSamples = (
    samples: readonly SegmentSample[],
    endFrame: VideoFraming,
    sceneStart: number,
    selectValue: (f: VideoFraming) => number,
    minDelta: number,
    snapCutLocals?: ReadonlySet<number>,
    frameDurationSec = 0
): ChannelExpr => {
    const segments: { end: number; expr: string; minV: number; isConst: boolean; isSnapCut: boolean }[] = [];
    let globalMin = Infinity;
    let globalMax = -Infinity;

    for (const s of samples) {
        const startVal = selectValue(s.startFrame);
        const endVal = selectValue(s.endFrame);
        const isConst = Math.abs(endVal - startVal) < 0.0005;

        let expr: string;
        if (isConst) {
            expr = startVal.toFixed(4);
        } else if (s.resolved.kind === "glide") {
            const gStartVal = selectValue(s.resolved.start);
            const gEndVal = selectValue(s.resolved.end);
            expr = Math.abs(gEndVal - gStartVal) >= 0.0005
                ? formatCosineEaseExpr(gStartVal, gEndVal, `(t+(${(sceneStart - s.resolved.gStart).toFixed(4)}))`, Math.max(0.001, s.resolved.gEnd - s.resolved.gStart))
                : formatCosineEaseExpr(startVal, endVal, `(t-${s.aT.toFixed(4)})`, s.span);
        } else {
            expr = formatCosineEaseExpr(startVal, endVal, `(t-${s.aT.toFixed(4)})`, s.span);
        }
        const minV = isConst ? startVal : Math.min(startVal, endVal);
        const maxV = isConst ? startVal : Math.max(startVal, endVal);
        if (minV < globalMin) globalMin = minV;
        if (maxV > globalMax) globalMax = maxV;

        const isSnapCut = Boolean(snapCutLocals && snapCutLocals.has(s.bT));
        const prev = segments[segments.length - 1];
        if (isConst && prev?.isConst && prev.expr === expr) {
            prev.end = s.bT;
            prev.isSnapCut = isSnapCut;
        } else {
            segments.push({ end: s.bT, expr, minV, isConst, isSnapCut });
        }
    }

    const endVal = selectValue(endFrame);
    if (globalMax - globalMin < minDelta && Math.abs(endVal - globalMin) < minDelta) {
        return { isConstant: true, expr: segments[0]!.expr, minV: globalMin, maxV: globalMax };
    }

    const last = segments[segments.length - 1]!;
    const foldTail = last.isConst && Math.abs(endVal - last.minV) < 0.0005;
    const expr = foldPiecewiseTimeExpr(
        foldTail ? segments.slice(0, -1) : segments,
        foldTail ? last.expr : endVal.toFixed(4),
        frameDurationSec
    );
    return { isConstant: false, expr, minV: Math.min(globalMin, endVal), maxV: Math.max(globalMax, endVal) };
};

const selectZoom = (f: { zoom: number }) => clamp(Number.isFinite(f.zoom) ? f.zoom : 0, 0, 200);
const selectPosXNorm = (f: { posX: number }) => clamp((Number.isFinite(f.posX) ? f.posX : 50) / 100, 0, 1);
const selectPosY = (f: { posY: number }) => clamp(Number.isFinite(f.posY) ? f.posY : 100, 0, 100);
const selectPanYNorm = (f: { panY?: number }) => clamp((Number.isFinite(f.panY) ? f.panY! : 50) / 100, 0, 1);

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
    sampleAt(Math.max(0, safeDur - Math.min(0.0005, safeDur * 0.1)));
    if (maxY - minY < 0.5) return { isConstant: true, expr: minY.toFixed(4), minY, maxY };
    return {
        isConstant: false,
        expr: `(((100-(${yInfo.expr}))/100)*max(0,${canvasH.toFixed(4)}-(${boxInfo.expr})))`,
        minY,
        maxY,
    };
};

/** Single-pass scene framing expression planner shared by `ffmpegSceneGraph.ts` (computes zoom/pan/posY curves once per scene). */
export const buildSceneFramingPlan = (
    draft: VideoDraft,
    sceneStart: number,
    dur: number,
    opts?: { is45?: boolean; canvasH?: number; hContain?: number; scaleFill?: number; frameDurationSec?: number }
) => {
    const safeDur = Number.isFinite(dur) && dur > 0 ? Math.max(0.002, dur) : 0.002;
    const sortedKfs = ensureSortedKeyframes(draft.keyframes);
    const { boundaries, snapCutLocals } = collectSceneBoundaries(sortedKfs, sceneStart, safeDur);
    const fallback = getDefaultVideoFraming(draft, draft.aspectRatio);
    const { samples, endFrame } = sampleSceneSegments(sortedKfs, boundaries, fallback, sceneStart, safeDur);
    const frameDur = opts?.frameDurationSec ?? 0;

    const posXExpr = buildChannelExprFromSamples(samples, endFrame, sceneStart, selectPosXNorm, 0.003, snapCutLocals, frameDur).expr;
    const panYExpr = buildChannelExprFromSamples(samples, endFrame, sceneStart, selectPanYNorm, 0.003, snapCutLocals, frameDur).expr;
    const zInfo = buildChannelExprFromSamples(samples, endFrame, sceneStart, selectZoom, 0.05, snapCutLocals, frameDur);
    const staticZoomFactor = Math.max(1.0, zInfo.minV / 100);

    if (!opts?.is45 || !opts.canvasH || !opts.hContain || !opts.scaleFill) {
        return { posXExpr, panYExpr, zoomExpr: deriveZoomFactorExpr(zInfo), staticZoomFactor, scale45Info: null, boxHInfo: null, topYInfo: null };
    }
    const scale45Info = derive45ScaleExpr(zInfo, opts.scaleFill);
    const boxHInfo = derive45BoxHExpr(zInfo, opts.canvasH, opts.hContain);
    const yInfo = buildChannelExprFromSamples(samples, endFrame, sceneStart, selectPosY, 0.05, snapCutLocals, frameDur);
    const topYInfo = deriveTopOffsetYExpr(sortedKfs, boundaries, fallback, sceneStart, safeDur, yInfo, boxHInfo, opts.canvasH, opts.hContain);
    const zoomExpr = boxHInfo.isConstant ? deriveZoomFactorExpr(zInfo) : null;
    return { posXExpr, panYExpr, zoomExpr, staticZoomFactor, scale45Info, boxHInfo, topYInfo };
};

const URDU_SCRIPT_RE = /[\u0600-\u06FF]/;
const BIDI_WEAK_PREFIX_RE = /^\s*[\d\u0660-\u0669\u06F0-\u06F9\-–—•+("'\[]/;

const ASS_BACKDROP_PRESETS: Record<SubtitleBackdropId, readonly [string, string, number, number, number]> = {
    none: ["&HB8000000", "&H66000000", 1, 0.6, 1.5],
    shadow: ["&H28000000", "&H36000000", 1, 1.15, 2.5],
    glass: ["&H78000000", "&H78000000", 3, 14, 0],
    pill: ["&H24000000", "&HC8000000", 3, 14, 0],
};

const getBackdropPadX = (backdrop: SubtitleBackdropId): number => (backdrop === "glass" || backdrop === "pill" ? 20 : 10);

/** Generates an `.ass` subtitle script aligned to exported timeline scene boundaries (supports primary `CC 1` + secondary `CC 2`). */
export const buildAssSubtitles = (
    draft: VideoDraft, scenes: TimelineScene[], bounds: { start: number; end: number }[],
    W: number, H: number, is45: boolean, is916: boolean, masterDuration: number
): string | null => {
    const ratioKey = is45 ? "4:5" : is916 ? "9:16" : "16:9";
    const playResX = Number.isFinite(W) && W > 0 ? Math.round(W) : 1080;
    const playResY = Number.isFinite(H) && H > 0 ? Math.round(H) : 1920;

    const touchesSceneBoundary = (sec: number): boolean =>
        bounds.some((b) => Math.abs(sec - b.start) < 0.015 || Math.abs(sec - b.end) < 0.015);

    const formatCueBounds = (start: number, end: number): { startStr: string; endStr: string } | null => {
        // Use floor centiseconds on scene boundaries so cues never bleed 1 frame across cuts or start 1 frame late
        const sTouch = touchesSceneBoundary(start);
        const eTouch = touchesSceneBoundary(end);
        const sCs = sTouch ? Math.floor(Math.max(0, start) * 100 + 1e-6) : Math.round(Math.max(0, start) * 100);
        const eCs = eTouch ? Math.floor(Math.max(0, end) * 100 + 1e-6) : Math.round(Math.max(0, end) * 100);
        if (eCs <= sCs) return null;
        return {
            startStr: sTouch ? formatAssTimeFloor(start) : formatAssTimeCs(sCs),
            endStr: eTouch ? formatAssTimeFloor(end) : formatAssTimeCs(eCs),
        };
    };

    const candidates: Array<{ styleName: "Default" | "Secondary"; layer: 0 | 1; track: ResolvedSubtitleTrack }> = [
        { styleName: "Default", layer: 0, track: getPrimarySubtitleTrack(draft) },
    ];
    const secondary = getSecondarySubtitleTrack(draft);
    if (secondary) candidates.push({ styleName: "Secondary", layer: 1, track: secondary });

    const styleLines: string[] = [];
    const dialogueLines: string[] = [];

    for (const { styleName, layer, track } of candidates) {
        const hasSceneTrackCues = scenes.some((sc) =>
            isCustomVideoScene(sc) && Boolean(track.id === "secondary" ? sc.secondarySubtitles?.length : sc.subtitles?.length)
        );
        if (!track.subtitles.length && !hasSceneTrackCues) continue;
        const projected = projectSubtitleListToTimeline(draft, track.subtitles, track.enabled, {
            scenes, bounds, masterDuration, minCueDuration: MIN_PROJECTED_CUE_SEC, trackId: track.id,
        });
        if (!projected.length) continue;

        const offsetY = getSubtitleOffsetY(track.offsetYByRatio, ratioKey, track.position);
        const { left: marginL, right: marginR } = getSubtitleHorizontalMargins(ratioKey, track.ignoreSafeZone);
        const fontOpt = (Object.hasOwn(SUBTITLE_FONT_OPTIONS, track.font) ? SUBTITLE_FONT_OPTIONS[track.font] : undefined)
            ?? SUBTITLE_FONT_OPTIONS["plus-jakarta"];
        const cssFontSize = resolveSubtitleFontSize({ aspectRatio: ratioKey, subtitleFontSize: track.fontSize });
        // Calibrate CSS em-square px -> libass (usWinAscent + usWinDescent) per-weight metric for 1:1 visual parity
        const effectiveScale = track.bold ? fontOpt.assScale : fontOpt.assRegularScale;
        const fontSize = Math.round(cssFontSize * effectiveScale);
        const fontName = track.bold ? fontOpt.assName : (("assRegularName" in fontOpt ? fontOpt.assRegularName : undefined) ?? fontOpt.assName);
        const nastaliqOpt = SUBTITLE_FONT_OPTIONS["noto-nastaliq"];
        const nastaliqFontSize = Math.round(cssFontSize * (track.bold ? nastaliqOpt.assScale : nastaliqOpt.assRegularScale));
        const usesDedicatedUrduFont = isUrduFontId(track.font);
        const effectiveParentLineHeight = usesDedicatedUrduFont ? fontOpt.assScale : (track.isUrduTrack ? nastaliqOpt.assScale : fontOpt.assScale);
        const trackHasTranslations = projected.some((c) => Boolean(c.translation?.trim()));
        const seamLayout = trackHasTranslations
            ? getSubtitleTranslationVerticalLayout(ratioKey, track.position, offsetY, cssFontSize, effectiveParentLineHeight, track.translation.gapPx)
            : null;
        const { marginPx: marginV, assAlignment } = seamLayout
            ? seamLayout.parent
            : getSubtitleVerticalLayout(ratioKey, track.position, offsetY, track.grow);
        const primaryAssBgr = (Object.hasOwn(SUBTITLE_COLOR_OPTIONS, track.color) ? SUBTITLE_COLOR_OPTIONS[track.color] : undefined)?.assBgr
            ?? SUBTITLE_COLOR_OPTIONS.white.assBgr;
        const altAssBgr = track.color === "gold" ? "&H00FFFFFF&" : SPEAKER_2_ASS_BGR;
        const [outlineColor, backColor, borderStyle, outline, shadow] =
            (Object.hasOwn(ASS_BACKDROP_PRESETS, track.backdrop) ? ASS_BACKDROP_PRESETS[track.backdrop] : undefined)
            ?? ASS_BACKDROP_PRESETS.none!;
        const boldFlag = track.bold ? -1 : 0;
        const padX = getBackdropPadX(track.backdrop);

        styleLines.push(
            `Style: ${styleName},${fontName},${fontSize},${primaryAssBgr},${primaryAssBgr},${outlineColor},${backColor},${boldFlag},0,0,0,100,100,0.4,0,${borderStyle},${outline},${shadow},${assAlignment},${marginL + padX},${marginR + padX},${marginV},1`
        );

        const trStyleName = `${styleName}Translation`;
        const trStyle = track.translation;
        const trFontOpt = (Object.hasOwn(SUBTITLE_FONT_OPTIONS, trStyle.font) ? SUBTITLE_FONT_OPTIONS[trStyle.font] : undefined)
            ?? SUBTITLE_FONT_OPTIONS["plus-jakarta"];
        const trCssFontSize = resolveSubtitleFontSize({ aspectRatio: ratioKey, subtitleFontSize: trStyle.fontSize });
        const trFontSize = Math.round(trCssFontSize * (trStyle.bold ? trFontOpt.assScale : trFontOpt.assRegularScale));
        const trNastaliqFontSize = Math.round(trCssFontSize * (trStyle.bold ? nastaliqOpt.assScale : nastaliqOpt.assRegularScale));
        const trUsesDedicatedUrduFont = isUrduFontId(trStyle.font);
        if (seamLayout) {
            const trAssBgr = (Object.hasOwn(SUBTITLE_COLOR_OPTIONS, trStyle.color) ? SUBTITLE_COLOR_OPTIONS[trStyle.color] : undefined)?.assBgr
                ?? SUBTITLE_COLOR_OPTIONS.white.assBgr;
            const [trOutCol, trBackCol, trBorderStyle, trOutline, trShadow] =
                (Object.hasOwn(ASS_BACKDROP_PRESETS, trStyle.backdrop) ? ASS_BACKDROP_PRESETS[trStyle.backdrop] : undefined)
                ?? ASS_BACKDROP_PRESETS.none!;
            const trBoldFlag = trStyle.bold ? -1 : 0;
            const trFontName = trStyle.bold ? trFontOpt.assName : (("assRegularName" in trFontOpt ? trFontOpt.assRegularName : undefined) ?? trFontOpt.assName);
            const trPadX = getBackdropPadX(trStyle.backdrop);
            styleLines.push(
                `Style: ${trStyleName},${trFontName},${trFontSize},${trAssBgr},${trAssBgr},${trOutCol},${trBackCol},${trBoldFlag},0,0,0,100,100,0.4,0,${trBorderStyle},${trOutline},${trShadow},${seamLayout.translation.assAlignment},${marginL + trPadX},${marginR + trPadX},${seamLayout.translation.marginPx},1`
            );
        }

        const formatAssLine = (line: string, isSpeaker2: boolean, targetBackdrop: SubtitleBackdropId = track.backdrop, usesUrdu = usesDedicatedUrduFont, urFontSz = nastaliqFontSize): string => {
            const hasRtl = URDU_SCRIPT_RE.test(line);
            const bidiLine = hasRtl
                ? `\u2068${BIDI_WEAK_PREFIX_RE.test(line) ? "\u200F" : ""}${line}\u2069`
                : line;
            const escaped = escapeAssText(bidiLine);
            const overrideTags: string[] = [];
            if (hasRtl) {
                if (!usesUrdu) overrideTags.push(`\\fn${nastaliqOpt.assName}\\fs${urFontSz}`);
                overrideTags.push("\\fsp0");
            }
            if (targetBackdrop === "shadow") overrideTags.push("\\blur2.2");
            else if (targetBackdrop === "none") overrideTags.push("\\xshad0\\yshad1.5\\blur1.4");
            if (isSpeaker2) overrideTags.push(`\\c${altAssBgr}`);
            const prefix = overrideTags.length ? `{${overrideTags.join("")}}` : "";
            return `${prefix}${escaped}`;
        };
        const formatCueText = (text: string, speaker?: 1 | 2): string => {
            const dualLines = getDualSpeakerLines(text);
            if (dualLines) {
                return dualLines.map((line, idx) => formatAssLine(line, track.speakerColor && idx > 0)).join("\\N");
            }
            return formatAssLine(text, track.speakerColor && speaker === 2);
        };

        for (const cue of projected) {
            const tb = formatCueBounds(cue.start, cue.end);
            if (!tb) continue;
            dialogueLines.push(`Dialogue: ${layer},${tb.startStr},${tb.endStr},${styleName},,0,0,0,,${formatCueText(cue.text, cue.speaker)}`);
            if (seamLayout && cue.translation?.trim()) {
                dialogueLines.push(
                    `Dialogue: ${layer},${tb.startStr},${tb.endStr},${trStyleName},,0,0,0,,${formatAssLine(cue.translation.trim(), false, trStyle.backdrop, trUsesDedicatedUrduFont, trNastaliqFontSize)}`
                );
            }
        }
    }

    if (!dialogueLines.length) return null;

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
        ...styleLines,
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        ...dialogueLines,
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
    const filters: string[] = Math.abs(safeVol - 1) >= 0.001 ? [`volume=${safeVol.toFixed(3)}`] : [];

    const appendFade = (dir: "in" | "out", rawFadeDur: number, mode: AudioBoundaryFadeMode) => {
        const d = Number.isFinite(rawFadeDur) && rawFadeDur > 0 ? rawFadeDur : 0;
        const isIn = dir === "in";
        if (mode === "full" && d > 0.01) {
            const st = isIn ? "0" : Math.max(0, safeDur - d).toFixed(3);
            filters.push(`afade=t=${dir}:st=${st}:d=${d.toFixed(3)}:curve=hsin`);
        } else if (mode === "breath" && d > 0.01) {
            const dStr = d.toFixed(3);
            if (isIn) {
                filters.push(`volume='0.25+0.75*(1-pow(0.5*(1+cos(PI*min(1,t/${dStr}))),2))':eval=frame:enable='lt(t,${dStr})'`);
            } else {
                const outStart = Math.max(0, safeDur - d).toFixed(3);
                filters.push(`volume='0.25+0.75*(1-pow(0.5*(1-cos(PI*max(0,min(1,(t-${outStart})/${dStr})))),2))':eval=frame:enable='gte(t,${outStart})'`);
            }
        } else if (mode !== "none" && safeDur > 0.05) {
            const st = isIn ? "0" : Math.max(0, safeDur - 0.015).toFixed(3);
            filters.push(`afade=t=${dir}:st=${st}:d=0.015:curve=hsin`);
        }
    };

    appendFade("in", inDur, inMode);
    appendFade("out", outDur, outMode);
    return filters;
};

/** Single-pass broadcast limiter + EBU R128 loudnorm (`-14 LUFS / -1.5 dBTP` @ 48kHz). */
export const buildBroadcastAudioMasterFilter = (inputLabel = "a_cat", outputLabel = "anorm"): string =>
    `[${inputLabel}]alimiter=limit=0.841:attack=5:release=50,loudnorm=I=-14:TP=-1.5:LRA=11:linear=true,aresample=48000:resampler=soxr[${outputLabel}]`;
