/** Text sanitisation, keyword extraction, and OCR S-SEO helpers for export filenames and checklists. */

export const OCR_TITLE_MAX_CHARS = 46;
export const OCR_TITLE_MAX_LINES = 2;
export const OCR_SUBTITLE_MAX_CHARS = 110;
export const OCR_SUBTITLE_MAX_LINES = 2;
export const OUTRO_MAX_PARAGRAPHS = 3;
export const OUTRO_P1_RANGE = { min: 110, max: 150 } as const;
export const OUTRO_P2_RANGE = { min: 135, max: 155 } as const;
export const OUTRO_P3_RANGE = { min: 100, max: 130 } as const;
export const OUTRO_TAG_COUNT = 4;

const NON_ALPHANUM_RE = /[^a-z0-9]+/g;
const EDGE_HYPHENS_RE = /^-+|-+$/g;
const GOLD_MATCH_RE = /==([\s\S]*?)==|<gold>([\s\S]*?)<\/gold>/g;
const WHITESPACE_SPLIT_RE = /\s+/;
const EDITORIAL_MARKUP_RE = /(==|~~|\^\^|&&|\*\*)([\s\S]*?)\1|<gold>([\s\S]*?)<\/gold>/g;
const FLAG_ONLY_RE = /^(?:(?:\p{Regional_Indicator}{2}|\u{1F3F4}[\u{E0061}-\u{E007A}]+\u{E007F})\s*)*$/u;
const ANCHOR_NUMBER_RE = /[\d۰-۹]|[$£€₨%]/u;
const PAKISTAN_WORD_RE = /\bPakistani?\b/gi;
const PAKISTAN_WORD_TEST_RE = /\bPakistani?\b/i;

const GRAPHEME_SEGMENTER = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("en", { granularity: "grapheme" })
    : null;

/** Sanitises text into lowercase, hyphenated alphanumeric slugs. */
export const sanitize = (text: string): string =>
    text ? text.toLowerCase().replace(NON_ALPHANUM_RE, "-").replace(EDGE_HYPHENS_RE, "") : "";

/** Resolves a deterministic anchor keyword from highlighted headline terms or the first three words. */
export const getAnchorKeyword = (headline: string): string => {
    if (!headline) return "news";
    for (const match of headline.matchAll(GOLD_MATCH_RE)) {
        const slug = sanitize(match[1] ?? match[2] ?? "");
        if (slug) return slug;
    }
    const words = headline.trim().split(WHITESPACE_SPLIT_RE).slice(0, 3).join("-");
    return sanitize(words) || "news";
};

/** Strips closed editorial highlight markup (`==`, `~~`, `^^`, `&&`, `**`, `<gold>`) while preserving visible text. */
export const stripEditorialMarkup = (raw: string): string => {
    if (!raw) return "";
    let cur = raw.replace(/\r\n?/g, "\n");
    for (let i = 0; i < 4; i++) {
        const next = cur.replace(EDITORIAL_MARKUP_RE, (_m, _tag, inner?: string, goldInner?: string) => inner ?? goldInner ?? "");
        if (next === cur) break;
        cur = next;
    }
    return cur.trim();
};

/** Counts visual grapheme clusters so flag emojis (`🇵🇰`, `🇺🇸`, `🏴󠁧󠁢󠁥󠁮󠁧󠁿`) count as 1 character each. */
export const countVisibleChars = (text: string): number => {
    if (!text) return 0;
    if (GRAPHEME_SEGMENTER) {
        let count = 0;
        for (const _seg of GRAPHEME_SEGMENTER.segment(text)) {
            void _seg;
            count++;
        }
        return count;
    }
    return Array.from(text).length;
};

/** Replaces standalone `Pakistan` / `Pakistani` with `🇵🇰` in OCR subheading copy. */
export const replacePakistanWithFlag = (raw: string): string =>
    raw ? raw.replace(PAKISTAN_WORD_RE, "🇵🇰") : raw;

export interface OcrCopyEvaluation {
    titleVisible: string;
    subVisible: string;
    titleLines: string[];
    subLines: string[];
    titleChars: number;
    titleLineCount: number;
    subChars: number;
    subLineCount: number;
    titleLengthOk: boolean;
    titleStructureOk: boolean;
    titleStructureHint: string;
    titleHasAnchor: boolean;
    subLengthOk: boolean;
    hasLongPakistanWord: boolean;
    subFlagCompactOk: boolean;
    score: number;
}

/** Evaluates Title and Subheading against the editorial OCR S-SEO character, line-break, entity, and flag rules. */
export const evaluateOcrCopyRules = (rawTitle?: string, rawSubtitle?: string): OcrCopyEvaluation => {
    const titleVisible = stripEditorialMarkup(rawTitle ?? "");
    const subVisible = stripEditorialMarkup(rawSubtitle ?? "");
    const titleLines = titleVisible ? titleVisible.split("\n").map((l) => l.trim()).filter(Boolean) : [];
    const subLines = subVisible ? subVisible.split("\n").map((l) => l.trim()).filter(Boolean) : [];
    const titleChars = countVisibleChars(titleLines.join(" "));
    const subChars = countVisibleChars(subLines.join(" "));
    const titleLineCount = titleLines.length;
    const subLineCount = subLines.length;

    const titleLengthOk = titleChars > 0 && titleChars <= OCR_TITLE_MAX_CHARS && titleLineCount <= OCR_TITLE_MAX_LINES;
    const subLengthOk = subChars > 0 && subChars <= OCR_SUBTITLE_MAX_CHARS && subLineCount <= OCR_SUBTITLE_MAX_LINES;

    let titleStructureOk = false;
    let titleStructureHint: string;
    if (titleLines.length === 0) {
        titleStructureHint = "Add Title ([Name]: on Line 1 + hook on Line 2)";
    } else {
        const line1 = titleLines[0]!;
        const colonIdx = line1.search(/[:：]/);
        if (colonIdx <= 0 || !line1.slice(0, colonIdx).trim()) {
            titleStructureHint = "Line 1 must lead with [Name]:";
        } else {
            const afterColon = line1.slice(colonIdx + 1).trim();
            if (!FLAG_ONLY_RE.test(afterColon)) {
                titleStructureHint = "No orphan words after ':' on Line 1 (flags only)";
            } else if (titleLines.length < 2) {
                titleStructureHint = "Break hook onto Line 2 after ':'";
            } else if (titleLines.length > OCR_TITLE_MAX_LINES) {
                titleStructureHint = "Keep Title to 2 lines (Line 1 [Name]: · Line 2 hook)";
            } else {
                titleStructureOk = true;
                titleStructureHint = "Line 1 [Name]: (+ flags) · Line 2 hook";
            }
        }
    }

    const titleHasAnchor = ANCHOR_NUMBER_RE.test(titleVisible);
    const hasLongPakistanWord = PAKISTAN_WORD_TEST_RE.test(subVisible);
    const subFlagCompactOk = !hasLongPakistanWord;
    const score = (titleLengthOk ? 1 : 0) + (titleStructureOk ? 1 : 0) + (subLengthOk ? 1 : 0) + (subChars > 0 && subFlagCompactOk ? 1 : 0);

    return {
        titleVisible,
        subVisible,
        titleLines,
        subLines,
        titleChars,
        titleLineCount,
        subChars,
        subLineCount,
        titleLengthOk,
        titleStructureOk,
        titleStructureHint,
        titleHasAnchor,
        subLengthOk,
        hasLongPakistanWord,
        subFlagCompactOk,
        score,
    };
};

const OUTRO_TAG_SPLIT_RE = /[•·]/;
const OUTRO_HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

/** Formats raw Outro Tag Bar input into `ENTITY • ENTITY • ENTITY • ENTITY` ALL CAPS style. */
export const formatOutroTagBar = (raw: string): string =>
    raw
        .split(OUTRO_TAG_SPLIT_RE)
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => part.toLocaleUpperCase())
        .join(" • ");

export interface OutroCopyEvaluation {
    isDefaultPlaceholder: boolean;
    paragraphs: string[];
    paragraphCount: number;
    paragraphCountOk: boolean;
    p1Chars: number;
    p1Ok: boolean;
    p2Chars: number;
    p2Ok: boolean;
    p3Chars: number;
    p3Ok: boolean;
    tagBarVisible: string;
    tags: string[];
    tagCount: number;
    tagCountOk: boolean;
    tagAllCapsOk: boolean;
    tagHasPakistanWord: boolean;
    tagNoPakistanOk: boolean;
    tagNeedsBulletSpacingFix: boolean;
}

/** Evaluates Outro 3-paragraph editorial payoff character targets and 4-entity ALL CAPS Tag Bar OCR S-SEO rules. */
export const evaluateOutroCopyRules = (rawCta?: string, rawTagBar?: string, defaultCta?: string): OutroCopyEvaluation => {
    const ctaVisible = stripEditorialMarkup(rawCta ?? "");
    const defaultVisible = defaultCta ? stripEditorialMarkup(defaultCta) : "";
    const isDefaultPlaceholder = ctaVisible.length === 0 || (defaultVisible.length > 0 && ctaVisible === defaultVisible);

    let paragraphs: string[] = [];
    if (!isDefaultPlaceholder) {
        const blankBlocks = ctaVisible.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
        paragraphs = blankBlocks.length === 1 && blankBlocks[0]!.includes("\n")
            ? blankBlocks[0]!.split(/\n+/).map((l) => l.trim()).filter(Boolean)
            : blankBlocks;
    }

    const paragraphChars = (idx: number): number => {
        const raw = paragraphs[idx];
        return raw ? countVisibleChars(raw.replace(/\s+/g, " ").trim()) : 0;
    };
    const p1Chars = paragraphChars(0);
    const p2Chars = paragraphChars(1);
    const p3Chars = paragraphChars(2);
    const paragraphCount = paragraphs.length;
    const paragraphCountOk = !isDefaultPlaceholder && paragraphCount === OUTRO_MAX_PARAGRAPHS;
    const p1Ok = p1Chars >= OUTRO_P1_RANGE.min && p1Chars <= OUTRO_P1_RANGE.max;
    const p2Ok = p2Chars >= OUTRO_P2_RANGE.min && p2Chars <= OUTRO_P2_RANGE.max;
    const p3Ok = p3Chars >= OUTRO_P3_RANGE.min && p3Chars <= OUTRO_P3_RANGE.max;

    const tagBarVisible = stripEditorialMarkup(rawTagBar ?? "");
    const rawSegments = tagBarVisible ? tagBarVisible.split(OUTRO_TAG_SPLIT_RE) : [];
    const hasEmptySegment = rawSegments.length > 1 && rawSegments.some((s) => s.trim().length === 0);
    const tags = rawSegments.map((s) => s.trim()).filter(Boolean);
    const tagCount = tags.length;
    const tagCountOk = tagCount === OUTRO_TAG_COUNT && !hasEmptySegment;
    const tagAllCapsOk = tagCount > 0 && tags.every((t) => t === t.toLocaleUpperCase() && OUTRO_HAS_ALNUM_RE.test(t));
    const tagHasPakistanWord = PAKISTAN_WORD_TEST_RE.test(tagBarVisible);
    const tagNoPakistanOk = tagBarVisible.length > 0 && !tagHasPakistanWord;
    const tagNeedsBulletSpacingFix = tagCount === OUTRO_TAG_COUNT && tagBarVisible !== tags.join(" • ");

    return {
        isDefaultPlaceholder,
        paragraphs,
        paragraphCount,
        paragraphCountOk,
        p1Chars,
        p1Ok,
        p2Chars,
        p2Ok,
        p3Chars,
        p3Ok,
        tagBarVisible,
        tags,
        tagCount,
        tagCountOk,
        tagAllCapsOk,
        tagHasPakistanWord,
        tagNoPakistanOk,
        tagNeedsBulletSpacingFix,
    };
};
