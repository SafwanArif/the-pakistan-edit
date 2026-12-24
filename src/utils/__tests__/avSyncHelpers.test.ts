import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft } from "../../types/news";
import { mediaTimeToTimelineTime } from "../videoTimeline";
import { syncActionInput } from "@/test/fixtures";
import {
    computeVideoToAudioClockAdjustment,
    createInitialAvSyncDiag,
    getCanPlayTimeoutMs,
    isPlaybackOwnedByVideoSync,
    resolveBoundaryCut,
    resolvePlaybackSyncAction,
    resolveScrubSeekTarget,
} from "../../components/templates/VideoCard/avSyncHelpers";
import { getNextCutMediaTarget } from "../../components/templates/VideoCard/dualDeckHelpers";

describe("avSyncHelpers — single-coordinator playback sync & audio-master follower lock", () => {
    it("resolves scrub release + resume into a single 'start-play' action (no competing double-seek)", () => {
        expect(resolvePlaybackSyncAction(syncActionInput({ isPlaying: true, wasScrubbing: true, isExplicitSeek: true }))).toBe("start-play");
    });

    it("returns 'noop' during active Story playback when no explicit seek happened (prevents stale discrete-gated currentTime snapback)", () => {
        expect(resolvePlaybackSyncAction(syncActionInput({ isPlaying: true, wasPlaying: true }))).toBe("noop");
    });

    it("returns 'explicit-play-seek' only when already playing and user triggers an explicit seek", () => {
        expect(resolvePlaybackSyncAction(syncActionInput({ isPlaying: true, wasPlaying: true, isExplicitSeek: true }))).toBe("explicit-play-seek");
    });

    it("prioritizes outro > scrub > pause-seek cleanly", () => {
        expect(resolvePlaybackSyncAction(syncActionInput({ isOutro: true, isScrubbing: true, isPlaying: true, isExplicitSeek: true }))).toBe("outro");
        expect(resolvePlaybackSyncAction(syncActionInput({ isScrubbing: true, wasPlaying: true }))).toBe("scrub");
        expect(resolvePlaybackSyncAction(syncActionInput({ wasScrubbing: true, isExplicitSeek: true }))).toBe("pause-seek");
    });

    it("uses 2500ms canplay priming headroom on mobile/blob and 350ms on desktop HTTP 206", () => {
        expect(getCanPlayTimeoutMs(true)).toBe(2500);
        expect(getCanPlayTimeoutMs(false)).toBe(350);
    });

    it("computes muted-video PLL adjustments under 500ms and fast audio re-lock above 500ms", () => {
        expect(computeVideoToAudioClockAdjustment(37.04, 37.0)).toMatchObject({ mode: "hold", videoPlaybackRate: 1 });

        const videoBehind = computeVideoToAudioClockAdjustment(36.7, 37.0);
        expect(videoBehind.mode).toBe("pull");
        expect(videoBehind.videoPlaybackRate).toBeGreaterThan(1);

        const videoAhead = computeVideoToAudioClockAdjustment(37.3, 37.0);
        expect(videoAhead.mode).toBe("pull");
        expect(videoAhead.videoPlaybackRate).toBeLessThan(1);

        const severe = computeVideoToAudioClockAdjustment(35.0, 37.0);
        expect(severe.mode).toBe("snap-audio");
        expect(severe.targetAudioTime).toBe(35.0);

        // Non-finite inputs must hold safely rather than snapping audio to NaN (P175)
        expect(computeVideoToAudioClockAdjustment(Number.NaN, 37.0)).toEqual({ mode: "hold", videoPlaybackRate: 1, driftSec: 0 });
        expect(computeVideoToAudioClockAdjustment(35.0, Number.POSITIVE_INFINITY)).toEqual({ mode: "hold", videoPlaybackRate: 1, driftSec: 0 });
    });

    it("snaps active scrub targets onto real parsed keyframes when keyframe-snap mode is active", () => {
        const kfs = [0, 5, 10, 15, 20];
        expect(resolveScrubSeekTarget(12.2, kfs, true)).toBe(10);
        expect(resolveScrubSeekTarget(13.1, kfs, true)).toBe(15);
        expect(resolveScrubSeekTarget(12.2, kfs, false)).toBe(12.2);
    });

    it("initializes lean live diagnostics snapshot without legacy single-channel recovery fields", () => {
        expect(createInitialAvSyncDiag()).toEqual({
            profile: "standard",
            companionAudioActive: false,
            companionAudioFallback: false,
            lastAudioDriftMs: 0,
            lastSeekTargetSec: 0,
            lastSeekDurationMs: 0,
            readyStateAtPlay: 0,
            audioReadyStateAtPlay: 0,
            videoBufferingPauses: 0,
            audioSnaps: 0,
            lastError: null,
        });
    });

    it("resolves Hook/Re-Hook/Story boundary transitions, loop-angle wraps, and Story underflow realignments (P212)", () => {
        const draft = createDefaultVideoDraft();
        draft.scenes = [
            { id: "scene-1", title: "H", subtitle: "", duration: 4, clipStartOffset: 20 },
            { id: "rehook-1", title: "R", subtitle: "", duration: 3, clipStartOffset: 35 },
            { id: "scene-2", title: "S", subtitle: "", duration: 20, clipStartOffset: 10 },
        ];
        // Hook -> Re-Hook in play-all vs loop-angle
        expect(resolveBoundaryCut(draft, 3.9, 23.99, false)).toEqual({ kind: "transition", nextTimelineTime: 4, targetMediaTime: 35 });
        expect(resolveBoundaryCut(draft, 3.9, 23.99, true)).toEqual({ kind: "transition", nextTimelineTime: 0, targetMediaTime: 20 });
        // Re-Hook -> Story
        expect(resolveBoundaryCut(draft, 6.9, 37.99, false)).toEqual({ kind: "transition", nextTimelineTime: 7, targetMediaTime: 10 });
        expect(resolveBoundaryCut(draft, 6.9, 37.99, true)).toEqual({ kind: "transition", nextTimelineTime: 4, targetMediaTime: 35 });
        // Story underflow realign & mid-scene null
        expect(resolveBoundaryCut(draft, 8, 9.5, false)).toEqual({ kind: "realign", targetMediaTime: 10 });
        expect(resolveBoundaryCut(draft, 8, 12.0, false)).toBeNull();
    });

    it("flags cross-source video cuts with sourceSwitch and never pre-parks standby on a foreign video file", () => {
        const draft = createDefaultVideoDraft();
        draft.videoUrl = "/api/video/ingest?id=master.mp4";
        draft.scenes = [
            { id: "scene-1", title: "Hook", duration: 10, clipStartOffset: 2.21 }, // Master [2.21..12.21]
            { id: "scene-custom", title: "Story", duration: 15, mediaUrl: "/api/video/ingest?id=angle.mp4", clipStartOffset: 0 },
            { id: "scene-2", title: "Angle", duration: 20, clipStartOffset: 12.22 }, // Master [12.22..]
        ];

        // Crossing Hook (Master) -> Story (Custom) MUST set sourceSwitch: true
        expect(resolveBoundaryCut(draft, 9.95, 12.20, false)).toEqual({
            kind: "transition",
            nextTimelineTime: 10,
            targetMediaTime: 0,
            sourceSwitch: true,
        });

        // Crossing Story (Custom) -> Angle (Master) MUST also set sourceSwitch: true, even if numeric timestamps were contiguous
        draft.scenes = [
            draft.scenes[0]!,
            { id: "scene-custom", title: "Story", duration: 12.22, mediaUrl: "/api/video/ingest?id=angle.mp4", clipStartOffset: 0 },
            draft.scenes[2]!,
        ];
        expect(resolveBoundaryCut(draft, 22.18, 12.21, false)).toEqual({
            kind: "transition",
            nextTimelineTime: 22.22,
            targetMediaTime: 12.22,
            sourceSwitch: true,
        });

        // Standby target calculation during Hook skips the foreign custom clip (`0`) instead of pre-parking another file's timestamp
        expect(getNextCutMediaTarget(draft, 1.0, false)).toBe(2.21);

        // When a same-source Re-Hook sits before the custom clip, standby pre-parks the same-source cut cleanly
        draft.scenes = [
            draft.scenes[0]!,
            { id: "rehook-1", title: "Re-Hook", duration: 3, clipStartOffset: 35 },
            draft.scenes[1]!,
            draft.scenes[2]!,
        ];
        expect(getNextCutMediaTarget(draft, 1.0, false)).toBe(35);

        // Hidden middle cards are skipped cleanly across boundary cuts and standby deck pre-parking
        const withHiddenMidDraft = {
            ...createDefaultVideoDraft(),
            videoDuration: 50,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 20 },
                { id: "hidden-mid", title: "Hidden", duration: 10, hidden: true, mediaUrl: "/api/video/ingest?id=skip.mp4", mediaDuration: 15, clipStartOffset: 3 },
                { id: "scene-2", title: "Story", duration: 20, clipStartOffset: 0 },
            ],
        };
        expect(getNextCutMediaTarget(withHiddenMidDraft, 1, false)).toBe(0);
        expect(resolveBoundaryCut(withHiddenMidDraft, 3.99, 23.99, false)).toEqual({
            kind: "transition",
            nextTimelineTime: 4,
            targetMediaTime: 0,
        });
    });

    it("detects video-sync ownership, handles wrapped-clip boundary cuts, and avoids pre-story wrap snapback", () => {
        const videoDraft = createDefaultVideoDraft();
        videoDraft.videoUrl = "/api/video/ingest?id=master.mp4";
        videoDraft.videoDuration = 12;
        videoDraft.scenes = [
            { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 0 },
            { id: "scene-2", title: "Story", duration: 15, clipStartOffset: 5 },
        ];
        const contiguousDraft = {
            ...videoDraft,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 0 },
                { id: "scene-2", title: "Story", duration: 15, clipStartOffset: 4 },
            ],
        };
        expect(isPlaybackOwnedByVideoSync(contiguousDraft, 2, false)).toBe(false);
        expect(isPlaybackOwnedByVideoSync(contiguousDraft, 2, true)).toBe(true);
        // Discontinuous Hook (0..4) -> Story (5..20) is owned by video sync even when not looping
        expect(isPlaybackOwnedByVideoSync(videoDraft, 2, false)).toBe(true);
        const imageSceneDraft = {
            ...videoDraft,
            scenes: [{ id: "img-1", title: "Photo", duration: 5, mediaType: "image" as const, mediaUrl: "/a.jpg" }],
        };
        expect(isPlaybackOwnedByVideoSync(imageSceneDraft, 1, false)).toBe(false);

        // Wrapped Story (offset 5 + dur 15 = 20 > 12s clip EOF): mid-scene media 7.0 stays null (does not prematurely cut)
        expect(resolveBoundaryCut(videoDraft, 10, 7, false)).toBeNull();
        // Pre-story wrap inside Story maps cleanly without snapping back into Hook
        expect(mediaTimeToTimelineTime(videoDraft, 2, 11)).toBeGreaterThanOrEqual(4);
    });
});
