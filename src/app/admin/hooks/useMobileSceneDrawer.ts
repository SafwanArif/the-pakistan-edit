"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type UIEvent } from "react";
import { clamp, type TimelineScene, type VideoDraft } from "@/types/news";
import { hidePopover } from "../components/EditorialTools";
import { useSafeRaf } from "./useTimelinePrimitives";

const syncPopoverOpen = (el: (HTMLElement & { showPopover?: () => void }) | null, open: boolean): void => {
    if (!el) return;
    try {
        if (open && !el.matches(":popover-open")) el.showPopover?.();
        else if (!open && el.matches(":popover-open")) hidePopover(el);
    } catch { /* popover API unsupported in test env */ }
};

interface UseMobileSceneDrawerOptions {
    isMobileViewport: boolean;
    isMobileDrawerOpen: boolean;
    carouselItemCount: number;
    derivedSceneIndex: number;
    draftRef: RefObject<VideoDraft>;
    sceneBoundariesRef: RefObject<Array<{ start: number; end: number; hidden?: boolean }>>;
    seekTo: (time: number) => void;
    onCloseMobileDrawer: () => void;
}

/** Manages the mobile Scenes popover drawer, active-slide ResizeObserver height sync, and debounced scroll-to-seek. */
export function useMobileSceneDrawer({
    isMobileViewport,
    isMobileDrawerOpen,
    carouselItemCount,
    derivedSceneIndex,
    draftRef,
    sceneBoundariesRef,
    seekTo,
    onCloseMobileDrawer,
}: UseMobileSceneDrawerOptions) {
    const [drawerSceneIndex, setDrawerSceneIndex] = useState<number | null>(null);
    const carouselSeekTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const suppressScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const mobileDrawerRef = useRef<HTMLElement>(null);
    const mobileSceneRackRef = useRef<HTMLDivElement>(null);
    const suppressScrollSeekRef = useRef(false);
    const scheduleFocus = useSafeRaf();

    const maxCarouselIndex = Math.max(0, carouselItemCount - 1);
    const mobileSceneIndex = clamp(
        isMobileDrawerOpen && drawerSceneIndex !== null ? drawerSceneIndex : derivedSceneIndex,
        0,
        maxCarouselIndex
    );
    const mobileSceneIndexRef = useRef(mobileSceneIndex);
    useLayoutEffect(() => {
        mobileSceneIndexRef.current = mobileSceneIndex;
    });

    const clearCarouselSeekTimer = () => {
        if (carouselSeekTimeoutRef.current !== null) {
            clearTimeout(carouselSeekTimeoutRef.current);
            carouselSeekTimeoutRef.current = null;
        }
    };

    const handleCloseDrawer = (reason?: "escape" | "outside") => {
        clearCarouselSeekTimer();
        hidePopover(mobileDrawerRef.current);
        setDrawerSceneIndex(null);
        onCloseMobileDrawer();
        if (reason === "escape") {
            scheduleFocus(() => {
                (document.querySelector('[data-mobile-scenes-trigger="true"]') as HTMLElement | null)?.focus();
            });
        }
    };

    useEffect(() => {
        if (!isMobileViewport) {
            if (isMobileDrawerOpen) onCloseMobileDrawer();
            return;
        }
        syncPopoverOpen(mobileDrawerRef.current, isMobileDrawerOpen);
    }, [isMobileDrawerOpen, isMobileViewport, onCloseMobileDrawer]);

    const seekToCarouselIndex = (nextIndex: number) => {
        const curScenes: TimelineScene[] = draftRef.current.scenes || [];
        if (nextIndex < curScenes.length) {
            if (curScenes[nextIndex]?.hidden) return;
            const bounds = sceneBoundariesRef.current[nextIndex];
            if (bounds) seekTo(bounds.start);
        } else if (draftRef.current.enableOutro) {
            const endTime = sceneBoundariesRef.current[sceneBoundariesRef.current.length - 1]?.end ?? 0;
            seekTo(endTime);
        }
    };

    useEffect(() => {
        const rack = mobileSceneRackRef.current;
        if (!isMobileDrawerOpen || !rack?.clientWidth) return;
        suppressScrollSeekRef.current = true;
        rack.scrollTo({ left: mobileSceneIndexRef.current * rack.clientWidth, behavior: "auto" });
        const rafId = requestAnimationFrame(() => { suppressScrollSeekRef.current = false; });
        return () => {
            cancelAnimationFrame(rafId);
            suppressScrollSeekRef.current = false;
        };
    }, [carouselItemCount, isMobileDrawerOpen]);

    useLayoutEffect(() => {
        const rack = mobileSceneRackRef.current;
        if (!rack) return;

        // Offscreen slides should not force the drawer to stay as tall as the longest card.
        const syncActiveSlideHeight = () => {
            if (!isMobileDrawerOpen || window.innerWidth > 900) {
                rack.style.removeProperty("block-size");
                return;
            }
            const activeSlide = rack.children.item(mobileSceneIndexRef.current) as HTMLElement | null;
            if (activeSlide) rack.style.blockSize = `${activeSlide.getBoundingClientRect().height}px`;
            else rack.style.removeProperty("block-size");
        };

        const observer = new ResizeObserver(syncActiveSlideHeight);
        const activeSlide = rack.children.item(mobileSceneIndexRef.current);
        if (activeSlide) observer.observe(activeSlide);
        syncActiveSlideHeight();
        window.addEventListener("resize", syncActiveSlideHeight);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", syncActiveSlideHeight);
        };
    }, [carouselItemCount, isMobileDrawerOpen, mobileSceneIndex]);

    useEffect(() => () => {
        if (carouselSeekTimeoutRef.current !== null) clearTimeout(carouselSeekTimeoutRef.current);
        if (suppressScrollTimerRef.current !== null) clearTimeout(suppressScrollTimerRef.current);
    }, []);

    const scrollMobileRackToIndex = (nextIndex: number) => {
        const rack = mobileSceneRackRef.current;
        clearCarouselSeekTimer();
        suppressScrollSeekRef.current = true;
        if (suppressScrollTimerRef.current !== null) clearTimeout(suppressScrollTimerRef.current);
        suppressScrollTimerRef.current = setTimeout(() => {
            suppressScrollTimerRef.current = null;
            suppressScrollSeekRef.current = false;
        }, 350);
        mobileSceneIndexRef.current = nextIndex;
        setDrawerSceneIndex(nextIndex);
        if (rack?.clientWidth) rack.scrollTo({ left: nextIndex * rack.clientWidth, behavior: "smooth" });
    };

    const handleMobileSceneScroll = (event: UIEvent<HTMLDivElement>) => {
        if (suppressScrollSeekRef.current) return;
        const rack = event.currentTarget;
        if (!rack.clientWidth || carouselItemCount === 0) return;
        const nextIndex = clamp(Math.round(rack.scrollLeft / rack.clientWidth), 0, carouselItemCount - 1);
        const prevIndex = mobileSceneIndexRef.current;
        if (nextIndex === prevIndex) return;
        mobileSceneIndexRef.current = nextIndex;
        setDrawerSceneIndex((current) => (current === nextIndex ? current : nextIndex));
        clearCarouselSeekTimer();
        carouselSeekTimeoutRef.current = setTimeout(() => {
            carouselSeekTimeoutRef.current = null;
            seekToCarouselIndex(nextIndex);
        }, 140);
    };

    const handleMobileSceneNavigate = (direction: -1 | 1) => {
        const rack = mobileSceneRackRef.current;
        if (!rack || carouselItemCount === 0) return;
        const nextIndex = clamp(mobileSceneIndexRef.current + direction, 0, carouselItemCount - 1);
        if (nextIndex === mobileSceneIndexRef.current) return;
        scrollMobileRackToIndex(nextIndex);
        seekToCarouselIndex(nextIndex);
    };

    const focusOutroInDrawer = (outroIndex: number) => {
        if (isMobileDrawerOpen) scrollMobileRackToIndex(outroIndex);
        else {
            mobileSceneIndexRef.current = outroIndex;
            setDrawerSceneIndex(outroIndex);
        }
    };

    const handleDrawerToggle = (e: React.ToggleEvent<HTMLElement>) => {
        if (e.target !== e.currentTarget || !isMobileViewport) return;
        if (e.newState === "closed" && isMobileDrawerOpen) {
            clearCarouselSeekTimer();
            setDrawerSceneIndex(null);
            onCloseMobileDrawer();
            document.querySelector<HTMLButtonElement>('[data-mobile-scenes-trigger="true"]')?.focus();
        }
    };

    return {
        mobileDrawerRef,
        mobileSceneRackRef,
        mobileSceneIndex,
        handleCloseDrawer,
        handleDrawerToggle,
        handleMobileSceneScroll,
        handleMobileSceneNavigate,
        focusOutroInDrawer,
    };
}
