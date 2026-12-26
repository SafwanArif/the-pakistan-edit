import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, getActiveSourceCrop, getHeadingOffsetBounds, getSubtitleVerticalLayout, getVideoHeadingOffsetY } from "@/types/news";
import {
    PROGRESS_BAR_HEIGHT_PX,
    compute45FrameLayout,
    computeActiveCropMediaBox,
    computeAmbientCropInto,
    computeEffectiveVolume,
    computeFullBleedLayout,
    computeKenBurnsMul,
    computeProgressBarY,
    getInitialMediaAspect,
    getSceneInitialMediaAspect,
    hasHorizontalPanSlack,
    hasVerticalPanSlack,
    resolvePresetLayout,
    sanitizeAspect,
    shouldHide45HeadingScrim,
} from "@/components/templates/VideoCard/videoCardGeometry";

describe("videoCardGeometry — single-source framing & ambient crop parity", () => {
    const dims45 = { width: 1080, height: 1350 };
    const dims916 = { width: 1080, height: 1920 };

    it("sanitizes non-finite and non-positive aspect ratios to 16:9", () => {
        expect(sanitizeAspect(16 / 9)).toBeCloseTo(16 / 9, 6);
        expect(sanitizeAspect(0)).toBeCloseTo(16 / 9, 6);
        expect(sanitizeAspect(-1)).toBeCloseTo(16 / 9, 6);
        expect(sanitizeAspect(Number.NaN)).toBeCloseTo(16 / 9, 6);
        expect(sanitizeAspect(Number.POSITIVE_INFINITY)).toBeCloseTo(16 / 9, 6);
    });

    it("computes 4:5 Contain (0%), Fill (100%), and Punch (150%) identically in allocation & zero-alloc modes", () => {
        const contain = compute45FrameLayout(dims45, 16 / 9, { zoom: 0, posX: 50, posY: 100 });
        expect(contain.H_cont).toBeCloseTo(607.5, 4);
        expect(contain.containerH).toBeCloseTo(607.5, 4);
        expect(contain.effScale).toBeCloseTo(1.0, 5);
        expect(contain.topY).toBe(0);

        const fill = compute45FrameLayout(dims45, 16 / 9, { zoom: 100, posX: 50, posY: 50 });
        expect(fill.containerH).toBeCloseTo(1350, 4);
        expect(fill.effScale).toBeCloseTo(1350 / 607.5, 5);

        const out = { H_cont: 0, effScale: 0, containerH: 0, panX: 0, topY: 0, mediaY: 0, botInset: 0 };
        const punch = compute45FrameLayout(dims45, 16 / 9, { zoom: 150, posX: 25, posY: 50 }, 1.02, out);
        expect(punch).toBe(out);
        expect(punch.effScale).toBeCloseTo((1350 / 607.5) * 1.5 * 1.02, 5);
        expect(punch.panX).toBeGreaterThan(0);
    });

    it("applies identical Ken Burns scale for 4:5 photo scenes (eliminates P196 pause snap)", () => {
        const kb = computeKenBurnsMul(true, 5, 0, 10);
        expect(kb).toBeCloseTo(1.02, 6);
        expect(computeKenBurnsMul(false, 5, 0, 10)).toBe(1);
        expect(computeKenBurnsMul(true, Number.NaN, 0, 10)).toBe(1);

        const base = compute45FrameLayout(dims45, 16 / 9, { zoom: 0, posX: 50, posY: 100 }, 1);
        const zoomed = compute45FrameLayout(dims45, 16 / 9, { zoom: 0, posX: 50, posY: 100 }, kb);
        expect(zoomed.effScale).toBeCloseTo(base.effScale * 1.02, 6);
    });

    it("clamps ambient crop fractions strictly inside [0, 1]", () => {
        const crop = { xFrac: 0, wFrac: 1, yFrac: 0, hFrac: 1 };
        computeAmbientCropInto(dims45, 607.5, 607.5, 1, 0, crop);
        expect(crop).toEqual({ xFrac: 0, wFrac: 1, yFrac: 0, hFrac: 1 });

        computeAmbientCropInto(dims45, 607.5, 900, 2.0, 500, crop);
        expect(crop.wFrac).toBeCloseTo(0.5, 5);
        expect(crop.xFrac).toBeGreaterThanOrEqual(0);
        expect(crop.xFrac + crop.wFrac).toBeLessThanOrEqual(1.000001);
        expect(crop.hFrac).toBeGreaterThan(0);
        expect(crop.hFrac).toBeLessThanOrEqual(1);
    });

    it("computes 9:16 full-bleed cover pan and preset/caption offsets cleanly", () => {
        const fb = computeFullBleedLayout(dims916, 16 / 9, { zoom: 100, posX: 0 }, 1);
        expect(fb.coverH).toBe(1920);
        expect(fb.coverW).toBeCloseTo(1920 * (16 / 9), 4);
        expect(fb.panX).toBeGreaterThan(0);

        expect(resolvePresetLayout(true, false, "bottom")).toEqual({ justify: "flex-end", top: "160px", bottom: "115px" });
        expect(resolvePresetLayout(false, false, "bottom")).toEqual({ justify: "flex-end", top: "120px", bottom: "125px" });
        expect(resolvePresetLayout(false, true, "bottom")).toEqual({ justify: "flex-end", top: "200px", bottom: "460px" });
        expect(resolvePresetLayout(false, true, "top")).toEqual({ justify: "flex-start", top: "390px", bottom: "140px" });
        expect(getSubtitleVerticalLayout("4:5", "high").marginPx).toBe(1020);
        expect(getSubtitleVerticalLayout("9:16", "bottom").marginPx).toBe(245);
        expect(getSubtitleVerticalLayout("16:9", "middle").marginPx).toBe(215);
    });

    it("resolves initial post-rotation aspect from sourceMediaInfo and clamps effective volume (P208, P216)", () => {
        const draft = createDefaultVideoDraft();
        expect(getInitialMediaAspect(draft)).toBeCloseTo(16 / 9, 6);
        draft.sourceMediaInfo = { width: 1080, height: 1920, exactFps: 30, nominalFps: 30, isHdr: false };
        expect(getInitialMediaAspect(draft)).toBeCloseTo(9 / 16, 6);
        // Portrait 9:16 clip in 4:5 has topY === 0 so export & preview share identical top scrim visibility
        expect(compute45FrameLayout(dims45, getInitialMediaAspect(draft), { zoom: 0, posY: 50 }).topY).toBe(0);

        draft.volume = 0.6;
        expect(computeEffectiveVolume(draft, 5)).toBeCloseTo(0.6, 5);
        draft.volume = 2.5;
        expect(computeEffectiveVolume(draft, 5)).toBe(1);
    });

    it("detects horizontal pan slack accurately across aspect ratios and source orientations", () => {
        // 4:5 landscape source: locked at 0% contain, unlocked as soon as zoom > 0%
        expect(hasHorizontalPanSlack("4:5", 16 / 9, 0)).toBe(false);
        expect(hasHorizontalPanSlack("4:5", 16 / 9, 10)).toBe(true);
        // 4:5 portrait 9:16 source: locked up to 100% (fits width exactly), unlocked above 100%
        expect(hasHorizontalPanSlack("4:5", 9 / 16, 100)).toBe(false);
        expect(hasHorizontalPanSlack("4:5", 9 / 16, 110)).toBe(true);
        // 16:9 canvas with 16:9 source: locked at 100%, unlocked above 100%
        expect(hasHorizontalPanSlack("16:9", 16 / 9, 100)).toBe(false);
        expect(hasHorizontalPanSlack("16:9", 16 / 9, 105)).toBe(true);
        // 9:16 canvas with 16:9 source: unlocked even at 100% because coverW > 1080
        expect(hasHorizontalPanSlack("9:16", 16 / 9, 100)).toBe(true);
        expect(hasHorizontalPanSlack("9:16", 9 / 16, 100)).toBe(false);
    });

    it("positions the 4px progress bar at top on 9:16, directly below footage on 4:5, and docked at bottom on Fill/16:9/Outro", () => {
        expect(PROGRESS_BAR_HEIGHT_PX).toBe(4);
        expect(computeProgressBarY(true, false, false, 1920, 0, 1920)).toBe(0);
        expect(computeProgressBarY(false, false, false, 1080, 0, 1080)).toBe(1076);
        // 4:5 Contain (0%, posY 100%): directly below 607.5px footage
        expect(computeProgressBarY(false, true, false, 1350, 0, 607.5)).toBeCloseTo(607.5, 4);
        // 4:5 Contain pulled to center (posY 50%): directly below centered box
        expect(computeProgressBarY(false, true, false, 1350, 371.25, 607.5)).toBeCloseTo(978.75, 4);
        // 4:5 Fill (100%+) or posY 0% or Outro or pinned-to-canvas: auto-docks cleanly to H - 4 (1346px)
        expect(computeProgressBarY(false, true, false, 1350, 0, 1350)).toBe(1346);
        expect(computeProgressBarY(false, true, false, 1350, 742.5, 607.5)).toBe(1346);
        expect(computeProgressBarY(false, true, true, 1350, 0, 607.5)).toBe(1346);
        expect(computeProgressBarY(false, true, false, 1350, 0, 607.5, true)).toBe(1346);
    });

    it("resolves active black-bar crop aspects and un-scaled CSS crop boxes while preserving transform-origin invariants", () => {
        const draft = createDefaultVideoDraft();
        draft.sourceMediaInfo = {
            width: 1920,
            height: 1080,
            exactFps: 23.976,
            nominalFps: 24,
            isHdr: false,
            detectedCrop: { x: 0, y: 132, width: 1920, height: 816 },
        };
        expect(getActiveSourceCrop(draft)).toBeUndefined();
        expect(getInitialMediaAspect(draft)).toBeCloseTo(16 / 9, 6);

        draft.cropBlackBars = true;
        expect(getActiveSourceCrop(draft)).toEqual({ x: 0, y: 132, width: 1920, height: 816 });
        expect(getInitialMediaAspect(draft)).toBeCloseTo(1920 / 816, 6);

        // 4:5 letterbox box: target 1080x459 anchored at canvas (540, 0)
        const box45 = computeActiveCropMediaBox(0, 0, 1080, 459, 540, 0, 1920, 1080, draft.sourceMediaInfo.detectedCrop);
        expect(box45.width).toBeCloseTo(1080, 4);
        expect(box45.height).toBeCloseTo(607.5, 4);
        expect(box45.top).toBeCloseTo(-74.25, 4);
        expect(box45.left + box45.originX).toBeCloseTo(540, 4);
        expect(box45.top + box45.originY).toBeCloseTo(0, 4);

        // 9:16 Full Bleed box anchored at canvas (540, 960)
        const fb = computeFullBleedLayout(dims916, 1920 / 816, { zoom: 100, posX: 50 });
        const box916 = computeActiveCropMediaBox((1080 - fb.coverW) / 2, 0, fb.coverW, fb.coverH, 540, 960, 1920, 1080, draft.sourceMediaInfo.detectedCrop);
        expect(box916.height).toBeCloseTo(1920 * (1080 / 816), 4);
        expect(box916.top).toBeCloseTo(-(132 / 816) * 1920, 4);
        expect(box916.left + box916.originX).toBeCloseTo(540, 4);
        expect(box916.top + box916.originY).toBeCloseTo(960, 4);
    });

    it("computes vertical PAN Y offsets and detects vertical pan slack cleanly across >100% zoom and aspect ratios", () => {
        expect(hasVerticalPanSlack("4:5", 16 / 9, 100)).toBe(false);
        expect(hasVerticalPanSlack("4:5", 16 / 9, 140)).toBe(true);
        expect(hasVerticalPanSlack("9:16", 16 / 9, 100)).toBe(false);
        expect(hasVerticalPanSlack("9:16", 16 / 9, 140)).toBe(true);
        // Portrait 9:16 video inside 16:9 canvas overflows vertically even at 100% zoom
        expect(hasVerticalPanSlack("16:9", 9 / 16, 100)).toBe(true);
        expect(hasVerticalPanSlack("16:9", 16 / 9, 100)).toBe(false);

        const fbTop = computeFullBleedLayout(dims916, 16 / 9, { zoom: 150, posX: 50, panY: 0 });
        const fbCtr = computeFullBleedLayout(dims916, 16 / 9, { zoom: 150, posX: 50, panY: 50 });
        const fbBtm = computeFullBleedLayout(dims916, 16 / 9, { zoom: 150, posX: 50, panY: 100 });
        expect(fbTop.panY).toBeCloseTo(480, 4);
        expect(fbCtr.panY).toBeCloseTo(0, 4);
        expect(fbBtm.panY).toBeCloseTo(-480, 4);

        const l45Top = compute45FrameLayout(dims45, 16 / 9, { zoom: 150, posX: 50, posY: 100, panY: 0 });
        const l45Ctr = compute45FrameLayout(dims45, 16 / 9, { zoom: 150, posX: 50, posY: 100, panY: 50 });
        const l45Btm = compute45FrameLayout(dims45, 16 / 9, { zoom: 150, posX: 50, posY: 100, panY: 100 });
        expect(l45Top.mediaY).toBeCloseTo(0, 4);
        expect(l45Ctr.mediaY).toBeCloseTo(-337.5, 4);
        expect(l45Btm.mediaY).toBeCloseTo(-675, 4);
    });

    it("applies per-edge 1px cropBarTrim cleanly within source and minimum-size bounds", () => {
        const draft = createDefaultVideoDraft();
        draft.sourceMediaInfo = {
            width: 1920, height: 1080, exactFps: 24, nominalFps: 24, isHdr: false,
            detectedCrop: { x: 0, y: 132, width: 1920, height: 816 },
        };
        draft.cropBlackBars = false;
        draft.cropBarTrim = { top: 1 };
        expect(getActiveSourceCrop(draft)).toBeUndefined();

        draft.cropBlackBars = true;
        expect(getActiveSourceCrop({ ...draft, cropBarTrim: { top: 1 } })).toEqual({ x: 0, y: 133, width: 1920, height: 815 });
        expect(getActiveSourceCrop({ ...draft, cropBarTrim: { top: 1, bottom: 1 } })).toEqual({ x: 0, y: 133, width: 1920, height: 814 });
        expect(getActiveSourceCrop({ ...draft, cropBarTrim: { top: 2 } })).toEqual({ x: 0, y: 134, width: 1920, height: 814 });
        expect(getActiveSourceCrop({ ...draft, cropBarTrim: { top: 99, bottom: 99 } })).toEqual({ x: 0, y: 164, width: 1920, height: 752 });

        const pillarDraft = createDefaultVideoDraft();
        pillarDraft.cropBlackBars = true;
        pillarDraft.sourceMediaInfo = {
            width: 1920, height: 1080, exactFps: 30, nominalFps: 30, isHdr: false,
            detectedCrop: { x: 240, y: 0, width: 1440, height: 1080 },
        };
        expect(getActiveSourceCrop({ ...pillarDraft, cropBarTrim: { left: 1, right: 2 } })).toEqual({ x: 241, y: 0, width: 1437, height: 1080 });
    });

    it("applies clamped incremental vertical heading offsets cleanly across presets and aspect ratios", () => {
        // Zero offset preserves exact anchor defaults
        expect(resolvePresetLayout(true, false, "top", 0)).toEqual({ justify: "flex-start", top: "200px", bottom: "160px" });
        expect(resolvePresetLayout(true, false, "center", 0)).toEqual({ justify: "center", top: "200px", bottom: "200px" });
        expect(resolvePresetLayout(true, false, "bottom", 0)).toEqual({ justify: "flex-end", top: "160px", bottom: "115px" });

        // Positive offset shifts headings UP (+40 moves 4:5 top from 200 -> 160; bottom from 115 -> 155)
        expect(resolvePresetLayout(true, false, "top", 40)).toEqual({ justify: "flex-start", top: "160px", bottom: "160px" });
        expect(resolvePresetLayout(true, false, "center", 50)).toEqual({ justify: "center", top: "150px", bottom: "250px" });
        expect(resolvePresetLayout(true, false, "bottom", 80)).toEqual({ justify: "flex-end", top: "160px", bottom: "195px" });

        // Negative offset shifts DOWN, clamped strictly to safe-zone bounds
        expect(resolvePresetLayout(true, false, "top", -999)).toEqual({ justify: "flex-start", top: "420px", bottom: "160px" });
        expect(resolvePresetLayout(true, false, "bottom", -999)).toEqual({ justify: "flex-end", top: "160px", bottom: "70px" });
        expect(resolvePresetLayout(false, true, "top", 999)).toEqual({ justify: "flex-start", top: "250px", bottom: "140px" });

        // Draft helper guards NaN and reads per-ratio bounds cleanly
        const draft = createDefaultVideoDraft();
        draft.aspectRatio = "4:5";
        draft.headingPresets = { "4:5": "bottom", "9:16": "center" };
        draft.headingOffsetYByRatio = { "4:5": 500, "9:16": -50 };
        expect(getVideoHeadingOffsetY(draft, "4:5")).toBe(getHeadingOffsetBounds("4:5", "bottom").max);
        expect(getVideoHeadingOffsetY(draft, "9:16")).toBe(-50);
        expect(getVideoHeadingOffsetY({ ...draft, headingOffsetYByRatio: { "4:5": Number.NaN } }, "4:5")).toBe(0);
    });

    it("matches FFmpeg portrait 9:16 cover panY slack in 4:5 and clamps non-finite/out-of-range framing inputs", () => {
        // Portrait 9:16 in 4:5 has coverH=1920 > containerH=1350, so panY slack exists even at zoom=100%
        expect(hasVerticalPanSlack("4:5", 9 / 16, 100)).toBe(true);
        const pTop = compute45FrameLayout(dims45, 9 / 16, { zoom: 100, posX: -50, posY: 50, panY: 0 });
        const pBtm = compute45FrameLayout(dims45, 9 / 16, { zoom: 100, posX: 150, posY: 50, panY: 100 });
        expect(pTop.mediaY).toBeCloseTo(0, 4);
        expect(pBtm.mediaY).toBeCloseTo(-(1920 - 1350), 4);
        // Full-bleed clamps zoom to [0, 200] and posX to [0, 100]
        const clamped = computeFullBleedLayout(dims916, 16 / 9, { zoom: Number.NaN, posX: 250, panY: 50 });
        expect(Number.isFinite(clamped.finalScale)).toBe(true);
        expect(clamped.finalScale).toBe(1);
        expect(clamped.panX).toBeCloseTo(computeFullBleedLayout(dims916, 16 / 9, { zoom: 100, posX: 100, panY: 50 }).panX, 4);
        // computeActiveCropMediaBox ignores non-finite crop metrics
        const safeBox = computeActiveCropMediaBox(0, 0, 100, 100, 50, 50, Number.NaN, 100, { x: 0, y: 0, width: 50, height: 50 });
        expect(safeBox).toEqual({ left: 0, top: 0, width: 100, height: 100, originX: 50, originY: 50 });
    });

    it("shouldHide45HeadingScrim suppresses only 4:5 SOFT letterboxed top/bottom zones", () => {
        // OFF always hides regardless of ratio/bar height
        expect(shouldHide45HeadingScrim(false, "off", "bottom", 0, 0, 0)).toBe(true);
        expect(shouldHide45HeadingScrim(true, "off", "center", 0, 400, 400)).toBe(true);
        // Non-4:5 and CENTER never suppress
        expect(shouldHide45HeadingScrim(false, "soft", "bottom", 0, 0, 600)).toBe(false);
        expect(shouldHide45HeadingScrim(true, "soft", "center", 0, 400, 400)).toBe(false);
        // DEEP always renders even over deep letterbox bars
        expect(shouldHide45HeadingScrim(true, "deep", "bottom", 0, 0, 500)).toBe(false);
        expect(shouldHide45HeadingScrim(true, "deep", "top", 0, 500, 0)).toBe(false);
        // 4:5 full-bleed bottom/top keep SOFT scrim visible
        expect(shouldHide45HeadingScrim(true, "soft", "bottom", 0, 0, 0)).toBe(false);
        expect(shouldHide45HeadingScrim(true, "soft", "top", 0, 0, 0)).toBe(false);
        // 4:5 letterbox >= 340px suppresses SOFT scrim unless offsetY pushes headline toward footage
        expect(shouldHide45HeadingScrim(true, "soft", "bottom", 0, 0, 340)).toBe(true);
        expect(shouldHide45HeadingScrim(true, "soft", "bottom", 40, 0, 360)).toBe(false);
        expect(shouldHide45HeadingScrim(true, "soft", "bottom", 40, 0, 380)).toBe(true);
        expect(shouldHide45HeadingScrim(true, "soft", "top", 0, 340, 0)).toBe(true);
        expect(shouldHide45HeadingScrim(true, "soft", "top", -40, 360, 0)).toBe(false);
        expect(shouldHide45HeadingScrim(true, "soft", "top", -40, 380, 0)).toBe(true);
    });

    it("getSceneInitialMediaAspect prefers custom/linked scene dimensions over master media", () => {
        const draft = createDefaultVideoDraft();
        draft.videoUrl = "/api/video/ingest?id=master.mp4";
        draft.sourceMediaInfo = { width: 1920, height: 1080, exactFps: 30, nominalFps: 30, isHdr: false };
        draft.cropBlackBars = true;
        draft.sourceMediaInfo.detectedCrop = { x: 0, y: 132, width: 1920, height: 816 };

        expect(getSceneInitialMediaAspect(draft, { mediaUrl: undefined })).toBeCloseTo(1920 / 816, 5);
        expect(getSceneInitialMediaAspect(draft, { mediaUrl: "/api/video/ingest?id=custom.mp4" }, { mediaWidth: 1080, mediaHeight: 1920 })).toBeCloseTo(9 / 16, 5);
        expect(getSceneInitialMediaAspect(draft, { mediaUrl: "/api/video/ingest?id=custom.mp4", linkedScene: { mediaWidth: 1080, mediaHeight: 1350 } })).toBeCloseTo(4 / 5, 5);
        expect(getSceneInitialMediaAspect(draft, { mediaUrl: "/api/video/ingest?id=custom.mp4" })).toBeCloseTo(16 / 9, 5);
    });
});
