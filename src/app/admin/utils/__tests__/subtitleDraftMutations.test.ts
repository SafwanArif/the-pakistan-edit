import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, mergeDualSpeakerCues, type SubtitleSegment } from "@/types/news";
import {
    applySubtitleTrackSegments,
    applySubtitleTrackStyle,
    applyTrackLanguageStyle,
    combineCueWithNext,
    insertAdjacentCue,
    splitCueDualAt,
    toggleCueSpeaker,
    updateCueText,
    updateCueTiming,
    updateCueTranslation,
} from "../subtitleDraftMutations";

const makeSeg = (id: string, start: number, end: number, text: string, extra?: Partial<SubtitleSegment>): SubtitleSegment => ({
    id,
    start,
    end,
    text,
    ...extra,
});

describe("subtitleDraftMutations", () => {
    it("applyTrackLanguageStyle toggles EN and UR fonts/colors cleanly", () => {
        const base = createDefaultVideoDraft();
        const urdu = applyTrackLanguageStyle(base, "ur");
        expect(urdu.subtitleFont).toBe("noto-nastaliq");
        expect(urdu.subtitleColor).toBe("green");
        expect(urdu.subtitleBold).toBe(true);

        const backToEn = applyTrackLanguageStyle(urdu, "en");
        expect(backToEn.subtitleFont).toBe("plus-jakarta");
        expect(backToEn.subtitleColor).toBe("white");
        expect(backToEn.subtitleBold).toBe(false);
    });

    it("applySubtitleTrackSegments handles master, custom scene, and preferredLang Urdu guard", () => {
        const base = createDefaultVideoDraft();
        const enCue = makeSeg("e1", 0, 2, "Hello world");
        const urCue = makeSeg("u1", 0, 2, "تینوں پیار کراں");

        const masterEn = applySubtitleTrackSegments(base, [], [enCue], { enableTrack: true, preferredLang: "en" });
        expect(masterEn.showSubtitles).toBe(true);
        expect(masterEn.subtitles).toEqual([enCue]);
        expect(masterEn.subtitleFont).toBeUndefined();

        const urduDraft = { ...base, subtitleFont: "noto-nastaliq" as const, subtitleColor: "green" as const, subtitleBold: true };
        const switchedToEn = applySubtitleTrackSegments(urduDraft, [], [enCue], { enableTrack: true, preferredLang: "en" });
        expect(switchedToEn.subtitleFont).toBe("plus-jakarta");

        // preferredLang: "en" must NOT override Urdu script back to Latin font
        const masterUr = applySubtitleTrackSegments(base, [], [urCue], { enableTrack: true, preferredLang: "en" });
        expect(masterUr.subtitleFont).toBe("noto-nastaliq");

        // Custom scene writes to scene.subtitles and enables showSubtitles
        const scene = { id: "sc-custom", title: "Custom", duration: 10, mediaType: "video" as const, mediaUrl: "/api/video/ingest?id=a.mp4" };
        const withCustom = { ...base, scenes: [scene] };
        const afterCustom = applySubtitleTrackSegments(withCustom, [], [enCue], {
            activeCustomEntry: { idx: 0, scene },
            enableTrack: true,
        });
        expect(afterCustom.scenes?.[0]?.subtitles).toEqual([enCue]);
        expect(afterCustom.showSubtitles).toBe(true);
    });

    it("applySubtitleTrackStyle updates subtitle overrides cleanly", () => {
        const base = createDefaultVideoDraft();
        const p = applySubtitleTrackStyle(base, { position: "high", fontSize: 32, ignoreSafeZone: true });
        expect(p.subtitlePosition).toBe("high");
        expect(p.subtitleFontSize).toBe(32);
        expect(p.subtitleIgnoreSafeZone).toBe(true);

        const cleared = applySubtitleTrackStyle(p, { color: "gold", ignoreSafeZone: undefined, offsetYByRatio: { "9:16": 24 } });
        expect(cleared.subtitleColor).toBe("gold");
        expect(cleared.subtitleIgnoreSafeZone).toBeUndefined();
        expect(cleared.subtitleOffsetYByRatio).toEqual({ "9:16": 24 });
    });

    it("pure cue mutations update text, translation, speaker, timing, insert, split, and combine", () => {
        const list = [makeSeg("a", 0, 2, "First line. Second line.", { translation: "First tr" }), makeSeg("b", 2, 4, "Next", { translation: "Second tr" })];

        expect(updateCueText(list, "a", "Edited")[0]?.text).toBe("Edited");
        expect(updateCueTranslation(list, "a", "")[0]?.translation).toBeUndefined();
        expect(updateCueTranslation(list, "a", "New tr")[0]?.translation).toBe("New tr");
        expect(toggleCueSpeaker(list, "a")[0]?.speaker).toBe(2);

        expect(updateCueTiming(list, "a", "start", 0, 10)).toBeNull();
        const timed = updateCueTiming(list, "a", "end", 12, 5);
        expect(timed?.[0]?.end).toBe(5);

        const inserted = insertAdjacentCue(list, "a", "below", 10);
        expect(inserted?.nextSegments).toHaveLength(3);
        expect(inserted?.inserted.id).toBeTruthy();

        const split = splitCueDualAt(list, "a");
        expect(split?.original.id).toBe("a");
        expect(split?.nextSegments[0]?.text).toContain("- ");
        expect(split?.nextSegments[0]?.translation).toBe("First tr");

        const merged = combineCueWithNext(list, "a", mergeDualSpeakerCues);
        expect(merged?.originals).toHaveLength(2);
        expect(merged?.nextSegments).toHaveLength(1);
        expect(merged?.nextSegments[0]?.translation).toBe("First tr Second tr");
    });
});
