import { describe, expect, it } from "vitest";
import { applyUrduDefaultsIfTransitioned, createAdjacentSubtitle, createDefaultVideoDraft, createSecondarySubtitleTrackFromPrimary, evaluateWordmarkWipe, getOutroSheenTime, getPrimarySubtitleTrack, getSceneBoundaries, getSecondarySubtitleTrack, getSubtitleTranslationVerticalLayout, getWordmarkSheenState, isDualSpeakerCue, joinConsecutiveCues, mediaTimeToTimelineTime, mergeDualSpeakerCues, normalizeTranscribeLanguageMode, scanSubtitleFillers, SPEAKER_2_ASS_BGR, splitCueToDualSpeaker, SUBTITLE_COLOR_OPTIONS, SUBTITLE_FONT_OPTIONS, timelineTimeToMediaTime, type SubtitleFontId, type SubtitleSegment, type VideoDraft } from "../../types/news";
import { computeUncoveredSubtitleWindows, rechunkWhisperTranscript } from "@/lib/server/whisperRechunk";
import { resolveBoundaryCut } from "../../components/templates/VideoCard/avSyncHelpers";
import { getNextCutMediaTarget, shouldUseStandbyDeck } from "../../components/templates/VideoCard/dualDeckHelpers";
import {
    NO_INK_LEFT,
    NO_INK_RIGHT,
    buildNastaliqSpacingSuggestion,
    compute2dContourClearance,
} from "@/app/admin/utils/nastaliqSpacingScanner";
import {
    addSecondaryTrackForScope,
    getSubtitleHorizontalMargins,
    getSubtitleOffsetBounds,
    getSubtitleOffsetY,
    getSubtitleVerticalLayout,
    hasSecondaryTrackForScope,
    removeSecondaryTrackForScope,
    shouldShowSceneSubtitles,
    swapSubtitleTrackPositions,
} from "../subtitleLayout";
import {
    findSubtitleAtMediaTime,
    getActiveSubtitleTimelineTimes,
    getMediaSubtitleTimelineTime,
    getSceneSubtitles,
    projectSubtitlesToTimeline,
    resolveSceneSubtitleOwner,
} from "../subtitleTimeline";
import {
    buildSrtContent,
    buildTimelineSrtContent,
    collectSourceSrtExports,
    collectTimelineSrtExports,
    getSubtitleTrackPresence,
    MAX_SRT_BYTES,
    MAX_SRT_CUES,
    parseSrtContent,
} from "../subtitleSrt";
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
        expect(ass).toContain("Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,{\\xshad0\\yshad1.5\\blur1.4}Hook teaser punchline");
        expect(ass).toContain("Dialogue: 0,0:00:08.50,0:00:11.00,Default,,0,0,0,,{\\xshad0\\yshad1.5\\blur1.4}Story opening line");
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
            const expectedRegSize = Math.round(48 * SUBTITLE_FONT_OPTIONS[fontId].assScale);
            const fontOpt = SUBTITLE_FONT_OPTIONS[fontId];
            const expectedRegName = "assRegularName" in fontOpt ? fontOpt.assRegularName : fontOpt.assName;
            expect(regAss).toContain(`Style: Default,${expectedRegName},${expectedRegSize},`);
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

    it("rechunks Whisper -oj segments into 2-line broadcast editorial phrases, strips brackets, and bridges micro-gaps", () => {
        const chunks = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 1500 }, text: "[MUSIC] He would be a megastar." },
            { offsets: { from: 1580, to: 2700 }, text: "Overnight sensation." },
        ]);
        expect(chunks).toHaveLength(2);
        expect(chunks[0]!.text).toBe("He would be a megastar.");
        expect(chunks[1]!.text).toBe("Overnight sensation.");
        // 80ms micro-gap bridged cleanly so caption pill does not flicker
        expect(chunks[0]!.end).toBe(chunks[1]!.start);

        // Keeps a 10-word (~63 char) clause with an early comma together as 1 clean 2-line cue
        const singleCue = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 3800 }, text: "However, exports rose sharply across Pakistan in the third quarter." },
        ]);
        expect(singleCue).toHaveLength(1);
        expect(singleCue[0]!.text).toBe("However, exports rose sharply across Pakistan in the third quarter.");

        // Breaks a longer sentence cleanly at a comma past the 7-word / 42-char threshold
        const commaSplit = rechunkWhisperTranscript([
            {
                offsets: { from: 0, to: 5200 },
                text: "After months of intense negotiations in Islamabad, the cabinet finally approved the new energy framework.",
            },
        ]);
        expect(commaSplit).toHaveLength(2);
        expect(commaSplit[0]!.text).toBe("After months of intense negotiations in Islamabad,");
        expect(commaSplit[1]!.text).toBe("the cabinet finally approved the new energy framework.");

        // Pre-push overflow guard caps unpunctuated speech <= 70 chars and carries trailing dangling words forward
        const unpunctuated = rechunkWhisperTranscript([
            {
                offsets: { from: 0, to: 4800 },
                text: "Analysts say regional trade corridors remain strongly resilient in the coming year ahead",
            },
        ]);
        expect(unpunctuated).toHaveLength(2);
        expect(unpunctuated[0]!.text.length).toBeLessThanOrEqual(70);
        expect(unpunctuated[0]!.text).not.toMatch(/\b(in|the)$/i);
        expect(unpunctuated[1]!.text).toMatch(/^in the\b/i);

        // Max duration cap splits slow lingering speech (> 6.0s) cleanly
        const slowSpeech = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 8500 }, text: "Pakistan continues building steady long term economic stability across regions" },
        ]);
        expect(slowSpeech.length).toBeGreaterThanOrEqual(2);
        expect(slowSpeech[0]!.end - slowSpeech[0]!.start).toBeLessThanOrEqual(6.05);

        // 1-word trailing orphan merges into an 11-word preceding cue within budget
        const mergedOrphan = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 3200 }, text: "We have been waiting across the region for a very long" },
            { offsets: { from: 3500, to: 3900 }, text: "time." },
        ]);
        expect(mergedOrphan).toHaveLength(1);
        expect(mergedOrphan[0]!.text).toBe("We have been waiting across the region for a very long time.");

        // Drops decoder repetition loops while preserving standalone "موسیقی" and authentic poetic refrains
        const deduped = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 2740 }, text: "اور اپنی اپنے اپنے اپنی اپنے اپنے اپنے" },
            { offsets: { from: 2740, to: 4200 }, text: "اپنے اپنے اپنے اپنے اپنے" },
            { offsets: { from: 5000, to: 6500 }, text: "موسیقی" },
            { offsets: { from: 7500, to: 9500 }, text: "دم مست قلندر مست مست" },
        ]);
        expect(deduped.map((s) => s.text)).toEqual(["موسیقی", "دم مست قلندر مست مست"]);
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
        expect(assColor).toContain(`{\\xshad0\\yshad1.5\\blur1.4}- Are you ready?\\N{\\xshad0\\yshad1.5\\blur1.4\\c${SPEAKER_2_ASS_BGR}}- 100%, overnight.`);
        expect(assColor).toContain(`{\\xshad0\\yshad1.5\\blur1.4\\c${SPEAKER_2_ASS_BGR}}Guest answer`);

        const assMono = buildAssSubtitles({ ...draft, subtitleSpeakerColor: false }, draft.scenes, getSceneBoundaries(draft.scenes), 1080, 1920, false, true, 30)!;
        expect(assMono).not.toContain(SPEAKER_2_ASS_BGR);
        expect(assMono).toContain("{\\xshad0\\yshad1.5\\blur1.4}- Are you ready?\\N{\\xshad0\\yshad1.5\\blur1.4}- 100%, overnight.");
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
            { id: "c1", start: 1.4, end: 2.5, text: "South Asian man,", translation: "First half", speaker: 2 },
            { id: "c2", start: 2.6, end: 3.1, text: "right now.", translation: "second half" }
        );
        expect(joined).toEqual({ id: "c1", start: 1.4, end: 3.1, text: "South Asian man, right now.", translation: "First half second half", speaker: 2 });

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
        expect(SUBTITLE_COLOR_OPTIONS.green.cssColor).toBe("#4EB068");
        expect(SUBTITLE_COLOR_OPTIONS.green.assBgr).toBe("&H0068B04E");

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

    it("projects linked custom-clip subtitles onto Hook/Re-Hook when hookSourceSceneId targets a custom video card", () => {
        const linkedDraft = makeDraft({
            subtitles: [{ id: "m1", start: 0.5, end: 2.5, text: "Master line" }],
            secondarySubtitles: { enabled: true, subtitles: [{ id: "m2", start: 0.5, end: 2.5, text: "Master translation" }] },
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 5, hookSourceSceneId: "angle-new" },
                { id: "scene-2", title: "Story", duration: 10, clipStartOffset: 0 },
                {
                    id: "angle-new",
                    title: "Angle",
                    duration: 10,
                    mediaUrl: "/api/video/ingest?id=new-clip.mp4",
                    clipStartOffset: 4,
                    mediaDuration: 20,
                    subtitles: [{ id: "c1", start: 6.0, end: 8.5, text: "Angle hook Urdu" }],
                    secondarySubtitles: [{ id: "c2", start: 6.0, end: 8.5, text: "Angle hook English" }],
                },
            ],
        });

        expect(shouldShowSceneSubtitles(linkedDraft.scenes[0], true, linkedDraft.scenes)).toBe(true);
        expect(getSceneSubtitles(linkedDraft, 0, 4)).toEqual([
            { id: "c1", start: 6.0, end: 8.5, text: "Angle hook Urdu" },
        ]);
        // Hook [0..4] plays angle-new [5..9] -> cue [6..8.5] lands at [1.0..3.5]; Story [4..14] plays Master [0..10] -> m1 at [4.5..6.5]; Angle [14..24] plays [4..14] -> c1 at [16.0..18.5]
        expect(buildTimelineSrtContent(linkedDraft, "primary")).toContain("00:00:01,000 --> 00:00:03,500\nAngle hook Urdu");
        expect(buildTimelineSrtContent(linkedDraft, "primary")).toContain("00:00:04,500 --> 00:00:06,500\nMaster line");
        expect(buildTimelineSrtContent(linkedDraft, "secondary")).toContain("00:00:01,000 --> 00:00:03,500\nAngle hook English");
    });

    it("excludes hidden scenes from track presence and handles single-word/multiline dual-speaker and Urdu filler punctuation", () => {
        const hiddenCustom = makeDraft({
            subtitles: [],
            scenes: [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Hidden", duration: 8, hidden: true, mediaUrl: "/api/video/ingest?id=h.mp4", subtitles: [{ id: "h1", start: 0, end: 2, text: "Hidden cue" }] },
            ],
        });
        expect(getSubtitleTrackPresence(hiddenCustom).hasPrimary).toBe(false);

        const single = { id: "x", start: 0, end: 1, text: "Salam" };
        expect(splitCueToDualSpeaker(single)).toEqual(single);
        const multi = splitCueToDualSpeaker({ id: "m", start: 0, end: 2, text: "First line\nSecond line" });
        expect(multi.text).toBe("- First line\n- Second line");
        const merged = mergeDualSpeakerCues({ id: "a", start: 0, end: 1, text: "Line 1\nLine 2" }, { id: "b", start: 1, end: 2, text: "Reply" });
        expect(merged.text).toBe("- Line 1 Line 2\n- Reply");
    });

    it("resolves subtitle owners across Master, custom, linked hook, and hidden HOOK SRC and matches Urdu filler punctuation", () => {
        const scenes: VideoDraft["scenes"] = [
            { id: "hook", title: "Hook", duration: 4, hookSourceSceneId: "hidden-src" },
            { id: "story", title: "Story", duration: 10 },
            {
                id: "custom",
                title: "Custom",
                duration: 8,
                mediaUrl: "/api/video/ingest?id=custom.mp4",
                subtitles: [{ id: "c1", start: 0, end: 2, text: "Custom" }],
            },
            {
                id: "hidden-src",
                title: "Hidden Src",
                duration: 10,
                hidden: true,
                mediaUrl: "/api/video/ingest?id=hidden-src.mp4",
                subtitles: [{ id: "hs1", start: 0.5, end: 2.5, text: "Linked Hook Urdu" }],
            },
        ];
        expect(resolveSceneSubtitleOwner(scenes, scenes[1])).toBeUndefined(); // Master
        expect(resolveSceneSubtitleOwner(scenes, scenes[2])?.id).toBe("custom");
        expect(resolveSceneSubtitleOwner(scenes, scenes[0])?.id).toBe("hidden-src");
        expect(resolveSceneSubtitleOwner(scenes, scenes[3])?.id).toBe("hidden-src");

        const linkedHiddenDraft = makeDraft({ subtitles: [], scenes });
        expect(getSubtitleTrackPresence(linkedHiddenDraft).hasPrimary).toBe(true);

        // Zero-duration cues do not count as active track presence
        const zeroDurDraft = makeDraft({
            subtitles: [{ id: "z1", start: 2, end: 2, text: "Zero" }],
            scenes: [{ id: "s1", title: "Hook", duration: 4 }],
        });
        expect(getSubtitleTrackPresence(zeroDurDraft).hasPrimary).toBe(false);

        const enWithUrduPunct = scanSubtitleFillers([{ id: "e1", start: 0, end: 3, text: "Um، basically۔" }]);
        expect(enWithUrduPunct).toHaveLength(1);
        expect(enWithUrduPunct[0]?.afterText).not.toMatch(/um/i);
    });

    it("normalizes transcribe language modes, computes uncovered gap windows, and merges gap-fill cues without overwriting", () => {
        expect(normalizeTranscribeLanguageMode("en")).toBe("en");
        expect(normalizeTranscribeLanguageMode("ur")).toBe("ur");
        expect(normalizeTranscribeLanguageMode("auto")).toBe("en");
        expect(normalizeTranscribeLanguageMode("ur-en")).toBe("en");
        expect(normalizeTranscribeLanguageMode("fr")).toBe("en");
        expect(normalizeTranscribeLanguageMode(undefined)).toBe("en");

        // Detects uncovered gaps >= 1.0s, ignores short gaps < 1.0s, applies 0.12s guard pad, and subdivides > 20s spans
        const windows = computeUncoveredSubtitleWindows(
            [
                { start: 0, end: 5 },
                { start: 5.8, end: 10 }, // 0.8s gap -> ignored
                { start: 13, end: 16 }, // 3.0s gap [10.12, 12.88]
            ],
            60
        );
        expect(windows).toEqual([
            { start: 10.12, end: 12.88 },
            { start: 16.12, end: 30.747 },
            { start: 30.747, end: 45.373 },
            { start: 45.373, end: 60 },
        ]);
        expect(computeUncoveredSubtitleWindows([], 0)).toEqual([]);
    });

    it("applies clean English/Urdu track defaults, seam-anchored attached translations, and 1:1 ASS export parity", () => {
        // English defaults: plus-jakarta, none, white, bold=false
        const enDraft = makeDraft({
            aspectRatio: "4:5",
            subtitles: [{ id: "e1", start: 0, end: 3, text: "Verified report" }],
        });
        const enTrack = getPrimarySubtitleTrack(enDraft);
        expect(enTrack.isUrduTrack).toBe(false);
        expect(enTrack.position).toBe("middle");
        expect(enTrack.font).toBe("plus-jakarta");
        expect(enTrack.backdrop).toBe("none");
        expect(enTrack.color).toBe("white");
        expect(enTrack.bold).toBe(false);
        expect(getSubtitleVerticalLayout("4:5", undefined)).toEqual(getSubtitleVerticalLayout("4:5", "middle"));
        expect(enTrack.translation).toEqual({
            gapPx: 0,
            font: "plus-jakarta",
            backdrop: "none",
            color: "white",
            bold: false,
        });

        // Uncustomized CC 1 cloned to CC 2 leaves style overrides undefined so Urdu auto-adapts
        const autoSec = createSecondarySubtitleTrackFromPrimary(enDraft, [
            { id: "u1", start: 0.5, end: 3.5, text: "نہ کِدرے جاویں سائیاں", translation: "Don't go anywhere, beloved" },
        ]);
        expect(autoSec.position).toBe("middle");
        expect(autoSec.font).toBeUndefined();
        expect(autoSec.backdrop).toBeUndefined();
        expect(autoSec.color).toBeUndefined();
        expect(autoSec.bold).toBeUndefined();

        const urduDraft: VideoDraft = {
            ...enDraft,
            subtitlePosition: "high",
            secondarySubtitles: autoSec,
        };
        const urTrack = getSecondarySubtitleTrack(urduDraft)!;
        expect(urTrack.isUrduTrack).toBe(true);
        expect(urTrack.font).toBe("noto-nastaliq");
        expect(urTrack.backdrop).toBe("none");
        expect(urTrack.color).toBe("green");
        expect(urTrack.bold).toBe(true);

        // Seam anchor layout: parent \an2 above seam, translation \an8 below seam + gapPx, shifts with offsetY
        const seam0 = getSubtitleTranslationVerticalLayout("4:5", "high", 0, 42, 2.5, 0);
        const seamGap = getSubtitleTranslationVerticalLayout("4:5", "high", 0, 42, 2.5, 12);
        const seamShifted = getSubtitleTranslationVerticalLayout("4:5", "high", 20, 42, 2.5, 0);
        expect(seam0.parent.assAlignment).toBe(2);
        expect(seam0.translation.assAlignment).toBe(8);
        expect(seamGap.translation.marginPx).toBe(seam0.translation.marginPx + 12);
        expect(seamShifted.parent.marginPx).toBe(seam0.parent.marginPx + 20);
        expect(seamShifted.translation.marginPx).toBe(seam0.translation.marginPx - 20);

        // Projected timeline preserves attached translation
        const projected = projectSubtitlesToTimeline({
            ...makeDraft({
                scenes: [{ id: "s1", title: "Clip", duration: 10, clipStartOffset: 0 }],
                subtitles: [{ id: "ut1", start: 1, end: 4, text: "دل کی بات", translation: "Matter of the heart" }],
            }),
        });
        expect(projected[0]?.translation).toBe("Matter of the heart");

        // ASS export emits paired Secondary + SecondaryTranslation styles with exact default metrics
        const ass = buildAssSubtitles(
            {
                ...urduDraft,
                scenes: [{ id: "s1", title: "Clip", duration: 10, clipStartOffset: 0 }],
                subtitles: [],
            },
            [{ id: "s1", title: "Clip", duration: 10, clipStartOffset: 0 }],
            [{ start: 0, end: 10 }],
            1080,
            1350,
            true,
            false,
            10
        )!;
        expect(ass).toContain("Style: Secondary,Noto Nastaliq Urdu,105,&H0068B04E,&H0068B04E,&HB8000000,&H66000000,-1,0,0,0,100,100,0.4,0,1,0.6,1.5,2,120,120,");
        expect(ass).toContain("Style: SecondaryTranslation,Plus Jakarta Sans Medium,53,&H00FFFFFF,&H00FFFFFF,&HB8000000,&H66000000,0,0,0,0,100,100,0.4,0,1,0.6,1.5,8,120,120,");
        expect(ass).toContain("Dialogue: 1,0:00:00.50,0:00:03.50,Secondary,,0,0,0,,");
        expect(ass).toContain("Dialogue: 1,0:00:00.50,0:00:03.50,SecondaryTranslation,,0,0,0,,{\\xshad0\\yshad1.5\\blur1.4}Don't go anywhere, beloved");

        // Transitioning a CC 2 track with stale English overrides onto Urdu auto-enables Nastaliq + Green + Bold ON
        const staleEnglishSec: VideoDraft = {
            ...enDraft,
            secondarySubtitles: {
                enabled: true,
                subtitles: [],
                font: "plus-jakarta",
                color: "white",
                bold: false,
            },
        };
        const transitioned = applyUrduDefaultsIfTransitioned(
            staleEnglishSec,
            "secondary",
            [],
            [{ id: "u2", start: 0, end: 2, text: "دل کی بات" }]
        );
        expect(transitioned.secondarySubtitles?.font).toBe("noto-nastaliq");
        expect(transitioned.secondarySubtitles?.color).toBe("green");
        expect(transitioned.secondarySubtitles?.bold).toBe(true);

        // Editing an already-Urdu track preserves explicit user overrides (bold: false, white, noto-arabic)
        const manualUrdu: VideoDraft = {
            ...enDraft,
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "u2", start: 0, end: 2, text: "پہلی سطر" }],
                font: "noto-arabic",
                color: "white",
                bold: false,
            },
        };
        const preserved = applyUrduDefaultsIfTransitioned(
            manualUrdu,
            "secondary",
            manualUrdu.secondarySubtitles!.subtitles,
            [{ id: "u2", start: 0, end: 2, text: "دوسری سطر" }]
        );
        expect(preserved.secondarySubtitles?.font).toBe("noto-arabic");
        expect(preserved.secondarySubtitles?.color).toBe("white");
        expect(preserved.secondarySubtitles?.bold).toBe(false);
    });

    it("does not clone Urdu CC 1 font/colour/bold overrides onto a new CC 2 track so English defaults stay clean", () => {
        const urduPrimary = makeDraft({
            aspectRatio: "4:5",
            subtitlePosition: "high",
            subtitleOffsetYByRatio: { "4:5": 16 },
            subtitleFontSize: 42,
            subtitleBackdrop: "shadow",
            subtitleFont: "noto-nastaliq",
            subtitleColor: "green",
            subtitleBold: true,
            subtitles: [{ id: "u1", start: 1, end: 3.5, text: "رِل جاواں پنجابیاں دے نال" }],
        });
        const newSec = createSecondarySubtitleTrackFromPrimary(urduPrimary, [
            { id: "c2-1", start: 1, end: 3.5, text: "" },
        ]);
        expect(newSec.font).toBeUndefined();
        expect(newSec.color).toBeUndefined();
        expect(newSec.bold).toBeUndefined();
        expect(newSec.position).toBe("high");
        expect(newSec.fontSize).toBe(42);
        expect(newSec.backdrop).toBe("shadow");

        const resolvedSec = getSecondarySubtitleTrack({ ...urduPrimary, secondarySubtitles: newSec })!;
        expect(resolvedSec.isUrduTrack).toBe(false);
        expect(resolvedSec.font).toBe("plus-jakarta");
        expect(resolvedSec.color).toBe("white");
        expect(resolvedSec.bold).toBe(false);
    });

    it("exports separate timeline and source translation .SRT files and counts them accurately", () => {
        const segs: SubtitleSegment[] = [
            { id: "u1", start: 1, end: 3, text: "پہلی سطر", translation: "First line" },
            { id: "u2", start: 3, end: 5, text: "دوسری سطر" },
            { id: "u3", start: 5, end: 7, text: "تیسری سطر", translation: "Third line" },
        ];
        expect(buildSrtContent(segs, { translationOnly: true })).toBe(
            "1\n00:00:01,000 --> 00:00:03,000\nFirst line\n\n2\n00:00:05,000 --> 00:00:07,000\nThird line\n"
        );

        const noTrDraft = makeDraft({
            videoName: "demo.mp4",
            videoDuration: 20,
            scenes: [{ id: "s1", title: "Story", duration: 10, clipStartOffset: 0 }],
            subtitles: [{ id: "e1", start: 1, end: 3, text: "Hello" }],
        });
        expect(getSubtitleTrackPresence(noTrDraft)).toEqual({
            hasPrimary: true,
            hasSecondary: false,
            timelineFileCount: 1,
            sourceFileCount: 1,
        });
        expect(collectTimelineSrtExports(noTrDraft).every((f) => !f.isTranslation)).toBe(true);
        expect(collectSourceSrtExports(noTrDraft).every((f) => !f.isTranslation)).toBe(true);

        const dualDraft = makeDraft({
            videoName: "imran.mp4",
            videoDuration: 20,
            scenes: [
                { id: "s1", title: "Story", duration: 10, clipStartOffset: 1 },
                {
                    id: "s2",
                    title: "Custom",
                    duration: 5,
                    mediaType: "video",
                    mediaUrl: "/api/video/ingest?id=media-custom.mp4",
                    mediaDuration: 8,
                    clipStartOffset: 0,
                    subtitles: [{ id: "cs1", start: 0, end: 2, text: "شاباش", translation: "Bravo" }],
                },
            ],
            subtitles: [{ id: "c1", start: 1, end: 4, text: "English CC1" }],
            secondarySubtitles: {
                enabled: true,
                subtitles: segs,
            },
        });
        expect(buildTimelineSrtContent(dualDraft, "secondary", { translationOnly: true })).toBe(
            "1\n00:00:00,000 --> 00:00:02,000\nFirst line\n\n2\n00:00:04,000 --> 00:00:06,000\nThird line\n"
        );
        expect(getSubtitleTrackPresence(dualDraft)).toEqual({
            hasPrimary: true,
            hasSecondary: true,
            timelineFileCount: 4,
            sourceFileCount: 5,
        });

        const timelineFiles = collectTimelineSrtExports(dualDraft);
        expect(timelineFiles.map((f) => f.filename)).toEqual([
            "imran-cc1.srt",
            "imran-cc1-translation.srt",
            "imran-cc2.srt",
            "imran-cc2-translation.srt",
        ]);
        expect(timelineFiles.filter((f) => f.isTranslation).map((f) => f.filename)).toEqual([
            "imran-cc1-translation.srt",
            "imran-cc2-translation.srt",
        ]);

        const sourceFiles = collectSourceSrtExports(dualDraft);
        expect(sourceFiles.map((f) => f.filename)).toEqual([
            "imran-cc1-source.srt",
            "imran-cc2-source.srt",
            "imran-cc2-translation-source.srt",
            "imran-scene2-source.srt",
            "imran-scene2-translation-source.srt",
        ]);
        expect(sourceFiles.find((f) => f.filename === "imran-scene2-translation-source.srt")?.content).toContain("Bravo");
    });

    it("preserves intentional double spaces verbatim across projection, ASS export, and SRT", () => {
        const segs: SubtitleSegment[] = [{ id: "u1", start: 0, end: 2, text: "تینوں  پیار کراں" }];
        const draft = makeDraft({ subtitles: segs, subtitleFont: "noto-nastaliq" });
        const bounds = getSceneBoundaries(draft.scenes);
        const projected = projectSubtitlesToTimeline(draft, { scenes: draft.scenes, bounds, masterDuration: 10 });
        expect(projected[0]?.text).toBe("تینوں  پیار کراں");
        const ass = buildAssSubtitles(draft, draft.scenes, bounds, 1080, 1350, true, false, 10) ?? "";
        expect(ass).toContain("تینوں  پیار کراں");
        expect(buildSrtContent(segs)).toContain("تینوں  پیار کراں");
    });

    it("detects same-height 2D contour pinches and builds triple-space spacing suggestions without touching airy pairs", () => {
        const h = 40;
        const leftWordRight = new Int16Array(h).fill(NO_INK_RIGHT);
        const rightWordLeft = new Int16Array(h).fill(NO_INK_LEFT);
        // Same-height pinch (row 20): tail reaches +3px, dots reach -5px with 6px space -> clearance = 6 - 5 - 3 = -2px (overlap)
        leftWordRight[20] = 3;
        rightWordLeft[20] = -5;
        expect(compute2dContourClearance(leftWordRight, rightWordLeft, 6, 3)).toBe(-2);

        // Diagonal overhang (row 8 vs row 28): sky-high kashida vs low re -> separated vertically, no collision
        const archRight = new Int16Array(h).fill(NO_INK_RIGHT);
        const lowLeft = new Int16Array(h).fill(NO_INK_LEFT);
        archRight[8] = 10;
        lowLeft[28] = -10;
        expect(compute2dContourClearance(archRight, lowLeft, 6, 3)).toBe(Number.POSITIVE_INFINITY);

        // Only flagged index 5 (between تینوں and پیار) becomes 3 spaces; پیار کراں stays single-spaced
        const seg: SubtitleSegment = { id: "u1", start: 48.2, end: 50, text: "تینوں پیار کراں" };
        const suggestion = buildNastaliqSpacingSuggestion(seg, [5]);
        expect(suggestion).toEqual({
            segmentId: "u1",
            start: 48.2,
            beforeText: "تینوں پیار کراں",
            afterText: "تینوں   پیار کراں",
            ranges: [{ start: 5, end: 6 }],
            kind: "spacing",
        });

        // Empty indices return null
        expect(buildNastaliqSpacingSuggestion(seg, [])).toBeNull();
    });
});
