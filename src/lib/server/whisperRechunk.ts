import type { SubtitleSegment } from "../../types/news";
import { round2, roundMs } from "../../utils/primitives";

export interface TimeRange {
    start: number;
    end: number;
}

export interface SubtitleRhythmConfig {
    targetMaxWords: number;
    hardMaxWords: number;
    maxCharsPerCue: number;
    clauseBreakMinWords: number;
    clauseBreakMinChars: number;
    pauseBreakSec: number;
    maxCueDurationSec: number;
    bridgeGapSec: number;
    minDwellSec: number;
}

/** Editorial 2-line broadcast subtitle rhythm (~68-70 chars / 2 balanced lines at 42px on 4:5 and 48px on 9:16). */
export const EDITORIAL_SUBTITLE_RHYTHM: SubtitleRhythmConfig = {
    targetMaxWords: 11,
    hardMaxWords: 14,
    maxCharsPerCue: 70,
    clauseBreakMinWords: 7,
    clauseBreakMinChars: 42,
    pauseBreakSec: 0.55,
    maxCueDurationSec: 6.0,
    bridgeGapSec: 0.14,
    minDwellSec: 0.45,
};

export interface WhisperJsonToken {
    text?: string;
    offsets?: { from?: number; to?: number };
    /** Token-level DTW alignment anchor in centiseconds (`whisper-cli -nfa -dtw`, `-1` when unavailable). */
    t_dtw?: number;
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

interface GroupedDtwWord {
    word: string;
    dtwStart: number;
    dtwEnd: number;
    hasDtw: boolean;
    fallbackFrom: number;
    fallbackTo: number;
}

const NO_TRAILING_WORDS = new Set([
    "a", "an", "the", "to", "of", "in", "on", "at", "by", "for", "with", "from", "into",
    "and", "but", "or", "so", "if", "as", "that", "which", "who", "when", "while",
    "i", "he", "she", "we", "they", "you", "it", "my", "his", "her", "our", "their",
    "is", "are", "was", "were", "be", "am", "not", "don't", "can't", "won't",
]);

const NON_SPEECH_BRACKET_RE = /(?:\[[^\]]*\]|\([^)]*\)|[♪♫]+)/g;
const WHISPER_SPECIAL_TOKEN_RE = /^\[_[^\]]*\]$/;
const PURE_PUNCT_RE = /^[\s.,!?;:—–\-'"”’()[\]،؛۔؟…]+$/;
const SENTENCE_END_RE = /[.!?۔؟]["'”’)\]]*$/;
const CLAUSE_END_RE = /[,;:—–،؛]["'”’)\]]*$/;

/** Computes sorted, padded, subdivided uncovered audio windows for non-destructive gap-fill transcription. */
export const computeUncoveredSubtitleWindows = (
    existing: readonly TimeRange[],
    totalDurationSec: number,
    opts?: { minGapSec?: number; guardPadSec?: number; maxWindowSec?: number }
): TimeRange[] => {
    if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) return [];
    const minGapSec = opts?.minGapSec ?? 1.0;
    const guardPadSec = opts?.guardPadSec ?? 0.12;
    const maxWindowSec = opts?.maxWindowSec ?? 20;

    const padded = existing
        .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
        .map((r) => ({
            start: Math.max(0, r.start - guardPadSec),
            end: Math.min(totalDurationSec, r.end + guardPadSec),
        }))
        .filter((r) => r.end > r.start)
        .sort((a, b) => a.start - b.start || a.end - b.end);

    const occupied: TimeRange[] = [];
    for (const span of padded) {
        const prev = occupied[occupied.length - 1];
        if (prev && span.start <= prev.end + 0.01) prev.end = Math.max(prev.end, span.end);
        else occupied.push({ ...span });
    }

    const rawGaps: TimeRange[] = [];
    let cursor = 0;
    for (const occ of occupied) {
        if (occ.start - cursor >= minGapSec) rawGaps.push({ start: cursor, end: occ.start });
        cursor = Math.max(cursor, occ.end);
    }
    if (totalDurationSec - cursor >= minGapSec) rawGaps.push({ start: cursor, end: totalDurationSec });

    const windows: TimeRange[] = [];
    for (const gap of rawGaps) {
        const dur = gap.end - gap.start;
        if (dur > maxWindowSec + 0.5) {
            const count = Math.ceil(dur / maxWindowSec);
            const step = dur / count;
            for (let i = 0; i < count; i++) {
                const start = gap.start + i * step;
                const end = i === count - 1 ? gap.end : gap.start + (i + 1) * step;
                windows.push({ start: roundMs(start), end: roundMs(end) });
            }
        } else {
            windows.push({ start: roundMs(gap.start), end: roundMs(gap.end) });
        }
    }
    return windows;
};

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
): TimedWord[] | null => {
    let totalContentTokens = 0;
    let dtwContentTokens = 0;
    let minDtwCs = Infinity;
    let maxDtwCs = -Infinity;

    for (const tok of tokens) {
        const rawText = typeof tok.text === "string" ? tok.text : "";
        if (!rawText || WHISPER_SPECIAL_TOKEN_RE.test(rawText.trim())) continue;
        const cleaned = cleanRawText(rawText);
        if (!cleaned || PURE_PUNCT_RE.test(cleaned)) continue;
        totalContentTokens++;
        if (typeof tok.t_dtw === "number" && Number.isFinite(tok.t_dtw) && tok.t_dtw >= 0) {
            dtwContentTokens++;
            if (tok.t_dtw < minDtwCs) minDtwCs = tok.t_dtw;
            if (tok.t_dtw > maxDtwCs) maxDtwCs = tok.t_dtw;
        }
    }

    if (dtwContentTokens >= 3 && maxDtwCs - minDtwCs <= 2) return null;

    const useDtw = dtwContentTokens > 0 && dtwContentTokens >= Math.ceil(totalContentTokens * 0.5);
    if (!useDtw) {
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
    }

    const grouped: GroupedDtwWord[] = [];
    const softMin = Math.max(0, segFrom - 0.5);
    const softMax = segTo + 0.5;
    let lastDtwSec = segFrom;

    for (const tok of tokens) {
        const rawText = typeof tok.text === "string" ? tok.text : "";
        if (!rawText || WHISPER_SPECIAL_TOKEN_RE.test(rawText.trim())) continue;
        const cleaned = cleanRawText(rawText);
        if (!cleaned) continue;

        const startsWithSpace = /^\s/.test(rawText);
        const prev = grouped[grouped.length - 1];
        if (PURE_PUNCT_RE.test(cleaned) && prev && !startsWithSpace) {
            prev.word += cleaned;
            continue;
        }

        const rawFrom = Number(tok.offsets?.from) / 1000;
        const rawTo = Number(tok.offsets?.to) / 1000;
        const prevFallbackEnd = prev ? prev.fallbackTo : segFrom;
        const tokFrom = Number.isFinite(rawFrom) ? Math.min(Math.max(segFrom, rawFrom), segTo) : prevFallbackEnd;
        const tokTo = Number.isFinite(rawTo) ? Math.min(segTo, Math.max(tokFrom, rawTo)) : tokFrom;

        const hasTokDtw = typeof tok.t_dtw === "number" && Number.isFinite(tok.t_dtw) && tok.t_dtw >= 0;
        const rawDtwSec = hasTokDtw ? tok.t_dtw! / 100 : (prev?.hasDtw ? prev.dtwEnd : (tokFrom + tokTo) / 2);
        const dtwSec = Math.max(lastDtwSec, Math.min(softMax, Math.max(softMin, rawDtwSec)));
        if (hasTokDtw) lastDtwSec = dtwSec;

        if (cleaned.includes(" ")) {
            const parts = cleaned.split(" ");
            const spanStart = Math.max(0, dtwSec - 0.08);
            const spanEnd = Math.max(spanStart + 0.05, hasTokDtw ? dtwSec + 0.1 * parts.length : tokTo);
            const totalW = parts.reduce((sum, p) => sum + Math.max(1, p.length), 0);
            let cur = spanStart;
            for (let i = 0; i < parts.length; i++) {
                const part = parts[i]!;
                const dur = (Math.max(1, part.length) / totalW) * (spanEnd - spanStart);
                const end = i === parts.length - 1 ? spanEnd : cur + dur;
                const center = (cur + end) / 2;
                grouped.push({ word: part, dtwStart: center, dtwEnd: center, hasDtw: true, fallbackFrom: cur, fallbackTo: end });
                cur = end;
            }
            continue;
        }

        if (!startsWithSpace && prev) {
            prev.word += cleaned;
            prev.fallbackTo = Math.max(prev.fallbackTo, tokTo);
            if (hasTokDtw) {
                if (!prev.hasDtw) prev.dtwStart = dtwSec;
                prev.dtwEnd = Math.max(prev.dtwEnd, dtwSec);
                prev.hasDtw = true;
            }
        } else {
            grouped.push({
                word: cleaned,
                dtwStart: dtwSec,
                dtwEnd: dtwSec,
                hasDtw: hasTokDtw,
                fallbackFrom: tokFrom,
                fallbackTo: tokTo,
            });
        }
    }

    if (!grouped.length) return [];
    const starts: number[] = new Array<number>(grouped.length);
    for (let i = 0; i < grouped.length; i++) {
        const w = grouped[i]!;
        if (i === 0) {
            const floorStart = segFrom <= w.dtwStart ? segFrom : Math.max(0, w.dtwStart - 0.14);
            starts[0] = Math.max(0, Math.max(floorStart, w.dtwStart - 0.14));
        } else {
            const prevW = grouped[i - 1]!;
            const ideal = Math.max(w.dtwStart - 0.12, (prevW.dtwEnd + w.dtwStart) / 2);
            starts[i] = Math.max(starts[i - 1]! + 0.04, ideal);
        }
    }

    const words: TimedWord[] = [];
    for (let i = 0; i < grouped.length; i++) {
        const w = grouped[i]!;
        const start = starts[i]!;
        const end = i < grouped.length - 1
            ? Math.min(starts[i + 1]!, Math.max(start + 0.05, w.dtwEnd + 0.10))
            : Math.max(start + 0.05, Math.min(segTo >= w.dtwEnd ? segTo : w.dtwEnd + 0.12, w.dtwEnd + 0.12));
        words.push({ word: w.word, start, end });
    }
    return words;
};

const isRepetitionHallucination = (words: readonly string[]): boolean => {
    const norm: string[] = [];
    for (const w of words) {
        const cleaned = w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
        if (cleaned) norm.push(cleaned);
    }
    if (norm.length < 4) return false;
    let run = 1;
    let maxFreq = 0;
    const freq = new Map<string, number>();
    for (let i = 0; i < norm.length; i++) {
        const tok = norm[i]!;
        const count = (freq.get(tok) ?? 0) + 1;
        freq.set(tok, count);
        if (count > maxFreq) maxFreq = count;
        if (i > 0) {
            if (tok === norm[i - 1]) {
                run += 1;
                if (run >= 4) return true;
            } else {
                run = 1;
            }
        }
    }
    return norm.length >= 6 && (freq.size <= 2 || (maxFreq >= 4 && maxFreq / norm.length >= 0.55));
};

const extractWordsFromWhisper = (items: readonly WhisperJsonSegment[]): TimedWord[] => {
    const words: TimedWord[] = [];
    for (const seg of items) {
        const segFrom = Number(seg.offsets?.from) / 1000;
        const segTo = Number(seg.offsets?.to) / 1000;
        if (!Number.isFinite(segFrom) || !Number.isFinite(segTo) || segTo <= segFrom) continue;

        let segWords: TimedWord[] = [];
        if (Array.isArray(seg.tokens) && seg.tokens.length > 0) {
            const tokenWords = extractTimedWordsFromTokens(seg.tokens, segFrom, segTo);
            if (tokenWords === null) continue;
            segWords = tokenWords;
        }
        if (!segWords.length) {
            const cleaned = cleanRawText(typeof seg.text === "string" ? seg.text : "");
            if (!cleaned) continue;
            appendProportionalWords(segWords, cleaned, segFrom, segTo);
        }
        if (isRepetitionHallucination(segWords.map((w) => w.word))) continue;
        for (const w of segWords) {
            const prev = words[words.length - 1];
            const start = prev && w.start < prev.start + 0.02 ? prev.start + 0.02 : w.start;
            const end = Math.max(start + 0.04, w.end);
            words.push({ word: w.word, start, end });
        }
    }
    return words;
};

const isDanglingWord = (word: string): boolean =>
    NO_TRAILING_WORDS.has(word.toLowerCase().replace(/[^a-z']/g, ""));

const bufCharLength = (words: readonly TimedWord[]): number =>
    words.reduce((sum, x) => sum + x.word.length, 0) + Math.max(0, words.length - 1);

/** Re-chunks Whisper `-ojf`/`-oj` JSON segments into 2-line broadcast editorial phrases with zero-flicker gap bridging. */
export const rechunkWhisperTranscript = (
    items: readonly WhisperJsonSegment[],
    rhythm: SubtitleRhythmConfig = EDITORIAL_SUBTITLE_RHYTHM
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
        if (prev) {
            const pauseThreshold = buf.length >= 2
                ? (isDanglingWord(prev.word) ? Math.max(0.75, rhythm.pauseBreakSec) : rhythm.pauseBreakSec)
                : Math.max(0.8, rhythm.pauseBreakSec);
            if (w.start - prev.end >= pauseThreshold) flush();
        }

        if (buf.length >= 4) {
            const projectedLen = bufCharLength(buf) + 1 + w.word.length;
            const projectedDur = w.end - buf[0]!.start;
            if (projectedLen > rhythm.maxCharsPerCue || projectedDur > rhythm.maxCueDurationSec) {
                const allowSentenceClose =
                    SENTENCE_END_RE.test(w.word)
                    && projectedLen <= rhythm.maxCharsPerCue + 8
                    && buf.length < rhythm.hardMaxWords;
                if (!allowSentenceClose) {
                    const carried: TimedWord[] = [];
                    while (carried.length < 2 && buf.length > 3 && isDanglingWord(buf[buf.length - 1]!.word)) {
                        carried.unshift(buf.pop()!);
                    }
                    flush();
                    buf = carried;
                }
            }
        }

        buf.push(w);
        const next = words[i + 1];
        const joinedLen = bufCharLength(buf);
        const endsSentence = SENTENCE_END_RE.test(w.word);
        const endsClause = CLAUSE_END_RE.test(w.word);
        const isDanglingTail = isDanglingWord(w.word);

        const shouldBreak =
            endsSentence
            || (endsClause && (buf.length >= rhythm.clauseBreakMinWords || joinedLen >= rhythm.clauseBreakMinChars))
            || (buf.length >= rhythm.hardMaxWords)
            || (joinedLen >= rhythm.maxCharsPerCue && buf.length >= 2 && (!isDanglingTail || buf.length >= rhythm.targetMaxWords))
            || (buf.length >= rhythm.targetMaxWords && !isDanglingTail && Boolean(next));

        if (shouldBreak) flush();
    }
    flush();

    const merged: SubtitleSegment[] = [];
    for (const seg of chunks) {
        const segWords = seg.text.split(/\s+/).filter(Boolean);
        if (isRepetitionHallucination(segWords)) continue;
        const prev = merged[merged.length - 1];
        const prevWords = prev ? prev.text.split(/\s+/).filter(Boolean) : [];
        if (
            prev
            && segWords.length === 1
            && seg.text.length <= 12
            && prevWords.length < rhythm.hardMaxWords
            && prev.text.length + 1 + seg.text.length <= rhythm.maxCharsPerCue + 8
            && !SENTENCE_END_RE.test(prev.text)
            && seg.start - prev.end <= Math.max(0.5, rhythm.pauseBreakSec)
        ) {
            prev.text = `${prev.text} ${seg.text}`;
            prev.end = Math.max(prev.end, seg.end);
        } else {
            merged.push({ ...seg, id: `sub-${merged.length + 1}` });
        }
    }

    for (let i = 0; i < merged.length; i++) {
        const cur = merged[i]!;
        const next = merged[i + 1];
        if (next) {
            const gap = next.start - cur.end;
            if (gap < 0) {
                if (next.start > cur.start + 0.05) {
                    cur.end = round2(next.start);
                } else {
                    cur.end = round2(Math.max(cur.end, cur.start + 0.05));
                    next.start = cur.end;
                    next.end = round2(Math.max(next.end, next.start + 0.05));
                }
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
