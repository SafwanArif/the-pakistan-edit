"use client";

import React from "react";
import { getSlideCount, resolveHeadingScrim, type Draft } from "@/types/carousel";
import { clamp } from "@/utils/primitives";
import { OMNI_CONFIG, type Platform } from "@/config/omnichannel";
import { getEffectiveSlideAsset } from "@/app/admin/utils/carouselDataAccessors";
import { AssetLayer } from "./AssetLayer";
import { HighlightedText } from "./HighlightedText";
import { TPEVectorLogo } from "../TPEVectorLogo";

interface NewsCardProps {
    draft: Draft;
    step?: number;
    platform?: Platform;
}

const renderMeta = (prefix: string, text: string) => (
    <span dir="auto">
        <span className="tpe-meta-label">{prefix}</span> <HighlightedText text={text} />
    </span>
);

/**
 * 2027 Institutional Standard: NewsCard (Restored Narrative)
 * Pure visual component with full narrative fidelity and asset resolution.
 */
export const NewsCard: React.FC<NewsCardProps> = ({ draft, step = 1, platform = 'instagram' }) => {
    const maxStep = 2 + (Array.isArray(draft.extraSlides) ? draft.extraSlides.length : 0);
    const safeStep = Number.isFinite(step) ? clamp(Math.trunc(step), 1, maxStep) : 1;
    const totalSteps = Math.max(safeStep, getSlideCount(draft));
    const asset = getEffectiveSlideAsset(safeStep, draft);
    const type = safeStep === 1 ? "bulletin" : "narrative";
    const extra = safeStep >= 3 ? draft.extraSlides?.[safeStep - 3] : undefined;
    const heading = safeStep === 1 ? draft.headline : (safeStep === 2 ? "" : (extra?.heading || draft.category));
    const content = safeStep === 2 ? (draft.summary || "") : (extra?.content || "");
    const sourcePrefix = safeStep === 2 ? (draft.sourcePrefix || "SOURCE:") : (extra?.sourcePrefix || "SOURCE:");
    const sourceText = safeStep === 2 ? (draft.sourceName || "") : (extra?.sourceName || "");
    const photoPrefix = asset.creditPrefix || "PHOTO:";
    const photoText = asset.imageCredit || "";
    const dimensions = OMNI_CONFIG[platform] ?? OMNI_CONFIG.instagram;
    const scrimMode = resolveHeadingScrim(asset.scrim);
    const hasScrim = Boolean(asset.image?.trim()) && scrimMode !== "off";

    const progressBars = (
        <div aria-hidden="true" className="tpe-flex-row tpe-news-progress">
            {Array.from({ length: totalSteps }).map((_, i) => {
                const s = i + 1;
                const active = safeStep === s;
                const activeStep = active ? (s === 1 ? "1" : s === 2 ? "2" : "extra") : undefined;
                return (
                    <div
                        key={s}
                        className="tpe-news-progress-seg"
                        data-compact={totalSteps > 5 || undefined}
                        data-active-step={activeStep}
                    />
                );
            })}
        </div>
    );

    return (
        <div
            className="tpe-news-card"
            data-slide-type={type}
            data-platform={platform}
            data-step={safeStep}
            data-scrim-active={hasScrim ? "true" : undefined}
            style={{ '--card-w': `${dimensions.width}px`, '--card-h': `${dimensions.height}px` } as React.CSSProperties}
        >
            {/* 1. Background Layer */}
            <div className="tpe-full-absolute">
                <AssetLayer
                    bgImage={asset.image || ""}
                    zoom={asset.imageZoom ?? 100}
                    posX={asset.imagePosX ?? 50}
                    posY={(platform === 'square' ? (asset.imagePosY_Square ?? asset.imagePosY) : asset.imagePosY) ?? 50}
                    mode={asset.snapMode || 'height'}
                    imageWidth={asset.imageWidth}
                    imageHeight={asset.imageHeight}
                    containerWidth={dimensions.width}
                    containerHeight={dimensions.height}
                />
            </div>

            {hasScrim && <div aria-hidden="true" className="tpe-news-scrim" data-scrim={scrimMode} />}

            {/* 2. Branding Layer */}
            {type === 'bulletin' ? (
                <div className="tpe-branding-overlay tpe-flex-row">
                    <div className="tpe-brand-left" translate="no">
                        <TPEVectorLogo scale={1.8} showWordmark={true} />
                    </div>
                    <div className="tpe-brand-right tpe-flex-col">
                        <div className="tpe-category-tag" dir="auto">
                            <span className="tpe-slash" aria-hidden="true">{"//"}</span> {draft.category || "NEWS"}
                        </div>
                        <div className="tpe-watermark" translate="no"><span className="tpe-at-glyph">@</span>thePakistanEdit</div>
                    </div>
                </div>
            ) : (
                <div className="tpe-branding-mini tpe-flex-row">
                    <TPEVectorLogo scale={1.15} showWordmark={false} />
                    <div className="tpe-category-pill" dir="auto">
                        <span className="tpe-slash" aria-hidden="true">{"//"}</span> {draft.category || "STORY"}
                    </div>
                </div>
            )}

            {/* 3. Content Layer */}
            <div className="tpe-news-inner tpe-flex-col tpe-full-absolute">
                {type === 'bulletin' ? (
                    <div className="tpe-bulletin-group">
                        {progressBars}
                        <div dir="auto" className="tpe-news-h1">
                            <HighlightedText text={heading} />
                        </div>
                    </div>
                ) : (
                    <div className="tpe-narrative-group">
                        {progressBars}
                        {heading && (
                            <div className="tpe-news-h3-container tpe-flex-row">
                                <div aria-hidden="true" className="tpe-news-h3-bar" />
                                <div dir="auto" className="tpe-news-h3">
                                    <HighlightedText text={heading} />
                                </div>
                            </div>
                        )}
                        <div dir="auto" className="tpe-news-content">
                            <HighlightedText text={content} />
                        </div>
                    </div>
                )}
            </div>

            {/* 4. Footer Layer */}
            <div className="tpe-news-footer tpe-flex-row">
                <div className="tpe-metadata-cluster tpe-flex-row">
                    {type !== 'bulletin' && photoText && renderMeta(photoPrefix, photoText)}
                </div>
                <div className="tpe-metadata-cluster tpe-flex-row">
                    {sourceText && renderMeta(sourcePrefix, sourceText)}
                    {type === 'bulletin' && photoText && renderMeta(photoPrefix, photoText)}
                </div>
            </div>
        </div>
    );
};

NewsCard.displayName = "NewsCard";
