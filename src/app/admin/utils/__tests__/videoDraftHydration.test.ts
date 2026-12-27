import { afterEach, describe, expect, it, vi } from "vitest";
import { CROP_DETECT_VERSION, createDefaultVideoDraft, type SourceFrameIndex, type VideoDraft } from "@/types/news";
import { runVideoDraftSidecarHydration } from "../videoDraftHydration";

const flushAsync = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
};

const makeDeps = (draft: VideoDraft, overrides?: Partial<Parameters<typeof runVideoDraftSidecarHydration>[0]>) => {
    let live = draft;
    const ac = new AbortController();
    const patchDraftAtomically = vi.fn((updater: (curr: VideoDraft) => VideoDraft) => {
        live = updater(live);
    });
    const deps: Parameters<typeof runVideoDraftSidecarHydration>[0] = {
        draft,
        hydratedUrl: draft.videoUrl,
        signal: ac.signal,
        getLiveDraft: () => live,
        fetchSourceFrameIndex: vi.fn(async () => undefined),
        patchDraftAtomically,
        syncHistoryVideoClear: vi.fn(),
        syncHistorySceneMediaClear: vi.fn(),
        ...overrides,
    };
    return { deps, ac, patchDraftAtomically, getLive: () => live };
};

describe("runVideoDraftSidecarHydration", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("backfills sourceFrameIndex, waveform peaks, cropdetect, and preview proxy for server-cached drafts", async () => {
        const url = "/api/video/ingest?id=media-abc.mp4";
        const draft: VideoDraft = {
            ...createDefaultVideoDraft(),
            videoUrl: url,
            sourceFrameLogUrl: "/api/video/ingest?frames=media-abc",
            sourceMediaInfo: { width: 1080, height: 1920, exactFps: 30, nominalFps: 30, videoCodec: "h264", hasAudio: true, isHdr: false, maxGopSec: 12 },
        };
        const fakeIdx: SourceFrameIndex = { mediaUrl: url, fps: 30, nominalFps: 30, startTime: 0, duration: 10, frameCount: 2, cfr: true, keyframes: [0], pts: [0, 0.033] };
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            const u = String(input);
            if (u.includes("waveform=")) return new Response(JSON.stringify({ peaks: [0.2, 0.8] }), { status: 200 });
            if (u.includes("cropdetect=")) return new Response(JSON.stringify({ detectedCrop: { x: 0, y: 140, width: 1080, height: 1640 } }), { status: 200 });
            if (u.includes("proxy=")) return new Response(JSON.stringify({ hasPreviewProxy: true }), { status: 200 });
            return new Response(null, { status: 200 });
        });
        vi.stubGlobal("fetch", fetchMock);

        const { deps, getLive } = makeDeps(draft, {
            fetchSourceFrameIndex: vi.fn(async () => fakeIdx),
        });
        runVideoDraftSidecarHydration(deps);
        await flushAsync();

        expect(getLive().sourceFrameIndex?.audioPeaks).toEqual([0.2, 0.8]);
        expect(getLive().sourceMediaInfo?.cropDetectVersion).toBe(CROP_DETECT_VERSION);
        expect(getLive().sourceMediaInfo?.detectedCrop).toEqual({ x: 0, y: 140, width: 1080, height: 1640 });
        expect(getLive().sourceMediaInfo?.hasPreviewProxy).toBe(true);
    });

    it("self-heals 404 master and scene ingest URLs and triggers history clears", async () => {
        const masterUrl = "/api/video/ingest?id=dead-master.mp4";
        const sceneUrl = "/api/video/ingest?id=dead-scene.mp4";
        const draft: VideoDraft = {
            ...createDefaultVideoDraft(),
            videoUrl: masterUrl,
            videoName: "Gone.mp4",
            scenes: [{ id: "sc-1", title: "Hook", duration: 5, mediaType: "video", mediaUrl: sceneUrl }],
        };
        vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
        const { deps, getLive } = makeDeps(draft);

        runVideoDraftSidecarHydration(deps);
        await flushAsync();

        expect(getLive().videoUrl).toBe("");
        expect(getLive().scenes?.[0]?.mediaUrl).toBeUndefined();
        expect(deps.syncHistoryVideoClear).toHaveBeenCalledWith(masterUrl);
        expect(deps.syncHistorySceneMediaClear).toHaveBeenCalledWith("sc-1", sceneUrl);
    });
});
