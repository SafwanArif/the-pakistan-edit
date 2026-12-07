import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, interpolateKeyframe, type VideoDraft, type VideoKeyframe } from "../../types/news";
import {
    findParkedKeyframe,
    toggleKeyframeEasing,
    updateKeyframeFraming,
    updateKeyframeTime,
    upsertKeyframe,
} from "../videoKeyframes";

const makeDraft = (keyframes: VideoKeyframe[] = []): VideoDraft => ({
    ...createDefaultVideoDraft(),
    sourceFps: 25,
    keyframes,
});

describe("videoKeyframes pure mutation engine", () => {
    it("auto-infers PRE vs POST side when parked on a split SNAP keyframe", () => {
        const kfs: VideoKeyframe[] = [
            { id: "k1", time: 6.0, zoom: 140, posX: 60, easing: "snap", pre: { time: 5.2, zoom: 100, posX: 50 } },
        ];
        expect(findParkedKeyframe(kfs, 5.21)).toEqual({ index: 0, inferredSide: "pre" });
        expect(findParkedKeyframe(kfs, 5.99)).toEqual({ index: 0, inferredSide: "post" });
        expect(findParkedKeyframe(kfs, 2.0)).toEqual({ index: -1, inferredSide: null });
    });

    it("deduplicates frame-snapped timestamp collisions instead of inserting duplicate keyframes", () => {
        const draft = makeDraft([{ id: "k1", time: 2.0, zoom: 110, posX: 50, easing: "smooth" }]);
        // activeDisplayTime 2.01 snaps to 2.00 @ 25fps even if caller passes existingIndex = -1
        const { keyframes } = upsertKeyframe(draft, {
            activeDisplayTime: 2.01,
            existingIndex: -1,
            effectiveEditSide: "post",
            activeFraming: { zoom: 150, posX: 30, posY: 100 },
            isLetterboxActive: false,
            kind: "smooth",
        });
        expect(keyframes).toHaveLength(1);
        expect(keyframes[0]?.zoom).toBe(150);
        expect(keyframes[0]?.posX).toBe(30);
    });

    it("initializes pre framing cleanly when toggling GLIDE -> SNAP and clears pre on SNAP -> GLIDE", () => {
        const draft = makeDraft([{ id: "k1", time: 3.0, zoom: 135, posX: 25, easing: "smooth" }]);
        const snapped = toggleKeyframeEasing(draft, 0)!;
        expect(snapped[0]?.easing).toBe("snap");
        expect(snapped[0]?.pre).toEqual({ zoom: 135, posX: 25, posY: undefined });

        const glided = toggleKeyframeEasing(makeDraft(snapped), 0)!;
        expect(glided[0]?.easing).toBe("smooth");
        expect(glided[0]?.pre).toBeUndefined();
    });

    it("clamps SNAP PRE time strictly between the previous keyframe and its own POST time", () => {
        const draft = makeDraft([
            { id: "k1", time: 4.0, zoom: 110, posX: 50, easing: "smooth" },
            { id: "k2", time: 8.0, zoom: 160, posX: 70, easing: "snap", pre: { time: 7.5, zoom: 110, posX: 50 } },
        ]);
        const clampedLow = updateKeyframeTime(draft, {
            existingIndex: 1,
            nextRawTime: 2.0,
            side: "pre",
            duration: 30,
            defaultFraming: { zoom: 100, posX: 50, posY: 100 },
        });
        expect(clampedLow?.seekTime).toBe(4.0);
        expect(clampedLow?.keyframes[1]?.pre?.time).toBe(4.0);

        const clampedHigh = updateKeyframeTime(draft, {
            existingIndex: 1,
            nextRawTime: 10.0,
            side: "pre",
            duration: 30,
            defaultFraming: { zoom: 100, posX: 50, posY: 100 },
        });
        expect(clampedHigh?.seekTime).toBe(8.0);
    });

    it("updates PRE and POST framing independently on a SNAP keyframe", () => {
        const draft = makeDraft([
            { id: "k1", time: 4.0, zoom: 150, posX: 75, easing: "snap", pre: { zoom: 100, posX: 50 } },
        ]);
        const updatedPre = updateKeyframeFraming(draft, {
            existingIndex: 0,
            effectiveEditSide: "pre",
            field: "posX",
            val: 20,
            activeFraming: { zoom: 100, posX: 50, posY: 100 },
            defaultFraming: { zoom: 100, posX: 50, posY: 100 },
            isTopBox45: false,
            isLetterboxActive: false,
        });
        expect(updatedPre?.[0]?.pre?.posX).toBe(20);
        expect(updatedPre?.[0]?.posX).toBe(75);
    });

    it("defaults newly inserted SNAP keyframes to POST and keeps PRE/POST independent even when initially equal", () => {
        const draft = makeDraft([]);
        const inserted = upsertKeyframe(draft, {
            activeDisplayTime: 4.0,
            existingIndex: -1,
            effectiveEditSide: "post",
            activeFraming: { zoom: 100, posX: 50, posY: 100 },
            isLetterboxActive: false,
            kind: "snap",
        });
        expect(inserted.nextEditSide).toBe("post");

        // Editing PRE when PRE === POST must NOT silently overwrite POST
        const editedPre = updateKeyframeFraming(makeDraft(inserted.keyframes), {
            existingIndex: 0,
            effectiveEditSide: "pre",
            field: "zoom",
            val: 140,
            activeFraming: { zoom: 100, posX: 50, posY: 100 },
            defaultFraming: { zoom: 100, posX: 50, posY: 100 },
            isTopBox45: false,
            isLetterboxActive: false,
        });
        expect(editedPre?.[0]?.easing === "snap" && editedPre[0].pre?.zoom).toBe(140);
        expect(editedPre?.[0]?.zoom).toBe(100);
    });

    it("glides default -> PRE on a split first SNAP keyframe while holding unsplit first SNAP from t=0", () => {
        const fb = { zoom: 100, posX: 50, posY: 100 };
        const splitFirst: VideoKeyframe[] = [
            { id: "k1", time: 10, zoom: 180, posX: 80, easing: "snap", pre: { time: 4, zoom: 140, posX: 60 } },
        ];
        expect(interpolateKeyframe(splitFirst, 0, fb).zoom).toBeCloseTo(100, 4);
        expect(interpolateKeyframe(splitFirst, 2, fb).zoom).toBeCloseTo(120, 4);
        expect(interpolateKeyframe(splitFirst, 6, fb).zoom).toBeCloseTo(140, 4);
        expect(interpolateKeyframe(splitFirst, 10, fb).zoom).toBeCloseTo(180, 4);

        const unsplitFirst: VideoKeyframe[] = [
            { id: "k1", time: 10, zoom: 180, posX: 80, easing: "snap", pre: { zoom: 140, posX: 60 } },
        ];
        expect(interpolateKeyframe(unsplitFirst, 0, fb).zoom).toBeCloseTo(140, 4);
        expect(interpolateKeyframe(unsplitFirst, 6, fb).zoom).toBeCloseTo(140, 4);
    });

    it("snaps inserted and quantized keyframes onto native media frames across clip offsets", () => {
        const offsetDraft: VideoDraft = {
            ...createDefaultVideoDraft(),
            sourceFps: 25,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 10.02 },
                { id: "scene-2", title: "Story", duration: 20 },
            ],
            keyframes: [],
        };
        // Timeline t=0.01 -> media 10.03s -> snaps to 25fps media frame 10.04s -> timeline 0.02s
        const inserted = upsertKeyframe(offsetDraft, {
            activeDisplayTime: 0.01,
            existingIndex: -1,
            effectiveEditSide: "post",
            activeFraming: { zoom: 120, posX: 50, posY: 100 },
            isLetterboxActive: false,
            kind: "smooth",
        });
        expect(inserted.keyframes[0]?.time).toBeCloseTo(0.02, 6);

        const nudged = updateKeyframeTime({ ...offsetDraft, keyframes: inserted.keyframes }, {
            existingIndex: 0,
            nextRawTime: 0.055,
            side: "post",
            quantizeToFrame: true,
            duration: 24,
            defaultFraming: { zoom: 100, posX: 50, posY: 100 },
        });
        // Timeline 0.055 -> media 10.075s -> snaps to media 10.08s -> timeline 0.06s
        expect(nudged?.seekTime).toBeCloseTo(0.06, 6);
    });
});
