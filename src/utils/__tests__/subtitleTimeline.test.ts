import { describe, expect, it } from "vitest";
import { createAdjacentSubtitle, createDefaultVideoDraft, createSecondarySubtitleTrackFromPrimary, evaluateWordmarkWipe, getOutroSheenTime, getSceneBoundaries, getWordmarkSheenState, isDualSpeakerCue, joinConsecutiveCues, mediaTimeToTimelineTime, mergeDualSpeakerCues, rechunkWhisperTranscript, scanSubtitleFillers, SPEAKER_2_ASS_BGR, splitCueToDualSpeaker, SUBTITLE_COLOR_OPTIONS, SUBTITLE_FONT_OPTIONS, timelineTimeToMediaTime, type SubtitleFontId, type SubtitleSegment, type VideoDraft } from "../../types/news";
import { resolveBoundaryCut } from "../../components/templates/VideoCard/avSyncHelpers";
import { getNextCutMediaTarget, shouldUseStandbyDeck } from "../../components/templates/VideoCard/dualDeckHelpers";
import {
    addSecondaryTrackForScope,
    buildTimelineSrtContent,
    collectSourceSrtExports,
    collectTimelineSrtExports,
    findSubtitleAtMediaTime,
    getActiveSubtitleTimelineTimes,
    getMediaSubtitleTimelineTime,
    getSceneSubtitles,
    getSubtitleHorizontalMargins,
    getSubtitleOffsetBounds,
    getSubtitleOffsetY,
    getSubtitleTrackPresence,
    getSubtitleVerticalLayout,
    hasSecondaryTrackForScope,
    MAX_SRT_BYTES,
    MAX_SRT_CUES,
    parseSrtContent,
    projectSubtitlesToTimeline,
    removeSecondaryTrackForScope,
    shouldShowSceneSubtitles,
    swapSubtitleTrackPositions,
} from "../subtitleTimeline";
import { normalizeHydratedVideoDraft } from "../../app/admin/utils/videoIngestHelpers";
import { buildAssSubtitles } from "../../lib/server/ffmpegFilters";

const makeDraft = (overrides: Partial<VideoDraft> = {}): VideoDraft => ({
    ...createDefaultVideoDraft(),
    videoDuration: 30,
    scenes: [
        { id: "scene-1", title: "Hook", subtitle: "", duration: 4, clipStartOffset: 10 },
        { id: "rehook-1", title: "Re-Hook", subtitle: "", duration: 4, clipStartOffset: 20, shareHookText: true },
        { id: "scene-2", title: "Story", subtitle: "", duration: 12, clipStartOffset: 2 },
    ],
    subtitles: [
        { id: "s1", start: 2.5, end: 5.0, text: "Story opening line" },
        { id: "s2", start: 10.5, end: 13.0, text: "Hook teaser punchline" },
        { id: "s3", start: 21.0, end: 23.5, text: "Re-hook twist line" },
    ],
    ...overrides,
});

describe("unified subtitle projection & O(log N) lookup", () => {
    it("projects Hook, Re-Hook, and Story subtitles with exact 1:1 timeline offsets and honours per-scene CC off", () => {
        const draft = makeDraft();
        const projected = projectSubtitlesToTimeline(draft);
        expect(projected).toEqual([
            { id: "s2", start: 0.5, end: 3.0, text: "Hook teaser punchline" },
            { id: "s3", start: 5.0, end: 7.5, text: "Re-hook twist line" },
            { id: "s1", start: 8.5, end: 11.0, text: "Story opening line" },
            { id: "s2", start: 16.5, end: 19.0, text: "Hook teaser punchline" },
        ]);

        // Turning CC off on Re-Hook removes only Re-Hook's cue
        const mutedRehook = makeDraft({
            scenes: draft.scenes.map((s, idx) => (idx === 1 ? { ...s, showSubtitles: false } : s)),
        });
        expect(getActiveSubtitleTimelineTimes(mutedRehook)).toEqual([0.5, 8.5, 16.5]);

        // Timeline-aligned SRT matches Hook/Re-Hook/Story cuts instead of raw source timestamps
        const srt = buildTimelineSrtContent(mutedRehook);
        expect(srt).toContain("00:00:00,500 --> 00:00:03,000\nHook teaser punchline");
        expect(srt).not.toContain("Re-hook twist line");

        // FFmpeg ASS burn-in matches exact same projected cue boundaries without 20ms jitter
        const ass = buildAssSubtitles(
            mutedRehook,
            mutedRehook.scenes,
            getSceneBoundaries(mutedRehook.scenes),
            1080,
            1920,
            false,
            true,
            30
        );
        expect(ass).toContain("Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,Hook teaser punchline");
        expect(ass).toContain("Dialogue: 0,0:00:08.50,0:00:11.00,Default,,0,0,0,,Story opening line");
    });

    it("resolves cues in O(log N) for large sorted transcripts and safely falls back for unsorted arrays", () => {
        const sorted: SubtitleSegment[] = Array.from({ length: 120 }, (_, i) => ({
            id: `sub-${i}`,
            start: i * 2,
            end: i * 2 + 1.5,
            text: `Line ${i}`,
        }));
        expect(findSubtitleAtMediaTime(sorted, 0)?.id).toBe("sub-0");
        expect(findSubtitleAtMediaTime(sorted, 114.2)?.id).toBe("sub-57");
        expect(findSubtitleAtMediaTime(sorted, 115.7)).toBeUndefined();
        expect(findSubtitleAtMediaTime(sorted, 238.5)?.id).toBe("sub-119");

        const unsorted: SubtitleSegment[] = [
            ...sorted.slice(0, 10).reverse(),
        ];
        expect(findSubtitleAtMediaTime(unsorted, 4.5)?.id).toBe("sub-2");
    });

    it("calibrates libass Fontsize with empirical per-font OS/2 metrics (Bold & Regular) and enables balanced WrapStyle: 0", () => {
        const fonts: SubtitleFontId[] = ["plus-jakarta", "onest", "dm-sans", "geist", "noto-nastaliq", "noto-arabic"];
        for (const fontId of fonts) {
            const boldDraft = makeDraft({ subtitleFont: fontId, subtitleFontSize: 48, subtitleBold: true });
            const boldAss = buildAssSubtitles(boldDraft, boldDraft.scenes, getSceneBoundaries(boldDraft.scenes), 1080, 1920, false, true, 30);
            expect(boldAss).toContain("WrapStyle: 0");
            const expectedBoldSize = Math.round(48 * SUBTITLE_FONT_OPTIONS[fontId].assScale);
            expect(boldAss).toContain(`Style: Default,${SUBTITLE_FONT_OPTIONS[fontId].assName},${expectedBoldSize},`);

            const regDraft = makeDraft({ subtitleFont: fontId, subtitleFontSize: 48, subtitleBold: false });
            const regAss = buildAssSubtitles(regDraft, regDraft.scenes, getSceneBoundaries(regDraft.scenes), 1080, 1920, false, true, 30);
            const expectedRegSize = Math.round(48 * SUBTITLE_FONT_OPTIONS[fontId].assRegularScale);
            expect(regAss).toContain(`Style: Default,${SUBTITLE_FONT_OPTIONS[fontId].assName},${expectedRegSize},`);
        }
    });

    it("evaluates wordmark wipe and cue-based gold sheen progress deterministically", () => {
        expect(evaluateWordmarkWipe(0)).toEqual({ p1: 0, p2: 0 });
        expect(evaluateWordmarkWipe(0.62)).toEqual({ p1: 1, p2: 1 });
        expect(getWordmarkSheenState(4.9, [{ id: "s1", time: 5 }]).progress).toBe(-1);
        expect(getWordmarkSheenState(5.35, [{ id: "s1", time: 5 }]).progress).toBeCloseTo(0.5, 2);
        expect(getWordmarkSheenState(5.75, [{ id: "s1", time: 5 }]).progress).toBe(-1);
        expect(getWordmarkSheenState(5.35, [{ id: "s1", time: 5, direction: "rtl" }]).direction).toBe("rtl");
        expect(getOutroSheenTime({ enableLogo: true, morphDuration: 0.45, holdDuration: 0.5, sequence: "star-crescent" })).toBe(2.35);
        expect(getOutroSheenTime({ enableLogo: false })).toBe(0.62);
    });

    it("rechunks Whisper -oj segments into 3-5 word TikTok phrases, strips brackets, and bridges micro-gaps", () => {
        const chunks = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 1500 }, text: "[MUSIC] He would be a megastar." },
            { offsets: { from: 1580, to: 2700 }, text: "Overnight sensation." },
        ]);
        expect(chunks).toHaveLength(2);
        expect(chunks[0]!.text).toBe("He would be a megastar.");
        expect(chunks[1]!.text).toBe("Overnight sensation.");
        // 80ms micro-gap bridged cleanly so caption pill does not flicker
        expect(chunks[0]!.end).toBe(chunks[1]!.start);
    });

    it("detects removable fillers & stutters for interactive review without flagging real 'like' usage", () => {
        const segs: SubtitleSegment[] = [
            { id: "1", start: 0, end: 2, text: "Erm, you know, I- I think he wins." },
            { id: "2", start: 2, end: 4, text: "I like cricket and it feels like home." },
            { id: "3", start: 4, end: 6, text: "So, like, the the team rallied." },
        ];
        const suggestions = scanSubtitleFillers(segs);
        expect(suggestions.map((s) => s.segmentId)).toEqual(["1", "3"]);
        expect(suggestions[0]!.afterText).toBe("I think he wins.");
        expect(suggestions[1]!.afterText).toBe("So, the team rallied.");
    });

    it("renders dual-speaker dashes and S2 Gold vs Monochrome 1:1 in FFmpeg ASS export", () => {
        const merged = mergeDualSpeakerCues(
            { id: "a", start: 10.5, end: 11.5, text: "Are you ready?" },
            { id: "b", start: 11.4, end: 12.6, text: "100%, overnight." }
        );
        expect(isDualSpeakerCue(merged.text)).toBe(true);
        const draft = makeDraft({
            subtitleSpeakerColor: true,
            subtitles: [
                merged,
                { id: "s2", start: 2.5, end: 4.5, text: "Guest answer", speaker: 2 },
            ],
        });
        const assColor = buildAssSubtitles(draft, draft.scenes, getSceneBoundaries(draft.scenes), 1080, 1920, false, true, 30)!;
        expect(assColor).toContain(`- Are you ready?\\N{\\c${SPEAKER_2_ASS_BGR}}- 100%, overnight.`);
        expect(assColor).toContain(`{\\c${SPEAKER_2_ASS_BGR}}Guest answer`);

        const assMono = buildAssSubtitles({ ...draft, subtitleSpeakerColor: false }, draft.scenes, getSceneBoundaries(draft.scenes), 1080, 1920, false, true, 30)!;
        expect(assMono).not.toContain(SPEAKER_2_ASS_BGR);
        expect(assMono).toContain("- Are you ready?\\N- 100%, overnight.");
    });

    it("prevents dangling-preposition pauses and merges 1-word trailing orphans, plus quick-joins consecutive cues", () => {
        const chunks = rechunkWhisperTranscript([
            { offsets: { from: 2800, to: 3750 }, text: "We've been here for" },
            { offsets: { from: 4150, to: 4550 }, text: "time." },
        ]);
        expect(chunks).toHaveLength(1);
        expect(chunks[0]!.text).toBe("We've been here for time.");
        expect(chunks[0]!.start).toBe(2.8);
        expect(chunks[0]!.end).toBe(4.55);

        const joined = joinConsecutiveCues(
            { id: "c1", start: 1.4, end: 2.5, text: "South Asian man,", speaker: 2 },
            { id: "c2", start: 2.6, end: 3.1, text: "right now." }
        );
        expect(joined).toEqual({ id: "c1", start: 1.4, end: 3.1, text: "South Asian man, right now.", speaker: 2 });

        // Standard -oj segments preserve opening words from t=0 without dropping them
        const ojChunks = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 1400 }, text: "Look at us." },
            { offsets: { from: 1400, to: 2800 }, text: "South Asian man, right now." },
        ]);
        expect(ojChunks[0]!.start).toBe(0);
        expect(ojChunks[0]!.text).toBe("Look at us.");

        // Ratio-aware horizontal safe margins and custom B-roll/photo subtitle suppression
        expect(getSubtitleHorizontalMargins("4:5")).toEqual({ left: 110, right: 110 });
        expect(getSubtitleHorizontalMargins("16:9")).toEqual({ left: 96, right: 96 });
        expect(getSubtitleHorizontalMargins("9:16")).toEqual({ left: 60, right: 140 });
        expect(getSubtitleHorizontalMargins("9:16", true)).toEqual({ left: 60, right: 60 });
        expect(getSubtitleHorizontalMargins("4:5", true)).toEqual({ left: 60, right: 60 });
        expect(getSubtitleHorizontalMargins("16:9", true)).toEqual({ left: 60, right: 60 });
        expect(shouldShowSceneSubtitles({ mediaType: "image" }, true)).toBe(false);
        expect(shouldShowSceneSubtitles({ mediaUrl: "/api/video/ingest?id=media-broll.mp4" }, true)).toBe(false);
        expect(shouldShowSceneSubtitles({ mediaType: "image", showSubtitles: true }, true)).toBe(true);
        const withBroll = makeDraft({
            scenes: [
                { id: "scene-1", title: "Hook", subtitle: "", duration: 4, clipStartOffset: 10 },
                { id: "scene-2", title: "Photo", subtitle: "", duration: 4, mediaType: "image", mediaUrl: "blob:photo" },
            ],
        });
        expect(projectSubtitlesToTimeline(withBroll)).toEqual([
            { id: "s2", start: 0.5, end: 3.0, text: "Hook teaser punchline" },
        ]);

        // Single-line dual-speaker split & adjacent above/below insertion timing
        const split = splitCueToDualSpeaker({ id: "d1", start: 5, end: 7, text: "Are you serious? Yeah, 100%." });
        expect(isDualSpeakerCue(split.text)).toBe(true);
        expect(split.text).toBe("- Are you serious?\n- Yeah, 100%.");

        const baseSegs: SubtitleSegment[] = [
            { id: "a", start: 1.0, end: 2.0, text: "First" },
            { id: "b", start: 3.0, end: 4.0, text: "Second" },
        ];
        const above = createAdjacentSubtitle(baseSegs, 1, "above");
        expect(above.start).toBe(2.0);
        expect(above.end).toBe(3.0);
        const below = createAdjacentSubtitle(baseSegs, 1, "below", 10);
        expect(below.start).toBe(4.0);
        expect(below.end).toBe(5.2);
    });

    it("excises middle detour via 04. ANGLE clipStartOffset across playback, standby deck, and subtitles 1:1", () => {
        const draft = makeDraft({
            videoDuration: 182,
            scenes: [
                { id: "scene-1", title: "Hook", subtitle: "", duration: 4, clipStartOffset: 10 },
                { id: "rehook-1", title: "Re-Hook", subtitle: "", duration: 4, clipStartOffset: 20, shareHookText: true },
                { id: "scene-2", title: "Story", subtitle: "", duration: 123, clipStartOffset: 1 },
                { id: "scene-3", title: "Angle 4", subtitle: "", duration: 20, clipStartOffset: 162 },
            ],
            subtitles: [
                { id: "story-line", start: 5, end: 8, text: "Main story beat" },
                { id: "cut-detour", start: 130, end: 135, text: "Excised 38s detour" },
                { id: "payoff-line", start: 164, end: 168, text: "Closing payoff" },
            ],
        });

        // Timeline 03. Story = [8, 131) -> media [1, 124); 04. Angle = [131, 151) -> media [162, 182)
        expect(timelineTimeToMediaTime(draft, 130)).toBe(123);
        expect(timelineTimeToMediaTime(draft, 131)).toBe(162);
        expect(timelineTimeToMediaTime(draft, 135)).toBe(166);
        expect(mediaTimeToTimelineTime(draft, 166, 135, 182)).toBe(135);

        // Standby deck pre-parks 162s during Story, and boundary cut transitions straight from 124s -> 162s
        expect(shouldUseStandbyDeck(draft, false)).toBe(true);
        expect(getNextCutMediaTarget(draft, 50, false)).toBe(162);
        expect(resolveBoundaryCut(draft, 130.9, 123.99, false)).toEqual({
            kind: "transition",
            nextTimelineTime: 131,
            targetMediaTime: 162,
        });

        // Subtitles excise the 130-135s detour and project the 164-168s payoff onto 04. Angle [133, 137)
        const projected = projectSubtitlesToTimeline(draft);
        expect(projected.map((s) => s.id)).toEqual(["story-line", "payoff-line"]);
        expect(projected[1]!.start).toBe(133);
        expect(projected[1]!.end).toBe(137);
    });

    it("hardens filler diffs, overlapping/Urdu cues, blank/overlapping lookups, SRT parity, custom-media clock, and hydrated subtitles", () => {
        // B7: multi-rule chained filler diffs match afterText and dual-speaker CRLF/collapse survives cleanly
        const multiRule = scanSubtitleFillers([
            { id: "f1", start: 0, end: 2, text: "Erm, basically, I think so." },
            { id: "f2", start: 2, end: 4, text: "I mean, like, we won." },
            { id: "f3", start: 4, end: 6, text: "- Uh, yeah.\r\n- No." },
            { id: "f4", start: 6, end: 8, text: "- Hello\r\n- Um" },
        ]);
        expect(multiRule.map((s) => s.afterText)).toEqual(["I think so.", "We won.", "- Yeah.\n- No.", "Hello"]);
        expect(multiRule[0]!.ranges).toEqual([{ start: 0, end: 16 }]);
        expect(multiRule[1]!.ranges).toEqual([{ start: 0, end: 14 }]);
        expect(multiRule[2]!.ranges).toEqual([{ start: 2, end: 6 }]);
        expect(multiRule[3]!.ranges).toEqual([{ start: 0, end: 2 }, { start: 8, end: 12 }]);

        // B10: overlapping Whisper cues clamp cleanly without zero-duration loss, and Urdu punctuation splits sentences
        const clamped = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 3000 }, text: "First full sentence." },
            { offsets: { from: 2500, to: 4500 }, text: "Second sentence here." },
        ]);
        expect(clamped[0]!.end).toBe(2.5);
        expect(clamped[1]!.start).toBe(2.5);

        const urdu = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 3000 }, text: "پاکستان جیت گیا۔ کیا بات ہے؟" },
        ]);
        expect(urdu).toHaveLength(2);
        expect(urdu[0]!.text).toBe("پاکستان جیت گیا۔");
        expect(urdu[1]!.text).toBe("کیا بات ہے؟");

        // P3 & #7: blank cues never render, 3+ overlaps & >30s long spanning cues resolve accurately
        const overlapping: SubtitleSegment[] = [
            { id: "o0", start: 0, end: 45, text: "Long disclaimer span" },
            { id: "o1", start: 2, end: 3, text: "Short 1" },
            { id: "o2", start: 4, end: 5, text: "Short 2" },
            { id: "o3", start: 6, end: 7, text: "   " },
            ...Array.from({ length: 8 }, (_, k) => ({ id: `pad-${k}`, start: 12 + k * 2, end: 13 + k * 2, text: `Pad ${k}` })),
        ];
        expect(findSubtitleAtMediaTime(overlapping, 35)?.id).toBe("o0");
        expect(findSubtitleAtMediaTime([{ id: "empty", start: 0, end: 2, text: "   " }], 1)).toBeUndefined();

        // P4: buildTimelineSrtContent respects all-scenes-muted instead of dumping raw un-projected subtitles
        const allMuted = makeDraft({
            scenes: [
                { id: "s1", title: "H", subtitle: "", duration: 4, showSubtitles: false },
                { id: "s2", title: "S", subtitle: "", duration: 10, showSubtitles: false },
            ],
        });
        expect(buildTimelineSrtContent(allMuted)).toBe("");

        // P1 & B13: custom-media scene with explicit showSubtitles: true shares wrapMediaTime clock, and jumps skip hidden/custom scenes
        const customOn = makeDraft({
            videoDuration: 30,
            scenes: [
                { id: "scene-1", title: "Hook", subtitle: "", duration: 4, clipStartOffset: 10, showSubtitles: false },
                { id: "scene-2", title: "Photo", subtitle: "", duration: 4, mediaType: "image", mediaUrl: "blob:p", showSubtitles: true },
                { id: "scene-3", title: "Story", subtitle: "", duration: 12, clipStartOffset: 2 },
            ],
        });
        // Photo scene starts at t=4 (storyIdx=1 -> mediaStart=0..4 -> s1 at 2.5..5.0 overlaps [2.5, 4.0) -> timeline [6.5, 8.0))
        expect(projectSubtitlesToTimeline(customOn).some((c) => c.id === "s1" && c.start === 6.5)).toBe(true);
        expect(getMediaSubtitleTimelineTime(customOn, 11)).toBe(17); // jumps to visible Story (t=8 + (11-2) = 17), skipping muted Hook!

        // DC1: unified vertical margins & anchors across all aspect ratios (4:5 top-anchored \an8; 9:16 & 16:9 bottom-anchored \an2)
        expect(getSubtitleVerticalLayout("4:5", "bottom")).toEqual({ anchor: "top", marginPx: 1120, assAlignment: 8 });
        expect(getSubtitleVerticalLayout("4:5", "middle")).toEqual({ anchor: "top", marginPx: 1070, assAlignment: 8 });
        expect(getSubtitleVerticalLayout("4:5", "high")).toEqual({ anchor: "top", marginPx: 1020, assAlignment: 8 });
        expect(getSubtitleVerticalLayout("9:16", "high")).toEqual({ anchor: "bottom", marginPx: 435, assAlignment: 2 });
        expect(getSubtitleVerticalLayout("16:9", "middle")).toEqual({ anchor: "bottom", marginPx: 215, assAlignment: 2 });

        // B14 & #8: hydrated IndexedDB subtitles drop negative/invalid spans, deduplicate colliding IDs, and sort
        const hydrated = normalizeHydratedVideoDraft({
            subtitles: [
                { id: "dup", start: 5, end: 7, text: "Later" },
                { id: "dup-2", start: 8, end: 9, text: "Existing suffix" },
                { id: "neg", start: -2, end: -1, text: "Negative span" },
                { id: "bad", start: Number.NaN, end: 2, text: "Drop me" },
                { id: "dup", start: 1, end: 3, text: "Earlier" },
            ],
        });
        expect(hydrated.subtitles?.map((s) => s.text)).toEqual(["Earlier", "Later", "Existing suffix"]);
        expect(new Set(hydrated.subtitles?.map((s) => s.id)).size).toBe(3);
    });

    it("uses Whisper -ojf word-level tokens (merging BPE subwords, skipping [_...] control tokens, supporting Urdu) with -oj fallback", () => {
        const chunks = rechunkWhisperTranscript([
            {
                offsets: { from: 1000, to: 4200 },
                text: "Pakistan economy grew fast",
                tokens: [
                    { text: "[_BEG_]", offsets: { from: 1000, to: 1000 } },
                    { text: " Pak", offsets: { from: 1020, to: 1300 } },
                    { text: "istan", offsets: { from: 1300, to: 1620 } },
                    { text: " econ", offsets: { from: 1700, to: 2000 } },
                    { text: "omy", offsets: { from: 2000, to: 2350 } },
                    { text: " grew", offsets: { from: 2950, to: 3300 } },
                    { text: " fast.", offsets: { from: 3320, to: 3750 } },
                    { text: "[_TT_100]", offsets: { from: 4200, to: 4200 } },
                ],
            },
            {
                offsets: { from: 4300, to: 5500 },
                text: "پاکستان زندہ باد۔",
                tokens: [
                    { text: " پاکستان", offsets: { from: 4320, to: 4750 } },
                    { text: " زندہ", offsets: { from: 4760, to: 5100 } },
                    { text: " باد۔", offsets: { from: 5120, to: 5480 } },
                ],
            },
        ]);
        expect(chunks).toEqual([
            { id: "sub-1", start: 1.02, end: 2.35, text: "Pakistan economy" },
            { id: "sub-2", start: 2.95, end: 3.75, text: "grew fast." },
            { id: "sub-3", start: 4.32, end: 5.48, text: "پاکستان زندہ باد۔" },
        ]);
    });

    it("locks word timings to Whisper DTW alignment (t_dtw), ignores trailing punctuation drift, and drops silence hallucinations", () => {
        const dtwChunks = rechunkWhisperTranscript([
            {
                offsets: { from: 4500, to: 8500 },
                text: "Hope he likes spaghetti.",
                tokens: [
                    { text: "[_BEG_]", offsets: { from: 4500, to: 4500 }, t_dtw: -1 },
                    { text: " Hope", offsets: { from: 4500, to: 5200 }, t_dtw: 480 },
                    { text: " he", offsets: { from: 5200, to: 6000 }, t_dtw: 495 },
                    { text: " likes", offsets: { from: 6000, to: 7000 }, t_dtw: 520 },
                    { text: " spaghetti", offsets: { from: 7000, to: 7900 }, t_dtw: 560 },
                    // Trailing period smeared far into silence (t_dtw=840) must NOT pull spaghetti's end to 8.4s
                    { text: ".", offsets: { from: 7900, to: 8500 }, t_dtw: 840 },
                ],
            },
            {
                // Silence hallucination: >= 3 content tokens collapsed to identical DTW timestamp 1992
                offsets: { from: 13000, to: 30000 },
                text: "So, I'm going to go.",
                tokens: [
                    { text: " So", offsets: { from: 13150, to: 15000 }, t_dtw: 1992 },
                    { text: " going", offsets: { from: 16000, to: 22000 }, t_dtw: 1992 },
                    { text: " to", offsets: { from: 22000, to: 25000 }, t_dtw: 1992 },
                    { text: " go", offsets: { from: 25000, to: 29000 }, t_dtw: 1992 },
                ],
            },
        ]);
        expect(dtwChunks).toHaveLength(1);
        expect(dtwChunks[0]!.text).toBe("Hope he likes spaghetti.");
        expect(dtwChunks[0]!.start).toBeCloseTo(4.66, 2);
        expect(dtwChunks[0]!.end).toBeCloseTo(5.72, 2);
    });

    it("parses reusable .SRT files (BOM/CRLF, HTML/ASS stripping, Urdu ZWNJ/ZWJ & dual-speaker, sorting & limits)", () => {
        const bomCrlf = "\uFEFF2\r\n00:00:04.500 --> 00:00:06.100 align:start\r\n<b>- پہلا مکالمہ</b>\r\n- می\u200Cرا دوسرا مکالمہ\r\n\r\n1\r\n00:00:01,000 --> 00:00:02,250\r\n{\\an8}First <i>line</i>\r\n";
        const parsed = parseSrtContent(bomCrlf);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
            expect(parsed.segments).toHaveLength(2);
            expect(parsed.segments[0]?.start).toBe(1);
            expect(parsed.segments[0]?.end).toBe(2.25);
            expect(parsed.segments[0]?.text).toBe("First line");
            expect(parsed.segments[0]?.id).toMatch(/^srt-/);
            expect(parsed.segments[1]?.text).toBe("- پہلا مکالمہ\n- می\u200Cرا دوسرا مکالمہ");
            expect(parsed.segments[1]?.id).not.toBe(parsed.segments[0]?.id);
        }

        // Invalid minutes >= 60 or empty payload
        expect(parseSrtContent("1\n00:65:00,000 --> 00:65:02,000\nBad time\n").ok).toBe(false);
        expect(parseSrtContent("no valid cues here").ok).toBe(false);

        // Size & cue count caps
        expect(parseSrtContent("x".repeat(MAX_SRT_BYTES + 1)).ok).toBe(false);
        const huge = Array.from({ length: MAX_SRT_CUES + 1 }, (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nCue ${i}\n`).join("\n");
        expect(parseSrtContent(huge).ok).toBe(false);
    });

    it("aligns buildTimelineSrtContent onto quantized 23.976fps scene boundaries", () => {
        const qDraft = makeDraft({
            sourceMediaInfo: { width: 1080, height: 1920, exactFps: 23.976, nominalFps: 24, fpsNum: 24000, fpsDen: 1001, isHdr: false },
            scenes: [
                { id: "s1", title: "Hook", duration: 2, clipStartOffset: 0 },
                { id: "s2", title: "Story", duration: 4, clipStartOffset: 0 },
            ],
            subtitles: [{ id: "q1", start: 0.5, end: 1.5, text: "Hook cue" }],
        });
        const srt = buildTimelineSrtContent(qDraft);
        expect(srt).toContain("00:00:00,500 --> 00:00:01,500");
        expect(srt).toContain("Hook cue");
    });

    it("computes per-ratio subtitle Y-shift bounds, clones CC 1 style into CC 2, and merges active timeline times", () => {
        // Positive Y-shift always moves UP: decreases top-anchored 4:5 marginPx, increases bottom-anchored 9:16/16:9 marginPx
        expect(getSubtitleVerticalLayout("4:5", "bottom", 40)).toEqual({ anchor: "top", marginPx: 1080, assAlignment: 8 });
        expect(getSubtitleVerticalLayout("4:5", "bottom", 40, "up")).toEqual({ anchor: "bottom", marginPx: 220, assAlignment: 2 });
        expect(getSubtitleVerticalLayout("9:16", "bottom", 40)).toEqual({ anchor: "bottom", marginPx: 285, assAlignment: 2 });
        expect(getSubtitleVerticalLayout("9:16", "bottom", 0, "down")).toEqual({ anchor: "top", marginPx: 1625, assAlignment: 8 });
        expect(getSubtitleVerticalLayout("16:9", "high", -30)).toEqual({ anchor: "bottom", marginPx: 250, assAlignment: 2 });
        const bounds45 = getSubtitleOffsetBounds("4:5", "bottom");
        expect(getSubtitleOffsetY({ "4:5": bounds45.min - 100 }, "4:5", "bottom")).toBe(bounds45.min);

        const baseDraft = makeDraft({
            aspectRatio: "4:5",
            subtitlePosition: "high",
            subtitleOffsetYByRatio: { "4:5": 36 },
            subtitleFont: "dm-sans",
            subtitleBackdrop: "shadow",
            subtitleFontSize: 34,
            subtitleColor: "gold",
            subtitleBold: false,
            subtitleGrow: "up",
            subtitleIgnoreSafeZone: true,
        });
        const sec = createSecondarySubtitleTrackFromPrimary(baseDraft, [
            { id: "c2-1", start: 6.25, end: 8.0, text: "English translation" },
        ]);
        expect(sec.enabled).toBe(true);
        expect(sec.position).toBe("high");
        expect(sec.offsetYByRatio).toEqual({ "4:5": 36 });
        expect(sec.font).toBe("dm-sans");
        expect(sec.backdrop).toBe("shadow");
        expect(sec.fontSize).toBe(34);
        expect(sec.color).toBe("gold");
        expect(sec.bold).toBe(false);
        expect(sec.grow).toBe("up");
        expect(sec.ignoreSafeZone).toBe(true);
        expect(SUBTITLE_COLOR_OPTIONS.gold.cssColor).toBe("#D1A84B");
        expect(SUBTITLE_COLOR_OPTIONS.green.cssColor).toBe("#33854A");

        const dualDraft: VideoDraft = {
            ...baseDraft,
            scenes: [{ id: "s1", title: "Clip", duration: 15, clipStartOffset: 0 }],
            subtitles: [{ id: "c1-1", start: 1.0, end: 3.0, text: "کہاں ہے تو" }],
            secondarySubtitles: sec,
        };
        expect(getActiveSubtitleTimelineTimes(dualDraft)).toEqual([1.0, 6.25]);
    });

    it("losslessly swaps vertical placement between CC 1 and CC 2 while keeping text, styling, and track identity", () => {
        const singleDraft = makeDraft({ subtitlePosition: "bottom", subtitleOffsetYByRatio: { "4:5": 15 } });
        expect(swapSubtitleTrackPositions(singleDraft)).toBe(singleDraft);

        const dualDraft: VideoDraft = makeDraft({
            aspectRatio: "4:5",
            subtitles: [{ id: "u1", start: 0, end: 2, text: "کہاں ہے تو" }],
            subtitlePosition: "bottom",
            subtitleOffsetYByRatio: { "4:5": 15 },
            subtitleFont: "noto-nastaliq",
            subtitleBackdrop: "none",
            subtitleFontSize: 42,
            subtitleColor: "green",
            subtitleBold: false,
            subtitleGrow: undefined,
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "e1", start: 0, end: 2, text: "Where are you" }],
                position: "high",
                offsetYByRatio: { "4:5": 40, "9:16": -12 },
                font: "plus-jakarta",
                backdrop: "shadow",
                fontSize: 30,
                color: "white",
                bold: true,
                grow: "up",
            },
        });

        const swapped = swapSubtitleTrackPositions(dualDraft);
        expect(swapped.subtitlePosition).toBe("high");
        expect(swapped.subtitleOffsetYByRatio).toEqual({ "4:5": 40, "9:16": -12 });
        expect(swapped.subtitleGrow).toBe("up");
        expect(swapped.subtitles).toBe(dualDraft.subtitles);
        expect(swapped.subtitleFont).toBe("noto-nastaliq");
        expect(swapped.subtitleColor).toBe("green");
        expect(swapped.subtitleBold).toBe(false);

        expect(swapped.secondarySubtitles?.position).toBe("bottom");
        expect(swapped.secondarySubtitles?.offsetYByRatio).toEqual({ "4:5": 15 });
        expect("grow" in (swapped.secondarySubtitles ?? {})).toBe(false);
        expect(swapped.secondarySubtitles?.subtitles).toBe(dualDraft.secondarySubtitles?.subtitles);
        expect(swapped.secondarySubtitles?.font).toBe("plus-jakarta");
        expect(swapped.secondarySubtitles?.color).toBe("white");
        expect(swapped.secondarySubtitles?.bold).toBe(true);

        // Cloned offset objects avoid mutating original draft references
        expect(swapped.subtitleOffsetYByRatio).not.toBe(dualDraft.secondarySubtitles?.offsetYByRatio);
        expect(swapped.secondarySubtitles?.offsetYByRatio).not.toBe(dualDraft.subtitleOffsetYByRatio);

        // Calling swap a second time restores exact original positions on both tracks
        const restored = swapSubtitleTrackPositions(swapped);
        expect(restored.subtitlePosition).toBe("bottom");
        expect(restored.subtitleOffsetYByRatio).toEqual({ "4:5": 15 });
        expect("subtitleGrow" in restored).toBe(false);
        expect(restored.secondarySubtitles?.position).toBe("high");
        expect(restored.secondarySubtitles?.offsetYByRatio).toEqual({ "4:5": 40, "9:16": -12 });
        expect(restored.secondarySubtitles?.grow).toBe("up");
    });

    it("isolates custom-clip scenes from Master subtitles and merges clip-bound CC 1 / CC 2 cues into one timeline", () => {
        const masterWithEmptyBroll = makeDraft({
            scenes: [
                { id: "scene-1", title: "Hook", duration: 5, clipStartOffset: 0 },
                { id: "angle-new", title: "Angle", duration: 10, mediaUrl: "/api/video/ingest?id=new-clip.mp4", showSubtitles: true },
            ],
            subtitles: [{ id: "m1", start: 1.0, end: 3.0, text: "Master line" }],
        });
        // Even with showSubtitles: true, a custom-clip card with zero own cues NEVER leaks Master cues
        expect(shouldShowSceneSubtitles(masterWithEmptyBroll.scenes[1], true)).toBe(false);
        expect(getSceneSubtitles(masterWithEmptyBroll, 5, 15)).toEqual([]);
        expect(projectSubtitlesToTimeline(masterWithEmptyBroll)).toEqual([
            { id: "m1", start: 1.0, end: 3.0, text: "Master line" },
        ]);

        // Once the custom-clip card gets its own source-timed CC 1 & CC 2 cues, both merge cleanly onto the unified timeline
        const mergedDraft: VideoDraft = {
            ...masterWithEmptyBroll,
            secondarySubtitles: { enabled: true, subtitles: [] },
            scenes: [
                { id: "scene-1", title: "Hook", duration: 5, clipStartOffset: 0 },
                {
                    id: "angle-new",
                    title: "Angle",
                    duration: 10,
                    mediaUrl: "/api/video/ingest?id=new-clip.mp4",
                    clipStartOffset: 2,
                    mediaDuration: 20,
                    subtitles: [{ id: "c1", start: 2.5, end: 4.5, text: "Custom clip cue" }],
                    secondarySubtitles: [{ id: "c2", start: 3.0, end: 5.0, text: "Custom translation" }],
                },
            ],
        };
        expect(shouldShowSceneSubtitles(mergedDraft.scenes[1], true)).toBe(true);
        expect(getSceneSubtitles(mergedDraft, 5, 15)).toEqual([
            { id: "c1", start: 2.5, end: 4.5, text: "Custom clip cue" },
        ]);
        // Angle starts at timeline 5.0s and clipStartOffset 2.0s -> source cue [2.5, 4.5] lands at [5.5, 7.5]
        expect(projectSubtitlesToTimeline(mergedDraft)).toEqual([
            { id: "m1", start: 1.0, end: 3.0, text: "Master line" },
            { id: "c1", start: 5.5, end: 7.5, text: "Custom clip cue" },
        ]);
        expect(getMediaSubtitleTimelineTime(mergedDraft, 2.5, "angle-new")).toBe(5.5);
        expect(getActiveSubtitleTimelineTimes(mergedDraft)).toEqual([1.0, 5.5, 6.0]);
        expect(buildTimelineSrtContent(mergedDraft, "primary")).toContain("00:00:05,500 --> 00:00:07,500\nCustom clip cue");
        expect(buildTimelineSrtContent(mergedDraft, "secondary")).toContain("00:00:06,000 --> 00:00:08,000\nCustom translation");
    });

    it("adds and removes CC 2 strictly per clip scope without deleting other clips' CC 2 tracks", () => {
        const dualBase: VideoDraft = makeDraft({
            subtitles: [{ id: "m1", start: 0, end: 2, text: "Master CC1" }],
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "m2", start: 0, end: 2, text: "Master CC2" }],
                color: "gold",
            },
            scenes: [
                { id: "scene-1", title: "Hook", duration: 5 },
                {
                    id: "angle-new",
                    title: "Angle",
                    duration: 10,
                    mediaUrl: "/api/video/ingest?id=new-clip.mp4",
                    subtitles: [{ id: "c1", start: 0, end: 2, text: "Clip CC1" }],
                    secondarySubtitles: [{ id: "c2", start: 0, end: 2, text: "Clip CC2" }],
                },
            ],
        });

        // Removing CC 2 on 03. ANGLE preserves MASTER CC 2 completely
        const afterRemoveAngle = removeSecondaryTrackForScope(dualBase, "angle-new");
        expect(hasSecondaryTrackForScope(afterRemoveAngle, "angle-new")).toBe(false);
        expect(hasSecondaryTrackForScope(afterRemoveAngle, "master")).toBe(true);
        expect(afterRemoveAngle.secondarySubtitles?.subtitles).toEqual([{ id: "m2", start: 0, end: 2, text: "Master CC2" }]);
        expect(afterRemoveAngle.scenes[1]?.secondarySubtitles).toBeUndefined();

        // Removing CC 2 on MASTER while 03. ANGLE still has CC 2 keeps 03. ANGLE's CC 2 cues & shared style intact
        const afterRemoveMaster = removeSecondaryTrackForScope(dualBase, "master");
        expect(hasSecondaryTrackForScope(afterRemoveMaster, "master")).toBe(false);
        expect(hasSecondaryTrackForScope(afterRemoveMaster, "angle-new")).toBe(true);
        expect(afterRemoveMaster.secondarySubtitles?.hideOnMaster).toBe(true);
        expect(afterRemoveMaster.secondarySubtitles?.subtitles).toEqual([]);
        expect(afterRemoveMaster.secondarySubtitles?.color).toBe("gold");
        expect(afterRemoveMaster.scenes[1]?.secondarySubtitles).toEqual([{ id: "c2", start: 0, end: 2, text: "Clip CC2" }]);

        // Removing the last remaining custom clip's CC 2 cleans up the hidden shell completely
        const afterRemoveBoth = removeSecondaryTrackForScope(afterRemoveMaster, "angle-new");
        expect(afterRemoveBoth.secondarySubtitles).toBeUndefined();

        // Adding CC 2 on 03. ANGLE when MASTER has none enables CC 2 on 03. ANGLE without activating MASTER CC 2
        const noCc2 = makeDraft({
            scenes: [
                { id: "scene-1", title: "Hook", duration: 5 },
                { id: "angle-new", title: "Angle", duration: 10, mediaUrl: "/api/video/ingest?id=new-clip.mp4" },
            ],
        });
        const addedOnAngle = addSecondaryTrackForScope(noCc2, "angle-new");
        expect(hasSecondaryTrackForScope(addedOnAngle, "angle-new")).toBe(true);
        expect(hasSecondaryTrackForScope(addedOnAngle, "master")).toBe(false);
    });

    it("collects both CC 1 and CC 2 timeline and source .SRT exports across Master and custom-clip scenes", () => {
        const emptyDraft = makeDraft({ subtitles: [] });
        const emptyPresence = getSubtitleTrackPresence(emptyDraft);
        expect(emptyPresence).toEqual({
            hasPrimary: false,
            hasSecondary: false,
            timelineFileCount: 0,
            sourceFileCount: 0,
        });
        expect(collectTimelineSrtExports(emptyDraft)).toEqual([]);
        expect(collectSourceSrtExports(emptyDraft)).toEqual([]);

        const singleOnly = makeDraft({
            videoName: "zayn.mp4",
            subtitles: [{ id: "u1", start: 0, end: 2, text: "Urdu line" }],
            scenes: [{ id: "s1", title: "Hook", duration: 5 }],
        });
        expect(getSubtitleTrackPresence(singleOnly)).toEqual({
            hasPrimary: true,
            hasSecondary: false,
            timelineFileCount: 1,
            sourceFileCount: 1,
        });
        expect(collectTimelineSrtExports(singleOnly).map((f) => f.filename)).toEqual(["zayn.srt"]);
        expect(collectSourceSrtExports(singleOnly).map((f) => f.filename)).toEqual(["zayn-source.srt"]);

        const cc2Only = makeDraft({
            videoName: "zayn.mp4",
            subtitles: [],
            secondarySubtitles: { enabled: true, subtitles: [{ id: "e1", start: 0, end: 2, text: "English line" }] },
            scenes: [{ id: "s1", title: "Hook", duration: 5 }],
        });
        expect(getSubtitleTrackPresence(cc2Only)).toEqual({
            hasPrimary: false,
            hasSecondary: true,
            timelineFileCount: 1,
            sourceFileCount: 1,
        });
        expect(collectTimelineSrtExports(cc2Only).map((f) => f.filename)).toEqual(["zayn-cc2.srt"]);
        expect(collectSourceSrtExports(cc2Only).map((f) => f.filename)).toEqual(["zayn-cc2-source.srt"]);

        const dualMerged = makeDraft({
            videoName: "zayn.mp4",
            subtitles: [{ id: "u1", start: 1.0, end: 3.0, text: "آنکھوں میں آنسو نہیں ہے" }],
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "e1", start: 1.0, end: 3.0, text: "There are no tears in the eyes." }],
            },
            scenes: [
                { id: "s1", title: "Hook", duration: 5, clipStartOffset: 0 },
                {
                    id: "angle-2",
                    title: "Angle",
                    duration: 10,
                    mediaUrl: "/api/video/ingest?id=angle2.mp4",
                    clipStartOffset: 2,
                    mediaDuration: 20,
                    subtitles: [{ id: "cu1", start: 2.5, end: 4.5, text: "کہاں ہے تُو" }],
                    secondarySubtitles: [{ id: "ce1", start: 2.5, end: 4.5, text: "Where are you" }],
                },
            ],
        });
        expect(getSubtitleTrackPresence(dualMerged)).toEqual({
            hasPrimary: true,
            hasSecondary: true,
            timelineFileCount: 2,
            sourceFileCount: 4,
        });
        const timelineExports = collectTimelineSrtExports(dualMerged);
        expect(timelineExports.map((f) => f.filename)).toEqual(["zayn-cc1.srt", "zayn-cc2.srt"]);
        expect(timelineExports[0]?.content).toContain("آنکھوں میں آنسو نہیں ہے");
        expect(timelineExports[0]?.content).toContain("00:00:05,500 --> 00:00:07,500\nکہاں ہے تُو");
        expect(timelineExports[1]?.content).toContain("There are no tears in the eyes.");
        expect(timelineExports[1]?.content).toContain("00:00:05,500 --> 00:00:07,500\nWhere are you");

        const sourceExports = collectSourceSrtExports(dualMerged);
        expect(sourceExports.map((f) => f.filename)).toEqual([
            "zayn-cc1-source.srt",
            "zayn-cc2-source.srt",
            "zayn-scene2-cc1-source.srt",
            "zayn-scene2-cc2-source.srt",
        ]);

        const allMuted = makeDraft({
            ...dualMerged,
            scenes: [
                { id: "s1", title: "Hook", duration: 5, showSubtitles: false },
                {
                    id: "angle-2",
                    title: "Angle",
                    duration: 10,
                    mediaUrl: "/api/video/ingest?id=angle2.mp4",
                    showSubtitles: false,
                    subtitles: [{ id: "cu1", start: 2.5, end: 4.5, text: "Muted" }],
                    secondarySubtitles: [{ id: "ce1", start: 2.5, end: 4.5, text: "Muted EN" }],
                },
            ],
        });
        expect(collectTimelineSrtExports(allMuted)).toEqual([]);
    });
});
