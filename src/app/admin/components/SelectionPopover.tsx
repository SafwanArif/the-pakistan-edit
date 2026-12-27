"use client";

import React, { useLayoutEffect, useRef } from "react";
import { clamp } from "@/utils/primitives";
import { useEditorialSelection } from "../hooks/useEditorialSelection";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { FormatButton } from "./EditorialTools";

const FORMAT_BUTTONS = [
    { label: "GOLD", syntax: "==", fx: "gold" },
    { label: "BOLD", syntax: "**", fx: "bold" },
    { label: "ITALIC", syntax: "*", fx: "italic" },
    { label: "GREEN", syntax: "~~", fx: "green" },
    { label: "LABEL BOX", syntax: "^^", fx: "black" },
    { label: "WHITE BOX", syntax: "&&", fx: "white" },
] as const;

interface SelectionPopoverProps {
    onUpdateField: (fieldId: string, newVal: string) => void;
}

const showPopoverSafe = (el: (HTMLDivElement & { showPopover?: () => void }) | null) => {
    if (!el) return;
    try {
        if (!el.matches(":popover-open")) el.showPopover?.();
    } catch { /* ignore unsupported popover API in tests */ }
};

/** Detached formatting toolbar using native top-layer popover API. */
export const SelectionPopover: React.FC<SelectionPopoverProps> = ({ onUpdateField }) => {
    const { selection } = useEditorialSelection();
    const isMobile = useMediaQuery("(max-width: 900px)");
    const popoverRef = useRef<HTMLDivElement>(null);
    const isVisible = Boolean(selection && selection.fieldId !== "category" && selection.fieldId !== "video-category");

    useLayoutEffect(() => {
        if (isVisible) showPopoverSafe(popoverRef.current);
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
                    fx={btn.fx}
                />
            ))}
        </div>
    );
};
