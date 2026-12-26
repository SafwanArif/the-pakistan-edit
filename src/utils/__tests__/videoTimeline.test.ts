import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, getDefaultVideoFraming, getTopBoxOffsetY, has45LetterboxFraming, switchVideoAspectRatio, type VideoDraft, type VideoKeyframe } from "@/types/news";
import { makeSceneFilterCtx, makeVideoDraft as makeDraft } from "@/test/fixtures";
import {
    calculatePsychologyPacedScenes,
    ensureUniqueSceneIds,
    getActiveSceneAtTime,
    getLastVisibleScene,
    getMasterClipDuration,
    getSceneBoundaries,
    getSceneMediaSpans,
    getSceneRoleLabel,
    getTimelineStructure,
    getTotalVideoDuration,
    getVisibleSceneCount,
    isSharedReHookScene,
    resolveEffectiveHeadingScene,
    resolveEffectiveSceneMedia,
    resolveHookLinkedScene,
    wrapMediaToLoopAnchor,
} from "../sceneTimeline";
import {
    canCarryOutroAudio,
    evaluateOutroAudioGain,
    evaluateSceneTransition,
    getHookTransitionFade,
    hasOutroAudioSource,
    resolveAudioBoundaryModes,
    resolveOutroAudioFadeSec,
    resolveOutroCarryMaxDur,
    resolveOutroCarryPlayableDur,
    resolveSceneFade,
} from "../sceneTransitions";
import {
    autoPadToMonetisationThreshold,
    materializeVisibleExportScenes,
    moveBodyScene,
    resolveQuantizedExportTimeline,
    setSceneClipStartOffset,
} from "../sceneRipple";
import {
    evaluateHeadingPresence,
    formatHeadingTimingLabel,
    getBodyMediaSlices,
    mapBodyTimelineToHookTarget,
    mapSourceOffsetToBodyTimeline,
    resolveSceneHeadingTiming,
} from "../sceneHeadingAndHook";
import {
    getNativeFrameInfo,
    interpolateKeyframe,
    mediaTimeToTimelineTime,
    parseTimeInput,
    formatTimecode,
    formatCentisecondTimecode,
    formatPreciseTimecode,
    resolveKeyframeSpan,
    nudgeTimeToFrame,
    stepTimelineToNativeFrame,
    timelineTimeToMediaTime,
    wrapMediaTime,
} from "../videoTimeline";
import {
    findSubtitleAtMediaTime,
    getActiveSubtitleTimelineTimes,
    getMediaSubtitleTimelineTime,
    projectSubtitlesToTimeline,
} from "../subtitleTimeline";
import { buildSrtContent, buildTimelineSrtContent } from "../subtitleSrt";
import {
    CIRCLE_PATH_R3,
    buildLogoEmblemPath,
    evaluateEmblemCue,
    getCueTotalDuration,
    getLogoEmblemState,
    getStarDotTransform,
} from "../starMorphMath";
import { getKeyframeTelemetryTint, resolveKeyframeJumpStop } from "@/app/admin/utils/keyframeTelemetry";
import { VideoDraftResolver } from "@/app/admin/utils/videoDataAccessors";
import { consumeNdjsonStream } from "@/app/admin/utils/ndjsonStream";
import { parseScrubPillInput } from "@/app/admin/components/ScrubPillSlider";
import { resolveSceneSubtitleSeekTime } from "@/app/admin/components/TimelineStoryboard";
import { normalizeHydratedVideoDraft } from "@/app/admin/utils/videoIngestHelpers";
import { buildAudioFadeFilters, buildSceneFramingPlan } from "@/lib/server/ffmpegFilters";
import { buildSceneFilterStages } from "@/lib/server/ffmpegSceneGraph";
import { clampMediaTarget, shouldUseStandbyDeck } from "@/components/templates/VideoCard/dualDeckHelpers";

describe("parseTimeInput", () => {
    it("parses raw seconds and MM:SS.d strings", () => {
        expect(parseTimeInput("19.7")).toBe(19.7);
        expect(parseTimeInput("01:15.5")).toBe(75.5);
        expect(parseTimeInput("  00:04  ")).toBe(4);
    });

    describe("keyframe timecode precision", () => {
        it("formats compact transport timecodes to MM:SS.d, centisecond offsets to MM:SS.dd, and keyframes to MM:SS.ssss", () => {
            expect(formatTimecode(0)).toBe("00:00.0");
            expect(formatTimecode(75.5)).toBe("01:15.5");
            expect(formatCentisecondTimecode(19.75)).toBe("00:19.75");
            expect(formatPreciseTimecode(0)).toBe("00:00.0000");
            expect(formatPreciseTimecode(75.5)).toBe("01:15.5000");
            expect(formatPreciseTimecode(75.5166666667)).toBe("01:15.5167");
        });

        it("nudge values at 30 fps remain frame quantized", () => {
            expect(nudgeTimeToFrame(75.5, 1, 30)).toBeCloseTo(75.53333333333333, 10);
            expect(nudgeTimeToFrame(75.5, -1, 30)).toBeCloseTo(75.46666666666667, 10);
        });

        it("keeps manual microsecond edits exact until a frame nudge is used", () => {
            const manual = Math.round(75.5166 * 10000) / 10000;
            expect(manual).toBe(75.5166);
            expect(nudgeTimeToFrame(manual, -1, 60)).toBeCloseTo(75.5, 10);
            expect(nudgeTimeToFrame(manual, 1, 60)).toBeCloseTo(75.51666666666667, 10);
        });

        it("uses exact PTS values when snapping and nudging VFR source frame indices", () => {
            const vfrIndex = {
                mediaUrl: "/api/video/ingest?id=media-test.mp4",
                fps: 60,
                nominalFps: 60,
                startTime: 0,
                duration: 2,
                frameCount: 5,
                cfr: false,
                keyframes: [0, 3],
                pts: [0, 0.034, 0.083, 0.142, 0.200],
            };
            expect(nudgeTimeToFrame(0.09, 0, 60, vfrIndex)).toBeCloseTo(0.083, 10);
            expect(nudgeTimeToFrame(0.083, -1, 60, vfrIndex)).toBeCloseTo(0.034, 10);
            expect(nudgeTimeToFrame(0.083, 1, 60, vfrIndex)).toBeCloseTo(0.142, 10);
        });
    });

    it("rejects empty or invalid strings", () => {
        expect(parseTimeInput("")).toBeNull();
        expect(parseTimeInput("   ")).toBeNull();
        expect(parseTimeInput("abc")).toBeNull();
        expect(parseTimeInput("01:xx")).toBeNull();
    });
});

describe("getTimelineStructure", () => {
    it("detects Hook, Re-Hook, and Story indices and offsets", () => {
        const draft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, clipStartOffset: 10 },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 3, clipStartOffset: 22 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 55, clipStartOffset: 2 },
            ],
        });
        expect(getTimelineStructure(draft.scenes)).toEqual({
            hasReHook: true,
            storyIdx: 2,
            hookDur: 4,
            rehookDur: 3,
            preStoryDur: 7,
            hookOffset: 10,
            rehookOffset: 22,
            storyOffset: 2,
            hasPreStoryCut: true,
        });
    });

    it("handles timelines without a Re-Hook", () => {
        const draft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 5 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 55, clipStartOffset: 3 },
            ],
        });
        expect(getTimelineStructure(draft.scenes)).toEqual({
            hasReHook: false,
            storyIdx: 1,
            hookDur: 5,
            rehookDur: 0,
            preStoryDur: 5,
            hookOffset: 0,
            rehookOffset: 0,
            storyOffset: 3,
            hasPreStoryCut: true,
        });
    });
});

describe("interpolateKeyframe", () => {
    it("returns fallbacks when no keyframes exist", () => {
        expect(interpolateKeyframe(undefined, 2, { zoom: 110, posX: 40, posY: 80 })).toEqual({
            zoom: 110,
            posX: 40,
            posY: 80,
        });
    });

    it("interpolates smoothly between keyframes, holds letterbox posY across FILL transitions, and respects snap", () => {
        const letterboxKfs = [
            { id: "k1", time: 0, zoom: 0, posX: 50, posY: 100, easing: "smooth" as const },
            { id: "k2", time: 10, zoom: 50, posX: 0, posY: 0, easing: "smooth" as const },
        ];
        const midLetterbox = interpolateKeyframe(letterboxKfs, 5);
        expect(midLetterbox.zoom).toBeCloseTo(25, 5);
        expect(midLetterbox.posX).toBeCloseTo(25, 5);
        expect(midLetterbox.posY).toBeCloseTo(50, 5);

        // FILL (100%, posY undefined/100) -> CONTAIN (0%, CTR posY=50) holds posY=50 so top & bottom pull in 50/50
        const fillToCenter = [
            { id: "f1", time: 0, zoom: 100, posX: 50, easing: "smooth" as const },
            { id: "f2", time: 10, zoom: 0, posX: 50, posY: 50, easing: "smooth" as const },
        ];
        const midFillToCenter = interpolateKeyframe(fillToCenter, 5);
        expect(midFillToCenter.zoom).toBeCloseTo(50, 5);
        expect(midFillToCenter.posX).toBeCloseTo(50, 5);
        expect(midFillToCenter.posY).toBe(50);

        // CONTAIN (0%, CTR posY=50) -> FILL (100%) holds posY=50 so top & bottom expand outward 50/50
        const centerToFill = [
            { id: "c1", time: 0, zoom: 0, posX: 50, posY: 50, easing: "smooth" as const },
            { id: "c2", time: 10, zoom: 100, posX: 50, easing: "smooth" as const },
        ];
        const midCenterToFill = interpolateKeyframe(centerToFill, 5);
        expect(midCenterToFill.zoom).toBeCloseTo(50, 5);
        expect(midCenterToFill.posX).toBeCloseTo(50, 5);
        expect(midCenterToFill.posY).toBe(50);

        const snapKfs = [
            { id: "k1", time: 0, zoom: 10, posX: 20, posY: 100, easing: "smooth" as const },
            { id: "k2", time: 10, zoom: 90, posX: 80, posY: 0, easing: "snap" as const },
        ];
        expect(interpolateKeyframe(snapKfs, 5)).toEqual({ zoom: 10, posX: 20, posY: 100 });
        expect(interpolateKeyframe(snapKfs, 10)).toEqual({ zoom: 90, posX: 80, posY: 0 });
    });

    it("supports single-keyframe dual-state Pre/Post cuts", () => {
        const dualKfs = [
            { id: "k1", time: 0, zoom: 100, posX: 50, posY: 100, easing: "smooth" as const },
            {
                id: "k2",
                time: 5,
                zoom: 140,
                posX: 80,
                posY: 0,
                easing: "snap" as const,
                pre: { zoom: 120, posX: 50, posY: 100 },
            },
        ];
        // Eases toward pre-state before t=5
        expect(interpolateKeyframe(dualKfs, 2.5)).toEqual({ zoom: 110, posX: 50, posY: 100 });
        // At t=5, hard-cuts to post-state
        expect(interpolateKeyframe(dualKfs, 5)).toEqual({ zoom: 140, posX: 80, posY: 0 });
    });

    it("supports independent pre.time for hold-before-cut dwell inside one Cut Keyframe", () => {
        const dwellKfs = [
            { id: "k1", time: 0, zoom: 100, posX: 50, posY: 100, easing: "smooth" as const },
            {
                id: "k2",
                time: 5,
                zoom: 140,
                posX: 80,
                posY: 100,
                easing: "snap" as const,
                pre: { time: 4, zoom: 120, posX: 50, posY: 100 },
            },
        ];
        // Halfway through [0, 4] -> zoom 110
        expect(interpolateKeyframe(dwellKfs, 2)).toEqual({ zoom: 110, posX: 50, posY: 100 });
        // Holds pre-state across [4, 5)
        expect(interpolateKeyframe(dwellKfs, 4.5)).toEqual({ zoom: 120, posX: 50, posY: 100 });
        // Cuts to post-state at t=5
        expect(interpolateKeyframe(dwellKfs, 5)).toEqual({ zoom: 140, posX: 80, posY: 100 });
    });

    it("holds base fallback framing before the first keyframe when no kf-0 exists at t=0", () => {
        const singleCut = [{ id: "k1", time: 5, zoom: 135, posX: 75, posY: 100, easing: "snap" as const }];
        const fb = { zoom: 100, posX: 50, posY: 100 };
        expect(interpolateKeyframe(singleCut, 2.5, fb)).toEqual({ zoom: 100, posX: 50, posY: 100 });
        expect(interpolateKeyframe(singleCut, 5, fb)).toEqual({ zoom: 135, posX: 75, posY: 100 });
    });

    it("defaults starting framing (0s -> cut) to the first Cut Keyframe's pre state when no earlier keyframe exists", () => {
        const firstCutWithPre = [
            { id: "k1", time: 5, zoom: 145, posX: 80, posY: 100, easing: "snap" as const, pre: { zoom: 120, posX: 30, posY: 100 } },
        ];
        const fb = { zoom: 100, posX: 50, posY: 100 };
        expect(interpolateKeyframe(firstCutWithPre, 0, fb)).toEqual({ zoom: 120, posX: 30, posY: 100 });
        expect(interpolateKeyframe(firstCutWithPre, 2.5, fb)).toEqual({ zoom: 120, posX: 30, posY: 100 });
        expect(interpolateKeyframe(firstCutWithPre, 5, fb)).toEqual({ zoom: 145, posX: 80, posY: 100 });
    });

    it("cosine-eases panY when zoomed in while omitting panY at default center 50%", () => {
        const panKfs: VideoKeyframe[] = [
            { id: "k1", time: 0, zoom: 150, posX: 50, panY: 0, easing: "smooth" },
            { id: "k2", time: 10, zoom: 150, posX: 50, panY: 100, easing: "smooth" },
        ];
        expect(interpolateKeyframe(panKfs, 0)).toEqual({ zoom: 150, posX: 50, posY: 100, panY: 0 });
        expect(interpolateKeyframe(panKfs, 5).panY).toBeCloseTo(50, 6);
        expect(interpolateKeyframe(panKfs, 10)).toEqual({ zoom: 150, posX: 50, posY: 100, panY: 100 });
    });
});

describe("getTopBoxOffsetY", () => {
    it("maps 100 to top (0px), 50 to true vertical center, and 0 to bottom edge (containerH - boxH)", () => {
        expect(getTopBoxOffsetY(100, 1350, 608)).toBe(0);
        expect(getTopBoxOffsetY(50, 1350, 608)).toBe(371);
        expect(getTopBoxOffsetY(0, 1350, 608)).toBe(742);
        expect(getTopBoxOffsetY(undefined, 1350, 608)).toBe(0);
    });
});

describe("getHookTransitionFade", () => {
    it("returns micro-dip fade near anchored Hook -> Re-Hook boundary and 0 mid-scene", () => {
        const draft = makeDraft();
        expect(getHookTransitionFade(draft, 2)).toBe(0);
        expect(getHookTransitionFade(draft, 3.99)).toBeGreaterThan(0.5);
        expect(getHookTransitionFade(draft, 4.0)).toBeCloseTo(1, 5);
    });
});

describe("timelineTimeToMediaTime, wrapMediaTime & mediaTimeToTimelineTime", () => {
    const draft = makeDraft({
        videoDuration: 30,
        scenes: [
            { id: "scene-1", title: "H", subtitle: "S", duration: 4, clipStartOffset: 12 },
            { id: "rehook-1", title: "R", subtitle: "S", duration: 4, clipStartOffset: 20 },
            { id: "scene-2", title: "Story", subtitle: "S", duration: 55, clipStartOffset: 2 },
        ],
    });

    it("maps Hook, Re-Hook, and Story timeline timestamps to media time", () => {
        expect(timelineTimeToMediaTime(draft, 1.5)).toBe(13.5);
        expect(timelineTimeToMediaTime(draft, 5.0)).toBe(21.0);
        expect(timelineTimeToMediaTime(draft, 10.0)).toBe(4.0);
    });

    it("wraps Story media time within [storyOffset, clipDuration]", () => {
        // preStoryDur=8, storyOffset=2, clipDuration=30 -> span=28.
        // timelineTime=38 -> raw=2+(38-8)=32 -> 2 + (30 % 28) = 4
        expect(wrapMediaTime(draft, 38, 30)).toBe(4);
    });

    it("maps media time back to timeline time across scenes", () => {
        expect(mediaTimeToTimelineTime(draft, 13.5, 1.5)).toBe(1.5);
        expect(mediaTimeToTimelineTime(draft, 21.0, 5.0)).toBe(5.0);
        expect(mediaTimeToTimelineTime(draft, 4.0, 10.0)).toBe(10.0);

        // Bug A14: outgoing Re-Hook frame at 3.60s during Story start (8.0s) on default draft must NOT teleport to 11.60s
        const defaultDraft = makeDraft({ videoDuration: 170 });
        expect(mediaTimeToTimelineTime(defaultDraft, 3.6, 8.0, 170)).toBe(8.0);
        // Live actualClipDuration overrides stale draft.videoDuration for loop wrap math
        expect(mediaTimeToTimelineTime(draft, 2.5, 40.0, 32)).toBeCloseTo(38.5, 5);
    });
});

describe("getActiveSubtitleTimelineTimes", () => {
    const subs = [
        { id: "s1", start: 0.5, end: 2.0, text: "Before story offset" },
        { id: "s2", start: 2.5, end: 4.5, text: "First story line" },
        { id: "s3", start: 13.0, end: 15.0, text: "Inside hook and story" },
        { id: "s4", start: 21.0, end: 23.0, text: "Inside rehook and later angle" },
    ];

    it("starts from Story clip start when Hook and Re-Hook CCs are switched off", () => {
        const draft = makeDraft({
            showSubtitles: true,
            subtitles: subs,
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, clipStartOffset: 12, showSubtitles: false },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 4, clipStartOffset: 20, showSubtitles: false },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 30, clipStartOffset: 2 },
            ],
        });
        // preStoryDur=8, storyOffset=2 -> s1(0.5)<2 skipped; s2(2.5)->8.5; s3(13)->19; s4(21)->27
        expect(getActiveSubtitleTimelineTimes(draft)).toEqual([8.5, 19, 27]);
    });

    it("includes Hook cue times when Hook CC is on and skips mid-story cards with CC off", () => {
        const draft = makeDraft({
            showSubtitles: true,
            subtitles: subs,
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, clipStartOffset: 12, showSubtitles: true },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 4, clipStartOffset: 20, showSubtitles: false },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 15, clipStartOffset: 2 },
                { id: "scene-3", title: "Angle", subtitle: "S", duration: 15, showSubtitles: false },
            ],
        });
        // Hook: s3(13) -> 13-12 = 1.0
        // Story [8, 23): s2(2.5)->8.5, s3(13)->19.0
        // Angle [23, 38) CC off: s4(21)->27.0 skipped
        expect(getActiveSubtitleTimelineTimes(draft)).toEqual([1, 8.5, 19]);
    });

    it("respects Hook CC off when no custom offsets or Re-Hook are set", () => {
        const draft = makeDraft({
            showSubtitles: true,
            subtitles: [
                { id: "a", start: 1.5, end: 3.0, text: "Hook region" },
                { id: "b", start: 5.0, end: 7.0, text: "Story region" },
            ],
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, showSubtitles: false },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 20 },
            ],
        });
        expect(getActiveSubtitleTimelineTimes(draft)).toEqual([5]);
    });

    it("includes a subtitle straddling storyOffset at preStoryDur (10.0s) instead of skipping to the second cue", () => {
        const draft = makeDraft({
            showSubtitles: true,
            subtitles: [
                { id: "c1", start: 0.0, end: 2.8, text: "Like, look, us South Asian man, right?" },
                { id: "c2", start: 2.8, end: 4.5, text: "We've been here for a long time." },
                { id: "c3", start: 4.5, end: 7.0, text: "You know, like, a lot of immigrant groups." },
            ],
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, clipStartOffset: 19.6, showSubtitles: false },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 6, clipStartOffset: 161.7, showSubtitles: false },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 167, clipStartOffset: 0.9 },
            ],
        });
        expect(getActiveSubtitleTimelineTimes(draft)).toEqual([10, 11.9, 13.6]);
    });
});

describe("findSubtitleAtMediaTime, getSceneRoleLabel, isSharedReHookScene & getKeyframeTelemetryTint", () => {
    it("absorbs IEEE-754 float drift at half-open subtitle boundaries", () => {
        const subs = [
            { id: "1", start: 0, end: 2.8, text: "First" },
            { id: "2", start: 2.8, end: 4.5, text: "Second" },
            { id: "3", start: 4.5, end: 7.0, text: "Third" },
        ];
        expect(findSubtitleAtMediaTime(subs, 0.9 + (11.9 - 10))?.id).toBe("2");
        expect(findSubtitleAtMediaTime(subs, 0.9 + (13.6 - 10))?.id).toBe("3");
    });

    it("resolves canonical scene role labels and shared Re-Hook state", () => {
        const scenes = createDefaultVideoDraft().scenes;
        expect(getSceneRoleLabel(scenes, 0)).toBe("01. HOOK");
        expect(getSceneRoleLabel(scenes, 1)).toBe("02. RE-HOOK");
        expect(getSceneRoleLabel(scenes, 2)).toBe("03. STORY");
        expect(isSharedReHookScene(scenes, 1)).toBe(true);
        expect(isSharedReHookScene(scenes, 0)).toBe(false);
    });

    it("blends keyframe telemetry tint smoothly from PRE blue to GLIDE gold", () => {
        const kfs = [
            { id: "k1", time: 4, zoom: 120, posX: 50, easing: "snap" as const, pre: { time: 2, zoom: 100, posX: 50 } },
            { id: "k2", time: 10, zoom: 150, posX: 60, easing: "smooth" as const },
        ];
        expect(getKeyframeTelemetryTint(kfs, 1, "post", -1)).toBe("var(--ui-text-dim)");
        expect(getKeyframeTelemetryTint(kfs, 3, "post", -1)).toBe("var(--ui-pre)");
        expect(getKeyframeTelemetryTint(kfs, 7, "post", -1)).toBe("color-mix(in oklch, var(--ui-accent) 50%, var(--ui-pre))");
        expect(getKeyframeTelemetryTint(kfs, 15, "post", -1)).toBe("var(--ui-accent)");
    });

    it("formats SRT content cleanly", () => {
        const srt = buildSrtContent([{ id: "1", start: 1.25, end: 3.5, text: "Hello world" }]);
        expect(srt).toBe("1\n00:00:01,250 --> 00:00:03,500\nHello world\n");
    });

    it("keeps VideoDraftResolver in parity with anchored vs un-anchored 02. Re-Hook copy", () => {
        const baseScenes = [
            { id: "scene-1", title: "HOOK TITLE", subtitle: "HOOK SUB", duration: 4 },
            { id: "rehook-1", title: "OWN REHOOK", subtitle: "OWN SUB", duration: 4, shareHookText: true },
            { id: "scene-2", title: "STORY TITLE", subtitle: "STORY SUB", duration: 20 },
        ];
        const anchoredDraft = makeDraft({ headline: "HOOK TITLE", subtitle: "HOOK SUB", scenes: baseScenes });

        expect(isSharedReHookScene(anchoredDraft.scenes, 1)).toBe(true);
        expect(VideoDraftResolver.get("video-headline", anchoredDraft, 5)).toBe("HOOK TITLE");
        expect(VideoDraftResolver.get("video-subtitle", anchoredDraft, 5)).toBe("HOOK SUB");

        const editedAnchored = VideoDraftResolver.set("video-headline", "UPDATED HOOK", anchoredDraft, 5);
        expect(editedAnchored.scenes[0]?.title).toBe("UPDATED HOOK");
        expect(editedAnchored.headline).toBe("UPDATED HOOK");
        expect(editedAnchored.scenes[1]?.title).toBe("OWN REHOOK");

        const unanchoredDraft = makeDraft({
            headline: "HOOK TITLE",
            subtitle: "HOOK SUB",
            scenes: baseScenes.map((s, idx) => (idx === 1 ? { ...s, shareHookText: false } : s)),
        });
        expect(isSharedReHookScene(unanchoredDraft.scenes, 1)).toBe(false);
        expect(VideoDraftResolver.get("video-headline", unanchoredDraft, 5)).toBe("OWN REHOOK");

        const editedUnanchored = VideoDraftResolver.set("video-headline", "UPDATED REHOOK", unanchoredDraft, 5);
        expect(editedUnanchored.scenes[1]?.title).toBe("UPDATED REHOOK");
        expect(editedUnanchored.scenes[0]?.title).toBe("HOOK TITLE");
        expect(editedUnanchored.headline).toBe("HOOK TITLE");
    });

    it("computes scene boundaries, unique IDs, pacing, monetisation padding, and subtitle jump targets", () => {
        const healed = ensureUniqueSceneIds([
            { id: "dup", title: "A", duration: 4 },
            { id: "dup", title: "B", duration: 4, mediaType: "image" },
            { id: "", title: "C", duration: 20 },
        ]);
        expect(new Set(healed.map((s) => s.id)).size).toBe(3);

        expect(getSceneBoundaries([])).toEqual([]);
        expect(getSceneBoundaries(healed)).toMatchObject([
            { id: "dup", idx: 0, start: 0, end: 4, mediaType: "video", mediaUrl: undefined },
            { id: "scene-2", idx: 1, start: 4, end: 8, mediaType: "image", mediaUrl: undefined },
            { id: "scene-3", idx: 2, start: 8, end: 28, mediaType: "video", mediaUrl: undefined },
        ]);

        const paced = calculatePsychologyPacedScenes(45, [
            { id: "scene-1", title: "H", duration: 4, clipStartOffset: 10 },
            { id: "rehook-1", title: "R", duration: 4, clipStartOffset: 20 },
            { id: "scene-2", title: "S", duration: 12, clipStartOffset: 5 },
        ]);
        expect(paced[0]?.duration).toBe(4);
        expect(paced[1]?.duration).toBe(4);
        expect(paced[2]?.duration).toBe(40);

        const shortDraft = makeDraft({
            enableOutro: true,
            outroDuration: 5,
            scenes: [
                { id: "scene-1", title: "H", duration: 4 },
                { id: "scene-2", title: "S", duration: 10 },
            ],
        });
        const padded = autoPadToMonetisationThreshold(shortDraft, 61.5);
        expect(padded.scenes[1]?.duration).toBeCloseTo(52.5, 5);

        const jumpDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", duration: 4, clipStartOffset: 15 },
                { id: "rehook-1", title: "R", duration: 4, clipStartOffset: 30 },
                { id: "scene-2", title: "S", duration: 40, clipStartOffset: 2 },
            ],
        });
        expect(getMediaSubtitleTimelineTime(jumpDraft, 16.5)).toBe(1.5);
        expect(getMediaSubtitleTimelineTime(jumpDraft, 32)).toBe(6);
        expect(getMediaSubtitleTimelineTime(jumpDraft, 5)).toBe(11);
    });

    it("resolves active scene at exact end-of-timeline without wrapping back to Hook when Outro is disabled", () => {
        const noOutroDraft = makeDraft({
            enableOutro: false,
            scenes: [
                { id: "scene-1", title: "H", duration: 4 },
                { id: "rehook-1", title: "R", duration: 4 },
                { id: "scene-2", title: "S", duration: 12 },
            ],
        });
        expect(getActiveSceneAtTime(noOutroDraft, 20)).toEqual({
            scene: noOutroDraft.scenes[2],
            isOutro: false,
            sceneIndex: 2,
        });

        const withOutroDraft = makeDraft({ ...noOutroDraft, enableOutro: true, outroDuration: 5 });
        expect(getActiveSceneAtTime(withOutroDraft, 20)).toEqual({
            scene: null,
            isOutro: true,
            sceneIndex: 3,
        });

        const nanPaced = calculatePsychologyPacedScenes(Number.NaN, noOutroDraft.scenes);
        expect(nanPaced[2]?.duration).toBe(4);
    });
});

describe("parseScrubPillInput (Bug #7 regression)", () => {
    it("parses integer and decimal inputs with %, ms, px, or s unit suffixes and clamps bounds", () => {
        expect(parseScrubPillInput("600ms", 100, 2000)).toBe(600);
        expect(parseScrubPillInput("36px", 12, 72)).toBe(36);
        expect(parseScrubPillInput("150%", 100, 300)).toBe(150);
        expect(parseScrubPillInput("2s", 1, 10)).toBe(2);
        expect(parseScrubPillInput(" -45 px ", -100, 100)).toBe(-45);
        expect(parseScrubPillInput("120.6%", 50, 200)).toBe(121);
        expect(parseScrubPillInput("9999ms", 100, 2000)).toBe(2000);
        expect(parseScrubPillInput("-500%", 0, 100)).toBe(0);
        expect(parseScrubPillInput("5.5s", 0.2, 10, 0.1)).toBe(5.5);
        expect(parseScrubPillInput("5.54s", 0.2, 10, 0.1)).toBe(5.5);
        expect(parseScrubPillInput("99s", 0.2, 8, 0.1)).toBe(8);
    });

    it("rejects empty, unit-only, non-finite, and malformed text inputs", () => {
        expect(parseScrubPillInput("", 0, 100)).toBeNull();
        expect(parseScrubPillInput("   ", 0, 100)).toBeNull();
        expect(parseScrubPillInput("ms", 0, 100)).toBeNull();
        expect(parseScrubPillInput("abc%", 0, 100)).toBeNull();
        expect(parseScrubPillInput("Infinity", 0, 100)).toBeNull();
    });
});

describe("Portion D Stage 2 regressions (Bugs #10, #12, #26)", () => {
    it("steps across split snap PRE/POST stops and wraps cleanly (Bug #10)", () => {
        const kfs: VideoKeyframe[] = [
            { id: "k2", time: 12, zoom: 120, posX: 60, easing: "snap", pre: { time: 10, zoom: 100, posX: 50 } },
            { id: "k1", time: 5, zoom: 100, posX: 50, easing: "smooth" },
            { id: "k3", time: 18, zoom: 140, posX: 40, easing: "snap" },
        ];
        expect(resolveKeyframeJumpStop(kfs, 5, "next")).toEqual({ time: 10, side: "pre" });
        expect(resolveKeyframeJumpStop(kfs, 10, "next")).toEqual({ time: 12, side: "post" });
        expect(resolveKeyframeJumpStop(kfs, 12, "prev")).toEqual({ time: 10, side: "pre" });
        expect(resolveKeyframeJumpStop(kfs, 12, "next")).toEqual({ time: 18, side: "post" });
        expect(resolveKeyframeJumpStop(kfs, 18, "next")).toEqual({ time: 5, side: "post" });
        expect(resolveKeyframeJumpStop(kfs, 5, "prev")).toEqual({ time: 18, side: "post" });
    });

    it("resolves telemetry PRE tint safely even when sortedKeyframes differs in order from draft.keyframes (Bug #12)", () => {
        const sortedKfs: VideoKeyframe[] = [
            { id: "g1", time: 5, zoom: 120, posX: 60, easing: "smooth" },
            { id: "s2", time: 20, zoom: 100, posX: 50, easing: "snap" },
        ];
        expect(getKeyframeTelemetryTint(sortedKfs, 20, "pre", true, true)).toBe("var(--ui-pre)");
        expect(getKeyframeTelemetryTint(sortedKfs, 5, "post", false, true)).toBe("var(--ui-accent)");
    });

    it("seeks card subtitles via wrapMediaTime and clamps inside card bounds (Bug #26)", () => {
        const draft = makeDraft({
            videoDuration: 30,
            scenes: [
                { id: "hook", title: "H", subtitle: "", duration: 10 },
                { id: "story", title: "S", subtitle: "", duration: 25 },
                { id: "angle", title: "A", subtitle: "", duration: 15 },
            ],
        });
        expect(resolveSceneSubtitleSeekTime(draft, { start: 35, end: 50 }, 15, 8, 0)).toBe(38);
        expect(resolveSceneSubtitleSeekTime(draft, { start: 25, end: 40 }, 15, 4, 0)).toBe(34);
        expect(resolveSceneSubtitleSeekTime(draft, { start: 25, end: 40 }, 15, 24, 0)).toBe(25);
        expect(resolveSceneSubtitleSeekTime(draft, { start: 0, end: 10 }, 10, 15, 0)).toBeCloseTo(9.95, 4);
    });
});

describe("starMorphMath", () => {
    it("morphs cleanly between circular dot (mix=0) and scaled 5-point star (mix=1) with zero stale scratch state", () => {
        expect(buildLogoEmblemPath("dot", "star", 0)).toBe(CIRCLE_PATH_R3);
        expect(buildLogoEmblemPath("dot", "star", -1)).toBe(CIRCLE_PATH_R3);

        const starDefault = buildLogoEmblemPath("dot", "star", 1, 100);
        const cubicCount = (starDefault.match(/ C /g) || []).length;
        expect(cubicCount).toBe(10);
        expect(starDefault.startsWith("M 0.000 -4.450")).toBe(true);
        expect(starDefault.endsWith(" Z")).toBe(true);

        const starScaled = buildLogoEmblemPath("dot", "star", 1, 150);
        expect(starScaled.startsWith("M 0.000 -6.675")).toBe(true);
        expect(buildLogoEmblemPath("dot", "star", 1, 100)).toBe(starDefault);
    });

    it("evaluates spin angles and morph envelope across all spin modes", () => {
        expect(evaluateEmblemCue(0, 0.5, 0.65, "flag-tilt", "star-only", "drift")).toMatchObject({ expandFactor: 0, angleDeg: 0 });
        expect(evaluateEmblemCue(1.65, 0.5, 0.65, "flag-tilt", "star-only", "drift")).toMatchObject({ expandFactor: 0, angleDeg: 0 });

        expect(evaluateEmblemCue(0.5, 0.5, 0.65, "flag-tilt", "star-only", "drift")).toMatchObject({ expandFactor: 1, angleDeg: 126 });
        expect(evaluateEmblemCue(0.5, 0.5, 0.65, "cw-1x", "star-only", "drift")).toMatchObject({ expandFactor: 1, angleDeg: 144 });
        expect(evaluateEmblemCue(0.5, 0.5, 0.65, "cw-2x", "star-only", "drift")).toMatchObject({ expandFactor: 1, angleDeg: 288 });
        expect(evaluateEmblemCue(0.5, 0.5, 0.65, "ccw", "star-only", "drift")).toMatchObject({ expandFactor: 1, angleDeg: -126 });

        const midHold = evaluateEmblemCue(0.5 + 0.65 * 0.5, 0.5, 0.65, "flag-tilt", "star-only", "drift");
        expect(midHold.expandFactor).toBe(1);
        expect(midHold.angleDeg).toBeCloseTo(135, 5);
    });

    it("resolves active multi-cue star animations along the playback timeline", () => {
        const cfg = {
            starCues: [
                { id: "c0", time: 0 },
                { id: "c1", time: 10 },
            ],
            morphDuration: 0.5,
            holdDuration: 0.65,
            spinMode: "cw-1x" as const,
            sequence: "star-only" as const,
            holdFeel: "drift" as const,
        };
        expect(getLogoEmblemState(0.5, cfg)).toMatchObject({ expandFactor: 1, angleDeg: 144 });
        expect(getLogoEmblemState(5.0, cfg)).toMatchObject({ expandFactor: 0, angleDeg: 0 });
        expect(getLogoEmblemState(10.5, cfg)).toMatchObject({ expandFactor: 1, angleDeg: 144 });
        expect(getLogoEmblemState(12.0, cfg)).toMatchObject({ expandFactor: 0, angleDeg: 0 });
    });

    it("lifts the star upward as it expands so its bottom stays anchored on the y=42 baseline", () => {
        expect(getStarDotTransform(0, 0, 100)).toBe("translate(32 39)");
        expect(getStarDotTransform(1, 0, 100)).toBe("translate(32 37.550)");
        expect(getStarDotTransform(1, 144, 150)).toBe("translate(32 35.325) rotate(144.00)");
    });

    it("morphs Dot -> Star -> Crescent -> Dot anti-clockwise with drift vs still hold feel", () => {
        expect(getCueTotalDuration(0.45, 0.5, "star-crescent")).toBeCloseTo(2.35, 5);
        expect(getCueTotalDuration(0.45, 0.5, "star-only")).toBeCloseTo(1.4, 5);

        const starHoldMid = evaluateEmblemCue(0.45 + 0.25, 0.45, 0.5, "ccw", "star-crescent", "drift");
        expect(starHoldMid.shapeA).toBe("star");
        expect(starHoldMid.expandFactor).toBe(1);
        expect(starHoldMid.angleDeg).toBeCloseTo(-135, 3);

        const crescentHoldStill = evaluateEmblemCue(0.45 * 2 + 0.5 + 0.25, 0.45, 0.5, "ccw", "star-crescent", "still");
        expect(crescentHoldStill.shapeA).toBe("crescent");
        expect(crescentHoldStill.expandFactor).toBe(1);
        expect(crescentHoldStill.angleDeg).toBeCloseTo(-360, 3);

        // Drift mode glides crescent cleanly from Turkish orientation (3:00 = -315°) into sharp Pakistani hero pose (1:30 = -360°) via easeOutCubic BEFORE closing
        const crescentArrive = evaluateEmblemCue(0.45 * 2 + 0.5, 0.45, 0.5, "ccw", "star-crescent", "drift");
        expect(crescentArrive.angleDeg).toBeCloseTo(-315, 3);
        const crescentHoldMid = evaluateEmblemCue(0.45 * 2 + 0.5 + 0.25, 0.45, 0.5, "ccw", "star-crescent", "drift");
        expect(crescentHoldMid.angleDeg).toBeCloseTo(-354.375, 2);
        const crescentHoldEnd = evaluateEmblemCue(0.45 * 2 + 0.5 * 2, 0.45, 0.5, "ccw", "star-crescent", "drift");
        expect(crescentHoldEnd.angleDeg).toBeCloseTo(-360, 3);
        const crescentExit = evaluateEmblemCue(2.349, 0.45, 0.5, "ccw", "star-crescent", "drift");
        expect(crescentExit.angleDeg).toBeCloseTo(-360, 3);

        const crescentPath = buildLogoEmblemPath("crescent", "crescent", 1, 100);
        expect((crescentPath.match(/ C /g) || []).length).toBe(10);
        expect(crescentPath.endsWith(" Z")).toBe(true);

        // Liquid crescent -> dot keeps horn anchors radially aligned with zero tangential twist and settles with damped cushion
        const midClosePath = buildLogoEmblemPath("crescent", "dot", 0.5, 100);
        const segMatches = Array.from(midClosePath.matchAll(/ C [-\d.]+ [-\d.]+ [-\d.]+ [-\d.]+ ([-\d.]+) ([-\d.]+)/g));
        const seg5 = segMatches[4];
        expect(segMatches).toHaveLength(10);
        expect(seg5).toBeDefined();
        const rMid = Math.hypot(Number(seg5![1]), Number(seg5![2]));
        expect(rMid).toBeCloseTo(3.5869, 2);
        const origHorn = Array.from(crescentPath.matchAll(/ C [-\d.]+ [-\d.]+ [-\d.]+ [-\d.]+ ([-\d.]+) ([-\d.]+)/g))[4]!;
        expect(Math.atan2(Number(seg5![2]), Number(seg5![1]))).toBeCloseTo(Math.atan2(Number(origHorn[2]), Number(origHorn[1])), 3);

        const settlePeakPath = buildLogoEmblemPath("crescent", "dot", 0.83, 100);
        const settleSeg5 = Array.from(settlePeakPath.matchAll(/ C [-\d.]+ [-\d.]+ [-\d.]+ [-\d.]+ ([-\d.]+) ([-\d.]+)/g))[4]!;
        const rSettle = Math.hypot(Number(settleSeg5[1]), Number(settleSeg5[2]));
        expect(rSettle).toBeLessThan(3.0);
        expect(rSettle).toBeGreaterThan(2.75);
    });
});

describe("Portion F Stage 2 regressions (Bug #21)", () => {
    it("sorts keyframes and starCues ascending and deduplicates scene IDs on draft hydration", () => {
        const hydrated = normalizeHydratedVideoDraft({
            scenes: [
                { id: "dup", title: "Hook", subtitle: "", duration: 4 },
                { id: "dup", title: "Story", subtitle: "", duration: 20 },
            ],
            keyframes: [
                { id: "k2", time: 18, zoom: 120, posX: 60, easing: "smooth" },
                { id: "k1", time: 4, zoom: 100, posX: 50, easing: "snap" },
            ],
            starCues: [
                { id: "c2", time: 14 },
                { id: "c1", time: 1.5 },
            ],
        });
        expect(hydrated.keyframes?.map((k) => k.id)).toEqual(["k1", "k2"]);
        expect(hydrated.starCues?.map((c) => c.id)).toEqual(["c1", "c2"]);
        expect(new Set(hydrated.scenes.map((s) => s.id)).size).toBe(2);

        const emptyScenesHydrated = normalizeHydratedVideoDraft({ scenes: [] });
        expect(emptyScenesHydrated.scenes.length).toBeGreaterThan(0);
    });
});

describe("Portion G Stage 1 regressions (Bug #5 — 4:5 zoom glide & dynamic boxH/topOffsetY parity)", () => {
    it("emits dynamic 4:5 scale, boxH, and topOffsetY expressions across 0% -> 100% zoom glides", () => {
        const draft = makeDraft({
            aspectRatio: "4:5",
            defaultFramingByRatio: { "4:5": { zoom: 0, posX: 50, posY: 50 } },
            enableAmbientBlur: true,
            keyframes: [
                { id: "k0", time: 0, zoom: 0, posX: 50, posY: 50, easing: "smooth" },
                { id: "k1", time: 5, zoom: 100, posX: 50, posY: 50, easing: "smooth" },
            ],
        });
        const hContain = 608;
        const scaleFill = 1350 / hContain;
        const plan = buildSceneFramingPlan(draft, 0, 5, { is45: true, canvasH: 1350, hContain, scaleFill });
        const scaleInfo = plan.scale45Info!;
        const boxInfo = plan.boxHInfo!;
        const topInfo = plan.topYInfo!;

        expect(scaleInfo.isConstant).toBe(false);
        expect(scaleInfo.minV).toBeCloseTo(1, 2);
        expect(scaleInfo.maxV).toBeCloseTo(scaleFill, 2);

        expect(boxInfo.isConstant).toBe(false);
        expect(boxInfo.minH).toBeCloseTo(hContain, 0);
        expect(boxInfo.maxH).toBeCloseTo(1350, 0);

        expect(topInfo.isConstant).toBe(false);
        expect(topInfo.minY).toBeCloseTo(0, 0);
        expect(topInfo.maxY).toBeCloseTo((1350 - hContain) / 2, 0);

        const stage = buildSceneFilterStages(makeSceneFilterCtx(draft, { duration: 5 }));
        expect(stage.filters.some((f) => f.includes("eval=frame"))).toBe(true);
        expect(stage.filters.some((f) => f.includes("[bg_top_spill_0]"))).toBe(true);
    });

    it("applies 4:5 letterbox & ambient spill to landscape photo scenes using probed image dimensions (Bug #25)", () => {
        const draft = makeDraft({ aspectRatio: "4:5", defaultFramingByRatio: { "4:5": { zoom: 0, posX: 50, posY: 100 } }, enableAmbientBlur: true });
        const stage = buildSceneFilterStages(makeSceneFilterCtx(draft, { duration: 5, isImage: true, srcHasAudio: false }));
        expect(stage.filters.some((f) => f.includes("[bg_spill_0]"))).toBe(true);
    });
});

describe("Deep-Clean Merger Regressions (Logo Motion & Aspect Migration)", () => {
    it("honours enableLogo: false in getLogoEmblemState during live playback and scrubbing", () => {
        const disabled = getLogoEmblemState(0.5, { enableLogo: false, starCues: [{ id: "s0", time: 0 }] });
        expect(disabled).toEqual({ shapeA: "dot", shapeB: "dot", mix: 0, expandFactor: 0, angleDeg: 0 });
    });

    it("migrates both POST and PRE snap keyframe zoom/posY cleanly on aspect ratio switch", () => {
        const draft45 = makeDraft({
            aspectRatio: "4:5",
            defaultFramingByRatio: { "4:5": { zoom: 0, posX: 40, posY: 60 } },
            keyframes: [
                {
                    id: "k1",
                    time: 4,
                    zoom: 0,
                    posX: 50,
                    posY: 50,
                    easing: "snap",
                    pre: { time: 3, zoom: 0, posX: 25, posY: 80 },
                },
            ],
        });
        const switched916 = switchVideoAspectRatio(draft45, "9:16");
        expect(switched916.aspectRatio).toBe("9:16");
        expect(getDefaultVideoFraming(switched916, "9:16").zoom).toBe(100);
        const kf = switched916.keyframes?.[0];
        expect(kf?.zoom).toBe(100);
        expect(kf?.posY).toBeUndefined();
        if (kf?.easing === "snap") {
            expect(kf.pre?.zoom).toBe(100);
            expect(kf.pre?.posY).toBeUndefined();
        }
    });

    it("migrates legacy /api/video/ingest/frame-index?name=... URLs on draft hydration", () => {
        const hydrated = normalizeHydratedVideoDraft({
            sourceFrameLogUrl: "/api/video/ingest/frame-index?name=media-123.mp4.tpe-frame-index.json",
        });
        expect(hydrated.sourceFrameLogUrl).toBe("/api/video/ingest?frameIndex=media-123.mp4.tpe-frame-index.json");
    });

    it("deactivates 4:5 ambient blur completely in FILL (>=100%) across DOM detection and FFmpeg filtergraph", () => {
        const fillDraft = makeDraft({
            aspectRatio: "4:5",
            defaultFramingByRatio: { "4:5": { zoom: 100, posX: 50, posY: 100 } },
            enableAmbientBlur: true,
            keyframes: [],
        });
        expect(has45LetterboxFraming(fillDraft)).toBe(false);
        expect(has45LetterboxFraming({ ...fillDraft, aspectRatio: "9:16" })).toBe(false);

        // Keyframe gliding 100% -> 140% (always FILL) must still report false and emit zero FFmpeg blur filters
        const fillPunchDraft = makeDraft({
            ...fillDraft,
            keyframes: [
                { id: "k1", time: 0, zoom: 100, posX: 50, easing: "smooth" },
                { id: "k2", time: 5, zoom: 140, posX: 50, easing: "smooth" },
            ],
        });
        expect(has45LetterboxFraming(fillPunchDraft)).toBe(false);
        const stage = buildSceneFilterStages(makeSceneFilterCtx(fillPunchDraft, { duration: 5 }));
        expect(stage.filters.some((f) => f.includes("boxblur") || f.includes("bg_spill"))).toBe(false);

        // If any keyframe dips below 100% (POST or snap PRE), ambient blur remains eligible
        const mixedDraft = makeDraft({
            ...fillDraft,
            keyframes: [{ id: "k3", time: 3, zoom: 100, posX: 50, easing: "snap", pre: { zoom: 0, posX: 50, posY: 100 } }],
        });
        expect(has45LetterboxFraming(mixedDraft)).toBe(true);

        // A t=0 keyframe at >=100% overrides unused 0% default framing across the entire timeline
        const overriddenStartDraft = makeDraft({
            ...fillDraft,
            defaultFramingByRatio: { "4:5": { zoom: 0, posX: 50, posY: 100 } },
            keyframes: [{ id: "k0", time: 0, zoom: 100, posX: 50, easing: "smooth" }],
        });
        expect(has45LetterboxFraming(overriddenStartDraft)).toBe(false);
    });

    it("streams multi-chunk NDJSON responses with split UTF-8 lines and trailing buffer flush", async () => {
        const enc = new TextEncoder();
        const chunks = [
            enc.encode('{"stage":"A","percent":10}\n{"stage":'),
            enc.encode('"B","percent":55}\n{"stage":"DONE","percent":100}'),
        ];
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const c of chunks) controller.enqueue(c);
                controller.close();
            },
        });
        const events: Array<{ stage: string; percent: number }> = [];
        await consumeNdjsonStream<{ stage: string; percent: number }>(new Response(stream), (evt) => events.push(evt));
        expect(events).toEqual([
            { stage: "A", percent: 10 },
            { stage: "B", percent: 55 },
            { stage: "DONE", percent: 100 },
        ]);
    });

    it("resolves canonical keyframe spans across smooth glides, split pre.time holds, and FILL <-> CONTAIN posY stability", () => {
        const kfs: VideoKeyframe[] = [
            { id: "k2", time: 8, zoom: 120, posX: 60, posY: 100, easing: "snap", pre: { time: 6, zoom: 0, posX: 40, posY: 50 } },
            { id: "k1", time: 2, zoom: 100, posX: 50, posY: 100, easing: "smooth" },
        ];
        // Unsorted input still resolves [2, 6] FILL(100%, posY=100) -> CONTAIN(0%, posY=50) holding posY=50 throughout
        expect(resolveKeyframeSpan(kfs, 4)).toEqual({
            kind: "glide",
            gStart: 2,
            gEnd: 6,
            start: { zoom: 100, posX: 50, posY: 50 },
            end: { zoom: 0, posX: 40, posY: 50 },
        });
        // Dwell hold across [6, 8) stays constant at pre state
        expect(resolveKeyframeSpan(kfs, 7)).toEqual({
            kind: "constant",
            framing: { zoom: 0, posX: 40, posY: 50 },
        });
        // At cut t=8, snaps to post state
        expect(resolveKeyframeSpan(kfs, 8)).toEqual({
            kind: "constant",
            framing: { zoom: 120, posX: 60, posY: 100 },
        });
    });

    it("keeps buildSceneFramingPlan boxH and topOffsetY in parity across unsorted FILL -> CONTAIN + pre.time dwell curves", () => {
        const draft = makeDraft({
            aspectRatio: "4:5",
            defaultFramingByRatio: { "4:5": { zoom: 100, posX: 50, posY: 100 } },
            keyframes: [
                { id: "k2", time: 6, zoom: 100, posX: 50, posY: 100, easing: "snap", pre: { time: 4, zoom: 0, posX: 50, posY: 50 } },
                { id: "k1", time: 0, zoom: 100, posX: 50, posY: 100, easing: "smooth" },
            ],
        });
        const hContain = 608;
        const plan = buildSceneFramingPlan(draft, 0, 6, { is45: true, canvasH: 1350, hContain, scaleFill: 1350 / hContain });
        const boxInfo = plan.boxHInfo!;
        const topInfo = plan.topYInfo!;

        expect(boxInfo.isConstant).toBe(false);
        expect(boxInfo.minH).toBeCloseTo(hContain, 0);
        expect(boxInfo.maxH).toBeCloseTo(1350, 0);
        // Glide [0, 4] + dwell [4, 6) both hold posY=50 without leaking the t=6.0 boundary snap post-state into [0, 6)
        expect(topInfo.isConstant).toBe(false);
        expect(topInfo.minY).toBeCloseTo(0, 0);
        expect(topInfo.maxY).toBeCloseTo((1350 - hContain) / 2, 0);
        expect(topInfo.expr).toContain("if(lt(t,4.0000),");
        expect(topInfo.expr).not.toContain("if(lt(t,6.0000),");
    });

    it("unifies scene fade enablement, audio boundary modes, and live preview transition gain with FFmpeg", () => {
        const draft = makeDraft({
            enableOutro: false,
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4 },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 4, shareHookText: true },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 20 },
            ],
        });

        // Anchored Hook -> Re-Hook uses micro dip (0.06s out / 0.08s in); Re-Hook -> Story uses editorial dip (0.12s / 0.18s)
        const hookFade = resolveSceneFade(draft.scenes, 0);
        const rehookFade = resolveSceneFade(draft.scenes, 1);
        const storyFade = resolveSceneFade(draft.scenes, 2);
        expect(hookFade).toMatchObject({ inEnabled: false, outEnabled: true, outMode: "micro", inDur: 0, outDur: 0.06 });
        expect(rehookFade).toMatchObject({ inEnabled: true, outEnabled: true, inMode: "micro", outMode: "editorial", inDur: 0.08, outDur: 0.12 });
        expect(storyFade).toMatchObject({ inEnabled: true, outEnabled: false, inMode: "editorial", inDur: 0.18, outDur: 0 });

        // Audio boundary modes match FFmpeg: outer start/end = full, symmetric internal = breath
        expect(resolveAudioBoundaryModes(draft.scenes, 0, false)).toEqual({ inAudioMode: "full", outAudioMode: "breath" });
        expect(resolveAudioBoundaryModes(draft.scenes, 1, false)).toEqual({ inAudioMode: "breath", outAudioMode: "breath" });
        expect(resolveAudioBoundaryModes(draft.scenes, 2, false)).toEqual({ inAudioMode: "breath", outAudioMode: "full" });

        // Preview audio gain matches: mid-scene returns 1, symmetric internal peak dips to 0.25 (-12dB), outer fade-in dips to 0.0
        expect(getHookTransitionFade(draft, 15)).toBe(0);
        expect(evaluateSceneTransition(draft, 15).audioGain).toBe(1);
        expect(evaluateSceneTransition(draft, 4.0).audioGain).toBeCloseTo(0.25, 5);

        const outerFadeInDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, fadeIn: true },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 20, fadeIn: false },
            ],
        });
        expect(getHookTransitionFade(outerFadeInDraft, 0)).toBeCloseTo(1, 5);
        expect(evaluateSceneTransition(outerFadeInDraft, 0).audioGain).toBeCloseTo(0, 5);
        // One-sided internal fade (Hook out ON, Story in OFF) uses declick -> steady 1.0 audio gain
        expect(resolveAudioBoundaryModes(outerFadeInDraft.scenes, 0, false).outAudioMode).toBe("declick");
        expect(evaluateSceneTransition(outerFadeInDraft, 3.98).audioGain).toBe(1);
    });

    it("clamps Hook/Re-Hook/Story clipStartOffset cleanly and auto-adapts Story duration to avoid silent tail-looping", () => {
        const draft = makeDraft({
            videoDuration: 100,
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4 },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 4 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 100 },
            ],
        });
        // Hook offset clamps to clipDur - hookDur (96s)
        const hookClamped = setSceneClipStartOffset(draft, 0, 99.5);
        expect(hookClamped.scenes[0]?.clipStartOffset).toBe(96);

        // Story offset trims 12.5s off front and auto-adapts Story duration 100s -> 87.5s
        const storyTrimmed = setSceneClipStartOffset(draft, 2, 12.5);
        expect(storyTrimmed.scenes[2]?.clipStartOffset).toBe(12.5);
        expect(storyTrimmed.scenes[2]?.duration).toBe(87.5);

        // Resetting Story offset restores full 100s adapted duration
        const storyReset = setSceneClipStartOffset(storyTrimmed, 2, undefined);
        expect(storyReset.scenes[2]?.clipStartOffset).toBeUndefined();
        expect(storyReset.scenes[2]?.duration).toBe(100);

        // Custom manual Story duration (e.g. 24s) is preserved untouched when nudging Story offset
        const manualStoryDraft = makeDraft({
            videoDuration: 100,
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 24 },
            ],
        });
        const manualTrimmed = setSceneClipStartOffset(manualStoryDraft, 1, 10);
        expect(manualTrimmed.scenes[1]?.clipStartOffset).toBe(10);
        expect(manualTrimmed.scenes[1]?.duration).toBe(24);

        // Overflowing Story duration (104.1s or 95s on 101.8s clip) trims cleanly to clipDur - offset so no tail loop forms
        const overflowingDraft = makeDraft({
            videoDuration: 101.8,
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4 },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 4 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 104.1 },
            ],
        });
        const overflowTrimmed = setSceneClipStartOffset(overflowingDraft, 2, 15);
        expect(overflowTrimmed.scenes[2]?.clipStartOffset).toBe(15);
        expect(overflowTrimmed.scenes[2]?.duration).toBe(86.8);

        const partialOverflowDraft = makeDraft({
            videoDuration: 101.8,
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 95 },
            ],
        });
        const partialTrimmed = setSceneClipStartOffset(partialOverflowDraft, 1, 15);
        expect(partialTrimmed.scenes[1]?.clipStartOffset).toBe(15);
        expect(partialTrimmed.scenes[1]?.duration).toBe(86.8);

        // Preserves centisecond (0.01s) precision and floor-adapts Story so 101.85s never emits a phantom wrap tail
        const centisecondHook = setSceneClipStartOffset(overflowingDraft, 0, 19.62);
        expect(centisecondHook.scenes[0]?.clipStartOffset).toBe(19.62);

        const paced101 = calculatePsychologyPacedScenes(101.85, [
            { id: "scene-1", title: "H", duration: 4 },
            { id: "rehook-1", title: "R", duration: 4 },
            { id: "scene-2", title: "Story", duration: 52 },
        ]);
        expect(paced101[2]?.duration).toBe(101.8);
        expect(getBodyMediaSlices(paced101, 101.85)).toEqual([
            { timelineStart: 8, timelineEnd: 109.8, mediaStart: 0, mediaEnd: 101.8 },
        ]);
        expect(getMasterClipDuration({ videoDuration: 101.85 })).toBe(101.85);
        expect(getMasterClipDuration({ sourceFrameIndex: { duration: 42.5 } as VideoDraft["sourceFrameIndex"] })).toBe(42.5);
    });

    it("enables dual-deck only on desktop non-contiguous timelines, clamps media targets, and skips unity FFmpeg volume filter", () => {
        const cutDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, clipStartOffset: 12 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 40 },
            ],
        });
        expect(shouldUseStandbyDeck(cutDraft, false)).toBe(true);
        expect(shouldUseStandbyDeck(cutDraft, true)).toBe(false);
        expect(clampMediaTarget(105, 100)).toBe(99.99);
        expect(clampMediaTarget(19.6, 100)).toBeCloseTo(19.6, 5);
        expect(clampMediaTarget(Number.NaN, 100)).toBe(0);
        expect(clampMediaTarget(-5, 100)).toBe(0);
        expect(clampMediaTarget(Number.POSITIVE_INFINITY, 100)).toBe(0);

        // Single-pass evaluateSceneTransition returns identical frozen object mid-scene (zero allocation)
        const midA = evaluateSceneTransition(cutDraft, 20);
        const midB = evaluateSceneTransition(cutDraft, 25);
        expect(midA).toBe(midB);
        expect(midA).toEqual({ fade: 0, audioGain: 1 });

        // Unity gain omits redundant `volume=1.000`, non-unity preserves explicit gain
        const unityFilters = buildAudioFadeFilters(1, 10, 0.18, 0.12, "breath", "full");
        expect(unityFilters.some((f) => f === "volume=1.000")).toBe(false);
        const scaledFilters = buildAudioFadeFilters(0.5, 10, 0.18, 0.12, "breath", "full");
        expect(scaledFilters[0]).toBe("volume=0.500");
    });
});

describe("Code Hygiene & Edge-Case Audit Regressions", () => {
    it("rejects malformed/negative time inputs, supports HH:MM:SS, and guards non-finite timecodes", () => {
        expect(parseTimeInput(":")).toBeNull();
        expect(parseTimeInput(":30")).toBeNull();
        expect(parseTimeInput("1:")).toBeNull();
        expect(parseTimeInput("1:-30")).toBeNull();
        expect(parseTimeInput("-5")).toBeNull();
        expect(parseTimeInput("01:02:03.5")).toBe(3723.5);

        expect(formatTimecode(Number.POSITIVE_INFINITY)).toBe("00:00.0");
        expect(formatTimecode(Number.NEGATIVE_INFINITY)).toBe("00:00.0");
        expect(formatPreciseTimecode(Number.POSITIVE_INFINITY)).toBe("00:00.0000");
        expect(formatPreciseTimecode(-1)).toBe("00:00.0000");
    });

    it("nudges VFR intermediate timestamps strictly to adjacent frames and sanitizes NaN / zero delta", () => {
        const vfr = {
            mediaUrl: "clip.mp4",
            fps: 30,
            nominalFps: 30,
            startTime: 0,
            duration: 1,
            frameCount: 4,
            cfr: false,
            keyframes: [0],
            pts: [0, 0.04, 0.09, 0.14],
        };
        expect(nudgeTimeToFrame(0.039, 1, 30, vfr)).toBeCloseTo(0.04, 6);
        expect(nudgeTimeToFrame(0.039, -1, 30, vfr)).toBeCloseTo(0, 6);
        expect(nudgeTimeToFrame(0.039, 0, 30, vfr)).toBeCloseTo(0.04, 6);
        expect(nudgeTimeToFrame(Number.NaN, 1, 30, vfr)).toBeCloseTo(0.04, 6);
        expect(nudgeTimeToFrame(Number.NaN, 0, 30)).toBe(0);
    });

    it("returns storyIdx = -1 on 1-scene and [Hook, Re-Hook] timelines without mutating Hook as Story", () => {
        const oneScene = [{ id: "scene-1", title: "H", duration: 4, clipStartOffset: 10 }];
        expect(getTimelineStructure(oneScene).storyIdx).toBe(-1);
        expect(getTimelineStructure(oneScene).storyOffset).toBe(0);
        expect(getSceneRoleLabel(oneScene, 0)).toBe("01. HOOK");
        expect(resolveSceneFade(oneScene, 0).inEnabled).toBe(false);

        const twoHookRehook = [
            { id: "scene-1", title: "H", duration: 4 },
            { id: "rehook-1", title: "R", duration: 4 },
        ];
        expect(getTimelineStructure(twoHookRehook).storyIdx).toBe(-1);
        expect(getSceneRoleLabel(twoHookRehook, 1)).toBe("02. RE-HOOK");
    });

    it("tints parked SNAP POST gold and SNAP PRE blue in keyframeTelemetry", () => {
        const kfs: VideoKeyframe[] = [
            { id: "s1", time: 5, zoom: 120, posX: 50, easing: "snap", pre: { time: 4, zoom: 100, posX: 50 } },
            { id: "s2", time: 10, zoom: 140, posX: 60, easing: "smooth" },
        ];
        expect(getKeyframeTelemetryTint(kfs, 5, "post", true, true)).toBe("var(--ui-accent)");
        expect(getKeyframeTelemetryTint(kfs, 5, "pre", true, true)).toBe("var(--ui-pre)");
    });

    it("handles options.scenes, unsorted subtitle arrays, looped tails, and hidden-CC SRT export", () => {
        const unsorted = [
            { id: "b", start: 5, end: 7, text: "Second" },
            { id: "a", start: 1, end: 3, text: "First" },
        ];
        expect(findSubtitleAtMediaTime(unsorted, 2)?.id).toBe("a");
        expect(findSubtitleAtMediaTime(unsorted, 6)?.id).toBe("b");

        const loopedDraft = makeDraft({
            videoDuration: 10,
            showSubtitles: false,
            subtitles: [{ id: "s1", start: 2, end: 4, text: "Loop line" }],
            scenes: [
                { id: "scene-1", title: "H", duration: 4 },
                { id: "scene-2", title: "Story", duration: 18 },
            ],
        });
        expect(buildTimelineSrtContent(loopedDraft)).toContain("Loop line");

        const shownLooped = { ...loopedDraft, showSubtitles: true };
        const times = getActiveSubtitleTimelineTimes(shownLooped);
        expect(times.length).toBeGreaterThanOrEqual(2);

        const customScenes = [{ id: "scene-1", title: "H", duration: 4, clipStartOffset: 2 }];
        const projected = projectSubtitlesToTimeline(
            { ...shownLooped, scenes: [{ id: "scene-1", title: "H", duration: 4, clipStartOffset: 0 }] },
            { scenes: customScenes }
        );
        expect(projected[0]?.start).toBeCloseTo(0, 4);
    });

    it("guards evaluateEmblemCue against NaN and non-positive morph durations", () => {
        expect(evaluateEmblemCue(Number.NaN, 0.45, 0.5, "ccw")).toEqual({
            shapeA: "dot",
            shapeB: "dot",
            mix: 0,
            expandFactor: 0,
            angleDeg: 0,
        });
        expect(evaluateEmblemCue(0.2, 0, 0.5, "ccw")).toEqual({
            shapeA: "dot",
            shapeB: "dot",
            mix: 0,
            expandFactor: 0,
            angleDeg: 0,
        });
    });

    it("applies static 4:5 punch-in zoom >100% and avoids double-scaling dynamic 4:5 punch-in", () => {
        const staticPunch = makeDraft({
            aspectRatio: "4:5",
            defaultFramingByRatio: { "4:5": { zoom: 150, posX: 50, posY: 100 } },
            keyframes: [],
        });
        const staticStage = buildSceneFilterStages(makeSceneFilterCtx(staticPunch));
        expect(staticStage.filters.some((f) => f.includes("scale=1620:2026:force_original_aspect_ratio=increase"))).toBe(true);

        const dynamicPunch = makeDraft({
            aspectRatio: "4:5",
            defaultFramingByRatio: { "4:5": { zoom: 100, posX: 50, posY: 100 } },
            keyframes: [
                { id: "k0", time: 0, zoom: 100, posX: 50, easing: "smooth" },
                { id: "k1", time: 4, zoom: 150, posX: 50, easing: "smooth" },
            ],
        });
        const dynStage = buildSceneFilterStages(makeSceneFilterCtx(dynamicPunch));
        expect(dynStage.filters.some((f) => f.includes("scale=w='max(1080,ceil(") && f.includes(":eval=frame") && !f.includes("scale=1080:1350"))).toBe(true);
    });
});

describe("Hook & Re-Hook body-span dragger mapping", () => {
    const baseScenes = [
        { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 30 },
        { id: "rehook-1", title: "Re-Hook", duration: 4, clipStartOffset: 80 },
        { id: "scene-2", title: "Story", duration: 40, clipStartOffset: 10 },
        { id: "scene-3", title: "Angle", duration: 30, clipStartOffset: 65 },
    ];

    it("excludes 01 Hook and 02 Re-Hook and maps 03 Story & 04 Angle edits 1:1", () => {
        const slices = getBodyMediaSlices(baseScenes, 120);
        expect(slices).toEqual([
            { timelineStart: 8, timelineEnd: 48, mediaStart: 10, mediaEnd: 50 },
            { timelineStart: 48, timelineEnd: 78, mediaStart: 65, mediaEnd: 95 },
        ]);

        // Hook at media 30s -> timeline 8 + (30 - 10) = 28s inside 03 Story
        expect(mapSourceOffsetToBodyTimeline(slices, 30, 4)).toEqual({
            timelineStart: 28,
            visibleDuration: 4,
            inRange: true,
        });
        // Re-Hook at media 80s -> timeline 48 + (80 - 65) = 63s inside 04 Angle
        expect(mapSourceOffsetToBodyTimeline(slices, 80, 4)).toEqual({
            timelineStart: 63,
            visibleDuration: 4,
            inRange: true,
        });

        // Editing 03 Story clipStartOffset (10 -> 15) & duration (40 -> 25) immediately shifts Hook & Re-Hook positions
        const editedStory = [
            baseScenes[0]!,
            baseScenes[1]!,
            { ...baseScenes[2]!, clipStartOffset: 15, duration: 25 },
            { ...baseScenes[3]!, clipStartOffset: 70, duration: 20 },
        ];
        const editedSlices = getBodyMediaSlices(editedStory, 120);
        expect(mapSourceOffsetToBodyTimeline(editedSlices, 30, 4)).toEqual({
            timelineStart: 23, // 8 + (30 - 15)
            visibleDuration: 4,
            inRange: true,
        });
        expect(mapSourceOffsetToBodyTimeline(editedSlices, 80, 4)).toEqual({
            timelineStart: 43, // 33 + (80 - 70)
            visibleDuration: 4,
            inRange: true,
        });
    });

    it("spans contiguous Story->Angle cuts seamlessly and stops highlight at jump-cut seams", () => {
        const contiguous = [
            { id: "scene-1", title: "Hook", duration: 4 },
            { id: "rehook-1", title: "Re-Hook", duration: 4 },
            { id: "scene-2", title: "Story", duration: 40, clipStartOffset: 10 },
            { id: "scene-3", title: "Angle", duration: 30 }, // contiguous media 50..80
        ];
        const contSlices = getBodyMediaSlices(contiguous, 120);
        expect(mapSourceOffsetToBodyTimeline(contSlices, 48, 4)).toEqual({
            timelineStart: 46,
            visibleDuration: 4, // 2s in Story + 2s in Angle
            inRange: true,
        });

        // Jump cut (Story 10..50, Angle 65..95): highlight clips cleanly at the 03/04 seam
        const jumpSlices = getBodyMediaSlices(baseScenes, 120);
        expect(mapSourceOffsetToBodyTimeline(jumpSlices, 48, 4)).toEqual({
            timelineStart: 46,
            visibleDuration: 2,
            inRange: true,
        });
    });

    it("parks non-destructively at nearest body boundary when offset is outside trimmed body footage", () => {
        const slices = getBodyMediaSlices(baseScenes, 120);
        // Before 03 Story start (media 5 < 10) -> parks at left edge of 03 Story (t=8) with zero highlight
        expect(mapSourceOffsetToBodyTimeline(slices, 5, 4)).toEqual({
            timelineStart: 8,
            visibleDuration: 0,
            inRange: false,
        });
        // In cut gap between 03 Story (..50) and 04 Angle (65..) -> parks at 03/04 seam (t=48)
        expect(mapSourceOffsetToBodyTimeline(slices, 58, 4)).toEqual({
            timelineStart: 48,
            visibleDuration: 0,
            inRange: false,
        });
        // Past 04 Angle end (media 108 > 95) -> parks at right edge of 04 Angle (t=78)
        expect(mapSourceOffsetToBodyTimeline(slices, 108, 4)).toEqual({
            timelineStart: 78,
            visibleDuration: 0,
            inRange: false,
        });
    });

    it("maps reverse handle drags 1:1 across body slices, skips photo B-roll gaps, and caps flush at tail", () => {
        const withPhotoGap = [
            { id: "scene-1", title: "Hook", duration: 4 },
            { id: "rehook-1", title: "Re-Hook", duration: 4 },
            { id: "scene-2", title: "Story", duration: 40, clipStartOffset: 10 },
            { id: "scene-photo", title: "Photo", duration: 10, mediaType: "image" as const },
            { id: "scene-3", title: "Angle", duration: 30, clipStartOffset: 65 },
        ];
        const slices = getBodyMediaSlices(withPhotoGap, 120);
        // Dragging into 01/02 clamps cleanly to 03 Story start (media 10)
        expect(mapBodyTimelineToHookTarget(slices, 2, 116, 4)?.offset).toBe(10);
        // Dragging inside 03 Story (t=28 -> 20s into Story -> media 30, preserving 0.01s precision)
        expect(mapBodyTimelineToHookTarget(slices, 28, 116, 4)?.offset).toBe(30);
        expect(mapBodyTimelineToHookTarget(slices, 28.04, 116, 4)?.offset).toBe(30.04);
        // Dragging over photo gap snaps to nearest master-video slice edge
        expect(mapBodyTimelineToHookTarget(slices, 51, 116, 4)?.offset).toBe(50);
        expect(mapBodyTimelineToHookTarget(slices, 56, 116, 4)?.offset).toBe(65);
        // Dragging inside 04 Angle (t=73 -> 15s into Angle -> media 80)
        expect(mapBodyTimelineToHookTarget(slices, 73, 116, 4)?.offset).toBe(80);
        // Dragging past end of 04 Angle caps flush so 4s highlight finishes at 95s (91..95)
        expect(mapBodyTimelineToHookTarget(slices, 88, 116, 4)?.offset).toBe(91);
    });

    it("steps and inspects exact native source frames across Hook/Re-Hook/Story offsets for CFR and VFR clips", () => {
        const cfrDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=media-25fps.mp4",
            videoDuration: 200,
            sourceFps: 25,
            sourceMediaInfo: { width: 1920, height: 1080, exactFps: 25, nominalFps: 25, isHdr: false },
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 19.62 },
                { id: "rehook-1", title: "Re-Hook", duration: 6, clipStartOffset: 161.8 },
                { id: "scene-2", title: "Story", duration: 169 },
            ],
        });
        // Timeline 0s -> media 19.62s lies between 25fps frame 490 (19.60s) and frame 491 (19.64s)
        expect(stepTimelineToNativeFrame(cfrDraft, 0, 1)).toBeCloseTo(0.02, 6);
        expect(getNativeFrameInfo(cfrDraft, 0.02)).toEqual({ frameNumber: 491, mediaTime: 19.64, fps: 25, isVfr: false });
        // Story starts at timeline 10s (media 0s) -> timeline 15s = media 5.0s = frame 125
        expect(getNativeFrameInfo(cfrDraft, 15)).toEqual({ frameNumber: 125, mediaTime: 5, fps: 25, isVfr: false });
        expect(stepTimelineToNativeFrame(cfrDraft, 15, 1)).toBeCloseTo(15.04, 6);
        expect(stepTimelineToNativeFrame(cfrDraft, 15, -1)).toBeCloseTo(14.96, 6);
        // Stepping back from Story boundary (10s) steps cleanly onto Re-Hook's final frame (9.96s)
        expect(stepTimelineToNativeFrame(cfrDraft, 10, -1)).toBeCloseTo(9.96, 6);

        // VFR clip uses exact sourceFrameIndex.pts in media space
        const vfrDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=media-vfr.mp4",
            videoDuration: 30,
            sourceFps: 30,
            sourceFrameIndex: {
                mediaUrl: "/api/video/ingest?id=media-vfr.mp4",
                fps: 30,
                nominalFps: 30,
                startTime: 0,
                duration: 30,
                frameCount: 5,
                cfr: false,
                keyframes: [0],
                pts: [10.0, 10.041, 10.095, 10.132, 10.18],
            },
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 10.0 },
                { id: "scene-2", title: "Story", duration: 10 },
            ],
        });
        expect(stepTimelineToNativeFrame(vfrDraft, 0, 1)).toBeCloseTo(0.041, 6);
        expect(stepTimelineToNativeFrame(vfrDraft, 0.041, 1)).toBeCloseTo(0.095, 6);
        expect(stepTimelineToNativeFrame(vfrDraft, 0.095, -1)).toBeCloseTo(0.041, 6);
        expect(getNativeFrameInfo(vfrDraft, 0.095)?.frameNumber).toBe(2);

        // yt-dlp trimmed clips can carry a sub-second non-zero first video packet PTS (startTime)
        const ytdlpCfrDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=media-ytdlp-cfr.mp4",
            videoDuration: 30,
            sourceFps: 25,
            sourceFrameIndex: {
                mediaUrl: "/api/video/ingest?id=media-ytdlp-cfr.mp4",
                fps: 25,
                nominalFps: 25,
                startTime: 0.018,
                duration: 30,
                frameCount: 750,
                cfr: true,
                keyframes: [0],
                pts: [],
            },
            scenes: [{ id: "scene-1", title: "Story", duration: 30 }],
        });
        expect(stepTimelineToNativeFrame(ytdlpCfrDraft, 0.0548, 1)).toBeCloseTo(0.058, 6);
        expect(stepTimelineToNativeFrame(ytdlpCfrDraft, 0.0548, -1)).toBeCloseTo(0.018, 6);
        expect(getNativeFrameInfo(ytdlpCfrDraft, 0.058)).toEqual({ frameNumber: 1, mediaTime: 0.058, fps: 25, isVfr: false });

        const ytdlpVfrDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=media-ytdlp-vfr.mp4",
            videoDuration: 30,
            sourceFps: 25,
            sourceFrameIndex: {
                mediaUrl: "/api/video/ingest?id=media-ytdlp-vfr.mp4",
                fps: 25,
                nominalFps: 25,
                startTime: 0.018,
                duration: 30,
                frameCount: 4,
                cfr: false,
                keyframes: [0],
                pts: [0, 0.04, 0.08, 0.125],
            },
            scenes: [{ id: "scene-1", title: "Story", duration: 30 }],
        });
        expect(stepTimelineToNativeFrame(ytdlpVfrDraft, 0.0548, 1)).toBeCloseTo(0.058, 6);
        expect(stepTimelineToNativeFrame(ytdlpVfrDraft, 0.0548, -1)).toBeCloseTo(0.018, 6);
        expect(getNativeFrameInfo(ytdlpVfrDraft, 0.098)).toEqual({ frameNumber: 2, mediaTime: 0.098, fps: 25, isVfr: true });
    });

    it("forces audioGain === 0 mid-scene and across fade edges when scene.muteAudio is enabled", () => {
        const mutedDraft = makeDraft({
            scenes: [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Muted B-Roll", duration: 6, mediaUrl: "/broll.mp4", fadeIn: true, fadeOut: true, muteAudio: true },
            ],
        });
        expect(evaluateSceneTransition(mutedDraft, 4.05).audioGain).toBe(0);
        expect(evaluateSceneTransition(mutedDraft, 7.0).audioGain).toBe(0);
        expect(evaluateSceneTransition(mutedDraft, 9.95).audioGain).toBe(0);
        expect(evaluateSceneTransition(mutedDraft, 2.0).audioGain).toBe(1);
    });

    it("preserves microsecond clipStartOffset precision and steps native 23.976fps / VFR frames without centisecond loss", () => {
        const draft = makeDraft({
            videoDuration: 120,
            scenes: [
                { id: "scene-1", title: "Hook", subtitle: "S", duration: 6 },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 60 },
            ],
        });
        const microHook = setSceneClipStartOffset(draft, 0, 81.998583);
        expect(microHook.scenes[0]?.clipStartOffset).toBe(81.998583);

        const fps23976 = 24000 / 1001;
        let t = 81.998583;
        const forwardFrames: number[] = [];
        for (let i = 0; i < 4; i++) {
            t = nudgeTimeToFrame(t, 1, fps23976);
            forwardFrames.push(t);
        }
        // Every click must advance strictly by ~1/23.976s (~41.708ms) without getting stuck
        for (let i = 1; i < forwardFrames.length; i++) {
            expect(forwardFrames[i]! - forwardFrames[i - 1]!).toBeCloseTo(1001 / 24000, 5);
        }
        // Stepping back 1 frame returns cleanly to the previous frame
        expect(nudgeTimeToFrame(forwardFrames[3]!, -1, fps23976)).toBeCloseTo(forwardFrames[2]!, 6);

        // VFR sourceFrameIndex PTS steps strictly to adjacent container frames forward & backward
        const vfrIdx: VideoDraft["sourceFrameIndex"] = {
            mediaUrl: "/clip.mkv",
            fps: 24000 / 1001,
            nominalFps: 24000 / 1001,
            startTime: 0,
            duration: 10,
            frameCount: 4,
            cfr: false,
            keyframes: [0],
            pts: [0, 0.042, 0.083, 0.125],
        };
        expect(nudgeTimeToFrame(0.042, 1, fps23976, vfrIdx)).toBeCloseTo(0.083, 6);
        expect(nudgeTimeToFrame(0.083, 1, fps23976, vfrIdx)).toBeCloseTo(0.125, 6);
        expect(nudgeTimeToFrame(0.125, -1, fps23976, vfrIdx)).toBeCloseTo(0.083, 6);
    });

    it("evaluates Outro audio carry eligibility, equal-power tail fade presets, and zero-dip last-scene boundary handoff", () => {
        const disabledDraft = makeDraft({ videoUrl: "/api/video/ingest?id=master.mp4", enableOutro: true, outroAudioCarry: false });
        expect(hasOutroAudioSource(disabledDraft)).toBe(true);
        expect(canCarryOutroAudio(disabledDraft)).toBe(false);

        const mutedLastDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=master.mp4",
            enableOutro: true,
            outroAudioCarry: true,
            scenes: [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Story", duration: 10, muteAudio: true },
            ],
        });
        expect(hasOutroAudioSource(mutedLastDraft)).toBe(false);
        expect(canCarryOutroAudio(mutedLastDraft)).toBe(false);

        const photoLastDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=master.mp4",
            enableOutro: true,
            outroAudioCarry: true,
            scenes: [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Photo", duration: 4, mediaType: "image", mediaUrl: "/photo.jpg" },
            ],
        });
        expect(hasOutroAudioSource(photoLastDraft)).toBe(false);
        expect(canCarryOutroAudio(photoLastDraft)).toBe(false);

        const carryDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=master.mp4",
            enableOutro: true,
            outroDuration: 5,
            outroAudioCarry: true,
            outroAudioFade: "fade-1.5",
            scenes: [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Story", duration: 10, fadeOut: true },
            ],
        });
        expect(canCarryOutroAudio(carryDraft)).toBe(true);
        expect(resolveOutroAudioFadeSec(carryDraft)).toBeCloseTo(1.5, 5);
        expect(resolveOutroAudioFadeSec({ outroDuration: 2, outroAudioFade: "fade-1.5" })).toBeCloseTo(0.9, 5);
        expect(resolveOutroAudioFadeSec({ outroDuration: 10, outroAudioFade: "fade-3" })).toBeCloseTo(3, 5);
        expect(resolveOutroAudioFadeSec({ outroDuration: 10, outroAudioFade: "hard" })).toBe(0);

        // Last scene keeps visual fade-out while audio stays full unity across the Outro boundary
        expect(resolveAudioBoundaryModes(carryDraft.scenes, 1, true, true).outAudioMode).toBe("none");
        const handoff = evaluateSceneTransition(carryDraft, 13.98);
        expect(handoff.fade).toBeGreaterThan(0);
        expect(handoff.audioGain).toBe(1);

        // Outro holds unity until tail fade window then follows cosine equal-power ramp to 0
        expect(evaluateOutroAudioGain(carryDraft, 14.5)).toBe(1);
        expect(evaluateOutroAudioGain(carryDraft, 17.5)).toBe(1);
        expect(evaluateOutroAudioGain(carryDraft, 18.25)).toBeCloseTo(0.5, 4);
        expect(evaluateOutroAudioGain(carryDraft, 19.0)).toBeCloseTo(0, 6);

        // When source clip has only 2s left going into a 5s Outro, audio fades over [1.1s, 2.0s] and holds silence [2.0s, 5.0s]
        const shortTailDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=master.mp4",
            videoDuration: 16,
            enableOutro: true,
            outroDuration: 5,
            outroAudioCarry: true,
            outroAudioFade: "fade-1.5",
            scenes: [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Story", duration: 10 },
            ],
        });
        expect(resolveOutroCarryPlayableDur(shortTailDraft)).toBeCloseTo(2.0, 5);
        expect(evaluateOutroAudioGain(shortTailDraft, 15.0)).toBe(1);
        expect(evaluateOutroAudioGain(shortTailDraft, 15.55)).toBeCloseTo(0.5, 4);
        expect(evaluateOutroAudioGain(shortTailDraft, 16.0)).toBe(0);
        expect(evaluateOutroAudioGain(shortTailDraft, 18.0)).toBe(0);

        // When clip already hits natural EOF at the Outro boundary (0s remaining), Outro starts and stays silent
        const exactEndDraft = makeDraft({
            ...shortTailDraft,
            videoDuration: 14,
        });
        expect(resolveOutroCarryPlayableDur(exactEndDraft)).toBe(0);
        expect(evaluateOutroAudioGain(exactEndDraft, 14.5)).toBe(0);

        // User-trimmed outroAudioDuration (5.5s on an 8s Outro with 10s left) holds 0..4.0s, fades 4.0..5.5s, silences 5.5..8.0s
        const trimmedDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=master.mp4",
            videoDuration: 24,
            enableOutro: true,
            outroDuration: 8,
            outroAudioCarry: true,
            outroAudioFade: "fade-1.5",
            outroAudioDuration: 5.5,
            scenes: [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Story", duration: 10 },
            ],
        });
        expect(resolveOutroCarryMaxDur(trimmedDraft)).toBeCloseTo(8.0, 5);
        expect(resolveOutroCarryPlayableDur(trimmedDraft)).toBeCloseTo(5.5, 5);
        expect(evaluateOutroAudioGain(trimmedDraft, 14.0)).toBe(1);
        expect(evaluateOutroAudioGain(trimmedDraft, 18.0)).toBe(1);
        expect(evaluateOutroAudioGain(trimmedDraft, 18.75)).toBeCloseTo(0.5, 4);
        expect(evaluateOutroAudioGain(trimmedDraft, 19.5)).toBe(0);
        expect(evaluateOutroAudioGain(trimmedDraft, 21.0)).toBe(0);

        // Trimmed outroAudioDuration safely clamps when clip has less remaining audio than requested
        const clampedTrimDraft = makeDraft({
            ...trimmedDraft,
            videoDuration: 17,
        });
        expect(resolveOutroCarryMaxDur(clampedTrimDraft)).toBeCloseTo(3.0, 5);
        expect(resolveOutroCarryPlayableDur(clampedTrimDraft)).toBeCloseTo(3.0, 5);
    });

    it("supports timeline-wide Hook dragging across Master and custom uploaded video cards", () => {
        const scenes = [
            { id: "scene-1", title: "Hook", duration: 4 },
            { id: "scene-2", title: "Story", duration: 20, clipStartOffset: 10 }, // Master [4..24] -> media [10..30]
            { id: "scene-photo", title: "Photo", duration: 6, mediaType: "image" as const, mediaUrl: "data:image/png;base64,AA==" }, // [24..30] skipped
            {
                id: "angle-custom",
                title: "Angle",
                duration: 15,
                mediaUrl: "/api/video/ingest?id=custom-angle.mp4",
                mediaDuration: 25,
                clipStartOffset: 3, // Custom [30..45] -> media [3..18]
            },
        ];

        const slices = getBodyMediaSlices(scenes, 120);
        expect(slices).toHaveLength(2);
        expect(slices[1]).toEqual({
            timelineStart: 30,
            timelineEnd: 45,
            mediaStart: 3,
            mediaEnd: 18,
            sourceSceneId: "angle-custom",
        });

        // Dragging into Story resolves Master offset (no sourceSceneId)
        expect(mapBodyTimelineToHookTarget(slices, 14, 116, 4, undefined, scenes)).toEqual({ offset: 20 });

        // Dragging across photo gap into custom angle links sourceSceneId + exact local media offset
        expect(mapBodyTimelineToHookTarget(slices, 34, 116, 4, undefined, scenes)).toEqual({
            offset: 7,
            sourceSceneId: "angle-custom",
        });

        // Visual span lookup maps linked Hook back onto custom angle card on timeline
        expect(mapSourceOffsetToBodyTimeline(slices, 7, 4, "angle-custom")).toEqual({
            timelineStart: 34,
            visibleDuration: 4,
            inRange: true,
        });

        const baseDraft = makeDraft({ videoDuration: 120, scenes });
        const linkedDraft = setSceneClipStartOffset(baseDraft, 0, 7, { hookSourceSceneId: "angle-custom" });
        expect(linkedDraft.scenes[0]?.hookSourceSceneId).toBe("angle-custom");
        expect(linkedDraft.scenes[0]?.clipStartOffset).toBe(7);
        expect(resolveHookLinkedScene(linkedDraft.scenes, linkedDraft.scenes[0])?.id).toBe("angle-custom");
        expect(resolveEffectiveSceneMedia(linkedDraft.scenes, linkedDraft.scenes[0])).toMatchObject({
            mediaUrl: "/api/video/ingest?id=custom-angle.mp4",
            isCustomVideo: true,
        });
        expect(getTimelineStructure(linkedDraft.scenes).hasPreStoryCut).toBe(true);

        // Dragging back onto Master clears hookSourceSceneId cleanly
        const relinkedMaster = setSceneClipStartOffset(linkedDraft, 0, 20, { hookSourceSceneId: null });
        expect(relinkedMaster.scenes[0]?.hookSourceSceneId).toBeUndefined();
        expect(relinkedMaster.scenes[0]?.clipStartOffset).toBe(20);
    });

    it("reorders body cards with moveBodyScene, locks implicit Master offsets, ripples cues, and preserves hookSourceSceneId", () => {
        const initial = makeDraft({
            videoDuration: 120,
            keyframes: [{ id: "kf-angle", time: 27, zoom: 120, posX: 40, easing: "smooth" }], // 3s into 03. ANGLE (t=24..34)
            starCues: [{ id: "sc-1", time: 26 }], // 2s into 03. ANGLE
            sheenCues: [{ id: "sh-1", time: 28, direction: "rtl" }], // 4s into 03. ANGLE
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 5, hookSourceSceneId: "angle-new" },
                { id: "scene-2", title: "Story", duration: 20 }, // implicit Master start = 0
                {
                    id: "angle-new",
                    title: "Angle",
                    duration: 10,
                    mediaUrl: "/api/video/ingest?id=new.mp4",
                    mediaDuration: 20,
                    clipStartOffset: 2,
                },
            ],
        });

        // Hook (idx 0) cannot be moved or displaced
        expect(moveBodyScene(initial, 0, 1)).toBe(initial);
        expect(moveBodyScene(initial, 1, -1)).toBe(initial);

        // Move 03. ANGLE up into slot 1 (plays right after Hook)
        const movedUp = moveBodyScene(initial, 2, -1);
        expect(movedUp.scenes.map((s) => s.id)).toEqual(["scene-1", "angle-new", "scene-2"]);
        expect(getSceneRoleLabel(movedUp.scenes, 1)).toBe("02. STORY");
        expect(getSceneRoleLabel(movedUp.scenes, 2)).toBe("03. ANGLE");
        // Master card froze its implicit start (0s) so its playback position stays exact
        expect(movedUp.scenes[2]?.clipStartOffset).toBe(0);
        // Keyframe & star/sheen cues traveled cleanly with angle-new (24->4, so -20s shift)
        expect(movedUp.keyframes?.[0]?.time).toBeCloseTo(7, 5);
        expect(movedUp.starCues?.[0]?.time).toBeCloseTo(6, 5);
        expect(movedUp.sheenCues?.[0]?.time).toBeCloseTo(8, 5);
        // Hook's link to angle-new stays intact across reorders
        expect(resolveHookLinkedScene(movedUp.scenes, movedUp.scenes[0])?.id).toBe("angle-new");

        // Moving an untrimmed 03. ANGLE (Master card whose derived tail sits near EOF) up above a full-length 02. STORY must keep its offset unset (starts at 0s, never frozen at tail EOF)
        const untrimmedAngleDraft = makeDraft({
            videoDuration: 50.1,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 10, clipStartOffset: 2.21 },
                { id: "scene-2", title: "Story", duration: 37.7, clipStartOffset: 12.22 },
                { id: "scene-3", title: "Angle", duration: 15 },
            ],
        });
        const movedUntrimmed = moveBodyScene(untrimmedAngleDraft, 2, -1);
        expect(movedUntrimmed.scenes.map((s) => s.id)).toEqual(["scene-1", "scene-3", "scene-2"]);
        expect(movedUntrimmed.scenes[1]?.clipStartOffset).toBeUndefined();
        expect(movedUntrimmed.scenes[2]?.clipStartOffset).toBe(12.22);
    });

    it("hides scenes non-destructively while keeping Hook source footage, subtitles, Outro audio carry, and export parity intact", () => {
        const hiddenAngleDraft = makeDraft({
            videoUrl: "/api/video/ingest?id=master.mp4",
            videoDuration: 40,
            enableOutro: true,
            outroDuration: 5,
            outroAudioCarry: true,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 6, clipStartOffset: 2, hookSourceSceneId: "angle-3" },
                { id: "scene-2", title: "Story", duration: 20, clipStartOffset: 0 },
                {
                    id: "angle-3",
                    title: "Hidden Angle",
                    duration: 15,
                    hidden: true,
                    mediaUrl: "/api/video/ingest?id=broll.mp4",
                    mediaDuration: 25,
                    clipStartOffset: 4,
                    subtitles: [{ id: "br-1", start: 2, end: 5, text: "B-roll line" }],
                },
            ],
        });

        expect(getVisibleSceneCount(hiddenAngleDraft.scenes)).toBe(2);
        expect(getLastVisibleScene(hiddenAngleDraft.scenes)?.scene.id).toBe("scene-2");
        expect(getTotalVideoDuration(hiddenAngleDraft)).toBe(31); // 6 + 20 + 5 (15s hidden angle excluded)
        expect(getBodyMediaSlices(hiddenAngleDraft.scenes, 40).some((sl) => sl.sourceSceneId === "angle-3")).toBe(false);

        // Playback jumps directly from Story (ends @ 26s) to Outro, carrying Story audio cleanly
        expect(getActiveSceneAtTime(hiddenAngleDraft, 25.5).scene?.id).toBe("scene-2");
        expect(getActiveSceneAtTime(hiddenAngleDraft, 26)).toMatchObject({ isOutro: true });
        expect(canCarryOutroAudio(hiddenAngleDraft)).toBe(true);
        expect(resolveOutroCarryPlayableDur(hiddenAngleDraft)).toBe(5);

        // Hook keeps resolving hidden 03. ANGLE footage + subtitles in preview & inlines them for FFmpeg export
        expect(resolveHookLinkedScene(hiddenAngleDraft.scenes, hiddenAngleDraft.scenes[0])?.id).toBe("angle-3");
        expect(resolveEffectiveSceneMedia(hiddenAngleDraft.scenes, hiddenAngleDraft.scenes[0]).mediaUrl).toBe("/api/video/ingest?id=broll.mp4");
        expect(projectSubtitlesToTimeline(hiddenAngleDraft).map((s) => ({ start: s.start, end: s.end, text: s.text }))).toEqual([
            { start: 0, end: 3, text: "B-roll line" },
        ]);

        const visibleExport = materializeVisibleExportScenes(hiddenAngleDraft.scenes);
        expect(visibleExport.map((s) => s.id)).toEqual(["scene-1", "scene-2"]);
        expect(visibleExport[0]?.mediaUrl).toBe("/api/video/ingest?id=broll.mp4");
        expect(visibleExport[0]?.hookSourceSceneId).toBeUndefined();
        expect(visibleExport[0]?.subtitles).toHaveLength(1);

        const quantized = resolveQuantizedExportTimeline(hiddenAngleDraft, { num: 30, den: 1 });
        expect(quantized.quantizedScenes.map((s) => s.id)).toEqual(["scene-1", "scene-2"]);
        expect(quantized.totalDuration).toBe(26);

        // Hiding 01. HOOK shifts 02. STORY cleanly to t = 0 across both preview and quantized export
        const hiddenHookDraft = makeDraft({
            videoDuration: 40,
            enableOutro: false,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 6, hidden: true, clipStartOffset: 10 },
                { id: "scene-2", title: "Story", duration: 20 },
            ],
        });
        expect(getTotalVideoDuration(hiddenHookDraft)).toBe(20);
        expect(getActiveSceneAtTime(hiddenHookDraft, 0).scene?.id).toBe("scene-2");
        expect(timelineTimeToMediaTime(hiddenHookDraft, 5)).toBe(5);
        const hiddenHookExport = resolveQuantizedExportTimeline(hiddenHookDraft, { num: 30, den: 1 });
        expect(hiddenHookExport.quantizedScenes.map((s) => s.id)).toEqual(["scene-2"]);
        expect(hiddenHookExport.quantizedScenes[0]?.clipStartOffset).toBe(0);
    });

    it("resolves per-scene heading IN/OUT timing and Editorial Lift / Dissolve / Cut curves cleanly", () => {
        // Default untimed card stays visible at 100% across full card duration
        const untimed = { duration: 10 };
        expect(resolveSceneHeadingTiming(untimed)).toMatchObject({ isTimed: false, start: 0, end: 10, inDur: 0, outDur: 0, style: "lift" });
        expect(formatHeadingTimingLabel(untimed)).toBe("FULL");
        expect(evaluateHeadingPresence(untimed, 9.5)).toEqual({ opacity: 1, translateY: 0, visible: true });

        // 10s Hook with OUT @ 4.5s uses smooth Editorial Lift exit (-10px cosine drift & 0.42s fade-out)
        const hookOut45 = { duration: 10, headingEnd: 4.5 };
        expect(formatHeadingTimingLabel(hookOut45)).toBe("0–4.5s");
        expect(evaluateHeadingPresence(hookOut45, 0)).toEqual({ opacity: 1, translateY: 0, visible: true });
        expect(evaluateHeadingPresence(hookOut45, 4.0)).toEqual({ opacity: 1, translateY: 0, visible: true });
        const midExit = evaluateHeadingPresence(hookOut45, 4.29);
        expect(midExit.opacity).toBeCloseTo(0.5, 2);
        expect(midExit.translateY).toBeCloseTo(-5, 1);
        expect(midExit.visible).toBe(true);
        expect(evaluateHeadingPresence(hookOut45, 4.51)).toMatchObject({ opacity: 0, visible: false });

        // Delayed IN @ 1s with Editorial Lift enters smoothly (14px -> 0px) then exits cleanly
        const delayedIn = { duration: 10, headingStart: 1, headingEnd: 5 };
        expect(formatHeadingTimingLabel(delayedIn)).toBe("1–5s");
        expect(evaluateHeadingPresence(delayedIn, 0.5)).toMatchObject({ opacity: 0, visible: false });
        const midEnter = evaluateHeadingPresence(delayedIn, 1.19);
        expect(midEnter.opacity).toBeCloseTo(0.5, 2);
        expect(midEnter.translateY).toBeGreaterThan(0);
        expect(evaluateHeadingPresence(delayedIn, 2.0)).toEqual({ opacity: 1, translateY: 0, visible: true });

        // Dissolve keeps translateY = 0; Cut skips enter/exit fades completely
        const dissolve = { duration: 10, headingStart: 1, headingEnd: 5, headingTransition: "dissolve" as const };
        expect(evaluateHeadingPresence(dissolve, 1.19).translateY).toBe(0);
        expect(evaluateHeadingPresence(dissolve, 1.19).opacity).toBeCloseTo(0.5, 2);
        const cut = { duration: 10, headingStart: 1, headingEnd: 5, headingTransition: "cut" as const };
        expect(resolveSceneHeadingTiming(cut)).toMatchObject({ inDur: 0, outDur: 0 });
        expect(evaluateHeadingPresence(cut, 0.99)).toMatchObject({ opacity: 0, visible: false });
        expect(evaluateHeadingPresence(cut, 1.0)).toEqual({ opacity: 1, translateY: 0, visible: true });
        expect(evaluateHeadingPresence(cut, 5.0)).toMatchObject({ opacity: 0, visible: false });

        // Shrinking card duration below headingEnd clamps cleanly back toward FULL CARD
        expect(resolveSceneHeadingTiming({ duration: 4, headingEnd: 6 })).toMatchObject({ isTimed: false, end: 4 });
    });

    it("preserves continuous Angle loop anchors, freezes fade modes, isolates custom Story offsets, and inherits hidden Hook heading timing", () => {
        const draft = makeDraft({
            videoUrl: "/api/video/ingest?id=master.mp4",
            videoDuration: 40,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 6, hidden: true, headingStart: 0.5, headingEnd: 4, headingTransition: "dissolve" },
                { id: "rehook-2", title: "", duration: 4, shareHookText: true },
                { id: "scene-3", title: "Custom Story", duration: 10, mediaUrl: "/api/video/ingest?id=broll.mp4", mediaDuration: 15, clipStartOffset: 12 },
                { id: "scene-4", title: "Angle A", duration: 8 },
                { id: "scene-5", title: "Angle B", duration: 8 },
            ],
        });
        const struct = getTimelineStructure(draft.scenes);
        expect(struct.storyOffset).toBe(0); // custom Story offset must NOT poison Master storyOffset

        const materialized = resolveQuantizedExportTimeline(draft, { num: 30, den: 1 }).quantizedScenes;
        expect(materialized.map((s) => s.id)).toEqual(["rehook-2", "scene-3", "scene-4", "scene-5"]);
        expect(materialized[0]).toMatchObject({ headingStart: 0.5, headingEnd: 4, headingTransition: "dissolve", fadeInPreset: "micro" });
        // Continuous Master continuation Angle B does not get an explicit jump-cut clipStartOffset stamped
        expect(materialized[3]?.clipStartOffset).toBeUndefined();
    });

    it("wraps media around loopAnchor with optional exact EOF preservation and guards hidden-Story moves", () => {
        expect(wrapMediaToLoopAnchor(20, 20, 5, { preserveExactEof: true })).toBe(20);
        expect(wrapMediaToLoopAnchor(20, 20, 5)).toBeCloseTo(5, 6);
        expect(wrapMediaToLoopAnchor(22, 20, 5)).toBeCloseTo(7, 6);
        expect(wrapMediaToLoopAnchor(3, 20, 5)).toBe(3);

        const moveDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4 },
                { id: "scene-2", title: "Hidden Story", duration: 10, hidden: true },
                { id: "scene-3", title: "Angle", duration: 8 },
            ],
        });
        expect(moveBodyScene(moveDraft, 2, -1).scenes.map((s) => s.id)).toEqual(["scene-1", "scene-2", "scene-3"]);

        // Hidden gap before an implicit-offset Master Angle preserves Story loopAnchorStart === 5 on export
        const hiddenGapScenes = [
            { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 10 },
            { id: "scene-2", title: "Story", duration: 10, clipStartOffset: 5 },
            { id: "scene-3", title: "Hidden Angle", duration: 6, hidden: true },
            { id: "scene-4", title: "Angle", duration: 20 },
        ];
        const materialized = materializeVisibleExportScenes(hiddenGapScenes);
        const angleSpan = getSceneMediaSpans(materialized)[2];
        expect(materialized[2]?.clipStartOffset).toBe(15);
        expect(materialized[2]?.exportLoopAnchorOffset).toBe(5);
        expect(angleSpan?.loopAnchorStart).toBe(5);
    });

    it("B21 & B26: hidden Hook/Re-Hook preserves shifted Angle offsets, storyIdx loopAnchor, linked dims, and inherits Hook heading timing in Preview & Export", () => {
        const scenes = [
            {
                id: "s0", title: "Hook", subtitle: "Sub", duration: 3, hidden: true,
                headingStart: 0.2, headingEnd: 2.0, headingTransition: "dissolve" as const,
                mediaType: "video" as const, mediaUrl: "/hook-custom.mp4", mediaWidth: 1080, mediaHeight: 1920,
            },
            {
                id: "rehook-1", title: "ReHook", duration: 3, shareHookText: true, hookSourceSceneId: "s0",
            },
            {
                id: "s2", title: "Story", duration: 10, clipStartOffset: 12, exportLoopAnchorOffset: 5,
            },
            {
                id: "s3", title: "Angle", duration: 8,
            },
        ];
        // Direct span check: storyIdx honors exportLoopAnchorOffset
        const s2Direct = getSceneMediaSpans(scenes)[2];
        expect(s2Direct?.loopAnchorStart).toBe(5);
        // Preview resolves hidden Hook heading timing 1:1 with Export
        expect(resolveEffectiveHeadingScene(scenes, 1)).toMatchObject({
            headingStart: 0.2,
            headingEnd: 2.0,
            headingTransition: "dissolve",
        });

        const mat = materializeVisibleExportScenes(scenes);
        expect(mat).toHaveLength(3);
        // Linked hidden media copies native dims
        expect(mat[0]?.mediaWidth).toBe(1080);
        expect(mat[0]?.mediaHeight).toBe(1920);
        // Hidden Hook text & heading timing inline onto Re-Hook
        expect(mat[0]?.title).toBe("Hook");
        expect(mat[0]?.subtitle).toBe("Sub");
        expect(mat[0]?.headingStart).toBe(0.2);
        expect(mat[0]?.headingEnd).toBe(2.0);
        expect(mat[0]?.headingTransition).toBe("dissolve");
        // Shifted Angle (origIdx 3 -> newIdx 2 behind rehook-1 now at index 0) continues seamlessly from Story without jumping
        expect(getSceneMediaSpans(mat)[2]).toMatchObject({ mediaStart: 22, loopAnchorStart: 5 });

        // Angle shifted into newIdx === 1 (hidden Hook, custom Story) preserves mediaStart & loopAnchor instead of rewinding to 00:00
        const hiddenHookAngle = [
            { id: "h0", title: "Hook", duration: 4, hidden: true, clipStartOffset: 10 },
            { id: "st", title: "Story", duration: 10, clipStartOffset: 5 },
            { id: "ang", title: "Angle", duration: 8 },
        ];
        const matAngle = materializeVisibleExportScenes(hiddenHookAngle);
        expect(matAngle[1]?.clipStartOffset).toBe(15);
        expect(matAngle[1]?.exportLoopAnchorOffset).toBe(5);
        expect(getSceneMediaSpans(matAngle)[1]?.mediaStart).toBe(15);
        expect(getSceneMediaSpans(matAngle)[1]?.loopAnchorStart).toBe(5);
    });
});
