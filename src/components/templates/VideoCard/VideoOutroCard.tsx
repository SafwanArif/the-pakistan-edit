"use client";

import React from "react";
import { DEFAULT_OUTRO_CTA, DEFAULT_OUTRO_PROMPT, type VideoAspectRatio } from "@/types/news";
import { TPEVectorLogo, type LogoExportMask, type LogoMotionConfig } from "../TPEVectorLogo";
import { HighlightedText } from "../NewsCard/HighlightedText";

import { URDU_SCRIPT_RE } from "@/utils/primitives";
const ZERO_LS_STYLE = { "--ls": "0px", letterSpacing: 0 } as React.CSSProperties;

interface VideoOutroCardProps {
    outroCta?: string;
    outroPrompt?: string;
    outroKicker?: string;
    outroFiledUnder?: string;
    aspectRatio?: VideoAspectRatio;
    enableMotion?: boolean;
    motionConfig?: LogoMotionConfig;
    exportMask?: LogoExportMask;
}

/** Branded 5-second outro end-card rendered at the end of a video timeline. */
export const VideoOutroCard: React.FC<VideoOutroCardProps> = ({
    outroCta, outroPrompt, outroKicker, outroFiledUnder, aspectRatio, enableMotion = true, motionConfig, exportMask,
}) => {
    const rawPrompt = outroPrompt ?? DEFAULT_OUTRO_PROMPT;
    const hasPrompt = rawPrompt.trim().length > 0;
    const trimmedKicker = outroKicker?.trim() ?? "";
    const trimmedFiledUnder = outroFiledUnder?.trim() ?? "";
    const ctaText = outroCta || DEFAULT_OUTRO_CTA;
    return (
        <div
            className={`tpe-full-absolute tpe-flex-col tpe-video-outro${enableMotion ? ' tpe-kinetic-in' : ''}`}
            data-ratio={aspectRatio ?? '4:5'}
        >
            <div translate="no" className="tpe-video-outro-logo">
                <TPEVectorLogo scale={2.5} showWordmark={true} animateWordmark={enableMotion} motionConfig={motionConfig} exportMask={exportMask} />
            </div>
            <svg
                aria-hidden="true"
                focusable="false"
                className="tpe-video-outro-divider"
                width="246"
                height="5"
                viewBox="0 0 246 5"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
            >
                <path d="M 0 0 H 246 C 241.5 3.6 235.5 5 228 5 H 18 C 10.5 5 4.5 3.6 0 0 Z" fill="var(--ui-accent)" />
            </svg>
            {trimmedKicker && (
                <div dir="auto" className="tpe-video-outro-kicker" style={URDU_SCRIPT_RE.test(trimmedKicker) ? ZERO_LS_STYLE : undefined}>
                    <HighlightedText text={trimmedKicker} />
                </div>
            )}
            <div dir="auto" className="tpe-video-outro-cta" style={URDU_SCRIPT_RE.test(ctaText) ? ZERO_LS_STYLE : undefined}>
                <HighlightedText text={ctaText} />
            </div>
            <svg
                aria-hidden="true"
                focusable="false"
                className="tpe-video-outro-divider-bottom"
                width="246"
                height="10"
                viewBox="0 0 246 10"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
            >
                <path
                    d="M 6.84 0 H 239.16 C 242.94 0 246 2.63 246 5.87 V 6.79 C 246 8.56 244.33 10 242.26 10 C 240.06 10 237.99 9.33 236.35 8.17 L 235.52 7.5 C 234.92 6.96 234.41 6.35 234.01 5.66 L 233.56 4.91 H 12.44 L 11.99 5.66 C 11.59 6.35 11.08 6.96 10.48 7.5 L 9.65 8.17 C 8.01 9.33 5.94 10 3.74 10 C 1.67 10 0 8.56 0 6.79 V 5.87 C 0 2.63 3.06 0 6.84 0 Z"
                    fill="var(--ui-accent)"
                />
            </svg>
            {hasPrompt && (
                <div dir="auto" className="tpe-video-outro-prompt" style={URDU_SCRIPT_RE.test(rawPrompt) ? ZERO_LS_STYLE : undefined}>
                    <HighlightedText text={rawPrompt} />
                </div>
            )}
            {trimmedFiledUnder && (
                <div dir="auto" className="tpe-video-outro-filed" style={URDU_SCRIPT_RE.test(trimmedFiledUnder) ? ZERO_LS_STYLE : undefined}>
                    <HighlightedText text={trimmedFiledUnder} />
                </div>
            )}
            <div className="tpe-flex-col tpe-video-outro-bottom">
                <div translate="no" className="tpe-video-outro-handle"><span className="tpe-at-glyph">@</span>thePakistanEdit</div>
            </div>
        </div>
    );
};
