import JSZip from "jszip";
import { getSlideCount, type Draft } from "@/types/carousel";
import { downloadBlob } from "@/utils/downloadBlob";
import { OMNI_CONFIG, type Platform } from "@/config/omnichannel";
import { NewsCard } from "@/components/templates/NewsCard/index";
import { sanitize, getAnchorKeyword } from "./textUtils";
import { createDomCaptureSession } from "./domCaptureSession";
import {
    assertNotAborted,
    setExportStatus,
    type ExportStatusCallback,
} from "./exportStatus";

/** Deterministic multi-platform Carousel PNG bundle exporter (`pixelRatio: 2`, cached fonts). */
export const runExportEngine = async (draft: Draft, onStatus: ExportStatusCallback, signal?: AbortSignal) => {
    assertNotAborted(signal);
    setExportStatus(onStatus, { status: "Initialising Institutional Pipeline...", percent: 2 });

    const totalSlides = getSlideCount(draft);
    const platforms: Platform[] = ["tiktok", "instagram", "square"];
    const zip = new JSZip();

    const anchorKW = getAnchorKeyword(draft.headline || draft.category || "");
    const brandTag = "the-pakistan-edit";
    zip.file("seo-metadata.txt", `THE PAKISTAN EDIT - SEO BUNDLE\n\nANCHOR: ${anchorKW}\nTAG: ${brandTag}`);

    let count = 0;
    const total = platforms.length * totalSlides;
    const session = await createDomCaptureSession({ signal });

    try {
        for (const p of platforms) {
            for (let s = 1; s <= totalSlides; s++) {
                assertNotAborted(signal);
                const pct = Math.min(92, Math.round((count / Math.max(1, total)) * 90) + 2);
                setExportStatus(onStatus, { status: `Rendering ${p} Slide ${s}...`, percent: pct, detail: `${++count} / ${total} frames` });

                const blob = await session.capture(
                    <NewsCard draft={draft} step={s} platform={p} />,
                    {
                        width: OMNI_CONFIG[p].width,
                        height: OMNI_CONFIG[p].height,
                        pixelRatio: 2,
                        backgroundColor: "#050505",
                        style: { transform: "none", transition: "none" },
                        timeoutMessage: `RENDER_TIMEOUT: ${p} Slide ${s} timed out after 8s.`,
                    },
                    signal
                );
                assertNotAborted(signal);
                if (!blob || blob.size < 1000) throw new Error(`RENDER_FAULT: Captured blank output for ${p} Slide ${s}.`);

                const platformCode = p === "instagram" ? "IG" : p === "square" ? "FB" : "TT";
                const slideAnchor = s === 1 ? anchorKW : s === 2 ? sanitize(draft.category) : sanitize(draft.extraSlides?.[s - 3]?.heading || "angle");
                const stem = [platformCode + String(s), brandTag, anchorKW, slideAnchor]
                    .filter(Boolean)
                    .join("-")
                    .substring(0, 146)
                    .replace(/-+$/, "");
                zip.file(`${stem}.png`, blob);
            }
        }
    } finally {
        session.dispose();
    }

    assertNotAborted(signal);
    setExportStatus(onStatus, { status: "Packaging Institutional Bundle...", percent: 95 });
    const content = await zip.generateAsync({ type: "blob" });
    assertNotAborted(signal);
    const headlineSlug = sanitize((draft.headline || "").split(" ").slice(0, 5).join("-")) || anchorKW;
    downloadBlob(content, `TPE-${headlineSlug}.zip`);
    setExportStatus(onStatus, { status: "Complete! 🎉", percent: 100 }, 3000);
};
