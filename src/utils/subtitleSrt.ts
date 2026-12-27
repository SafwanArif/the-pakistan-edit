import type { SubtitleSegment, VideoDraft } from "../types/news";
import { downloadBlob } from "./downloadBlob";
import { generateShortId } from "./idUtils";
import { cleanCueText, finiteOr } from "./primitives";
import { resolveQuantizedExportTimeline } from "./sceneRipple";
import { isCustomVideoScene, MIN_PROJECTED_CUE_SEC, type SubtitleTrackId } from "./subtitleLayout";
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

const projectTrackForSrt = (draft: VideoDraft, track: SubtitleTrackId, exportDraftOverride?: VideoDraft): SubtitleSegment[] => {
    const subs = track === "secondary" ? (draft.secondarySubtitles?.subtitles || []) : (draft.subtitles || []);
    if (!draft.scenes?.length) return subs;
    const exportDraft = exportDraftOverride ?? resolveQuantizedExportTimeline(draft).exportDraft;
    return projectSubtitleListToTimeline(exportDraft, subs, true, { minCueDuration: MIN_PROJECTED_CUE_SEC, trackId: track });
};

/** Builds timeline-aligned `.SRT` subtitles on the exact quantized export frame grid matching FFmpeg burn-in. */
export const buildTimelineSrtContent = (
    draft: VideoDraft,
    track: SubtitleTrackId = "primary",
    options?: { translationOnly?: boolean }
): string => buildSrtContent(projectTrackForSrt(draft, track), options);

/** Returns a Windows-safe base filename for exported video, subtitle, and keyframe files. */
export const getVideoExportBaseName = (draft: Pick<VideoDraft, "videoName">): string => {
    const stem = (draft.videoName || "the-pakistan-edit").replace(/\.[^.]+$/, "");
    const clean = stem.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").trim();
    return clean || "the-pakistan-edit";
};

export interface SrtExportFile {
    filename: string;
    content: string;
    track: SubtitleTrackId;
    scopeSceneId: string | null;
    isTranslation?: boolean;
}

export interface SubtitleTrackPresence {
    hasPrimary: boolean;
    hasSecondary: boolean;
    timelineFileCount: number;
    sourceFileCount: number;
}

const hasPlayableCue = (list?: readonly SubtitleSegment[]): boolean =>
    Boolean(list?.some((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.trim().length > 0));

const hasPlayableTranslationCue = (list?: readonly SubtitleSegment[]): boolean =>
    Boolean(list?.some((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.trim().length > 0 && Boolean(c.translation?.trim())));

/** O(scenes) summary of populated CC 1 / CC 2 tracks and custom-clip subtitle scopes for export menus. */
export const getSubtitleTrackPresence = (draft: VideoDraft): SubtitleTrackPresence => {
    const countPair = (list?: readonly SubtitleSegment[]) => ({
        cue: hasPlayableCue(list) ? 1 : 0,
        tr: hasPlayableTranslationCue(list) ? 1 : 0,
    });
    const m1 = countPair(draft.subtitles);
    const m2 = countPair(draft.secondarySubtitles?.subtitles);
    const scenes = draft.scenes || [];
    const visibleOwnerIds = new Set<string>();
    let customCc1Owners = 0, customCc1TrOwners = 0, customCc2Owners = 0, customCc2TrOwners = 0;
    let sourceCustomCc1 = 0, sourceCustomCc1Tr = 0, sourceCustomCc2 = 0, sourceCustomCc2Tr = 0;
    for (const sc of scenes) {
        if (!sc.hidden) {
            const owner = resolveSceneSubtitleOwner(scenes, sc);
            if (owner && !visibleOwnerIds.has(owner.id)) {
                visibleOwnerIds.add(owner.id);
                const o1 = countPair(owner.subtitles);
                const o2 = countPair(owner.secondarySubtitles);
                customCc1Owners += o1.cue; customCc1TrOwners += o1.tr;
                customCc2Owners += o2.cue; customCc2TrOwners += o2.tr;
            }
        }
        if (isCustomVideoScene(sc)) {
            const s1 = countPair(sc.subtitles);
            const s2 = countPair(sc.secondarySubtitles);
            sourceCustomCc1 += s1.cue; sourceCustomCc1Tr += s1.tr;
            sourceCustomCc2 += s2.cue; sourceCustomCc2Tr += s2.tr;
        }
    }
    const hasPrimary = Boolean(m1.cue || customCc1Owners);
    const hasPrimaryTr = Boolean(m1.tr || customCc1TrOwners);
    const hasSecondary = Boolean(m2.cue || customCc2Owners);
    const hasSecondaryTr = Boolean(m2.tr || customCc2TrOwners);
    return {
        hasPrimary,
        hasSecondary,
        timelineFileCount: (hasPrimary ? 1 : 0) + (hasPrimaryTr ? 1 : 0) + (hasSecondary ? 1 : 0) + (hasSecondaryTr ? 1 : 0),
        sourceFileCount: m1.cue + m1.tr + m2.cue + m2.tr + sourceCustomCc1 + sourceCustomCc1Tr + sourceCustomCc2 + sourceCustomCc2Tr,
    };
};

const pushTrackExportWithTranslation = (
    files: SrtExportFile[],
    base: string,
    track: SubtitleTrackId,
    scopeSceneId: string | null,
    content: string,
    translationContent: string,
    nameStem: string,
    suffix: string
): void => {
    if (!content.trim()) return;
    files.push({ filename: `${base}${nameStem}${suffix}.srt`, content, track, scopeSceneId });
    if (translationContent.trim()) {
        files.push({ filename: `${base}${nameStem}-translation${suffix}.srt`, content: translationContent, track, scopeSceneId, isTranslation: true });
    }
};

/** Collects non-empty timeline-aligned `.SRT` exports across CC 1, CC 2, and any attached translations (single projection pass per track). */
export const collectTimelineSrtExports = (draft: VideoDraft): SrtExportFile[] => {
    const { hasPrimary, hasSecondary } = getSubtitleTrackPresence(draft);
    if (!hasPrimary && !hasSecondary) return [];
    const exportDraft = draft.scenes?.length ? resolveQuantizedExportTimeline(draft).exportDraft : undefined;
    const cc1Segs = hasPrimary ? projectTrackForSrt(draft, "primary", exportDraft) : [];
    const cc2Segs = hasSecondary ? projectTrackForSrt(draft, "secondary", exportDraft) : [];
    const cc1 = cc1Segs.length ? buildSrtContent(cc1Segs) : "";
    const cc2 = cc2Segs.length ? buildSrtContent(cc2Segs) : "";
    const hasCc1 = cc1.trim().length > 0;
    const hasCc2 = cc2.trim().length > 0;
    const base = getVideoExportBaseName(draft);
    const files: SrtExportFile[] = [];
    if (hasCc1) pushTrackExportWithTranslation(files, base, "primary", null, cc1, buildSrtContent(cc1Segs, { translationOnly: true }), hasCc2 ? "-cc1" : "", "");
    if (hasCc2) pushTrackExportWithTranslation(files, base, "secondary", null, cc2, buildSrtContent(cc2Segs, { translationOnly: true }), "-cc2", "");
    return files;
};

/** Collects non-empty raw source-timed `.SRT` exports for Master and each custom-clip scene. */
export const collectSourceSrtExports = (draft: VideoDraft): SrtExportFile[] => {
    const base = getVideoExportBaseName(draft);
    const files: SrtExportFile[] = [];
    const pushScopePair = (cc1Segs: readonly SubtitleSegment[] | undefined, cc2Segs: readonly SubtitleSegment[] | undefined, sceneSuffix: string, scopeSceneId: string | null) => {
        const cc1 = cc1Segs?.length ? buildSrtContent([...cc1Segs]) : "";
        const cc2 = cc2Segs?.length ? buildSrtContent([...cc2Segs]) : "";
        const hasCc2 = cc2.trim().length > 0;
        if (cc1.trim()) pushTrackExportWithTranslation(files, base, "primary", scopeSceneId, cc1, buildSrtContent([...cc1Segs!], { translationOnly: true }), `${sceneSuffix}${hasCc2 ? "-cc1" : ""}`, "-source");
        if (hasCc2) pushTrackExportWithTranslation(files, base, "secondary", scopeSceneId, cc2, buildSrtContent([...cc2Segs!], { translationOnly: true }), `${sceneSuffix}-cc2`, "-source");
    };
    pushScopePair(draft.subtitles, draft.secondarySubtitles?.subtitles, "", null);
    (draft.scenes || []).forEach((sc, idx) => {
        if (isCustomVideoScene(sc)) pushScopePair(sc.subtitles, sc.secondarySubtitles, `-scene${idx + 1}`, sc.id);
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
    track: SubtitleTrackId = "primary",
    options?: { translationOnly?: boolean }
): void => {
    const subs = track === "secondary" ? draft.secondarySubtitles?.subtitles : draft.subtitles;
    const hasCustomCues = (draft.scenes || []).some((sc) =>
        isCustomVideoScene(sc) && Boolean(track === "secondary" ? sc.secondarySubtitles?.length : sc.subtitles?.length)
    );
    if (!subs?.length && !hasCustomCues) return;
    const trackSuffix = track === "secondary" ? "-cc2" : "";
    const trSuffix = options?.translationOnly ? "-translation" : "";
    downloadSingleSrt(buildTimelineSrtContent(draft, track, options), `${getVideoExportBaseName(draft)}${trackSuffix}${trSuffix}.srt`);
};

export const downloadSourceSrtFile = (
    draft: VideoDraft,
    track: SubtitleTrackId = "primary",
    scopeSceneId?: string | null,
    options?: { translationOnly?: boolean }
): void => {
    const scIdx = scopeSceneId ? (draft.scenes || []).findIndex((s) => s.id === scopeSceneId) : -1;
    const scopedScene = scIdx >= 0 ? draft.scenes?.[scIdx] : undefined;
    const isScoped = Boolean(scopedScene && isCustomVideoScene(scopedScene));
    const subs = isScoped
        ? (track === "secondary" ? scopedScene!.secondarySubtitles : scopedScene!.subtitles)
        : (track === "secondary" ? draft.secondarySubtitles?.subtitles : draft.subtitles);
    if (!subs?.length) return;
    const sceneSuffix = isScoped ? `-scene${scIdx + 1}` : "";
    const trackSuffix = track === "secondary" ? "-cc2" : "";
    const trSuffix = options?.translationOnly ? "-translation" : "";
    downloadSingleSrt(buildSrtContent(subs, options), `${getVideoExportBaseName(draft)}${sceneSuffix}${trackSuffix}${trSuffix}-source.srt`);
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
