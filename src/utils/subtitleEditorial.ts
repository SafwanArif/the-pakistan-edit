import type { SubtitleSegment } from "../types/news";
import { generateShortId } from "./idUtils";

export const SPEAKER_2_HEX = "#E2C275";
export const SPEAKER_2_ASS_BGR = "&H0075C2E2&";

/** TikTok vertical broadcast subtitle rhythm (3-5 word single-fixation phrases; easy to add future platform presets). */
const TIKTOK_SUBTITLE_RHYTHM = {
    targetMaxWords: 5,
    hardMaxWords: 6,
    maxCharsPerCue: 34,
    pauseBreakSec: 0.28,
    bridgeGapSec: 0.14,
    minDwellSec: 0.45,
} as const;

const NO_TRAILING_WORDS = new Set([
    "a", "an", "the", "to", "of", "in", "on", "at", "by", "for", "with", "from", "into",
    "and", "but", "or", "so", "if", "as", "that", "which", "who", "when", "while",
    "i", "he", "she", "we", "they", "you", "it", "my", "his", "her", "our", "their",
    "is", "are", "was", "were", "be", "am", "not", "don't", "can't", "won't",
]);

const NON_SPEECH_BRACKET_RE = /(?:\[[^\]]*\]|\([^)]*\)|[♪♫]+)/g;
const WHISPER_SPECIAL_TOKEN_RE = /^\[_[^\]]*\]$/;

export interface WhisperJsonToken {
    text?: string;
    offsets?: { from?: number; to?: number };
}

export interface WhisperJsonSegment {
    offsets?: { from?: number; to?: number };
    text?: string;
    tokens?: readonly WhisperJsonToken[];
}

interface TimedWord {
    word: string;
    start: number;
    end: number;
}

export const round1 = (n: number): number => Math.round(n * 10) / 10;
export const round2 = (n: number): number => Math.round(n * 100) / 100;

const SENTENCE_END_RE = /[.!?۔؟]["'”’)\]]*$/;
const CLAUSE_END_RE = /[,;:—–،؛]["'”’)\]]*$/;

const cleanRawText = (raw: string): string =>
    raw.replace(NON_SPEECH_BRACKET_RE, " ").replace(/\s+/g, " ").trim();

const appendProportionalWords = (words: TimedWord[], text: string, spanFrom: number, spanTo: number) => {
    const parts = text.split(" ");
    const totalWeight = parts.reduce((sum, p) => sum + Math.max(1, p.length), 0);
    let cursor = spanFrom;
    const span = spanTo - spanFrom;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        const dur = (Math.max(1, part.length) / totalWeight) * span;
        const end = i === parts.length - 1 ? spanTo : cursor + dur;
        words.push({ word: part, start: cursor, end });
        cursor = end;
    }
};

const extractTimedWordsFromTokens = (
    tokens: readonly WhisperJsonToken[],
    segFrom: number,
    segTo: number
): TimedWord[] => {
    const words: TimedWord[] = [];
    for (const tok of tokens) {
        const rawText = typeof tok.text === "string" ? tok.text : "";
        if (!rawText || WHISPER_SPECIAL_TOKEN_RE.test(rawText.trim())) continue;
        const cleaned = cleanRawText(rawText);
        if (!cleaned) continue;

        const rawFrom = Number(tok.offsets?.from) / 1000;
        const rawTo = Number(tok.offsets?.to) / 1000;
        const prevEnd = words.length > 0 ? words[words.length - 1]!.end : segFrom;
        const tokFrom = Number.isFinite(rawFrom) ? Math.min(Math.max(segFrom, rawFrom), segTo) : prevEnd;
        const tokTo = Number.isFinite(rawTo) ? Math.min(segTo, Math.max(tokFrom, rawTo)) : tokFrom;
        const startsWithSpace = /^\s/.test(rawText);

        if (cleaned.includes(" ")) {
            appendProportionalWords(words, cleaned, tokFrom, tokTo);
            continue;
        }
        const prev = words[words.length - 1];
        if (!startsWithSpace && prev) {
            prev.word += cleaned;
            prev.end = Math.max(prev.end, tokTo);
        } else {
            words.push({ word: cleaned, start: tokFrom, end: tokTo });
        }
    }
    return words;
};

const extractWordsFromWhisper = (items: readonly WhisperJsonSegment[]): TimedWord[] => {
    const words: TimedWord[] = [];
    for (const seg of items) {
        const segFrom = Number(seg.offsets?.from) / 1000;
        const segTo = Number(seg.offsets?.to) / 1000;
        if (!Number.isFinite(segFrom) || !Number.isFinite(segTo) || segTo <= segFrom) continue;

        if (Array.isArray(seg.tokens) && seg.tokens.length > 0) {
            const tokenWords = extractTimedWordsFromTokens(seg.tokens, segFrom, segTo);
            if (tokenWords.length > 0) {
                words.push(...tokenWords);
                continue;
            }
        }

        const cleaned = cleanRawText(typeof seg.text === "string" ? seg.text : "");
        if (!cleaned) continue;
        appendProportionalWords(words, cleaned, segFrom, segTo);
    }
    return words;
};

/** Re-chunks Whisper `-ojf`/`-oj` JSON segments into TikTok-ready 3-5 word grammatical phrases with zero-flicker gap bridging. */
export const rechunkWhisperTranscript = (
    items: readonly WhisperJsonSegment[],
    rhythm = TIKTOK_SUBTITLE_RHYTHM
): SubtitleSegment[] => {
    const words = extractWordsFromWhisper(items);
    if (!words.length) return [];

    const chunks: SubtitleSegment[] = [];
    let buf: TimedWord[] = [];

    const flush = () => {
        if (!buf.length) return;
        const text = buf.map((w) => w.word).join(" ").trim();
        const start = round2(buf[0]!.start);
        const end = round2(Math.max(start + 0.05, buf[buf.length - 1]!.end));
        if (text) chunks.push({ id: `sub-${chunks.length + 1}`, start, end, text });
        buf = [];
    };

    for (let i = 0; i < words.length; i++) {
        const w = words[i]!;
        const prev = buf[buf.length - 1];
        if (prev && buf.length >= 2) {
            const prevTail = prev.word.toLowerCase().replace(/[^a-z']/g, "");
            const pauseThreshold = NO_TRAILING_WORDS.has(prevTail) ? Math.max(0.6, rhythm.pauseBreakSec) : rhythm.pauseBreakSec;
            if (w.start - prev.end >= pauseThreshold) flush();
        }

        buf.push(w);
        const next = words[i + 1];
        const joinedLen = buf.reduce((sum, x) => sum + x.word.length, 0) + buf.length - 1;
        const endsSentence = SENTENCE_END_RE.test(w.word);
        const endsClause = CLAUSE_END_RE.test(w.word);
        const lowerTail = w.word.toLowerCase().replace(/[^a-z']/g, "");
        const isDanglingTail = NO_TRAILING_WORDS.has(lowerTail);

        const shouldBreak =
            endsSentence
            || (endsClause && buf.length >= 3)
            || (buf.length >= rhythm.hardMaxWords)
            || (joinedLen >= rhythm.maxCharsPerCue && buf.length >= 2 && (!isDanglingTail || buf.length >= rhythm.targetMaxWords))
            || (buf.length >= rhythm.targetMaxWords && !isDanglingTail && Boolean(next));

        if (shouldBreak) flush();
    }
    flush();

    // Merge 1-word trailing orphans (e.g. "time.") back into preceding short cue when speech is continuous
    const merged: SubtitleSegment[] = [];
    for (const seg of chunks) {
        const prev = merged[merged.length - 1];
        const segWords = seg.text.split(/\s+/).filter(Boolean);
        const prevWords = prev ? prev.text.split(/\s+/).filter(Boolean) : [];
        if (
            prev
            && segWords.length === 1
            && seg.text.length <= 12
            && prevWords.length <= 4
            && !SENTENCE_END_RE.test(prev.text)
            && seg.start - prev.end <= 0.5
        ) {
            prev.text = `${prev.text} ${seg.text}`;
            prev.end = Math.max(prev.end, seg.end);
        } else {
            merged.push({ ...seg, id: `sub-${merged.length + 1}` });
        }
    }

    // Zero-flicker timing hygiene: clamp overlaps, bridge tiny silence gaps (< 140ms), and ensure comfortable dwell
    for (let i = 0; i < merged.length; i++) {
        const cur = merged[i]!;
        const next = merged[i + 1];
        if (next) {
            const gap = next.start - cur.end;
            if (gap < 0) {
                cur.end = next.start > cur.start + 0.05 ? round2(next.start) : round2(Math.max(cur.end, cur.start + 0.05));
            } else if (gap > 0 && gap <= rhythm.bridgeGapSec) {
                cur.end = next.start;
            } else if (cur.end - cur.start < rhythm.minDwellSec) {
                const target = Math.min(next.start, cur.start + rhythm.minDwellSec);
                cur.end = round2(Math.max(cur.start + 0.05, target));
            }
        } else if (cur.end - cur.start < rhythm.minDwellSec) {
            cur.end = round2(cur.start + rhythm.minDwellSec);
        }
    }
    return merged;
};

export interface FillerSuggestion {
    segmentId: string;
    start: number;
    beforeText: string;
    afterText: string;
    ranges: { start: number; end: number }[];
}

interface FillerRule {
    re: RegExp;
    keepGroup1?: boolean;
}

const FILLER_RULES: readonly FillerRule[] = [
    // Pure hesitation vocalizations (erm, um, uh, er, ah, hmm, mm-hmm)
    { re: /(?:^|(?<=[\s—–-]))(?:erm+|uh+m*|um+|ah+|hmm+|mm-?hmm)(?=[,.\s!?—–-]|$)(?:,\s*)?/gi },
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
        .replace(/[ \t]+([,.;!?])/g, "$1")
        .replace(/,[ \t]*([.!?])/g, "$1")
        .replace(/^[,;: \t]+/, "")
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
            const dashPrefix = isMultiLine ? (/^-\s+/.exec(line)?.[0] ?? "") : "";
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
export const joinConsecutiveCues = (a: SubtitleSegment, b: SubtitleSegment): SubtitleSegment => ({
    id: a.id,
    start: Math.min(a.start, b.start),
    end: Math.max(a.end, b.end),
    text: `${a.text.trim()} ${b.text.trim()}`.trim(),
    ...(a.speaker ? { speaker: a.speaker } : {}),
});

/** Splits a single subtitle line containing two speakers into a BBC/Netflix leading-dash dual-speaker cue. */
export const splitCueToDualSpeaker = (seg: SubtitleSegment): SubtitleSegment => {
    const clean = seg.text.trim().replace(/^-\s*/, "");
    const split = clean.match(/^(.+?[.!?۔؟]["'”’)\]]*)\s+(.+)$/) ?? clean.match(/^(.+?[,;:—–،؛]["'”’)\]]*)\s+(.+)$/);
    let part1: string;
    let part2: string;
    if (split?.[1] && split[2]) {
        part1 = split[1].trim();
        part2 = split[2].trim();
    } else {
        const words = clean.split(/\s+/).filter(Boolean);
        const mid = Math.ceil(words.length / 2);
        part1 = words.length >= 2 ? words.slice(0, mid).join(" ") : clean;
        part2 = words.length >= 2 ? words.slice(mid).join(" ") : "";
    }
    return {
        id: seg.id,
        start: seg.start,
        end: seg.end,
        text: part2 ? `- ${part1}\n- ${part2}` : `- ${part1}\n- `,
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
    const stripDash = (s: string) => s.trim().replace(/^-\s*/, "");
    return {
        id: a.id,
        start: Math.min(a.start, b.start),
        end: Math.max(a.end, b.end),
        text: `- ${stripDash(a.text)}\n- ${stripDash(b.text)}`,
        speaker: 1,
    };
};
