import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, mergeDualSpeakerCues, splitCueToDualSpeaker } from "@/types/news";
import { sanitizeHydratedKeyframes } from "@/utils/videoKeyframes";
import { parseWhisperProgressLine } from "@/lib/server/videoMedia";
import { build45ProgressBarYExpr } from "@/lib/server/ffmpegSceneGraph";

describe("Round 3 regressions", () => {
    it("parseWhisperProgressLine subtracts startOffsetSec for chunk 2+ stdout timestamps", () => {
        const line = "[00:01:05.000 --> 00:01:15.000]  hello world";
        expect(parseWhisperProgressLine(line, 30, 60)).toBe(50);
        expect(parseWhisperProgressLine(line, 30, 0)).toBe(99);
    });

    it("build45ProgressBarYExpr threads frameDurSec cleanly into snap-cut boundaries", () => {
        const draft = createDefaultVideoDraft();
        draft.aspectRatio = "4:5";
        draft.progressBarAnchor = "footage";
        draft.keyframes = [
            { id: "k1", time: 0, zoom: 0, posX: 50, posY: 100, easing: "smooth" },
            { id: "k2", time: 2, zoom: 0, posX: 50, posY: 0, easing: "snap" },
        ];
        const geoms = [{ start: 0, dur: 4, srcWidth: 1920, srcHeight: 1080 }];
        const withoutFps = build45ProgressBarYExpr(draft, geoms, 1080, 1350, 4, false);
        const withFps = build45ProgressBarYExpr(draft, geoms, 1080, 1350, 4, false, 1 / (24000 / 1001));
        expect(withFps).toContain("round(min(1346,");
        expect(withFps).not.toBe(withoutFps);
    });

    it("splitCueToDualSpeaker and mergeDualSpeakerCues preserve attached translations", () => {
        const cueA = { id: "a", start: 0, end: 2, text: "First line. Second line.", translation: "Alpha" };
        const split = splitCueToDualSpeaker(cueA);
        expect(split.text).toContain("- First line.");
        expect(split.translation).toBe("Alpha");

        const cueB = { id: "b", start: 2, end: 4, text: "Reply", translation: "Beta" };
        const merged = mergeDualSpeakerCues(cueA, cueB);
        expect(merged.translation).toBe("Alpha Beta");
    });

    it("sanitizeHydratedKeyframes clamps unsorted/overlapping pre.time values via clampSortedKeyframePreTimes", () => {
        const hydrated = sanitizeHydratedKeyframes([
            { id: "k1", time: 1, zoom: 50, posX: 50, posY: 50, easing: "snap", pre: { time: 0.9, zoom: 0, posX: 50, posY: 50 } },
            { id: "k2", time: 3, zoom: 80, posX: 50, posY: 50, easing: "snap", pre: { time: 0.2, zoom: 20, posX: 50, posY: 50 } },
        ], "4:5");
        expect(hydrated).toHaveLength(2);
        expect(hydrated[1]!.pre?.time).toBeGreaterThanOrEqual(hydrated[0]!.time);
    });
});
