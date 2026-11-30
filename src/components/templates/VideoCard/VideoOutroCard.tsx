"use client";

import React from "react";
import { DEFAULT_OUTRO_CTA } from "@/types/news";
import { TPEVectorLogo, type LogoExportMask, type LogoMotionConfig } from "../TPEVectorLogo";
import { HighlightedText } from "../NewsCard/HighlightedText";

interface VideoOutroCardProps {
    outroCta?: string;
    is916: boolean;
    enableMotion?: boolean;
    motionConfig?: LogoMotionConfig;
    exportMask?: LogoExportMask;
}

const OUTRO_CONTAINER_STYLE: React.CSSProperties = {
    background: '#000000',
    zIndex: 25,
    alignItems: 'center',
    justifyContent: 'center',
    padding: '100px 60px',
    textAlign: 'center',
    gap: '28px',
};

const LOGO_WRAP_STYLE: React.CSSProperties = { transform: 'scale(1.4)' };
const DIVIDER_STYLE: React.CSSProperties = { width: '80px', height: '3px', background: 'var(--ui-accent)', marginBlock: '8px' };

const CTA_BASE_STYLE: React.CSSProperties = {
    fontWeight: 800,
    fontFamily: 'var(--tpe-font-geist)',
    letterSpacing: '0.04em',
    lineHeight: 1.25,
    color: 'var(--ui-text)',
    textTransform: 'uppercase',
    maxWidth: '900px',
};
const CTA_STYLE_916: React.CSSProperties = { ...CTA_BASE_STYLE, fontSize: '42px' };
const CTA_STYLE_STD: React.CSSProperties = { ...CTA_BASE_STYLE, fontSize: '32px' };

const HANDLE_STYLE: React.CSSProperties = {
    fontSize: '22px',
    fontFamily: 'monospace',
    fontWeight: 700,
    letterSpacing: '0.2em',
    color: 'var(--ui-accent)',
    textTransform: 'uppercase',
};

/** Branded 5-second outro end-card rendered at the end of a video timeline. */
export const VideoOutroCard: React.FC<VideoOutroCardProps> = React.memo(({ outroCta, is916, enableMotion = true, motionConfig, exportMask }) => (
    <div className={`tpe-full-absolute tpe-flex-col${enableMotion ? ' tpe-kinetic-in' : ''}`} style={OUTRO_CONTAINER_STYLE}>
        <div translate="no" style={LOGO_WRAP_STYLE}>
            <TPEVectorLogo scale={2.5} showWordmark={true} animateWordmark={enableMotion} motionConfig={motionConfig} exportMask={exportMask} />
        </div>
        <div aria-hidden="true" style={DIVIDER_STYLE} />
        <div dir="auto" style={is916 ? CTA_STYLE_916 : CTA_STYLE_STD}>
            <HighlightedText text={outroCta || DEFAULT_OUTRO_CTA} />
        </div>
        <div translate="no" style={HANDLE_STYLE}>@THEPAKISTANEDIT</div>
    </div>
));

VideoOutroCard.displayName = "VideoOutroCard";
