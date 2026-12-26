import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeHydratedVideoDraft, probeVideoMetadata, resetClipBoundFields } from "../../utils/videoIngestHelpers";
import {
    VIDEO_HISTORY_LIMIT,
    createInitialVideoHistory,
    describeVideoDraftDiff,
    pushVideoHistoryEntry,
    revertSingleHistoryEdit,
    toVideoHistorySnapshot,
    type VideoHistoryState,
} from "../../utils/videoHistory";
import { mergeTransientClipData } from "../useVideoDraftState";
import { createDefaultVideoDraft, getDefaultVideoFraming, getVideoHeadingPreset } from "@/types/news";
import { GET as healthGet } from "@/app/api/health/route";
import { POST as ingestPost } from "@/app/api/video/ingest/route";

describe("video aspect ratio presets", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("migrates saved square video drafts to the 16:9 preset", () => {
        const draft = normalizeHydratedVideoDraft({ aspectRatio: "1:1" });

        expect(draft.aspectRatio).toBe("16:9");
    });

    it("detects landscape source video as 16:9", async () => {
        const video = {
            preload: "",
            videoWidth: 1920,
            videoHeight: 1080,
            duration: 12,
            onloadedmetadata: null as (() => void) | null,
            onerror: null as (() => void) | null,
            removeAttribute: vi.fn(),
            load: vi.fn(),
            src: "",
        };
        vi.stubGlobal("document", { createElement: () => video });

        const result = probeVideoMetadata("landscape.mp4");
        video.onloadedmetadata?.();

        await expect(result).resolves.toMatchObject({ aspectRatio: "16:9", duration: 12 });
    });

    it("resolves heading placement per ratio and falls back to the legacy preset", () => {
        const draft = {
            headlinePreset: "bottom" as const,
            headingPresets: {
                "9:16": "top" as const,
                "4:5": "center" as const,
            },
        };

        expect(getVideoHeadingPreset(draft, "9:16")).toBe("top");
        expect(getVideoHeadingPreset(draft, "4:5")).toBe("center");
        expect(getVideoHeadingPreset(draft, "16:9")).toBe("bottom");
    });

    it("keeps default framing independent per ratio and migrates legacy framing to the active ratio", () => {
        const draft = normalizeHydratedVideoDraft({
            aspectRatio: "9:16",
            zoom: 135,
            posX: 40,
            posY: 100,
            defaultFramingByRatio: {
                "9:16": { zoom: 135, posX: 40, posY: 100 },
                "4:5": { zoom: 25, posX: 60, posY: 35 },
            },
        });

        expect(getDefaultVideoFraming(draft, "9:16")).toEqual({ zoom: 135, posX: 40, posY: 100 });
        expect(getDefaultVideoFraming(draft, "4:5")).toEqual({ zoom: 25, posX: 60, posY: 35 });
        expect(getDefaultVideoFraming(draft, "16:9")).toEqual({ zoom: 100, posX: 50, posY: 100 });

        const legacyDraft = normalizeHydratedVideoDraft({
            aspectRatio: "4:5",
            zoom: 25,
            posX: 60,
            posY: 35,
        });
        expect(getDefaultVideoFraming(legacyDraft, "4:5")).toEqual({ zoom: 25, posX: 60, posY: 35 });
        expect(getDefaultVideoFraming(legacyDraft, "9:16")).toEqual({ zoom: 100, posX: 50, posY: 100 });
    });

    it("strips dead ephemeral blob: URLs from scene media overrides during hydration", () => {
        const draft = normalizeHydratedVideoDraft({
            scenes: [
                { id: "scene-1", title: "Hook", subtitle: "", duration: 4 },
                { id: "scene-2", title: "Story", subtitle: "", duration: 20, mediaUrl: "blob:http://localhost:3000/dead", mediaType: "image", mediaName: "dead.png" },
                { id: "scene-3", title: "Keep", subtitle: "", duration: 10, mediaUrl: "/api/video/ingest?id=media-1.mp4", mediaType: "video" },
            ],
        });
        expect(draft.scenes[1]?.mediaUrl).toBeUndefined();
        expect(draft.scenes[1]?.mediaType).toBe("video");
        expect(draft.scenes[2]?.mediaUrl).toBe("/api/video/ingest?id=media-1.mp4");
    });

    it("resetClipBoundFields wipes stale subtitles, keyframes, star cues, and master offsets while keeping copy and framing defaults", () => {
        const dirty = {
            ...createDefaultVideoDraft(),
            category: "ECONOMY",
            headline: "KEEP THIS HEADLINE",
            defaultFramingByRatio: { "9:16": { zoom: 120, posX: 40, posY: 100 } },
            subtitles: [{ id: "s1", start: 0, end: 2, text: "Old speech" }],
            keyframes: [{ id: "k1", time: 5, zoom: 140, posX: 60, easing: "smooth" as const }],
            starCues: [{ id: "st1", time: 12 }],
            sourceFps: 25,
            sourceFrameLogUrl: "/api/video/ingest?frameIndex=old",
            scenes: [
                { id: "scene-1", title: "Hook", subtitle: "Sub", duration: 4, clipStartOffset: 18.5 },
                { id: "scene-2", title: "Story", subtitle: "Body", duration: 40, clipStartOffset: 24.0 },
                { id: "scene-3", title: "Custom", subtitle: "B-roll", duration: 10, mediaUrl: "https://cdn.example/broll.mp4", clipStartOffset: 3.0 },
            ],
        };
        const cleaned = resetClipBoundFields(dirty);
        expect(cleaned.category).toBe("ECONOMY");
        expect(cleaned.headline).toBe("KEEP THIS HEADLINE");
        expect(cleaned.defaultFramingByRatio).toEqual({ "9:16": { zoom: 120, posX: 40, posY: 100 } });
        expect(cleaned.subtitles).toEqual([]);
        expect(cleaned.keyframes).toEqual([]);
        expect(cleaned.starCues).toBeUndefined();
        expect(cleaned.sourceFps).toBeUndefined();
        expect(cleaned.scenes[0]?.clipStartOffset).toBeUndefined();
        expect(cleaned.scenes[1]?.clipStartOffset).toBeUndefined();
        expect(cleaned.scenes[2]?.clipStartOffset).toBe(3.0);
    });

    it("exposes serverless capability flags and short-circuits /api/video/ingest POST with 501 on Vercel", async () => {
        const prevVercel = process.env.VERCEL;
        try {
            process.env.VERCEL = "1";
            const healthRes = await healthGet();
            const healthBody = await healthRes.json() as { capabilities?: { localIngest?: boolean } };
            expect(healthBody.capabilities?.localIngest).toBe(false);

            const ingestRes = await ingestPost(new Request("http://localhost/api/video/ingest", { method: "POST" }));
            expect(ingestRes.status).toBe(501);

            delete process.env.VERCEL;
            const localHealth = await (await healthGet()).json() as { capabilities?: { localIngest?: boolean } };
            expect(localHealth.capabilities?.localIngest).toBe(true);
        } finally {
            if (prevVercel === undefined) delete process.env.VERCEL;
            else process.env.VERCEL = prevVercel;
        }
    });

    it("strips transient frame indices in Video history snapshots, dedups, truncates redo branch, and caps at 20 entries", () => {
        const base = createDefaultVideoDraft();
        const withHeavyIndex = {
            ...base,
            headline: "Step 1",
            sourceKeyframeTimes: [0, 2, 4],
            sourceFrameIndex: {
                mediaUrl: "/api/video/ingest?id=media-1.mp4",
                fps: 30,
                nominalFps: 30,
                startTime: 0,
                duration: 60,
                frameCount: 1800,
                cfr: true,
                keyframes: [0, 60],
                pts: [0, 0.033],
            },
        };
        const snap = toVideoHistorySnapshot(withHeavyIndex);
        expect(snap.sourceFrameIndex).toBeUndefined();
        expect(snap.sourceKeyframeTimes).toBeUndefined();
        expect(snap.headline).toBe("Step 1");

        let state: VideoHistoryState = createInitialVideoHistory(base, 0);
        state = pushVideoHistoryEntry(state, withHeavyIndex);
        expect(state.index).toBe(1);
        expect(state.entries[1]?.label).toBe("Headline edited");
        // Equivalent transient update deduplicates cleanly
        expect(pushVideoHistoryEntry(state, { ...withHeavyIndex, sourceKeyframeTimes: [0] })).toBe(state);

        // Truncates redo tail when branching from earlier index
        const branched = pushVideoHistoryEntry({ entries: state.entries, index: 0 }, { ...base, headline: "Branched" });
        expect(branched.entries.map((d) => d.snapshot.headline)).toEqual([base.headline, "Branched"]);

        // Caps strictly at VIDEO_HISTORY_LIMIT (20)
        for (let i = 0; i < VIDEO_HISTORY_LIMIT + 5; i++) {
            state = pushVideoHistoryEntry(state, { ...base, headline: `Edit ${i}` });
        }
        expect(state.entries).toHaveLength(VIDEO_HISTORY_LIMIT);
        expect(state.index).toBe(VIDEO_HISTORY_LIMIT - 1);
    });

    it("labels edits clearly and selectively reverts one individual edit without undoing later work", () => {
        const d0 = createDefaultVideoDraft();
        const d1 = { ...d0, headline: "Breaking update" };
        const d2 = {
            ...d1,
            keyframes: [{ id: "kf-1", time: 5, zoom: 130, posX: 60, easing: "snap" as const }],
        };
        const d3 = { ...d2, outroDuration: 8 };
        const d4 = {
            ...d3,
            scenes: d3.scenes.map((s, i) => (i === 0 ? { ...s, duration: 6 } : s)),
        };
        const d5 = {
            ...d4,
            aspectRatio: "4:5" as const,
            defaultFramingByRatio: {
                ...d4.defaultFramingByRatio,
                "4:5": { zoom: 40, posX: 55, posY: 80 },
            },
            scenes: d4.scenes.map((s, i) => (i === 0 ? { ...s, title: "Edited Hook Title" } : s)),
        };
        const d6 = {
            ...d5,
            defaultFramingByRatio: {
                ...d5.defaultFramingByRatio,
                "9:16": { zoom: 125, posX: 45, posY: 100 },
            },
        };

        expect(describeVideoDraftDiff(d0, d1)).toBe("Headline edited");
        expect(describeVideoDraftDiff(d1, d2)).toBe("Keyframe added @ 00:05.0");
        expect(describeVideoDraftDiff(d2, d3)).toBe("Outro duration → 8s");
        expect(describeVideoDraftDiff(d3, d4)).toBe("01. HOOK duration → 6s");
        expect(describeVideoDraftDiff(d4, d5)).toBe("Aspect ratio → 4:5");

        // Revert ONLY the keyframe addition (d1 -> d2) against latest d6: later edits must survive!
        const withoutKf1 = revertSingleHistoryEdit(d6, d1, d2);
        expect(withoutKf1.keyframes).toEqual([]);
        expect(withoutKf1.headline).toBe("Breaking update");
        expect(withoutKf1.outroDuration).toBe(8);
        expect(withoutKf1.scenes[0]?.duration).toBe(6);

        // Revert ONLY Hook duration (d3 -> d4): Hook title edited in d5 stays intact!
        const restoredDurOnly = revertSingleHistoryEdit(d6, d3, d4);
        expect(restoredDurOnly.scenes[0]?.duration).toBe(d3.scenes[0]?.duration);
        expect(restoredDurOnly.scenes[0]?.title).toBe("Edited Hook Title");

        // Revert ONLY 4:5 framing change (d4 -> d5 defaultFraming): 9:16 edit from d6 survives!
        const reverted45 = revertSingleHistoryEdit(d6, { ...d4 }, { ...d4, defaultFramingByRatio: d5.defaultFramingByRatio });
        expect(reverted45.defaultFramingByRatio?.["4:5"]).toEqual(d4.defaultFramingByRatio?.["4:5"]);
        expect(reverted45.defaultFramingByRatio?.["9:16"]).toEqual({ zoom: 125, posX: 45, posY: 100 });

        // Master color grade diff labels & isolated revert
        const gradedPop = { ...d6, gradeGamma: 106, gradeContrast: 105, gradeSaturation: 106 };
        const gradedCustom = { ...gradedPop, gradeSaturation: 112 };
        expect(describeVideoDraftDiff(d6, gradedPop)).toBe("Grade preset → Mobile Pop");
        expect(describeVideoDraftDiff(gradedPop, gradedCustom)).toBe("Colour grade updated");
        expect(describeVideoDraftDiff(gradedPop, { ...d6, gradeGamma: 100, gradeContrast: 100, gradeSaturation: 100 })).toBe("Colour grade reset");
        const revertedSatOnly = revertSingleHistoryEdit(gradedCustom, gradedPop, gradedCustom);
        expect(revertedSatOnly.gradeGamma).toBe(106);
        expect(revertedSatOnly.gradeContrast).toBe(105);
        expect(revertedSatOnly.gradeSaturation).toBe(106);

        // Dual subtitle track diff labels & isolated selective revert
        const subPrev = { ...d6, subtitleOffsetYByRatio: { "4:5": 10 }, subtitleColor: "white" as const };
        const subBoth = {
            ...d6,
            subtitleOffsetYByRatio: { "4:5": 40, "9:16": -20 },
            subtitleColor: "green" as const,
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "c2-1", start: 1, end: 3, text: "Translation" }],
                color: "gold" as const,
                offsetYByRatio: { "4:5": -30 },
            },
        };
        expect(describeVideoDraftDiff(subPrev, { ...subPrev, secondarySubtitles: subBoth.secondarySubtitles })).toBe("CC 2 added");
        const revertedCc1Only = revertSingleHistoryEdit(subBoth, subPrev, { ...subPrev, subtitleOffsetYByRatio: { "4:5": 40 } });
        expect(revertedCc1Only.subtitleOffsetYByRatio?.["4:5"]).toBe(10);
        expect(revertedCc1Only.subtitleOffsetYByRatio?.["9:16"]).toBe(-20);
        expect(revertedCc1Only.secondarySubtitles?.color).toBe("gold");
    });

    it("diffs and selectively reverts hidden, heading timing, and hideOnMaster, and merges transient clip data only for matching URLs", () => {
        const base = createDefaultVideoDraft();
        const prev = {
            ...base,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 6 },
                { id: "scene-2", title: "Story", duration: 10 },
            ],
            secondarySubtitles: { enabled: true, subtitles: [{ id: "c2", start: 0, end: 2, text: "EN" }], hideOnMaster: false },
        };
        const hiddenNext = { ...prev, scenes: [prev.scenes[0]!, { ...prev.scenes[1]!, hidden: true }] };
        expect(describeVideoDraftDiff(prev, hiddenNext)).toBeTruthy();

        const timingNext = {
            ...prev,
            scenes: [{ ...prev.scenes[0]!, headingStart: 0.5, headingEnd: 4, headingTransition: "dissolve" as const }, prev.scenes[1]!],
        };
        expect(describeVideoDraftDiff(prev, timingNext)).toBeTruthy();

        const hideMasterNext = { ...prev, secondarySubtitles: { ...prev.secondarySubtitles, hideOnMaster: true } };
        expect(describeVideoDraftDiff(prev, hideMasterNext)).toBeTruthy();

        const both = {
            ...timingNext,
            scenes: [timingNext.scenes[0]!, { ...timingNext.scenes[1]!, hidden: true }],
            secondarySubtitles: { ...prev.secondarySubtitles, hideOnMaster: true },
        };
        const revertedTiming = revertSingleHistoryEdit(both, prev, timingNext);
        expect(revertedTiming.scenes[0]?.headingStart).toBeUndefined();
        expect(revertedTiming.scenes[0]?.headingEnd).toBeUndefined();
        expect(revertedTiming.scenes[1]?.hidden).toBe(true);
        expect(revertedTiming.secondarySubtitles?.hideOnMaster).toBe(true);

        const revertedHideMaster = revertSingleHistoryEdit(both, prev, hideMasterNext);
        expect(revertedHideMaster.secondarySubtitles?.hideOnMaster).toBe(false);
        expect(revertedHideMaster.scenes[0]?.headingEnd).toBe(4);

        const current = {
            ...base,
            videoUrl: "/api/video/ingest?id=match.mp4",
            videoDuration: 42,
            sourceFps: 29.97,
            sourceMediaInfo: {
                width: 1080, height: 1920, exactFps: 29.97, nominalFps: 30, isHdr: false,
                hasPreviewProxy: true,
                detectedCrop: { x: 0, y: 120, width: 1080, height: 1680 },
                cropDetectVersion: 2,
            },
        };
        const restoredSame = {
            ...base,
            videoUrl: "/api/video/ingest?id=match.mp4",
            sourceMediaInfo: { width: 1080, height: 1920, exactFps: 29.97, nominalFps: 30, isHdr: false },
        };
        const merged = mergeTransientClipData(restoredSame, current);
        expect(merged.videoDuration).toBe(42);
        expect(merged.sourceFps).toBe(29.97);
        expect(merged.sourceMediaInfo?.hasPreviewProxy).toBe(true);
        expect(merged.sourceMediaInfo?.detectedCrop).toEqual({ x: 0, y: 120, width: 1080, height: 1680 });

        const restoredDifferent = { ...restoredSame, videoUrl: "/api/video/ingest?id=other.mp4" };
        expect(mergeTransientClipData(restoredDifferent, current)).toBe(restoredDifferent);
    });
});
