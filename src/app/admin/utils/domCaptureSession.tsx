import React from "react";
import { getFontEmbedCSS, toBlob } from "html-to-image";
import { assertNotAborted, isAbortError } from "./exportStatus";

const raceWithAbortAndTimeout = <T,>(
    work: Promise<T>,
    timeoutMs: number,
    timeoutMessage: string,
    signal?: AbortSignal
): Promise<T> => {
    assertNotAborted(signal);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal?.aborted ? new DOMException("Export cancelled", "AbortError") : new Error(timeoutMessage));
        if (combined.aborted) { onAbort(); return; }
        combined.addEventListener("abort", onAbort, { once: true });
        work.then(
            (v) => { combined.removeEventListener("abort", onAbort); resolve(v); },
            (err) => { combined.removeEventListener("abort", onAbort); reject(err); }
        );
    });
};

const nextFrame = (signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(new DOMException("Export cancelled", "AbortError")); return; }
        const onAbort = () => { cancelAnimationFrame(rafId); reject(new DOMException("Export cancelled", "AbortError")); };
        const rafId = requestAnimationFrame(() => { signal?.removeEventListener("abort", onAbort); resolve(); });
        signal?.addEventListener("abort", onAbort, { once: true });
    });

const decodeImageThen = (img: HTMLImageElement, done: () => void) => {
    if (img.naturalWidth > 0 && typeof img.decode === "function") {
        void img.decode().catch(() => {}).finally(done);
    } else {
        done();
    }
};

const getNodeFontSignature = (root: HTMLElement): string => {
    const fonts = new Set<string>();
    const collect = (el: HTMLElement) => {
        const raw = el.style.fontFamily || window.getComputedStyle(el).fontFamily;
        if (raw) {
            for (const part of raw.split(",")) {
                const clean = part.replace(/["']/g, "").trim();
                if (clean) fonts.add(clean);
            }
        }
    };
    collect(root);
    for (const child of root.querySelectorAll<HTMLElement>("*")) collect(child);
    return [...fonts].toSorted().join("|");
};

/** Waits deterministically for React 19 commit, decoded `<img>` bitmaps, and paint frames (`P130`, `P144`, `P152`, `P159`). */
const waitForCaptureReady = async (node: HTMLElement, expectedSeq: number, signal?: AbortSignal): Promise<void> => {
    for (let attempt = 0; attempt < 4; attempt++) {
        await nextFrame(signal);
        if (node.firstElementChild?.getAttribute("data-capture-seq") === String(expectedSeq)) break;
    }
    assertNotAborted(signal);

    const images = Array.from(node.querySelectorAll("img"));
    if (images.length > 0) {
        await new Promise<void>((resolve, reject) => {
            const localAc = new AbortController();
            const combined = signal
                ? AbortSignal.any([signal, localAc.signal, AbortSignal.timeout(8000)])
                : AbortSignal.any([localAc.signal, AbortSignal.timeout(8000)]);
            let settled = false;
            let loaded = 0;
            const finish = (err?: unknown) => {
                if (settled) return;
                settled = true;
                localAc.abort();
                if (err !== undefined) reject(err);
                else resolve();
            };
            combined.addEventListener("abort", () => {
                if (signal?.aborted) finish(new DOMException("Export cancelled", "AbortError"));
                else finish();
            }, { once: true });

            const check = () => { if (++loaded >= images.length) finish(); };
            for (const img of images) {
                if (img.complete) decodeImageThen(img, check);
                else {
                    img.addEventListener("load", () => decodeImageThen(img, check), { once: true, signal: combined });
                    img.addEventListener("error", check, { once: true, signal: combined });
                }
            }
        });
    }
    await nextFrame(signal);
};

interface DomCaptureSession {
    capture: (
        element: React.ReactNode,
        config: {
            width: number;
            height: number;
            pixelRatio: number;
            backgroundColor: string;
            timeoutMessage: string;
            quality?: number;
            skipAutoScale?: boolean;
            style?: Record<string, string>;
            onAfterReady?: (rootEl: HTMLElement) => void;
        },
        signal?: AbortSignal
    ) => Promise<Blob | null>;
    dispose: () => void;
}

/**
 * Shared off-screen React capture session inside `#export-capture-surface`.
 * Kept isolated from `NewsCard` so Video exports never bundle Carousel templates.
 */
export const createDomCaptureSession = async (
    options: { fallbackToBody?: boolean; transparent?: boolean; signal?: AbortSignal } = {}
): Promise<DomCaptureSession> => {
    assertNotAborted(options.signal);
    const container = document.getElementById("export-capture-surface")
        ?? (options.fallbackToBody ? document.body : null);
    if (!container) throw new Error("CRITICAL_FAULT: Capture surface not found in DOM.");

    await raceWithAbortAndTimeout(document.fonts.ready, 8000, "FONT_READY_TIMEOUT", options.signal).catch((err) => {
        if (isAbortError(err)) throw err;
    });
    assertNotAborted(options.signal);
    const { createRoot } = await import("react-dom/client");
    assertNotAborted(options.signal);

    const temp = document.createElement("div");
    temp.style.cssText = `position:fixed;top:0;left:0;z-index:-9999;pointer-events:none;${options.transparent ? "background:transparent;" : ""}`;
    container.appendChild(temp);
    const root = createRoot(temp);
    const fontEmbedCache = new Map<string, string>();
    let captureSeq = 0;

    return {
        async capture(element, config, signal) {
            assertNotAborted(signal);
            const seq = ++captureSeq;
            temp.style.width = `${config.width}px`;
            temp.style.height = `${config.height}px`;
            root.render(
                <div id="export-freeze-frame" data-capture-seq={seq} style={options.transparent ? { background: "transparent" } : undefined}>
                    <style>{`#export-freeze-frame, #export-freeze-frame * { transition: none !important; animation: none !important; }`}</style>
                    {element}
                </div>
            );
            await waitForCaptureReady(temp, seq, signal);
            config.onAfterReady?.(temp);
            const fontSig = getNodeFontSignature(temp);
            let fontEmbedCSS = fontEmbedCache.get(fontSig);
            if (fontEmbedCSS === undefined) {
                fontEmbedCSS = await raceWithAbortAndTimeout(
                    getFontEmbedCSS(temp, { cacheBust: false }),
                    8000,
                    "FONT_EMBED_TIMEOUT",
                    signal
                ).catch((err) => {
                    if (isAbortError(err)) throw err;
                    return "";
                });
                assertNotAborted(signal);
                if (fontEmbedCSS) fontEmbedCache.set(fontSig, fontEmbedCSS);
            }
            return raceWithAbortAndTimeout(
                toBlob(temp, {
                    width: config.width,
                    height: config.height,
                    pixelRatio: config.pixelRatio,
                    quality: config.quality,
                    cacheBust: false,
                    fontEmbedCSS,
                    backgroundColor: config.backgroundColor,
                    skipAutoScale: config.skipAutoScale,
                    style: config.style,
                }),
                8000,
                config.timeoutMessage,
                signal
            );
        },
        dispose() {
            try { root.unmount(); }
            finally { temp.remove(); }
        },
    };
};
