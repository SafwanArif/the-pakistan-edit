import { describe, expect, it } from "vitest";
import { inferAspectRatioFromDimensions, normalizeHydratedVideoDraft, resetClipBoundFields, toPersistableDraft } from "../../utils/videoIngestHelpers";
import { mergeTransientClipData } from "../useVideoDraftState";
import { createDefaultVideoDraft, getDefaultVideoFraming, getVideoHeadingPreset } from "@/types/news";
import { GET as healthGet } from "@/app/api/health/route";

describe("video aspect ratio presets", () => {
    it("infers landscape, vertical, and 4:5 aspect ratios from dimensions", () => {
        expect(inferAspectRatioFromDimensions(1920, 1080)).toBe("16:9");
        expect(inferAspectRatioFromDimensions(1080, 1920)).toBe("9:16");
        expect(inferAspectRatioFromDimensions(1080, 1350)).toBe("4:5");
        expect(inferAspectRatioFromDimensions(0, 1080)).toBeNull();
    });

    it("resolves heading placement per ratio and defaults unset ratios to bottom", () => {
        const draft = {
            headingPresets: {
                "9:16": "top" as const,
                "4:5": "center" as const,
            },
        };

        expect(getVideoHeadingPreset(draft, "9:16")).toBe("top");
        expect(getVideoHeadingPreset(draft, "4:5")).toBe("center");
        expect(getVideoHeadingPreset(draft, "16:9")).toBe("bottom");
    });

    it("keeps default framing independent per ratio", () => {
        const draft = normalizeHydratedVideoDraft({
            aspectRatio: "9:16",
            defaultFramingByRatio: {
                "9:16": { zoom: 135, posX: 40, posY: 100 },
                "4:5": { zoom: 25, posX: 60, posY: 35 },
            },
        });

        expect(getDefaultVideoFraming(draft, "9:16")).toEqual({ zoom: 135, posX: 40, posY: 100 });
        expect(getDefaultVideoFraming(draft, "4:5")).toEqual({ zoom: 25, posX: 60, posY: 35 });
        expect(getDefaultVideoFraming(draft, "16:9")).toEqual({ zoom: 100, posX: 50, posY: 100 });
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

    it("reports local ingest capability on /api/health", async () => {
        const localHealth = await (await healthGet()).json() as { capabilities?: { localIngest?: boolean } };
        expect(localHealth.capabilities?.localIngest).toBe(true);
    });

    it("strips transient frame indices in toPersistableDraft", () => {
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
        const snap = toPersistableDraft(withHeavyIndex);
        expect(snap.sourceFrameIndex).toBeUndefined();
        expect(snap.sourceKeyframeTimes).toBeUndefined();
        expect(snap.headline).toBe("Step 1");
    });

    it("merges transient clip data only for matching video URLs", () => {
        const base = createDefaultVideoDraft();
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
