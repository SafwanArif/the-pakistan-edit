"use client";

import React, { useLayoutEffect, useRef } from "react";
import { clamp } from "@/utils/primitives";
import { useEditorialSelection } from "../hooks/useEditorialSelection";
import { useMediaQuery } from "../hooks/useMediaQuery";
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
    onUpdateField: (fieldId: string, newVal: string) => void;
}

/** Detached formatting toolbar isolated from 120Hz playback ticks via React.memo. */
export const SelectionPopover: React.FC<SelectionPopoverProps> = React.memo(({ onUpdateField }) => {
    const { selection } = useEditorialSelection();
    const isMobile = useMediaQuery("(max-width: 900px)");
    const popoverRef = useRef<HTMLDivElement>(null);
    const isVisible = Boolean(selection && selection.fieldId !== "category" && selection.fieldId !== "video-category");

    useLayoutEffect(() => {
        const el = popoverRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
        if (!el || !isVisible) return;
        try {
            if (!el.matches(":popover-open")) el.showPopover?.();
        } catch { /* ignore unsupported popover API in tests */ }
    }, [isVisible]);

    if (!isVisible || !selection) return null;

    const handleUpdate = (newVal: string) => onUpdateField(selection.fieldId, newVal);

    const inCommandRibbon = selection.ribbonBottom !== null;
    const flipBelow = inCommandRibbon || selection.y < 64;
    const skyboxTop = selection.ribbonBottom !== null
        ? selection.ribbonBottom + 6
        : (flipBelow ? selection.bottom + 8 : selection.y);
    const skyboxLeft = isMobile
        ? '50%'
        : (typeof window !== 'undefined'
            ? clamp(selection.x, 248, Math.max(248, window.innerWidth - 248))
            : selection.x);

    return (
        <div
            ref={popoverRef}
            popover="manual"
            role="toolbar"
            aria-label="Text formatting"
            data-editorial-popover="true"
            data-flip={flipBelow ? "below" : "above"}
            className="tpe-selection-popover"
            style={{ left: skyboxLeft, top: skyboxTop }}
        >
            {FORMAT_BUTTONS.map((btn) => (
                <FormatButton
                    key={btn.label}
                    label={btn.label}
                    syntaxOpen={btn.syntax}
                    syntaxClose={btn.syntax}
                    fieldId={selection.fieldId}
                    onUpdate={handleUpdate}
                    color={btn.color}
                    effectStyle={btn.effectStyle}
                />
            ))}
        </div>
    );
});
SelectionPopover.displayName = "SelectionPopover";
