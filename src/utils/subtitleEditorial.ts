import type { SubtitleSegment } from "../types/news";
import { generateShortId } from "./idUtils";
import { round2 } from "./primitives";

export type TranscribeLanguageMode = "en" | "ur";

export const TRANSCRIBE_LANGUAGE_OPTIONS = [
    { id: "en", label: "ENGLISH", title: "Transcribe spoken English" },
    { id: "ur", label: "URDU", title: "Transcribe spoken Urdu & Pakistani Punjabi in Nastaliq script" },
] as const satisfies readonly { id: TranscribeLanguageMode; label: string; title: string }[];

/** Normalizes untrusted request/UI language values to a valid `TranscribeLanguageMode`. */
export const normalizeTranscribeLanguageMode = (raw: unknown): TranscribeLanguageMode =>
    raw === "ur" ? "ur" : "en";

export const SPEAKER_2_HEX = "#E2C275";
export const SPEAKER_2_ASS_BGR = "&H0075C2E2&";

export interface FillerSuggestion {
    segmentId: string;
    start: number;
    beforeText: string;
    afterText: string;
    ranges: { start: number; end: number }[];
    kind?: "filler" | "spacing";
}

interface FillerRule {
    re: RegExp;
    keepGroup1?: boolean;
}

const FILLER_RULES: readonly FillerRule[] = [
    // Pure hesitation vocalizations (erm, um, uh, er, ah, hmm, mm-hmm)
    { re: /(?:^|(?<=[\s—–-]))(?:erm+|uh+m*|um+|ah+|hmm+|mm-?hmm)(?=[,.\s!?،؛۔؟—–-]|$)(?:[,،]\s*)?/gi },
    // Leading discourse fillers ("You know, ...", "I mean, ...", "Like, ...")
    { re: /^(?:you know|i mean|like|basically|sort of|kind of),\s+/gi },
    // Mid-sentence comma-bounded discourse adlibs (", you know," / ", I mean," / ", like,")
    { re: /,\s*(?:you know|i mean|like|sort of|kind of)(?=,|[.!?]|$)/gi },
    // Stuttered hyphenated false starts ("I- I", "we- we", "the- the")
    { re: /\b([a-z']{1,6})-\s+\1\b/gi, keepGroup1: true },
    // Accidental doubled words ("the the", "is is") — excludes intentional "no no" / "very very"
    { re: /\b(the|a|an|to|of|in|it|is|was|we|i|he|she|they|that|and|but)\s+\1\b/gi, keepGroup1: true },
];

const repairPunctuation = (raw: string, hadLeadingCap: boolean): string => {
    let s = raw
        .replace(/[ \t]+([,.;!?،؛۔؟])/g, "$1")
        .replace(/[,،][ \t]*([.!?۔؟])/g, "$1")
        .replace(/^[,;:،؛ \t]+/, "")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
    if (hadLeadingCap && s.length > 0 && /^[a-z]/.test(s)) {
        s = s[0]!.toUpperCase() + s.slice(1);
    }
    return s;
};

const scanLineFillers = (body: string, baseOffset: number): { after: string; deletedIndices: number[] } => {
    let cur = body;
    let origIdx = Array.from({ length: body.length }, (_, i) => baseOffset + i);
    const deletedIndices: number[] = [];

    let changed = true;
    let guard = 0;
    while (changed && ++guard <= 6) {
        changed = false;
        for (const rule of FILLER_RULES) {
            const matches: { delStart: number; delEnd: number }[] = [];
            for (const m of cur.matchAll(rule.re)) {
                if (!m[0].length) continue;
                const delStart = m.index ?? 0;
                const delEnd = rule.keepGroup1 ? delStart + m[0].length - (m[1]?.length ?? 0) : delStart + m[0].length;
                if (delEnd > delStart) matches.push({ delStart, delEnd });
            }
            if (!matches.length) continue;
            changed = true;
            let nextCur = "";
            const nextOrig: number[] = [];
            let pos = 0;
            for (const { delStart, delEnd } of matches) {
                if (delStart > pos) {
                    nextCur += cur.slice(pos, delStart);
                    for (let k = pos; k < delStart; k++) nextOrig.push(origIdx[k]!);
                }
                for (let k = delStart; k < delEnd; k++) deletedIndices.push(origIdx[k]!);
                pos = delEnd;
            }
            if (pos < cur.length) {
                nextCur += cur.slice(pos);
                for (let k = pos; k < cur.length; k++) nextOrig.push(origIdx[k]!);
            }
            cur = nextCur;
            origIdx = nextOrig;
        }
    }

    return { after: repairPunctuation(cur, /^[A-Z]/.test(body)), deletedIndices };
};

/** Non-destructively scans subtitles for removable fillers, stutters, and comma-bounded adlibs for interactive review. */
export const scanSubtitleFillers = (segments: readonly SubtitleSegment[]): FillerSuggestion[] => {
    const out: FillerSuggestion[] = [];
    for (const seg of segments) {
        const beforeText = typeof seg.text === "string" ? seg.text.replace(/\r\n?/g, "\n").trim() : "";
        if (!beforeText) continue;

        const lines = beforeText.split("\n");
        const isMultiLine = lines.length > 1;
        const deletedIndices: number[] = [];
        const survivingLines: { dashPrefix: string; after: string; prefixOffset: number }[] = [];
        let lineOffset = 0;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            const dashPrefix = isMultiLine ? (/^-\s*/.exec(line)?.[0] ?? "") : "";
            const body = line.slice(dashPrefix.length);
            const { after, deletedIndices: lineDeleted } = scanLineFillers(body, lineOffset + dashPrefix.length);
            deletedIndices.push(...lineDeleted);
            if (after) {
                survivingLines.push({ dashPrefix, after, prefixOffset: lineOffset });
            } else if (isMultiLine && dashPrefix.length > 0) {
                for (let k = 0; k < dashPrefix.length; k++) deletedIndices.push(lineOffset + k);
            }
            lineOffset += line.length + 1;
        }

        // If a 2-line dual-speaker cue collapses to 1 surviving line, strip its orphaned leading "- "
        let afterText: string;
        if (isMultiLine && survivingLines.length === 1 && survivingLines[0]!.dashPrefix.length > 0) {
            const only = survivingLines[0]!;
            for (let k = 0; k < only.dashPrefix.length; k++) deletedIndices.push(only.prefixOffset + k);
            afterText = only.after;
        } else {
            afterText = survivingLines.map((l) => `${l.dashPrefix}${l.after}`).join("\n").trim();
        }
        if (deletedIndices.length > 0 && afterText !== beforeText) {
            deletedIndices.sort((a, b) => a - b);
            const ranges: { start: number; end: number }[] = [];
            for (const idx of deletedIndices) {
                const prev = ranges[ranges.length - 1];
                if (prev && idx <= prev.end) prev.end = Math.max(prev.end, idx + 1);
                else ranges.push({ start: idx, end: idx + 1 });
            }
            out.push({ segmentId: seg.id, start: seg.start, beforeText, afterText, ranges });
        }
    }
    return out;
};

/** Parses leading-dash dual-speaker lines (`- Line 1\n- Line 2`), or returns `null` if not a dual-speaker cue. */
export const getDualSpeakerLines = (text: string): string[] | null => {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length >= 2 && lines.every((l) => /^-\s*\S/.test(l)) ? lines : null;
};

/** Returns true when a cue contains dual-speaker leading-dash lines (`- Line 1\n- Line 2`). */
export const isDualSpeakerCue = (text: string): boolean => getDualSpeakerLines(text) !== null;

/** Combines two consecutive same-speaker subtitle cues into one continuous cue, spanning both timings. */
export const joinConsecutiveCues = (a: SubtitleSegment, b: SubtitleSegment): SubtitleSegment => {
    const mergedTr = [a.translation?.trim(), b.translation?.trim()].filter(Boolean).join(" ");
    return {
        id: a.id,
        start: Math.min(a.start, b.start),
        end: Math.max(a.end, b.end),
        text: `${a.text.trim()} ${b.text.trim()}`.trim(),
        ...(mergedTr ? { translation: mergedTr } : {}),
        ...(a.speaker ? { speaker: a.speaker } : {}),
    };
};

/** Splits a single subtitle line containing two speakers into a BBC/Netflix leading-dash dual-speaker cue. */
export const splitCueToDualSpeaker = (seg: SubtitleSegment): SubtitleSegment => {
    const clean = seg.text.trim().replace(/^-\s*/, "");
    const newlineSplit = clean.split(/\r?\n/).map((l) => l.trim().replace(/^-\s*/, "")).filter(Boolean);
    let part1: string;
    let part2: string;
    if (newlineSplit.length >= 2) {
        part1 = newlineSplit[0]!;
        part2 = newlineSplit.slice(1).join(" ");
    } else {
        const split = clean.match(/^([\s\S]+?[.!?۔؟]["'”’)\]]*)\s+([\s\S]+)$/) ?? clean.match(/^([\s\S]+?[,;:—–،؛]["'”’)\]]*)\s+([\s\S]+)$/);
        if (split?.[1] && split[2]) {
            part1 = split[1].trim();
            part2 = split[2].trim();
        } else {
            const words = clean.split(/\s+/).filter(Boolean);
            const mid = Math.ceil(words.length / 2);
            part1 = words.length >= 2 ? words.slice(0, mid).join(" ") : clean;
            part2 = words.length >= 2 ? words.slice(mid).join(" ") : "";
        }
    }
    if (!part2) return seg;
    const cleanTr = seg.translation?.trim();
    return {
        id: seg.id,
        start: seg.start,
        end: seg.end,
        text: `- ${part1}\n- ${part2}`,
        ...(cleanTr ? { translation: cleanTr } : {}),
        speaker: 1,
    };
};

/** Creates a new empty subtitle segment immediately above or below `segments[index]` with smart non-overlapping timing. */
export const createAdjacentSubtitle = (
    segments: readonly SubtitleSegment[],
    index: number,
    position: "above" | "below",
    maxDuration?: number
): SubtitleSegment => {
    const cur = segments[index];
    const id = `sub-${generateShortId()}`;
    if (!cur) return { id, start: 0, end: 1.2, text: "" };

    if (position === "above") {
        const prev = segments[index - 1];
        if (prev && cur.start - prev.end >= 0.2) {
            const start = round2(Math.max(prev.end, cur.start - 1.5));
            return { id, start, end: round2(cur.start), text: "" };
        }
        const minStart = prev ? prev.start : 0;
        const end = cur.start >= minStart + 0.2 ? round2(cur.start) : round2(Math.max(cur.start, minStart) + 0.2);
        const start = round2(Math.max(minStart, end - 0.8));
        return { id, start, end: round2(Math.max(start + 0.2, end)), text: "" };
    }

    const next = segments[index + 1];
    const cap = maxDuration && maxDuration > 0.2 ? maxDuration : undefined;
    const rawStart = cap ? Math.min(cur.end, cap - 0.2) : cur.end;
    const start = round2(Math.max(0, rawStart));
    if (next && next.start - start >= 0.2) {
        const end = round2(Math.min(next.start, start + 1.5));
        return { id, start, end, text: "" };
    }
    const rawEnd = start + 1.2;
    const end = cap ? round2(Math.min(cap, rawEnd)) : round2(rawEnd);
    return { id, start, end: round2(Math.max(start + 0.2, end)), text: "" };
};

/** Combines two adjacent/overlapping subtitle segments into a single BBC/Netflix leading-dash dialogue cue. */
export const mergeDualSpeakerCues = (a: SubtitleSegment, b: SubtitleSegment): SubtitleSegment => {
    const normalizeLines = (s: string) => {
        const dual = getDualSpeakerLines(s);
        if (dual) return dual.map((l) => `- ${l.replace(/^-\s*/, "")}`);
        return [`- ${s.trim().replace(/^-\s*/, "").replace(/\s*\r?\n+\s*/g, " ")}`];
    };
    const mergedTr = [a.translation?.trim(), b.translation?.trim()].filter(Boolean).join(" ");
    return {
        id: a.id,
        start: Math.min(a.start, b.start),
        end: Math.max(a.end, b.end),
        text: [...normalizeLines(a.text), ...normalizeLines(b.text)].join("\n"),
        ...(mergedTr ? { translation: mergedTr } : {}),
        speaker: 1,
    };
};
