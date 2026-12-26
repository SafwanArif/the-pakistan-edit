"use client";

import { useEffect, useEffectEvent, useRef } from "react";
import { hasOpenTopLayer } from "../utils/domUtils";

export type CloseReason = "outside" | "escape";

/** Closes popovers on outside pointerdown or Escape; attaches zero listeners when disabled. */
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

    const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
        if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || hasOpenTopLayer()) return;
        e.preventDefault();
        handler("escape");
    });

    useEffect(() => {
        if (!enabled) return;
        const ac = new AbortController();
        document.addEventListener("pointerdown", onPointerDown, { signal: ac.signal });
        document.addEventListener("keydown", onKeyDown, { signal: ac.signal });
        return () => ac.abort();
    }, [enabled]);

    return ref;
};
