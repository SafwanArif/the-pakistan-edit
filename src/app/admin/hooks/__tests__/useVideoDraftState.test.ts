import { describe, expect, it, vi } from "vitest";
import { normalizeHydratedVideoDraft, probeVideoMetadata, resetClipBoundFields } from "../../utils/videoIngestHelpers";
import {
    VIDEO_HISTORY_LIMIT,
    createInitialVideoHistory,
    pushVideoHistoryEntry,
    toVideoHistorySnapshot,
    type VideoHistoryState,
} from "../../utils/videoHistory";
import { mergeTransientClipData } from "../useVideoDraftState";
import { createDefaultVideoDraft, getDefaultVideoFraming, getVideoHeadingPreset } from "@/types/news";
import { GET as healthGet } from "@/app/api/health/route";
import { POST as ingestPost } from "@/app/api/video/ingest/route";

describe("video aspect ratio presets", () => {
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

    it("strips transient frame indices in linear Video history snapshots, dedups, truncates redo branch, and caps at VIDEO_HISTORY_LIMIT", () => {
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

        let state: VideoHistoryState = createInitialVideoHistory(base);
        state = pushVideoHistoryEntry(state, withHeavyIndex);
        expect(state.index).toBe(1);
        expect(state.snapshots[1]?.headline).toBe("Step 1");
        // Equivalent transient update deduplicates cleanly
        expect(pushVideoHistoryEntry(state, { ...withHeavyIndex, sourceKeyframeTimes: [0] })).toBe(state);

        // Truncates redo tail when branching from earlier index
        const branched = pushVideoHistoryEntry({ snapshots: state.snapshots, index: 0 }, { ...base, headline: "Branched" });
        expect(branched.snapshots.map((d) => d.headline)).toEqual([base.headline, "Branched"]);

        // Caps strictly at VIDEO_HISTORY_LIMIT (25)
        for (let i = 0; i < VIDEO_HISTORY_LIMIT + 5; i++) {
            state = pushVideoHistoryEntry(state, { ...base, headline: `Edit ${i}` });
        }
        expect(state.snapshots).toHaveLength(VIDEO_HISTORY_LIMIT);
        expect(state.index).toBe(VIDEO_HISTORY_LIMIT - 1);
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
