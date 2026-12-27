import type { SubtitleSegment, VideoDraft } from "../types/news";
import { downloadBlob } from "./downloadBlob";
import { generateShortId } from "./idUtils";
import { cleanCueText, finiteOr } from "./primitives";
import { resolveQuantizedExportTimeline } from "./sceneRipple";
import { isCustomVideoScene, MIN_PROJECTED_CUE_SEC } from "./subtitleLayout";
import { projectSubtitleListToTimeline, resolveSceneSubtitleOwner } from "./subtitleTimeline";

const toSrtTime = (sec: number): string => {
    const msTotal = Math.max(0, Math.round(finiteOr(sec, 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(msTotal % 1000).padStart(3, "0")}`;
};

export const buildSrtContent = (segments: SubtitleSegment[], options?: { translationOnly?: boolean }): string =>
    segments
        .map((seg) => ({
            start: seg.start,
            end: seg.end,
            body: options?.translationOnly
                ? (seg.translation ? cleanCueText(seg.translation) : "")
                : cleanCueText(seg.text),
        }))
        .filter((seg) => Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end > seg.start && seg.body.length > 0)
        .map((seg, i) => `${i + 1}\n${toSrtTime(seg.start)} --> ${toSrtTime(seg.end)}\n${seg.body}\n`)
        .join("\n");

const projectSubsForSrt = (draft: VideoDraft, exportDraftOverride?: VideoDraft): SubtitleSegment[] => {
    const subs = draft.subtitles || [];
    if (!draft.scenes?.length) return subs;
    const exportDraft = exportDraftOverride ?? resolveQuantizedExportTimeline(draft).exportDraft;
    return projectSubtitleListToTimeline(exportDraft, subs, true, { minCueDuration: MIN_PROJECTED_CUE_SEC });
};

/** Builds timeline-aligned `.SRT` subtitles on the exact quantized export frame grid matching FFmpeg burn-in. */
export const buildTimelineSrtContent = (
    draft: VideoDraft,
    options?: { translationOnly?: boolean }
): string => buildSrtContent(projectSubsForSrt(draft), options);

/** Returns a Windows-safe base filename for exported video, subtitle, and keyframe files. */
export const getVideoExportBaseName = (draft: Pick<VideoDraft, "videoName">): string => {
    const stem = (draft.videoName || "the-pakistan-edit").replace(/\.[^.]+$/, "");
    const clean = stem.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").trim();
    return clean || "the-pakistan-edit";
};

export interface SrtExportFile {
    filename: string;
    content: string;
    scopeSceneId: string | null;
    isTranslation?: boolean;
}

export interface SubtitleTrackPresence {
    hasPrimary: boolean;
    timelineFileCount: number;
    sourceFileCount: number;
}

const hasPlayableCue = (list?: readonly SubtitleSegment[]): boolean =>
    Boolean(list?.some((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.trim().length > 0));

const hasPlayableTranslationCue = (list?: readonly SubtitleSegment[]): boolean =>
    Boolean(list?.some((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && Boolean(c.translation?.trim())));

/** O(scenes) summary of populated subtitles and attached translations across Master and custom-clip scopes. */
export const getSubtitleTrackPresence = (draft: VideoDraft): SubtitleTrackPresence => {
    const countPair = (list?: readonly SubtitleSegment[]) => ({
        cue: hasPlayableCue(list) ? 1 : 0,
        tr: hasPlayableTranslationCue(list) ? 1 : 0,
    });
    const master = countPair(draft.subtitles);
    const scenes = draft.scenes || [];
    const visibleOwnerIds = new Set<string>();
    let customOwners = 0, customTrOwners = 0;
    let sourceCustom = 0, sourceCustomTr = 0;
    for (const sc of scenes) {
        if (!sc.hidden) {
            const owner = resolveSceneSubtitleOwner(scenes, sc);
            if (owner && !visibleOwnerIds.has(owner.id)) {
                visibleOwnerIds.add(owner.id);
                const o = countPair(owner.subtitles);
                customOwners += o.cue;
                customTrOwners += o.tr;
            }
        }
        if (isCustomVideoScene(sc)) {
            const s = countPair(sc.subtitles);
            sourceCustom += s.cue;
            sourceCustomTr += s.tr;
        }
    }
    const hasPrimary = Boolean(master.cue || customOwners);
    const hasPrimaryTr = Boolean(master.tr || customTrOwners);
    return {
        hasPrimary,
        timelineFileCount: (hasPrimary ? 1 : 0) + (hasPrimaryTr ? 1 : 0),
        sourceFileCount: master.cue + master.tr + sourceCustom + sourceCustomTr,
    };
};

const pushWithTranslation = (
    files: SrtExportFile[],
    base: string,
    scopeSceneId: string | null,
    content: string,
    translationContent: string,
    nameStem: string,
    suffix: string
): void => {
    if (content.trim()) files.push({ filename: `${base}${nameStem}${suffix}.srt`, content, scopeSceneId });
    if (translationContent.trim()) files.push({ filename: `${base}${nameStem}-translation${suffix}.srt`, content: translationContent, scopeSceneId, isTranslation: true });
};

/** Collects non-empty timeline-aligned `.SRT` exports (main + optional attached translation). */
export const collectTimelineSrtExports = (draft: VideoDraft): SrtExportFile[] => {
    const segs = projectSubsForSrt(draft);
    if (!segs.length) return [];
    const main = buildSrtContent(segs);
    const tr = buildSrtContent(segs, { translationOnly: true });
    if (!main.trim() && !tr.trim()) return [];
    const files: SrtExportFile[] = [];
    pushWithTranslation(files, getVideoExportBaseName(draft), null, main, tr, "", "");
    return files;
};

/** Collects non-empty raw source-timed `.SRT` exports for Master and each custom-clip scene. */
export const collectSourceSrtExports = (draft: VideoDraft): SrtExportFile[] => {
    const base = getVideoExportBaseName(draft);
    const files: SrtExportFile[] = [];
    const pushScope = (segs: readonly SubtitleSegment[] | undefined, sceneSuffix: string, scopeSceneId: string | null) => {
        if (!segs?.length) return;
        const main = buildSrtContent([...segs]);
        const tr = buildSrtContent([...segs], { translationOnly: true });
        if (main.trim() || tr.trim()) pushWithTranslation(files, base, scopeSceneId, main, tr, sceneSuffix, "-source");
    };
    pushScope(draft.subtitles, "", null);
    (draft.scenes || []).forEach((sc, idx) => {
        if (isCustomVideoScene(sc)) pushScope(sc.subtitles, `-scene${idx + 1}`, sc.id);
    });
    return files;
};

const downloadSrtExportFiles = (files: readonly SrtExportFile[]): number => {
    files.forEach((file, idx) => {
        const trigger = () => downloadBlob(new Blob([file.content], { type: "text/plain;charset=utf-8" }), file.filename);
        if (idx === 0) trigger();
        else setTimeout(trigger, idx * 150);
    });
    return files.length;
};

const downloadSingleSrt = (content: string, filename: string): void => {
    if (!content.trim()) return;
    downloadBlob(new Blob([content], { type: "text/plain;charset=utf-8" }), filename);
};

export const downloadAllSrtFiles = (draft: VideoDraft): number => downloadSrtExportFiles(collectTimelineSrtExports(draft));
export const downloadAllSourceSrtFiles = (draft: VideoDraft): number => downloadSrtExportFiles(collectSourceSrtExports(draft));

export const downloadSrtFile = (
    draft: VideoDraft,
    options?: { translationOnly?: boolean }
): void => {
    const hasCustomCues = (draft.scenes || []).some((sc) => isCustomVideoScene(sc) && Boolean(sc.subtitles?.length));
    if (!draft.subtitles?.length && !hasCustomCues) return;
    const trSuffix = options?.translationOnly ? "-translation" : "";
    downloadSingleSrt(buildTimelineSrtContent(draft, options), `${getVideoExportBaseName(draft)}${trSuffix}.srt`);
};

export const downloadSourceSrtFile = (
    draft: VideoDraft,
    scopeSceneId?: string | null,
    options?: { translationOnly?: boolean }
): void => {
    const scIdx = scopeSceneId ? (draft.scenes || []).findIndex((s) => s.id === scopeSceneId) : -1;
    const scopedScene = scIdx >= 0 ? draft.scenes?.[scIdx] : undefined;
    const isScoped = Boolean(scopedScene && isCustomVideoScene(scopedScene));
    const subs = isScoped ? scopedScene!.subtitles : draft.subtitles;
    if (!subs?.length) return;
    const sceneSuffix = isScoped ? `-scene${scIdx + 1}` : "";
    const trSuffix = options?.translationOnly ? "-translation" : "";
    downloadSingleSrt(buildSrtContent(subs, options), `${getVideoExportBaseName(draft)}${sceneSuffix}${trSuffix}-source.srt`);
};

export const MAX_SRT_BYTES = 2 * 1024 * 1024;
export const MAX_SRT_CUES = 5000;

const SRT_TIME_RANGE_RE = /^(\d{1,3}):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[.,](\d{1,3})(?:\s+.*)?$/;

const parseSrtTimestampMatch = (hh: string, mm: string, ss: string, ms: string): number | null => {
    const h = Number(hh), m = Number(mm), s = Number(ss);
    const frac = Number(ms.padEnd(3, "0").slice(0, 3));
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s) || !Number.isFinite(frac)) return null;
    if (h < 0 || m < 0 || m >= 60 || s < 0 || s >= 60 || frac < 0 || frac >= 1000) return null;
    return h * 3600 + m * 60 + s + frac / 1000;
};

const stripSrtMarkupLines = (lines: string[]): string =>
    lines.map((line) => line.replace(/\{\\[^}]*\}/g, "").replace(/<[^>]+>/g, "").trim()).filter((line) => line.length > 0).join("\n");

/** Parses a standard `.SRT` subtitle file into sorted source-timed `SubtitleSegment[]`. */
export const parseSrtContent = (
    raw: string
): { ok: true; segments: SubtitleSegment[] } | { ok: false; error: string } => {
    if (typeof raw !== "string") return { ok: false, error: "Invalid subtitle file." };
    if (raw.length > MAX_SRT_BYTES) return { ok: false, error: "Subtitle .SRT file exceeds 2 MB limit." };
    const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    if (!normalized) return { ok: false, error: "No valid subtitle cues found in .SRT file." };

    const segments: SubtitleSegment[] = [];
    for (const block of normalized.split(/\n{2,}/)) {
        const lines = block.split("\n").map((l) => l.trimEnd());
        const tcIdx = lines.findIndex((l) => SRT_TIME_RANGE_RE.test(l.trim()));
        if (tcIdx < 0) continue;
        const match = lines[tcIdx]!.trim().match(SRT_TIME_RANGE_RE);
        if (!match) continue;
        const start = parseSrtTimestampMatch(match[1]!, match[2]!, match[3]!, match[4]!);
        const end = parseSrtTimestampMatch(match[5]!, match[6]!, match[7]!, match[8]!);
        if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const text = stripSrtMarkupLines(lines.slice(tcIdx + 1));
        if (!text) continue;
        segments.push({ id: `srt-${generateShortId()}`, start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000, text });
        if (segments.length > MAX_SRT_CUES) return { ok: false, error: `Subtitle .SRT exceeds ${MAX_SRT_CUES} cues limit.` };
    }
    if (segments.length === 0) return { ok: false, error: "No valid subtitle cues found in .SRT file." };
    segments.sort((a, b) => a.start - b.start || a.end - b.end);
    return { ok: true, segments };
};
