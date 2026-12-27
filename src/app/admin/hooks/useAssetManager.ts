"use client";

import { useState, useRef, useEffect } from "react";
import type { Draft } from "@/types/carousel";
import { revokeBlobUrl } from "@/utils/idUtils";
import { DraftResolver } from "../utils/carouselDataAccessors";
import { isSafeMediaUrl } from "../utils/domUtils";
import { useLatestRef } from "./useTimelinePrimitives";

const MAX_CACHE_ENTRIES = 64;
const ASSET_CACHE = new Map<string, { image: string; w: number; h: number }>();

const DEFAULT_IMAGE_FRAMING = {
    imageZoom: 100,
    snapMode: "height" as const,
    imagePosX: 50,
    imagePosY: 50,
    imagePosY_Square: 50,
};

const readBitmapDims = (bitmap: ImageBitmap): { w: number; h: number } => {
    try {
        return { w: bitmap.width, h: bitmap.height };
    } finally {
        bitmap.close();
    }
};

const ASSET_DIM_TIMEOUT_MS = 15_000;

const cacheAsset = (url: string, entry: { image: string; w: number; h: number }) => {
    if (ASSET_CACHE.size >= MAX_CACHE_ENTRIES && !ASSET_CACHE.has(url)) {
        const oldest = ASSET_CACHE.keys().next().value;
        if (oldest !== undefined) ASSET_CACHE.delete(oldest);
    }
    ASSET_CACHE.set(url, entry);
};

const loadImageDimensions = (src: string, mountSignal: AbortSignal): Promise<{ w: number; h: number } | null> => {
    if (mountSignal.aborted) return Promise.resolve(null);
    return new Promise((resolveImg) => {
        const img = new Image();
        const localAc = new AbortController();
        const combined = AbortSignal.any([mountSignal, localAc.signal, AbortSignal.timeout(ASSET_DIM_TIMEOUT_MS)]);
        let settled = false;
        const done = (dims: { w: number; h: number } | null) => {
            if (settled) return;
            settled = true;
            if (!dims) img.src = "";
            localAc.abort();
            resolveImg(dims);
        };
        img.addEventListener("load", () => done({ w: img.naturalWidth || img.width || 1080, h: img.naturalHeight || img.height || 1350 }), { once: true, signal: combined });
        img.addEventListener("error", () => done(null), { once: true, signal: combined });
        combined.addEventListener("abort", () => done(null), { once: true });
        img.src = src;
    });
};

/**
 * Manages Carousel slide asset ingestion, remote proxy dimension resolution, and clearing.
 * Never revokes previous `blob:` URLs mid-session so `useEditorialState`'s Undo stack stays intact (`P72`).
 */
export const useAssetManager = (draft: Draft, onChange: (d: Draft) => void) => {
    const [resolving, setResolving] = useState(false);
    const activeRequests = useRef(new Map<string, { gen: number }>());
    const slideGenRef = useRef(new Map<number, number>());
    const mountAcRef = useRef<AbortController | null>(null);
    const latestRef = useLatestRef({ draft, onChange });

    useEffect(() => {
        const ac = new AbortController();
        mountAcRef.current = ac;
        return () => {
            ac.abort();
            if (mountAcRef.current === ac) mountAcRef.current = null;
        };
    }, []);

    const bumpSlideGen = (slideNum: number): number => {
        const next = (slideGenRef.current.get(slideNum) ?? 0) + 1;
        slideGenRef.current.set(slideNum, next);
        return next;
    };

    const applySlidePatch = (slideNum: number, image: string, imageWidth: number, imageHeight: number) => {
        const cur = latestRef.current;
        cur.onChange(DraftResolver.patchSlide(slideNum, { image, imageWidth, imageHeight, ...DEFAULT_IMAGE_FRAMING }, cur.draft));
    };

    /** Proxies a remote image URL and records its natural dimensions. */
    const resolve = (url: string, slideNum: number) => {
        if (!url || url.startsWith("/api/proxy") || !isSafeMediaUrl(url, false)) return;

        const cached = ASSET_CACHE.get(url);
        if (cached) {
            bumpSlideGen(slideNum);
            applySlidePatch(slideNum, cached.image, cached.w, cached.h);
            return;
        }

        const mountSignal = mountAcRef.current?.signal;
        if (!mountSignal || mountSignal.aborted) return;

        const reqKey = `${slideNum}:${url}`;
        const existingReq = activeRequests.current.get(reqKey);
        const gen = bumpSlideGen(slideNum);
        if (existingReq) {
            existingReq.gen = gen;
            return;
        }
        const entry = { gen };
        activeRequests.current.set(reqKey, entry);
        setResolving(true);

        const proxied = `/api/proxy/asset?url=${encodeURIComponent(url)}`;
        void loadImageDimensions(proxied, mountSignal).then((dims) => {
            activeRequests.current.delete(reqKey);
            if (!mountSignal.aborted) setResolving(activeRequests.current.size > 0);
            if (!dims) return;
            cacheAsset(url, { image: proxied, ...dims });
            if (!mountSignal.aborted && slideGenRef.current.get(slideNum) === entry.gen) {
                applySlidePatch(slideNum, proxied, dims.w, dims.h);
            }
        });
    };

    /** Reads a local image upload losslessly via Object URL and records natural dimensions. */
    const ingestFile = (file: File, slideNum: number) => {
        if (!file || file.size === 0) return;
        const mountSignal = mountAcRef.current?.signal;
        if (!mountSignal || mountSignal.aborted) return;
        const gen = bumpSlideGen(slideNum);
        const objectUrl = URL.createObjectURL(file);

        const applyOrRevoke = (dims: { w: number; h: number } | null) => {
            if (!dims || mountSignal.aborted || slideGenRef.current.get(slideNum) !== gen) {
                revokeBlobUrl(objectUrl);
                return;
            }
            applySlidePatch(slideNum, objectUrl, dims.w || 1080, dims.h || 1350);
        };

        if (typeof createImageBitmap === "function") {
            void createImageBitmap(file)
                .then((bitmap) => applyOrRevoke(readBitmapDims(bitmap)))
                .catch(() => {
                    if (mountSignal.aborted) { revokeBlobUrl(objectUrl); return; }
                    return loadImageDimensions(objectUrl, mountSignal).then(applyOrRevoke);
                });
            return;
        }
        void loadImageDimensions(objectUrl, mountSignal).then(applyOrRevoke);
    };

    /** Resets image and focal framing fields on a slide to defaults. */
    const clearAsset = (slideNum: number) => {
        bumpSlideGen(slideNum);
        applySlidePatch(slideNum, "", 0, 0);
    };

    return { resolving, resolve, ingestFile, clearAsset };
};
