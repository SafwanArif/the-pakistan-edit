"use client";

import { useEffect, useEffectEvent, useRef } from "react";

export type CloseReason = "outside" | "escape";

const TOP_LAYER_OPEN_SELECTOR = "dialog[open], [popover]:not([popover='manual']):popover-open";
const hasOpenTopLayer = (): boolean => {
    try {
        return Boolean(document.querySelector(TOP_LAYER_OPEN_SELECTOR));
    } catch {
        return Boolean(document.querySelector("dialog[open]"));
    }
};
const escapeStack: Array<() => void> = [];
const handleGlobalEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || hasOpenTopLayer()) return;
    if (escapeStack.length === 0) return;
    e.preventDefault();
    escapeStack[escapeStack.length - 1]?.();
};

/** Closes popovers on outside pointerdown or LIFO Escape; attaches zero listeners when disabled. */
export const useClickOutside = <T extends HTMLElement = HTMLDivElement>(
    handler: (reason?: CloseReason) => void,
    ignoreSelector?: string,
    enabled = true
) => {
    const ref = useRef<T>(null);

    const onPointerDown = useEffectEvent((event: PointerEvent) => {
        const el = ref.current;
        if (!el || hasOpenTopLayer()) return;
        const target = event.target;
        if (event.composedPath().includes(el) || (target instanceof Node && el.contains(target))) return;
        const elTarget = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
        if (ignoreSelector && elTarget?.closest(ignoreSelector)) return;
        handler("outside");
    });

    const onEscape = useEffectEvent(() => handler("escape"));

    useEffect(() => {
        if (!enabled) return;
        const ac = new AbortController();
        const escapeEntry = () => onEscape();
        document.addEventListener("pointerdown", onPointerDown, { signal: ac.signal });
        if (escapeStack.push(escapeEntry) === 1) document.addEventListener("keydown", handleGlobalEscape);

        return () => {
            ac.abort();
            const idx = escapeStack.indexOf(escapeEntry);
            if (idx !== -1) escapeStack.splice(idx, 1);
            if (escapeStack.length === 0) document.removeEventListener("keydown", handleGlobalEscape);
        };
    }, [enabled]);

    return ref;
};
