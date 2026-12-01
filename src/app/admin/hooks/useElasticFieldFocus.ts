"use client";

import { useCallback, useState } from "react";
import { useClickOutside, type CloseReason } from "./useClickOutside";

const EDITORIAL_POPOVER_SELECTOR = '[data-editorial-popover="true"]';

/** Shared elastic header-field focus state, outside-click dismissal, Escape blur, and popover-aware blur guard. */
export const useElasticFieldFocus = () => {
    const [focusedField, setFocusedField] = useState<string | null>(null);

    const clearFocusedField = useCallback((reason?: CloseReason) => {
        setFocusedField(null);
        if (reason === "escape" && document.activeElement instanceof HTMLElement && document.activeElement.closest(".tpe-header-tools")) {
            document.activeElement.blur();
        }
    }, []);

    const headerRowRef = useClickOutside(clearFocusedField, EDITORIAL_POPOVER_SELECTOR, focusedField !== null);

    const handleToolsBlurCapture = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
        const next = e.relatedTarget;
        if ((next instanceof Node && e.currentTarget.contains(next)) || (next instanceof Element && next.closest(EDITORIAL_POPOVER_SELECTOR))) return;
        setFocusedField(null);
    }, []);

    return { focusedField, setFocusedField, headerRowRef, handleToolsBlurCapture };
};
