import { describe, expect, it } from "vitest";
import { createDefaultDraft, createDefaultVideoDraft } from "@/types/news";
import { concatBytes, makeBox, makeHdlr } from "@/test/fixtures";
import { DraftResolver, getEffectiveSlideAsset, VideoDraftResolver } from "../dataAccessors";
import { isSafeMediaUrl } from "../domUtils";
import { getKeyframeTelemetryTint, resolveKeyframeJumpStop } from "../keyframeTelemetry";
import { getAnchorKeyword, sanitize } from "../textUtils";
import { parseMoovBuffer } from "../clientMediaInspector";
import { resolveSlashBaselineY } from "../exportMotionSprites";

describe("admin/utils Batch 5 hardened helpers", () => {
    it("DraftResolver guards out-of-bounds extraSlides holes (P126), slide-1 allow-list (P146), Slide 1 shadowing (P127), and atomic patchSlide", () => {
        const base = createDefaultDraft();
        const unchanged = DraftResolver.set("extra-heading-5", "SPARSE", base);
        expect(unchanged).toBe(base);

        const blocked = DraftResolver.set("slide-1-__proto__", "evil", base);
        expect(blocked).toBe(base);
        expect(DraftResolver.get("slide-1-constructor", base)).toBe("");

        const shadowed = {
            ...base,
            image: "/live-slide1.jpg",
            slideAssets: { 1: { image: "/stale-slide1.jpg" } },
        };
        expect(getEffectiveSlideAsset(1, shadowed).image).toBe("/live-slide1.jpg");

        const patchedS1 = DraftResolver.patchSlide(1, { image: "hero.png", imageWidth: 1920, imageHeight: 1080, imageZoom: 120 }, base);
        expect(patchedS1).toMatchObject({ image: "hero.png", imageWidth: 1920, imageZoom: 120, slideAssets: {} });
        const patchedS2 = DraftResolver.patchSlide(2, { image: "s2.png", imagePosX: 35, snapMode: "width" }, patchedS1);
        expect(patchedS2.image).toBe("hero.png");
        expect(patchedS2.slideAssets?.[2]).toEqual({ image: "s2.png", imagePosX: 35, snapMode: "width" });
    });

    it("VideoDraftResolver survives non-finite currentTime (P155)", () => {
        const draft = { ...createDefaultVideoDraft(), category: "MARKETS" };
        expect(VideoDraftResolver.get("video-category", draft, Number.NaN)).toBe("MARKETS");
    });

    it("isSafeMediaUrl enforces real HTTP hostnames and strict blob:https?:// URLs (P129/P156)", () => {
        expect(isSafeMediaUrl("https://cdn.example.com/a.mp4")).toBe(true);
        expect(isSafeMediaUrl("/api/video/ingest?id=1")).toBe(true);
        expect(isSafeMediaUrl("http://")).toBe(false);
        expect(isSafeMediaUrl("javascript:alert(1)")).toBe(false);
        expect(isSafeMediaUrl("//evil.com/x.png")).toBe(false);
        expect(isSafeMediaUrl("blob:https://studio.example.com/uuid-1", true)).toBe(true);
        expect(isSafeMediaUrl("blob:javascript:alert(1)", true)).toBe(false);
        expect(isSafeMediaUrl("blob:", true)).toBe(false);
    });

    it("keyframeTelemetry guards NaN times and wraps cleanly with findLast", () => {
        const kfs = [
            { id: "k1", time: 2, zoom: 110, posX: 50, easing: "smooth" as const },
            { id: "k2", time: 6, zoom: 130, posX: 40, easing: "snap" as const, pre: { time: 5, zoom: 110, posX: 50 } },
        ];
        expect(getKeyframeTelemetryTint(kfs, Number.NaN, "post", false)).toBe("var(--ui-text-dim)");
        expect(resolveKeyframeJumpStop(kfs, 5.5, "prev")).toEqual({ time: 5, side: "pre" });
        expect(resolveKeyframeJumpStop(kfs, 5.5, "next")).toEqual({ time: 6, side: "post" });
        expect(resolveKeyframeJumpStop(kfs, Number.NaN, "next")).toEqual({ time: 2, side: "post" });
    });

    it("textUtils extracts multiline gold highlights, handles leading/repeated spaces, and falls back cleanly on pure Urdu (P136)", () => {
        expect(getAnchorKeyword("PAKISTAN ==STATE BANK\nRATE CUT== ANNOUNCED")).toBe("state-bank-rate-cut");
        expect(getAnchorKeyword("STATE BANK ==DIGITAL TRADE== POLICY")).toBe("digital-trade");
        expect(getAnchorKeyword("   Breaking   Economic   Briefing   Today")).toBe("breaking-economic-briefing");
        expect(getAnchorKeyword("   ")).toBe("news");
        expect(getAnchorKeyword("پاکستان معیشت کی تازہ صورتحال")).toBe("news");
        expect(sanitize("  Hello — World!  ")).toBe("hello-world");
        expect(sanitize("  Karachi!! 2027--Brief ")).toBe("karachi-2027-brief");
    });

    it("parseMoovBuffer swaps tkhd dimensions for ±90° portrait iPhone/Android rotation matrices (P143)", () => {
        // Version 0 tkhd (84 bytes): matrix at offset 40 (90° rotation: a=0, b=65536, c=-65536, d=0), width=1920 at 76, height=1080 at 80
        const tkhdPayload = new Uint8Array(84);
        const tv = new DataView(tkhdPayload.buffer);
        tv.setInt32(40, 0, false);
        tv.setInt32(44, 65536, false);
        tv.setInt32(52, -65536, false);
        tv.setInt32(56, 0, false);
        tv.setUint32(76, 1920 * 65536, false);
        tv.setUint32(80, 1080 * 65536, false);

        const moov = makeBox("moov", makeBox("trak", concatBytes(makeBox("tkhd", tkhdPayload), makeBox("mdia", makeHdlr("vide")))));
        const parsed = parseMoovBuffer(moov.buffer as ArrayBuffer);
        expect(parsed?.mediaInfo.width).toBe(1080);
        expect(parsed?.mediaInfo.height).toBe(1920);
    });

    it("resolveSlashBaselineY preserves sub-pixel CSS DOM alphabetic baseline in exported slash sprites", () => {
        const r1Top = 100.3;
        const boxHeight = 23;
        const evenH = 34;
        const y1 = Math.round(r1Top + boxHeight / 2 - evenH / 2); // 95
        const boxTopY = r1Top - y1; // 5.3

        // Exact Geist 20px metrics: ascent = 20.1, descent = 5.9
        const baselineY = resolveSlashBaselineY({
            boxTopY,
            boxHeight,
            fontSizePx: 20,
            fontAscent: 20.1,
            fontDescent: 5.9,
        });
        const expectedCssBaseline = r1Top + (boxHeight - (20.1 + 5.9)) / 2 + 20.1; // 118.9
        expect(y1 + baselineY).toBeCloseTo(expectedCssBaseline, 5);

        // Fallback when fontBoundingBoxAscent/Descent are unavailable
        const fallbackBaseline = resolveSlashBaselineY({ boxTopY, boxHeight, fontSizePx: 20 });
        expect(Number.isFinite(fallbackBaseline)).toBe(true);
        expect(fallbackBaseline).toBeGreaterThan(0);
        expect(fallbackBaseline).toBeLessThan(evenH);
    });
});
