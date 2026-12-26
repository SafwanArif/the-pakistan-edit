"use client";

import { useState } from "react";

const EDITORIAL_POPOVER_SELECTOR = '[data-editorial-popover="true"]';

/** Shared elastic header-field focus state, local Escape dismissal, and popover-aware blur guard (zero global listeners). */
export const useElasticFieldFocus = () => {
    const [focusedField, setFocusedField] = useState<string | null>(null);

    const handleHeaderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key !== "Escape" || focusedField === null) return;
        setFocusedField(null);
        if (document.activeElement instanceof HTMLElement && document.activeElement.closest(".tpe-header-tools")) {
            document.activeElement.blur();
        }
    };

    const handleToolsBlurCapture = (e: React.FocusEvent<HTMLDivElement>) => {
        const next = e.relatedTarget;
        if ((next instanceof Node && e.currentTarget.contains(next)) || (next instanceof Element && next.closest(EDITORIAL_POPOVER_SELECTOR))) return;
        setFocusedField(null);
    };

    return { focusedField, setFocusedField, handleHeaderKeyDown, handleToolsBlurCapture };
};
