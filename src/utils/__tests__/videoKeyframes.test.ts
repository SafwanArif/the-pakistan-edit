import { describe, expect, it } from "vitest";
import { applyScenesWithRipple, createDefaultVideoDraft, interpolateKeyframe, rippleKeyframesForScenes, type VideoDraft, type VideoKeyframe } from "../../types/news";
import {
    findParkedKeyframe,
    KEYFRAMES_JSON_SCHEMA,
    KEYFRAMES_JSON_VERSION,
    parseKeyframesJson,
    serializeKeyframesJson,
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
        expect(findParkedKeyframe(kfs, 5.6)).toEqual({ index: 0, inferredSide: "pre" });
        expect(findParkedKeyframe(kfs, 5.99)).toEqual({ index: 0, inferredSide: "post" });
        expect(findParkedKeyframe(kfs, 6.2)).toEqual({ index: -1, inferredSide: null });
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

    it("ripples Story keyframes & snap PRE times cleanly when inserting or deleting a Re-Hook or resizing Hook", () => {
        const baseScenes = [
            { id: "scene-1", title: "Hook", duration: 7.5 },
            { id: "scene-2", title: "Story", duration: 50 },
        ];
        const baseKfs: VideoKeyframe[] = [
            { id: "kf-hook", time: 3.0, zoom: 120, posX: 50, easing: "smooth" },
            { id: "kf-cut", time: 7.5, zoom: 140, posX: 40, easing: "snap", pre: { zoom: 120, posX: 50 } },
            { id: "kf-story", time: 12.5, zoom: 100, posX: 50, easing: "snap", pre: { time: 7.5, zoom: 140, posX: 40 } },
        ];
        const baseDraft = { ...makeDraft(baseKfs), scenes: baseScenes };

        // 1. Insert 2.5s Re-Hook after 7.5s Hook -> Hook kf stays 3.0s; Story boundary & interior + PRE shift +2.5s
        const withRehookScenes = [
            baseScenes[0]!,
            { id: "rehook-1", title: "Re-Hook", duration: 2.5, shareHookText: true },
            baseScenes[1]!,
        ];
        const withRehook = applyScenesWithRipple(baseDraft, withRehookScenes);
        expect(withRehook.keyframes?.map((k) => k.time)).toEqual([3.0, 10.0, 15.0]);
        expect(withRehook.keyframes?.[2]?.easing === "snap" && withRehook.keyframes[2].pre?.time).toBe(10.0);

        // 2. Deleting Re-Hook drops keyframes inside Re-Hook, collapses cross-scene PRE onto 7.5s, shifts Story back -2.5s
        const editedWithRehook: VideoKeyframe[] = [
            { id: "kf-hook", time: 3.0, zoom: 120, posX: 50, easing: "smooth" },
            { id: "kf-in-rehook", time: 8.5, zoom: 160, posX: 60, easing: "smooth" },
            { id: "kf-story-cross", time: 11.5, zoom: 110, posX: 50, easing: "snap", pre: { time: 9.0, zoom: 160, posX: 60 } },
            { id: "kf-story", time: 15.0, zoom: 100, posX: 50, easing: "snap", pre: { time: 12.5, zoom: 110, posX: 50 } },
        ];
        const afterDelete = applyScenesWithRipple({ ...withRehook, keyframes: editedWithRehook }, baseScenes);
        expect(afterDelete.keyframes?.map((k) => k.id)).toEqual(["kf-hook", "kf-story-cross", "kf-story"]);
        expect(afterDelete.keyframes?.map((k) => k.time)).toEqual([3.0, 9.0, 12.5]);
        expect(afterDelete.keyframes?.[1]?.easing === "snap" && afterDelete.keyframes[1].pre?.time).toBe(7.5);
        expect(afterDelete.keyframes?.[2]?.easing === "snap" && afterDelete.keyframes[2].pre?.time).toBe(10.0);

        // 3. Resizing Hook (7.5s -> 4.0s) shifts Story keyframes -3.5s and clamps Hook keyframes past 4.0s
        const clampedHookDraft = {
            ...baseDraft,
            keyframes: [
                { id: "kf-late-hook", time: 6.0, zoom: 120, posX: 50, easing: "smooth" as const },
                ...baseKfs.slice(1),
            ],
        };
        const resized = applyScenesWithRipple(clampedHookDraft, [
            { id: "scene-1", title: "Hook", duration: 4.0 },
            { id: "scene-2", title: "Story", duration: 50 },
        ]);
        expect(resized.keyframes?.map((k) => k.time)).toEqual([4.0, 4.0, 9.0]);

        // 4. Non-timing scene edit preserves keyframes array reference (zero churn)
        const renamedScenes = baseScenes.map((s, i) => (i === 0 ? { ...s, title: "NEW HOOK" } : s));
        expect(rippleKeyframesForScenes(baseKfs, baseScenes, renamedScenes)).toBe(baseKfs);
    });

    it("serializes and strictly validates reusable keyframe .JSON files across ratios & edge cases", () => {
        const kfs: VideoKeyframe[] = [
            { id: "old-1", time: 2.5, zoom: 0, posX: 50, posY: 60, easing: "smooth" },
            { id: "old-2", time: 6.0, zoom: 120, posX: 40, panY: 35, easing: "snap", pre: { time: 5.2, zoom: 25, posX: 50, posY: 50 } },
        ];
        const draft45: VideoDraft = { ...makeDraft(kfs), aspectRatio: "4:5" };
        const json = serializeKeyframesJson(draft45);
        const doc = JSON.parse(json);
        expect(doc.schema).toBe(KEYFRAMES_JSON_SCHEMA);
        expect(doc.version).toBe(KEYFRAMES_JSON_VERSION);

        // Round-trip into 4:5 succeeds with fresh kf- IDs
        const ok45 = parseKeyframesJson(json, { aspectRatio: "4:5", maxDuration: 6.0 });
        expect(ok45.ok).toBe(true);
        if (ok45.ok) {
            expect(ok45.keyframes).toHaveLength(2);
            expect(ok45.keyframes[0]?.id).toMatch(/^kf-/);
            expect(ok45.keyframes[0]?.id).not.toBe("old-1");
            expect(ok45.warnings).toHaveLength(0);
        }

        // Importing bare array slightly over maxDuration (<= +0.05s) clamps cleanly
        const bareClamped = parseKeyframesJson(
            JSON.stringify([{ time: 6.03, zoom: 130, posX: 50 }]),
            { aspectRatio: "9:16", maxDuration: 6.0 }
        );
        expect(bareClamped.ok).toBe(true);
        if (bareClamped.ok) expect(bareClamped.keyframes[0]?.time).toBe(6.0);

        // Aspect ratio mismatch warning (when zooms are valid 100..200)
        const src916 = serializeKeyframesJson({
            aspectRatio: "9:16",
            keyframes: [{ id: "k9", time: 1.5, zoom: 120, posX: 50, easing: "smooth" }],
        });
        const warnRes = parseKeyframesJson(src916, { aspectRatio: "16:9", maxDuration: 10 });
        expect(warnRes.ok).toBe(true);
        if (warnRes.ok) expect(warnRes.warnings[0]).toContain("9:16");

        // Reject invalid syntax, wrong schema/version, proto keys, unknown panX, zoom<100 on 9:16, pre on smooth, duplicate time, pre > post
        expect(parseKeyframesJson("{bad json", { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson(JSON.stringify({ schema: "other", version: 1, keyframes: [{ time: 1, zoom: 100, posX: 50 }] }), { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson(JSON.stringify({ schema: KEYFRAMES_JSON_SCHEMA, version: 99, keyframes: [{ time: 1, zoom: 100, posX: 50 }] }), { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson('[{"time":1,"zoom":100,"posX":50,"__proto__":{"x":1}}]', { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson('[{"time":1,"zoom":100,"posX":50,"panX":10}]', { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson('[{"time":1,"zoom":50,"posX":50}]', { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson('[{"time":1,"zoom":110,"posX":50,"easing":"smooth","pre":{"zoom":100,"posX":50}}]', { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson('[{"time":2,"zoom":110,"posX":50},{"time":2.0004,"zoom":120,"posX":50}]', { aspectRatio: "9:16" }).ok).toBe(false);
        expect(parseKeyframesJson('[{"time":2,"zoom":110,"posX":50,"easing":"snap","pre":{"time":2.5,"zoom":100,"posX":50}}]', { aspectRatio: "9:16" }).ok).toBe(false);
    });
});
