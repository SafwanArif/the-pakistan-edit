"use client";

import { useCallback, useState } from "react";

function measureContentBox(el: HTMLElement): { width: number; height: number } {
    if (typeof getComputedStyle === "undefined") {
        return { width: el.clientWidth, height: el.clientHeight };
    }
    const cs = getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    return {
        width: Math.max(0, el.clientWidth - padX),
        height: Math.max(0, el.clientHeight - padY),
    };
}

/** Measures `el` synchronously and subscribes to `ResizeObserver` with initial-size deduplication (`P113`). */
function observeElementResize(el: HTMLElement, onSize: (width: number, height: number) => void): () => void {
    let { width: lastW, height: lastH } = measureContentBox(el);
    onSize(lastW, lastH);
    if (typeof ResizeObserver === "undefined") return () => {};
    const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
            const { width, height } = entry.contentRect;
            if (Math.abs(width - lastW) < 0.5 && Math.abs(height - lastH) < 0.5) continue;
            lastW = width;
            lastH = height;
            onSize(width, height);
        }
    });
    observer.observe(el);
    return () => observer.disconnect();
}

/** Measures container width via React 19 ref cleanup so conditionally mounted cards always attach (`P114`). */
export function useContainerScale(targetWidth: number) {
    const [scale, setScale] = useState(1);

    const ref = useCallback((el: HTMLDivElement | null) => {
        if (!el || !Number.isFinite(targetWidth) || targetWidth <= 0) return;
        return observeElementResize(el, (width) => {
            if (width <= 0) return;
            const next = width / targetWidth;
            setScale((prev) => (Math.abs(prev - next) >= 0.0005 ? next : prev));
        });
    }, [targetWidth]);

    return { ref, scale };
}

/** Computes container-fit scale via React 19 ref cleanup with epsilon guarding (`P114`). */
export function useFitScale(targetWidth: number, targetHeight: number) {
    const [scale, setScale] = useState(0.4);

    const containerRef = useCallback((el: HTMLDivElement | null) => {
        if (!el || !Number.isFinite(targetWidth) || !Number.isFinite(targetHeight) || targetWidth <= 0 || targetHeight <= 0) return;
        return observeElementResize(el, (width, height) => {
            if (width <= 0 || height <= 0) return;
            const fit = Math.min(Math.max(120, width - 24) / targetWidth, Math.max(120, height - 24) / targetHeight);
            setScale((prev) => (Math.abs(prev - fit) >= 0.0005 ? fit : prev));
        });
    }, [targetWidth, targetHeight]);

    return { containerRef, scale };
}
