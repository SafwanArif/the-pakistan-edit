"use client";

import React from "react";
import type { Draft } from "@/types/carousel";
import { DraftResolver, getEffectiveSlideAsset } from "../utils/carouselDataAccessors";
import { isSafeMediaUrl } from "../utils/domUtils";
import { AssetPopoverTray, CreditSourceMetaBlock, ImageCreditToolbar, SourcePrefixToolbar } from "./EditorialTools";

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
                return (
                    <CreditSourceMetaBlock
                        defaultActiveField={step !== 1 ? "source" : "credit"}
                        creditRow={hasEffectiveImage ? {
                            prefixControl: <ImageCreditToolbar prefix={creditPrefix} onPrefixChange={(p) => onChange(DraftResolver.set(creditPrefixFieldId, p, draft))} />,
                            fieldId: creditFieldId,
                            ariaLabel: "Image credit",
                            placeholder: "CREDIT",
                            value: imageCredit,
                            uppercase: true,
                            onChange: (v) => onChange(DraftResolver.set(creditFieldId, v, draft)),
                        } : undefined}
                        sourceRow={step !== 1 ? {
                            prefixControl: <SourcePrefixToolbar prefix={sourcePrefix} onPrefixChange={(p) => onChange(DraftResolver.set(sourcePrefixFieldId, p, draft))} />,
                            fieldId: sourceFieldId,
                            ariaLabel: "Source name",
                            placeholder: "SOURCE",
                            value: sourceName,
                            uppercase: true,
                            onChange: (v) => onChange(DraftResolver.set(sourceFieldId, v, draft)),
                        } : undefined}
                    />
                );
            }}
        />
    );
};
