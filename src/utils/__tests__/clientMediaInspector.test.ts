import { describe, expect, it } from "vitest";
import {
    classifyPlaybackProfile,
    extractKeyframeTimesFromFrameIndex,
    findNearestKeyframe,
} from "@/app/admin/utils/clientMediaInspector";
import type { SourceMediaInfo } from "@/types/news";

const baseInfo: SourceMediaInfo = {
    width: 1080,
    height: 1920,
    exactFps: 30,
    nominalFps: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    hasAudio: true,
    isHdr: false,
    maxGopSec: 1,
    moovBeforeMdat: true,
};

describe("clientMediaInspector", () => {
    it("classifies playback sync profiles cleanly for server and proxy streams", () => {
        expect(classifyPlaybackProfile(baseInfo, false, false)).toBe("standard");
        expect(classifyPlaybackProfile({ ...baseInfo, maxGopSec: 10.01, hasPreviewProxy: true }, true, false)).toBe("standard");
        expect(classifyPlaybackProfile({ ...baseInfo, maxGopSec: 10.01, hasPreviewProxy: true }, true, true)).toBe("decoupled-audio-lock");
        expect(classifyPlaybackProfile({ ...baseInfo, videoCodec: "av1", hasAudio: false, maxGopSec: 5 }, true, true)).toBe("keyframe-scrub");
        expect(classifyPlaybackProfile({ ...baseInfo, isFragmented: true }, true, true)).toBe("decoupled-audio-lock");
    });

    it("binary-searches nearest keyframe safely", () => {
        expect(findNearestKeyframe([0, 5, 10, 15, 20], 11.4)).toBe(10);
        expect(findNearestKeyframe([0, 5, 10, 15, 20], 13.8)).toBe(15);
        expect(findNearestKeyframe([], 10)).toBeNull();
    });

    it("converts SourceFrameIndex frame indices into seconds for both CFR and VFR clips", () => {
        expect(extractKeyframeTimesFromFrameIndex(undefined)).toBeUndefined();
        expect(extractKeyframeTimesFromFrameIndex({
            mediaUrl: "/api/video/ingest?name=test.mp4",
            fps: 25,
            nominalFps: 25,
            startTime: 0,
            duration: 15,
            frameCount: 375,
            cfr: true,
            keyframes: [0, 125, 250],
            pts: [],
        })).toEqual([0, 5, 10]);

        expect(extractKeyframeTimesFromFrameIndex({
            mediaUrl: "/api/video/ingest?name=vfr.mp4",
            fps: 30,
            nominalFps: 30,
            startTime: 0,
            duration: 10,
            frameCount: 5,
            cfr: false,
            keyframes: [0, 2, 4],
            pts: [0, 0.033, 2.415, 3.1, 6.789],
        })).toEqual([0, 2.415, 6.789]);
    });
});
