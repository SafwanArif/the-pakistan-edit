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
        const urdu = applyTrackLanguageStyle(base, "primary", "ur");
        expect(urdu.subtitleFont).toBe("noto-nastaliq");
        expect(urdu.subtitleColor).toBe("green");
        expect(urdu.subtitleBold).toBe(true);

        const backToEn = applyTrackLanguageStyle(urdu, "primary", "en");
        expect(backToEn.subtitleFont).toBe("plus-jakarta");
        expect(backToEn.subtitleColor).toBe("white");
        expect(backToEn.subtitleBold).toBe(false);

        const withSec = {
            ...base,
            secondarySubtitles: { enabled: true, position: "middle" as const, font: "plus-jakarta" as const, backdrop: "none" as const, color: "white" as const, bold: false, speakerColor: false, subtitles: [] },
        };
        const secUrdu = applyTrackLanguageStyle(withSec, "secondary", "ur");
        expect(secUrdu.secondarySubtitles?.font).toBe("noto-nastaliq");
        expect(secUrdu.secondarySubtitles?.color).toBe("green");
    });

    it("applySubtitleTrackSegments handles master, secondary hideOnMaster clearing, custom scene, and preferredLang Urdu guard", () => {
        const base = createDefaultVideoDraft();
        const enCue = makeSeg("e1", 0, 2, "Hello world");
        const urCue = makeSeg("u1", 0, 2, "تینوں پیار کراں");

        const masterEn = applySubtitleTrackSegments(base, "primary", [], [enCue], { enableTrack: true, preferredLang: "en" });
        expect(masterEn.showSubtitles).toBe(true);
        expect(masterEn.subtitles).toEqual([enCue]);
        expect(masterEn.subtitleFont).toBeUndefined();

        const urduDraft = { ...base, subtitleFont: "noto-nastaliq" as const, subtitleColor: "green" as const, subtitleBold: true };
        const switchedToEn = applySubtitleTrackSegments(urduDraft, "primary", [], [enCue], { enableTrack: true, preferredLang: "en" });
        expect(switchedToEn.subtitleFont).toBe("plus-jakarta");

        // preferredLang: "en" must NOT override Urdu script back to Latin font
        const masterUr = applySubtitleTrackSegments(base, "primary", [], [urCue], { enableTrack: true, preferredLang: "en" });
        expect(masterUr.subtitleFont).toBe("noto-nastaliq");

        // Custom scene secondary track initializes secondarySubtitles with hideOnMaster: true
        const scene = { id: "sc-custom", title: "Custom", duration: 10, mediaType: "video" as const, mediaUrl: "/api/video/ingest?id=a.mp4" };
        const withCustom = { ...base, scenes: [scene] };
        const afterCustomSec = applySubtitleTrackSegments(withCustom, "secondary", [], [enCue], {
            activeCustomEntry: { idx: 0, scene },
            enableTrack: true,
        });
        expect(afterCustomSec.scenes?.[0]?.secondarySubtitles).toEqual([enCue]);
        expect(afterCustomSec.secondarySubtitles?.hideOnMaster).toBe(true);

        // Editing Master secondary track clears hideOnMaster
        const afterMasterSec = applySubtitleTrackSegments(afterCustomSec, "secondary", [], [enCue], { enableTrack: true });
        expect(afterMasterSec.secondarySubtitles?.hideOnMaster).toBeUndefined();
        expect(afterMasterSec.secondarySubtitles?.subtitles).toEqual([enCue]);
    });

    it("applySubtitleTrackStyle updates primary and secondary overrides independently", () => {
        const base = createDefaultVideoDraft();
        const p = applySubtitleTrackStyle(base, "primary", { position: "high", fontSize: 32, ignoreSafeZone: true });
        expect(p.subtitlePosition).toBe("high");
        expect(p.subtitleFontSize).toBe(32);
        expect(p.subtitleIgnoreSafeZone).toBe(true);

        const s = applySubtitleTrackStyle(p, "secondary", { color: "gold", ignoreSafeZone: undefined, offsetYByRatio: { "9:16": 24 } });
        expect(s.secondarySubtitles?.color).toBe("gold");
        expect(s.secondarySubtitles?.ignoreSafeZone).toBeUndefined();
        expect(s.secondarySubtitles?.offsetYByRatio).toEqual({ "9:16": 24 });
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
