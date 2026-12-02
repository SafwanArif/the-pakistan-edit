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

/** Branded 5-second outro end-card rendered at the end of a video timeline. */
export const VideoOutroCard: React.FC<VideoOutroCardProps> = React.memo(({ outroCta, is916, enableMotion = true, motionConfig, exportMask }) => (
    <div className={`tpe-full-absolute tpe-flex-col tpe-video-outro${enableMotion ? ' tpe-kinetic-in' : ''}`} data-size={is916 ? '916' : 'std'}>
        <div translate="no" className="tpe-video-outro-logo">
            <TPEVectorLogo scale={2.5} showWordmark={true} animateWordmark={enableMotion} motionConfig={motionConfig} exportMask={exportMask} />
        </div>
        <div aria-hidden="true" className="tpe-video-outro-divider" />
        <div dir="auto" className="tpe-video-outro-cta">
            <HighlightedText text={outroCta || DEFAULT_OUTRO_CTA} />
        </div>
        <div translate="no" className="tpe-video-outro-handle">@THEPAKISTANEDIT</div>
    </div>
));

VideoOutroCard.displayName = "VideoOutroCard";
