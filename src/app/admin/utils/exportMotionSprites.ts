import { clamp, DEFAULT_STAR_CUES, type StarSpinCue, type VideoDraft } from "@/types/news";
import {
    CIRCLE_PATH_R3,
    WORDMARK_SHEEN_DURATION,
    WORDMARK_WIPE_DURATION,
    buildLogoEmblemPath,
    clamp01,
    evaluateEmblemCue,
    evaluateWordmarkWipe,
    getCueTotalDuration,
    getStarDotTransform,
    type LogoMotionConfig,
    type SheenDirection,
} from "@/utils/starMorphMath";

export interface SpriteTrackMeta { x: number; y: number; cellW: number; cellH: number; cols: number; frameCount: number; fps: number; }
export interface EmblemSpriteMeta extends SpriteTrackMeta { cueDuration: number; cues: number[]; }
export interface WordmarkSpriteMeta extends SpriteTrackMeta {
    enableWipe: boolean; wipeFrames: number; restIndex: number;
    sheenStartIndex: number; sheenFrames: number; sheenDuration: number; sheenCues: number[];
    rtlSheenStartIndex?: number; rtlSheenCues?: number[];
}
export interface SlashMotionMeta { x1: number; y1: number; x2: number; y2: number; w: number; h: number; }
export interface ExportMotionManifest {
    emblem?: EmblemSpriteMeta; wordmark?: WordmarkSpriteMeta; slashes?: SlashMotionMeta;
    outroEmblem?: EmblemSpriteMeta; outroWordmark?: WordmarkSpriteMeta;
}
export interface MeasuredMotionAnchors {
    logoScale: number; dotCenterX: number; dotCenterY: number; wordmarkOriginX: number; wordmarkOriginY: number;
    accentColor: string; textColor: string; pakistanFont: string; editFont: string;
    slash?: SlashMotionMeta & { font: string; color: string };
}

const MAX_SPRITE_STRIP_WIDTH = 8192;

const canvasToPngBlob = (canvas: HTMLCanvasElement): Promise<Blob> =>
    new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (blob && blob.size > 0) resolve(blob);
            else reject(new Error("Failed to encode motion sprite PNG."));
        }, "image/png");
    });

const computeSpriteGrid = (cellW: number, cellH: number, frameCount: number) => {
    const safeFrames = Math.max(1, frameCount);
    const maxCols = Math.max(1, Math.floor(MAX_SPRITE_STRIP_WIDTH / Math.max(1, cellW)));
    const cols = Math.min(safeFrames, maxCols);
    const rows = Math.ceil(safeFrames / cols);
    return { cols, rows, sheetW: cols * cellW, sheetH: rows * cellH };
};

const drawEmblemPathAt = (
    ctx: CanvasRenderingContext2D,
    d: string,
    transformStr: string,
    centerX: number,
    centerY: number,
    scale: number,
    fillColor: string
) => {
    // Parse translate(32 Y) and optional rotate(A) relative to rest center (32, 39)
    let liftY = 0;
    let angleDeg = 0;
    const trMatch = /translate\(\s*([+-]?\d*\.?\d+)[,\s]+([+-]?\d*\.?\d+)\s*\)/.exec(transformStr);
    if (trMatch) liftY = 39 - Number(trMatch[2]);
    const rotMatch = /rotate\(\s*([+-]?\d*\.?\d+)\s*\)/.exec(transformStr);
    if (rotMatch) angleDeg = Number(rotMatch[1]);

    ctx.save();
    ctx.translate(centerX, centerY - liftY * scale);
    if (Math.abs(angleDeg) > 0.001) ctx.rotate((angleDeg * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
    ctx.shadowBlur = 4;
    ctx.fillStyle = fillColor;
    ctx.fill(new Path2D(d));
    ctx.restore();
};

/** Measures exact canvas-relative coordinates & computed OKLCH->sRGB colors from the mounted capture DOM. */
export const measureMotionAnchorsFromDom = (rootEl: HTMLElement): MeasuredMotionAnchors | null => {
    const card = rootEl.querySelector(".tpe-news-card") as HTMLElement | null;
    if (!card) return null;
    const cardRect = card.getBoundingClientRect();
    const dotEl = card.querySelector('[data-tpe-dot="true"]') as SVGElement | null;
    const svgEl = dotEl?.closest("svg") as SVGSVGElement | null;
    if (!dotEl || !svgEl) return null;

    const svgRect = svgEl.getBoundingClientRect();
    if (svgRect.width <= 0 || svgRect.height <= 0) return null;
    const logoScale = svgRect.width / 72;
    const dotCenterX = svgRect.left - cardRect.left + 44 * logoScale;
    const dotCenterY = svgRect.top - cardRect.top + 39 * logoScale;
    const wordmarkOriginX = svgRect.left - cardRect.left + 36 * logoScale;
    const wordmarkOriginY = svgRect.top - cardRect.top + 55 * logoScale;

    const wmTexts = svgEl.querySelectorAll('[data-tpe-wordmark="true"] text');
    const t1 = wmTexts[0] as SVGTextElement | undefined;
    const t2 = wmTexts[1] as SVGTextElement | undefined;
    const dotCs = getComputedStyle(dotEl);
    const t1Cs = t1 ? getComputedStyle(t1) : null;
    const t2Cs = t2 ? getComputedStyle(t2) : null;

    const accentColor = dotCs.fill && dotCs.fill !== "none" ? dotCs.fill : "#c8a960";
    const textColor = t2Cs?.fill && t2Cs.fill !== "none" ? t2Cs.fill : "#eef3f1";
    const pakistanFont = t1Cs?.fontFamily || "serif";
    const editFont = t2Cs?.fontFamily || "sans-serif";

    let slash: MeasuredMotionAnchors["slash"];
    const s1 = card.querySelector(".tpe-slash-1") as HTMLElement | null;
    const s2 = card.querySelector(".tpe-slash-2") as HTMLElement | null;
    if (s1 && s2) {
        const r1 = s1.getBoundingClientRect();
        const r2 = s2.getBoundingClientRect();
        const sCs = getComputedStyle(s1);
        const w = Math.max(12, Math.ceil(Math.max(r1.width, r2.width)) + 6);
        const h = Math.max(18, Math.ceil(Math.max(r1.height, r2.height)) + 6);
        // Ensure even cell dimensions for clean chroma alignment
        const evenW = Math.ceil(w / 2) * 2;
        const evenH = Math.ceil(h / 2) * 2;
        slash = {
            x1: Math.round(r1.left - cardRect.left + r1.width / 2 - evenW / 2),
            y1: Math.round(r1.top - cardRect.top + r1.height / 2 - evenH / 2),
            x2: Math.round(r2.left - cardRect.left + r2.width / 2 - evenW / 2),
            y2: Math.round(r2.top - cardRect.top + r2.height / 2 - evenH / 2),
            w: evenW,
            h: evenH,
            font: `${sCs.fontWeight || "500"} ${sCs.fontSize || "20px"} ${sCs.fontFamily || "sans-serif"}`,
            color: sCs.color || "rgba(238, 243, 241, 0.5)",
        };
    }

    return { logoScale, dotCenterX, dotCenterY, wordmarkOriginX, wordmarkOriginY, accentColor, textColor, pakistanFont, editFont, slash };
};

/** Renders one compact RGBA PNG sprite sheet for all `P.` dot -> Star -> Crescent cues (Frame 0 = resting gold dot). */
export const renderEmblemSpriteSheet = async (
    cfg: LogoMotionConfig,
    anchors: MeasuredMotionAnchors,
    fps: number,
    cues: readonly StarSpinCue[]
): Promise<{ blob: Blob; meta: EmblemSpriteMeta } | null> => {
    const validTimes = cues.map((c) => c.time).filter((t) => Number.isFinite(t) && t >= 0).sort((a, b) => a - b);
    if (!validTimes.length) return null;

    const morphDur = clamp(cfg.morphDuration ?? 0.45, 0.15, 2.0);
    const holdDur = clamp(cfg.holdDuration ?? 0.5, 0, 5.0);
    const starScale = clamp(cfg.starScale ?? 100, 50, 200);
    const spinMode = cfg.spinMode ?? "ccw";
    const sequence = cfg.sequence ?? "star-crescent";
    const holdFeel = cfg.holdFeel ?? "drift";
    const cueDur = getCueTotalDuration(morphDur, holdDur, sequence);
    if (cueDur <= 0) return null;

    const safeFps = clamp(Math.round(fps), 24, 60);
    const activeFrames = Math.max(2, Math.ceil(cueDur * safeFps));
    const frameCount = 1 + activeFrames; // Frame 0 = resting gold dot
    const scale = anchors.logoScale;
    const rawCell = Math.ceil((20 * (starScale / 100) + 14) * scale);
    const cellSize = Math.max(48, Math.ceil(rawCell / 2) * 2);
    const { cols, sheetW, sheetH } = computeSpriteGrid(cellSize, cellSize, frameCount);

    const canvas = document.createElement("canvas");
    canvas.width = sheetW;
    canvas.height = sheetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    // Frame 0: crisp resting gold dot (Frame 0 of video stays 100% branded)
    drawEmblemPathAt(ctx, CIRCLE_PATH_R3, "translate(32 39)", cellSize / 2, cellSize / 2, scale, anchors.accentColor);

    for (let f = 1; f < frameCount; f++) {
        const localT = ((f - 0.5) / safeFps);
        const st = evaluateEmblemCue(localT, morphDur, holdDur, spinMode, sequence, holdFeel);
        const d = buildLogoEmblemPath(st.shapeA, st.shapeB, st.mix, starScale);
        const tr = getStarDotTransform(st.expandFactor, st.angleDeg, starScale);
        const col = f % cols;
        const row = Math.floor(f / cols);
        drawEmblemPathAt(ctx, d, tr, col * cellSize + cellSize / 2, row * cellSize + cellSize / 2, scale, anchors.accentColor);
    }

    const blob = await canvasToPngBlob(canvas);
    return {
        blob,
        meta: {
            x: Math.round(anchors.dotCenterX - cellSize / 2),
            y: Math.round(anchors.dotCenterY - cellSize / 2),
            cellW: cellSize,
            cellH: cellSize,
            cols,
            frameCount,
            fps: safeFps,
            cueDuration: Math.round(cueDur * 1000) / 1000,
            cues: validTimes,
        },
    };
};

const drawWordmarkFrame = (
    ctx: CanvasRenderingContext2D, cellX: number, cellY: number, cellW: number, originOffsetY: number,
    anchors: MeasuredMotionAnchors, wipe: { p1: number; p2: number }, sheenProgress: number, sheenDirection: SheenDirection = "ltr"
) => {
    const scale = anchors.logoScale;
    const cx = cellX + cellW / 2;
    const oy = cellY + originOffsetY;
    const svgHalfW = 36 * scale;
    const isRtl = sheenDirection === "rtl";
    const drawLine = (text: string, fontPx: number, family: string, trackEm: number, baseY: number, clipTop: number, clipH: number, p: number, baseColor: string, hiColor: string, sheenCenter: number) => {
        if (p <= 0.001) return;
        ctx.save();
        ctx.beginPath();
        ctx.rect(cx - svgHalfW, oy + clipTop * scale, 72 * scale * clamp01(p), clipH * scale);
        ctx.clip();
        ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
        ctx.shadowBlur = 4;
        ctx.font = `800 ${(fontPx * scale).toFixed(2)}px ${family}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.letterSpacing = `${fontPx * trackEm * scale}px`;
        const textY = oy + (baseY + (1 - p) * 2.5) * scale;
        let fill: string | CanvasGradient = baseColor;
        if (sheenProgress >= 0 && sheenProgress < 1) {
            // Match SVG linearGradient objectBoundingBox (0%,0% -> 100%,20% LTR / reversed RTL) per text line
            const m = ctx.measureText(text);
            const halfW = Math.max(1, m.width / 2);
            const ascent = m.actualBoundingBoxAscent || fontPx * scale * 0.75;
            const descent = m.actualBoundingBoxDescent || fontPx * scale * 0.15;
            const topY = textY - ascent;
            const lineH = Math.max(1, ascent + descent);
            const grad = ctx.createLinearGradient(
                isRtl ? cx + halfW : cx - halfW, isRtl ? topY + lineH * 0.2 : topY,
                isRtl ? cx - halfW : cx + halfW, isRtl ? topY : topY + lineH * 0.2
            );
            grad.addColorStop(clamp01(sheenCenter - 0.16), baseColor);
            grad.addColorStop(clamp01(sheenCenter), hiColor);
            grad.addColorStop(clamp01(sheenCenter + 0.16), baseColor);
            fill = grad;
        }
        ctx.fillStyle = fill;
        ctx.fillText(text, cx, textY);
        ctx.restore();
    };
    drawLine("PAKISTAN", 13, anchors.pakistanFont, 0.02, 0, -16, 23, wipe.p1, anchors.accentColor, "#fff7df", -0.22 + sheenProgress * 1.44);
    drawLine("EDIT", 8, anchors.editFont, 0.35, 10, -1, 19, wipe.p2, anchors.textColor, "#f7e6b8", -0.32 + sheenProgress * 1.44);
};

/** Renders one compact RGBA PNG sprite sheet combining optional 0.62s Intro Wipe, settled rest frame, and optional 0.70s Gold Sheen sweep. */
export const renderWordmarkSpriteSheet = async (
    anchors: MeasuredMotionAnchors,
    fps: number,
    options: { enableWipe: boolean; sheenCues?: readonly StarSpinCue[]; sheenDirection?: SheenDirection }
): Promise<{ blob: Blob; meta: WordmarkSpriteMeta } | null> => {
    const defaultDir = options.sheenDirection ?? "ltr";
    const ltrCues: number[] = [];
    const rtlCues: number[] = [];
    for (const c of options.sheenCues ?? []) {
        if (!Number.isFinite(c.time) || c.time < 0) continue;
        if ((c.direction ?? defaultDir) === "rtl") rtlCues.push(c.time);
        else ltrCues.push(c.time);
    }
    ltrCues.sort((a, b) => a - b);
    rtlCues.sort((a, b) => a - b);
    const hasLtr = ltrCues.length > 0;
    const hasRtl = rtlCues.length > 0;
    if (!options.enableWipe && !hasLtr && !hasRtl) return null;

    const safeFps = clamp(Math.round(fps), 24, 60);
    const wipeFrames = options.enableWipe ? Math.max(2, Math.ceil(WORDMARK_WIPE_DURATION * safeFps)) : 0;
    const restIndex = wipeFrames;
    const sheenFrames = (hasLtr || hasRtl) ? Math.max(2, Math.ceil(WORDMARK_SHEEN_DURATION * safeFps)) : 0;
    const sheenStartIndex = restIndex + 1;
    const rtlSheenStartIndex = hasRtl ? sheenStartIndex + (hasLtr ? sheenFrames : 0) : undefined;
    const frameCount = wipeFrames + 1 + (hasLtr ? sheenFrames : 0) + (hasRtl ? sheenFrames : 0);

    const scale = anchors.logoScale;
    const cellW = Math.ceil((84 * scale) / 2) * 2;
    const cellH = Math.ceil((40 * scale) / 2) * 2;
    const originOffsetY = Math.round(20 * scale);
    const { cols, sheetW, sheetH } = computeSpriteGrid(cellW, cellH, frameCount);

    const canvas = document.createElement("canvas");
    canvas.width = sheetW;
    canvas.height = sheetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    const paintCell = (idx: number, wipe: { p1: number; p2: number }, sheen: number, dir: SheenDirection = "ltr") => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        drawWordmarkFrame(ctx, col * cellW, row * cellH, cellW, originOffsetY, anchors, wipe, sheen, dir);
    };

    for (let f = 0; f < wipeFrames; f++) {
        paintCell(f, evaluateWordmarkWipe(f / safeFps), -1);
    }
    paintCell(restIndex, { p1: 1, p2: 1 }, -1);
    const paintSheenStrip = (startIdx: number, dir: SheenDirection) => {
        for (let f = 0; f < sheenFrames; f++) {
            const u = (f + 0.5) / sheenFrames;
            const eased = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
            paintCell(startIdx + f, { p1: 1, p2: 1 }, eased, dir);
        }
    };
    if (hasLtr) paintSheenStrip(sheenStartIndex, "ltr");
    if (hasRtl && rtlSheenStartIndex !== undefined) paintSheenStrip(rtlSheenStartIndex, "rtl");

    const blob = await canvasToPngBlob(canvas);
    return {
        blob,
        meta: {
            x: Math.round(anchors.wordmarkOriginX - cellW / 2),
            y: Math.round(anchors.wordmarkOriginY - originOffsetY),
            cellW,
            cellH,
            cols,
            frameCount,
            fps: safeFps,
            enableWipe: options.enableWipe,
            wipeFrames,
            restIndex,
            sheenStartIndex,
            sheenFrames,
            sheenDuration: WORDMARK_SHEEN_DURATION,
            sheenCues: ltrCues,
            ...(hasRtl ? { rtlSheenStartIndex, rtlSheenCues: rtlCues } : {}),
        },
    };
};

/** Renders a single compact `< 1 KB` `/` glyph PNG for native FFmpeg `tpeSlashPulse` opacity oscillation. */
export const renderSlashSprite = async (
    anchors: MeasuredMotionAnchors
): Promise<{ blob: Blob; meta: SlashMotionMeta } | null> => {
    const s = anchors.slash;
    if (!s) return null;
    const canvas = document.createElement("canvas");
    canvas.width = s.w;
    canvas.height = s.h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
    ctx.shadowBlur = 4;
    ctx.font = s.font;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = s.color;
    ctx.fillText("/", s.w / 2, s.h / 2 + 1);

    const blob = await canvasToPngBlob(canvas);
    return { blob, meta: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, w: s.w, h: s.h } };
};

/** Resolves which branding motion channels are active for an MP4 export. */
export const resolveExportMotionFlags = (draft: VideoDraft) => {
    const masterOn = draft.enableMotion !== false;
    const hasSheen = Boolean(draft.sheenCues?.length);
    const starCues = masterOn && draft.enableLogo !== false ? (draft.starCues ?? DEFAULT_STAR_CUES) : [];
    const animateEmblem = starCues.length > 0;
    const animateWipe = masterOn && draft.motionWordmark !== false;
    const animateWordmark = animateWipe || hasSheen;
    const animateSlashes = masterOn && draft.motionText !== false;
    const animateOutroEmblem = Boolean(draft.enableOutro) && masterOn && draft.enableLogo !== false;
    const animateOutroWordmark = Boolean(draft.enableOutro) && masterOn && (animateWipe || draft.outroSheen !== false);
    return {
        starCues,
        sheenCues: draft.sheenCues ?? [],
        animateEmblem,
        animateWipe,
        animateWordmark,
        animateSlashes,
        animateOutroEmblem,
        animateOutroWordmark,
    };
};
