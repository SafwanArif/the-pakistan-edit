import { describe, expect, it } from "vitest";
import {
    createDefaultVideoDraft,
    frameDurationSec,
    frameToTime,
    getAudioSampleCount,
    getBoundaryCutLookahead,
    getKeyframeParkTolerance,
    getPausedFrameBias,
    getSceneFrameGrid,
    getSplitPrePostThreshold,
    getStandbyReadyTolerance,
    parseRationalFps,
    quantizeToFrame,
    rationalFromFloat,
    rationalToFfmpegRate,
    rationalToFloat,
    resolveExportRationalFps,
    resolveQuantizedExportTimeline,
    resolveRationalFps,
    stepFrame,
    timeToFrame,
} from "@/types/news";

describe("mediaClock — rational broadcast FPS & frame-grid timing", () => {
    it("parses NTSC/PAL/MKV probe ratios into canonical rationals and rejects >125 timebase", () => {
        expect(parseRationalFps("24000/1001", "24000/1001")).toMatchObject({
            exactFps: 23.976,
            nominalFps: 24,
            fpsNum: 24000,
            fpsDen: 1001,
            fpsRatio: "24000/1001",
        });
        expect(parseRationalFps("30000/1001", "30/1")).toMatchObject({
            exactFps: 29.97,
            nominalFps: 30,
            fpsNum: 30000,
            fpsDen: 1001,
            fpsRatio: "30000/1001",
        });
        expect(parseRationalFps("60000/1001", "60000/1001")).toMatchObject({
            exactFps: 59.94,
            nominalFps: 60,
            fpsNum: 60000,
            fpsDen: 1001,
            fpsRatio: "60000/1001",
        });
        // MKV container quantized avg_frame_rate paired with clean r_frame_rate
        expect(parseRationalFps("23976338/1000000", "24000/1001")).toMatchObject({
            fpsNum: 24000,
            fpsDen: 1001,
            fpsRatio: "24000/1001",
        });
        // Rejects >125 Hz timebases (e.g. 90000/1 MPEG-TS clock) while keeping valid stream rate
        expect(parseRationalFps("90000/1", "25/1")).toMatchObject({
            fpsNum: 25,
            fpsDen: 1,
            fpsRatio: "25",
        });
        expect(parseRationalFps("90000/1", "1000/1")).toMatchObject({
            fpsNum: 30,
            fpsDen: 1,
        });
    });

    it("preserves <=60fps rationals and caps >60fps cleanly at 60 or 60000/1001", () => {
        expect(resolveExportRationalFps({ num: 24000, den: 1001 })).toEqual({ num: 24000, den: 1001 });
        expect(resolveExportRationalFps({ num: 60000, den: 1001 })).toEqual({ num: 60000, den: 1001 });
        expect(resolveExportRationalFps({ num: 120, den: 1 })).toEqual({ num: 60, den: 1 });
        expect(resolveExportRationalFps({ num: 120000, den: 1001 })).toEqual({ num: 60000, den: 1001 });
        expect(rationalToFfmpegRate(rationalFromFloat(29.97))).toBe("30000/1001");
    });

    it("steps CFR rational frames and VFR PTS arrays accurately without getting stuck", () => {
        const fps23976 = { num: 24000, den: 1001 };
        const t0 = frameToTime(1966, fps23976); // ~81.998583333...
        const t1 = stepFrame(t0, 1, fps23976);
        const t2 = stepFrame(t1, 1, fps23976);
        expect(t1 - t0).toBeCloseTo(1001 / 24000, 12);
        expect(t2 - t1).toBeCloseTo(1001 / 24000, 12);
        expect(stepFrame(t2, -1, fps23976)).toBeCloseTo(t1, 12);
        expect(timeToFrame(frameToTime(48, fps23976), fps23976, "nearest")).toBe(48);

        // High-precision 30fps and 60fps steps
        expect(stepFrame(75.5, 1, { num: 30, den: 1 })).toBeCloseTo(75.5 + 1 / 30, 12);
        expect(stepFrame(75.5, 1, { num: 60, den: 1 })).toBeCloseTo(75.5 + 1 / 60, 12);

        // VFR PTS binary step + nearest snap
        const vfrIdx = {
            mediaUrl: "/vfr.mkv",
            fps: rationalToFloat(fps23976),
            nominalFps: 24,
            startTime: 0,
            duration: 1,
            frameCount: 4,
            cfr: false,
            keyframes: [0],
            pts: [0, 0.039, 0.085, 0.132],
        };
        expect(quantizeToFrame(0.081, fps23976, vfrIdx)).toBe(0.085);
        expect(stepFrame(0.039, 1, fps23976, vfrIdx)).toBe(0.085);
        expect(stepFrame(0.085, -1, fps23976, vfrIdx)).toBe(0.039);
    });

    it("quantizes scenes onto integer frame boundaries and ripples keyframes and cues onto the exact export grid", () => {
        const draft = createDefaultVideoDraft();
        draft.videoDuration = 60;
        draft.sourceMediaInfo = { nominalFps: 24, exactFps: 23.976, fpsNum: 24000, fpsDen: 1001, width: 1080, height: 1920, isHdr: false, hasAudio: true };
        draft.scenes = [
            { id: "hook", title: "Hook", duration: 4 },
            { id: "story", title: "Story", duration: 6 },
        ];
        draft.keyframes = [
            { id: "k1", time: 4, zoom: 120, posX: 50, posY: 50, easing: "snap", pre: { time: 4, zoom: 100, posX: 50, posY: 50 } },
        ];
        draft.starCues = [{ id: "st1", time: 4 }, { id: "st2", time: 7.5 }];
        draft.sheenCues = [{ id: "sh1", time: 4 }];

        const fps = resolveRationalFps(draft);
        const grid = getSceneFrameGrid(draft.scenes, fps);
        expect(grid.entries[0]?.durationFrames).toBe(96);
        expect(grid.entries[1]?.durationFrames).toBe(144);
        expect(grid.entries[0]?.end).toBeCloseTo((96 * 1001) / 24000, 12);

        const resolved = resolveQuantizedExportTimeline(draft, fps);
        expect(resolved.totalFrames).toBe(240);
        expect(getAudioSampleCount(resolved.totalFrames, fps, 48_000)).toBe(getAudioSampleCount(240, fps, 48_000));
        expect(resolved.exportDraft.keyframes?.[0]?.time).toBeCloseTo(grid.entries[1]!.start, 12);
        expect(resolved.exportDraft.keyframes?.[0]?.pre?.time).toBeCloseTo(grid.entries[1]!.start, 12);
        expect(resolved.exportDraft.starCues?.[0]?.time).toBeCloseTo(grid.entries[1]!.start, 12);
        expect(resolved.exportDraft.sheenCues?.[0]?.time).toBeCloseTo(grid.entries[1]!.start, 12);
    });

    it("derives all tolerances strictly below one native frame duration across 23.976..60fps", () => {
        for (const fps of [{ num: 24000, den: 1001 }, { num: 30, den: 1 }, { num: 60000, den: 1001 }]) {
            const fd = frameDurationSec(fps);
            expect(getKeyframeParkTolerance(fps)).toBeLessThan(fd);
            expect(getSplitPrePostThreshold(fps)).toBeLessThan(fd);
            expect(getBoundaryCutLookahead(fps)).toBeLessThan(fd);
            expect(getStandbyReadyTolerance(fps)).toBeLessThan(fd);
            expect(getPausedFrameBias(fps)).toBeLessThan(fd);
        }
    });
});
