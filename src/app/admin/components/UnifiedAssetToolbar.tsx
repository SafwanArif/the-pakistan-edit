"use client";

import React, { useState } from "react";
import type { Draft } from "@/types/carousel";
import { DraftResolver, getEffectiveSlideAsset } from "../utils/carouselDataAccessors";
import { isSafeMediaUrl } from "../utils/domUtils";
import { AssetPopoverTray, ImageCreditToolbar, SocialIconBar, SourcePrefixToolbar } from "./EditorialTools";

interface UnifiedAssetToolbarProps {
    step: number;
    draft: Draft;
    onChange: (d: Draft) => void;
    onUpload: (file: File) => void;
    onLink?: (url: string) => void;
    onClear: () => void;
}

/** Compact asset & metadata tray resolved per Carousel step via DraftResolver. */
export const UnifiedAssetToolbar: React.FC<UnifiedAssetToolbarProps> = ({
    step, draft, onChange, onUpload, onLink, onClear,
}) => {
    const [activeMetaField, setActiveMetaField] = useState<"credit" | "source">("source");
    const hasOverride = !!draft.slideAssets?.[step]?.image || (step === 1 && !!draft.image);

    const handleSubmitLink = (raw: string): boolean => {
        const clean = raw.trim();
        if (!isSafeMediaUrl(clean, true)) return false;
        if (/^https?:\/\//i.test(clean) && onLink) {
            onLink(clean);
        } else {
            onChange(DraftResolver.patchSlide(step, {
                image: clean,
                imageWidth: 0,
                imageHeight: 0,
                imageZoom: 100,
                snapMode: 'height',
                imagePosX: 50,
                imagePosY: 50,
                imagePosY_Square: 50,
            }, draft));
        }
        return true;
    };

    const creditFieldId = `slide-${step}-imageCredit`;
    const creditPrefixFieldId = `slide-${step}-creditPrefix`;
    const sourceFieldId = step === 2 ? 'sourceName' : `extra-source-${step - 3}`;
    const sourcePrefixFieldId = step === 2 ? 'sourcePrefix' : `extra-sourcePrefix-${step - 3}`;

    return (
        <AssetPopoverTray
            triggerLabel="Slide assets and credits"
            dialogLabel="Slide assets and credits"
            triggerActive={hasOverride}
            iconAccent={hasOverride}
            hasClear={hasOverride}
            uploadAccept="image/png,image/jpeg,image/webp"
            uploadLabel="Upload image"
            linkLabel="Paste image URL"
            linkPlaceholder="PASTE URL..."
            clearLabel="Clear slide image"
            onUploadFile={(f) => onUpload(f)}
            onSubmitLink={handleSubmitLink}
            onClear={onClear}
            renderBody={(open) => {
                if (!open) return null;
                const effectiveAsset = getEffectiveSlideAsset(step, draft);
                const hasEffectiveImage = Boolean(effectiveAsset.image);
                if (!hasEffectiveImage && step === 1) return null;
                const imageCredit = effectiveAsset.imageCredit ?? '';
                const creditPrefix = effectiveAsset.creditPrefix || "PHOTO:";
                const sourceName = step !== 1 ? String(DraftResolver.get(sourceFieldId, draft) ?? '') : '';
                const sourcePrefix = step !== 1 ? String(DraftResolver.get(sourcePrefixFieldId, draft) || "SOURCE:") : "SOURCE:";
                const targetIsSource = step !== 1 && (activeMetaField === "source" || !hasEffectiveImage);
                return (
                    <div className="tpe-flex-col tpe-asset-tray-meta">
                        {hasEffectiveImage && (
                            <div className="tpe-source-row-wrapper">
                                <ImageCreditToolbar prefix={creditPrefix} onPrefixChange={(p) => onChange(DraftResolver.set(creditPrefixFieldId, p, draft))} />
                                <input
                                    id={`input-${creditFieldId}`}
                                    aria-label="Image credit"
                                    dir="auto"
                                    enterKeyHint="done"
                                    autoCapitalize="words"
                                    className="tpe-input-field tpe-uppercase"
                                    placeholder="CREDIT"
                                    value={imageCredit}
                                    onFocus={() => setActiveMetaField("credit")}
                                    onChange={(e) => onChange(DraftResolver.set(creditFieldId, e.target.value, draft))}
                                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
                                />
                            </div>
                        )}
                        {step !== 1 && (
                            <div className="tpe-source-row-wrapper">
                                <SourcePrefixToolbar prefix={sourcePrefix} onPrefixChange={(p) => onChange(DraftResolver.set(sourcePrefixFieldId, p, draft))} />
                                <input
                                    id={`input-${sourceFieldId}`}
                                    aria-label="Source name"
                                    dir="auto"
                                    enterKeyHint="done"
                                    autoCapitalize="words"
                                    className="tpe-input-field tpe-uppercase"
                                    placeholder="SOURCE"
                                    value={sourceName}
                                    onFocus={() => setActiveMetaField("source")}
                                    onChange={(e) => onChange(DraftResolver.set(sourceFieldId, e.target.value, draft))}
                                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
                                />
                            </div>
                        )}
                        <SocialIconBar
                            fieldId={targetIsSource ? sourceFieldId : creditFieldId}
                            value={targetIsSource ? sourceName : imageCredit}
                            onUpdate={(v) => onChange(DraftResolver.set(targetIsSource ? sourceFieldId : creditFieldId, v, draft))}
                        />
                    </div>
                );
            }}
        />
    );
};
