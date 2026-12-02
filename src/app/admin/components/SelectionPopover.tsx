"use client";

import React, { useLayoutEffect, useRef } from "react";
import { Draft, VideoDraft, PostMode, clamp } from "@/types/news";
import { useEditorialSelection } from "../hooks/useEditorialSelection";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { DraftResolver, VideoDraftResolver } from "../utils/dataAccessors";
import { FormatButton } from "./EditorialTools";

const BOLD_EFFECT_STYLE: React.CSSProperties = { fontWeight: 800 };
const ITALIC_EFFECT_STYLE: React.CSSProperties = { fontStyle: 'italic' };
const LABEL_BOX_EFFECT_STYLE: React.CSSProperties = { background: '#000', padding: '2px 6px', borderRadius: '3px', fontWeight: 700, border: '1px solid var(--ui-border)' };
const WHITE_BOX_EFFECT_STYLE: React.CSSProperties = { background: '#fff', padding: '2px 6px', borderRadius: '3px', fontWeight: 700 };

const FORMAT_BUTTONS = [
    { label: "GOLD", syntax: "==", color: "var(--ui-accent)", effectStyle: BOLD_EFFECT_STYLE },
    { label: "BOLD", syntax: "**", color: "var(--ui-text)", effectStyle: BOLD_EFFECT_STYLE },
    { label: "ITALIC", syntax: "*", color: "var(--ui-text-dim)", effectStyle: ITALIC_EFFECT_STYLE },
    { label: "GREEN", syntax: "~~", color: "var(--ui-indicator)", effectStyle: BOLD_EFFECT_STYLE },
    { label: "LABEL BOX", syntax: "^^", color: "#fff", effectStyle: LABEL_BOX_EFFECT_STYLE },
    { label: "WHITE BOX", syntax: "&&", color: "#050505", effectStyle: WHITE_BOX_EFFECT_STYLE },
] as const;

interface SelectionPopoverProps {
    postMode: PostMode;
    carouselDraft?: Draft;
    onCarouselChange?: (d: Draft) => void;
    videoDraft?: VideoDraft;
    onVideoChange?: (d: VideoDraft) => void;
    activeSceneTime?: number;
}

/**
 * 2027 Institutional Standard: SelectionPopover
 * Detached UI element isolated from 120Hz playback ticks via React.memo + discrete activeSceneTime.
 */
export const SelectionPopover: React.FC<SelectionPopoverProps> = React.memo(({
    postMode,
    carouselDraft,
    onCarouselChange,
    videoDraft,
    onVideoChange,
    activeSceneTime = 0,
}) => {
    const { selection } = useEditorialSelection();
    const isMobile = useMediaQuery("(max-width: 900px)");
    const popoverRef = useRef<HTMLDivElement>(null);
    const isVisible = Boolean(selection && selection.fieldId !== "category" && selection.fieldId !== "video-category");

    useLayoutEffect(() => {
        const el = popoverRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
        if (!el) return;
        try {
            if (isVisible) {
                if (!el.matches(":popover-open")) el.showPopover?.();
            } else if (el.matches(":popover-open")) {
                el.hidePopover?.();
            }
        } catch { /* ignore unsupported popover API in tests */ }
    });

    if (!isVisible || !selection) return null;

    const isVideo = postMode === 'video' || selection.fieldId.startsWith('video-');
    const handleUpdate = (newVal: string) => {
        if (isVideo) {
            if (videoDraft && onVideoChange) {
                onVideoChange(VideoDraftResolver.set(selection.fieldId, newVal, videoDraft, activeSceneTime));
            }
        } else if (carouselDraft && onCarouselChange) {
            onCarouselChange(DraftResolver.set(selection.fieldId, newVal, carouselDraft));
        }
    };
    const val = isVideo
        ? (videoDraft ? VideoDraftResolver.get(selection.fieldId, videoDraft, activeSceneTime) : "")
        : (carouselDraft ? (DraftResolver.get(selection.fieldId, carouselDraft) as string) : "");

    const inCommandRibbon = selection.ribbonBottom !== null;
    const flipBelow = inCommandRibbon || selection.y < 64;
    const skyboxTop = inCommandRibbon
        ? selection.ribbonBottom! + 6
        : (flipBelow ? selection.bottom + 8 : selection.y);
    const skyboxLeft = isMobile
        ? '50%'
        : (typeof window !== 'undefined'
            ? clamp(selection.x, 180, Math.max(180, window.innerWidth - 180))
            : selection.x);

    return (
        <div
            ref={popoverRef}
            popover="manual"
            role="toolbar"
            aria-label="Text formatting"
            data-editorial-popover="true"
            data-flip={flipBelow ? "below" : "above"}
            className="tpe-selection-popover tpe-selection-popover-layer"
            style={{ left: skyboxLeft, top: skyboxTop }}
        >
            {FORMAT_BUTTONS.map((btn) => (
                <FormatButton
                    key={btn.label}
                    label={btn.label}
                    syntaxOpen={btn.syntax}
                    syntaxClose={btn.syntax}
                    fieldId={selection.fieldId}
                    value={val}
                    onUpdate={handleUpdate}
                    color={btn.color}
                    effectStyle={btn.effectStyle}
                />
            ))}
        </div>
    );
});
SelectionPopover.displayName = "SelectionPopover";
