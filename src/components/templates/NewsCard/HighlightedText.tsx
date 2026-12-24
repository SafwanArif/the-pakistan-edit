"use client";

import React from "react";
import Image from "next/image";
import { SOCIAL_LOGO_PATHS } from "@/config/editorial";

const FLAG_PROXY_BASE = "/api/assets/flag";
const FLAG_RE = /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|\u{1F3F4}[\u{E0061}-\u{E007A}]{2,6}\u{E007F})$/u;

/** Resolves a Unicode country or subdivision flag to a same-origin cached & auto-trimmed Apple PNG. */
export const resolveFlagSrc = (flag: string): string | undefined => {
    if (!FLAG_RE.test(flag)) return undefined;
    const unified = Array.from(flag, (ch) => (ch.codePointAt(0) ?? 0).toString(16)).join("-");
    return `${FLAG_PROXY_BASE}/${unified}?v=3`;
};

type StyledTokenType = 'bold' | 'italic' | 'gold' | 'green' | 'highlight' | 'whiteHighlight';
type TokenType = 'text' | StyledTokenType | 'flag' | 'social';
interface Token { type: TokenType; value: string; }

const DELIMITERS: readonly (readonly [open: string, close: string, type: StyledTokenType])[] = [
    ['**', '**', 'bold'],
    ['==', '==', 'gold'],
    ['<gold>', '</gold>', 'gold'],
    ['~~', '~~', 'green'],
    ['^^', '^^', 'highlight'],
    ['&&', '&&', 'whiteHighlight'],
    ['*', '*', 'italic'],
];

const TOKEN_RE = /(\*\*[\s\S]+?\*\*(?!\*)|(?<!=)==(?!=)[\s\S]+?(?<!=)==(?!=)|<gold>[\s\S]+?<\/gold>|(?<!~)~~(?!~)[\s\S]+?(?<!~)~~(?!~)|(?<!\^)\^\^(?!\^)[\s\S]+?(?<!\^)\^\^(?!\^)|(?<!&)&&(?!&)[\s\S]+?(?<!&)&&(?!&)|\*(?!\*)[\s\S]+?(?<!\*)\*(?!\*)|\[tt\]|\[yt\]|\[ig\]|\[x\]|\[fb\]|[\u{1F1E6}-\u{1F1FF}]{2}|\u{1F3F4}[\u{E0061}-\u{E007A}]{2,6}\u{E007F})/gu;
const MAX_NEST_DEPTH = 4;

const pushText = (tokens: Token[], value: string) => {
    const prev = tokens[tokens.length - 1];
    if (prev?.type === 'text') prev.value += value;
    else tokens.push({ type: 'text', value });
};

/** Re-entrant tokenizer for editorial inline formatting, flags, and social badges. */
export const tokenize = (text: string): Token[] => {
    const tokens: Token[] = [];
    let lastIndex = 0;

    for (const match of text.matchAll(TOKEN_RE)) {
        const idx = match.index ?? 0;
        if (idx > lastIndex) pushText(tokens, text.substring(lastIndex, idx));

        const m = match[0];
        let matched = false;
        for (const [open, close, type] of DELIMITERS) {
            if (m.length > open.length + close.length && m.startsWith(open) && m.endsWith(close)) {
                const inner = m.slice(open.length, -close.length);
                if (open === '**' && /^\*+$/.test(inner)) break;
                tokens.push({ type, value: inner });
                matched = true;
                break;
            }
        }
        if (!matched) {
            if (FLAG_RE.test(m)) tokens.push({ type: 'flag', value: m });
            else if (Object.hasOwn(SOCIAL_LOGO_PATHS, m)) tokens.push({ type: 'social', value: m });
            else pushText(tokens, m);
        }
        lastIndex = idx + m.length;
    }

    if (lastIndex < text.length) pushText(tokens, text.substring(lastIndex));
    return tokens;
};

const BOX_HIGHLIGHT_BASE: React.CSSProperties = {
    position: 'relative', zIndex: 1, paddingInline: '4px', marginInline: '-4px',
    borderRadius: '2px', WebkitBoxDecorationBreak: 'clone', boxDecorationBreak: 'clone',
};

const TOKEN_STYLES: Record<StyledTokenType, React.CSSProperties> = {
    bold: { fontWeight: 600 },
    italic: { fontStyle: 'italic' },
    gold: { color: "var(--ui-accent)" },
    green: { color: "var(--ui-indicator)" },
    highlight: { ...BOX_HIGHLIGHT_BASE, backgroundImage: 'linear-gradient(to bottom, transparent 12%, black 12%, black 97%, transparent 97%)' },
    whiteHighlight: { ...BOX_HIGHLIGHT_BASE, backgroundImage: 'linear-gradient(to bottom, transparent 12%, #ffffff 12%, #ffffff 97%, transparent 97%)', color: '#050505', textShadow: 'none' },
};

const FLAG_IMG_STYLE: React.CSSProperties = { blockSize: '1.05em', inlineSize: 'auto', verticalAlign: '-0.18em', display: 'inline-block', marginInline: '4px' };
const SOCIAL_IMG_STYLE: React.CSSProperties = { blockSize: '1em', inlineSize: 'auto', verticalAlign: '-0.15em', display: 'inline-block', marginInlineEnd: '4px' };
const TEXT_SPAN_STYLE: React.CSSProperties = { position: 'relative', zIndex: 2 };
const AT_GLYPH_STYLE: React.CSSProperties = { position: 'relative', insetBlockStart: '-0.07em' };
const HANDLE_AT_RE = /(^|\s)(@)(?=\S)/g;

const renderTextContent = (value: string): React.ReactNode => {
    if (!value.includes('@')) return value;
    const parts: React.ReactNode[] = [];
    let last = 0;
    for (const m of value.matchAll(HANDLE_AT_RE)) {
        const atIdx = (m.index ?? 0) + m[1]!.length;
        if (atIdx > last) parts.push(value.slice(last, atIdx));
        parts.push(<span key={atIdx} style={AT_GLYPH_STYLE}>@</span>);
        last = atIdx + 1;
    }
    if (last === 0) return value;
    if (last < value.length) parts.push(value.slice(last));
    return parts;
};

const InlineFlagImg: React.FC<{ src: string; emoji: string; style: React.CSSProperties }> = ({ src, emoji, style }) => {
    const [failed, setFailed] = React.useState(false);
    const [prevSrc, setPrevSrc] = React.useState(src);
    if (src !== prevSrc) {
        setPrevSrc(src);
        if (failed) setFailed(false);
    }
    if (failed) return <span style={TEXT_SPAN_STYLE}>{emoji}</span>;
    return (
        <Image
            src={src}
            alt=""
            aria-hidden="true"
            width={24}
            height={24}
            unoptimized
            loading="eager"
            decoding="sync"
            crossOrigin="anonymous"
            referrerPolicy="no-referrer"
            style={style}
            onError={() => setFailed(true)}
        />
    );
};

const renderInlineBadge = (key: string, src: string | undefined, style: React.CSSProperties) =>
    src ? <Image key={key} src={src} alt="" aria-hidden="true" width={24} height={24} unoptimized loading="eager" decoding="sync" crossOrigin="anonymous" referrerPolicy="no-referrer" style={style} /> : null;

const renderTokens = (text: string, depth = 0): React.ReactNode => {
    if (depth >= MAX_NEST_DEPTH) return <span style={TEXT_SPAN_STYLE}>{renderTextContent(text)}</span>;
    const tokens = tokenize(text);
    if (tokens.length === 1 && tokens[0]?.type === 'text') return <span style={TEXT_SPAN_STYLE}>{renderTextContent(tokens[0].value)}</span>;

    return tokens.map((token, i) => {
        const key = `${depth}-${token.type}-${i}`;
        if (token.type === 'flag') {
            const flagSrc = resolveFlagSrc(token.value);
            return flagSrc
                ? <InlineFlagImg key={key} src={flagSrc} emoji={token.value} style={FLAG_IMG_STYLE} />
                : <span key={key} style={TEXT_SPAN_STYLE}>{token.value}</span>;
        }
        if (token.type === 'social') {
            const socialSrc = Object.hasOwn(SOCIAL_LOGO_PATHS, token.value)
                ? SOCIAL_LOGO_PATHS[token.value as keyof typeof SOCIAL_LOGO_PATHS]
                : undefined;
            return renderInlineBadge(key, socialSrc, SOCIAL_IMG_STYLE);
        }
        if (token.type === 'text') return <span key={key} style={TEXT_SPAN_STYLE}>{renderTextContent(token.value)}</span>;
        return <span key={key} style={TOKEN_STYLES[token.type]}>{renderTokens(token.value, depth + 1)}</span>;
    });
};

/** Renders inline-formatted editorial text, flag icons, and social badges. */
export const HighlightedText: React.FC<{ text?: string }> = ({ text }) => (
    <>{text ? renderTokens(text, 0) : null}</>
);
