import { describe, expect, it } from "vitest";
import {
    collectTimelineSrtExports,
    createDefaultVideoDraft,
    findSubtitleAtMediaTime,
    getSubtitleTranslationVerticalLayout,
    projectSubtitleListToTimeline,
} from "@/types/news";
import { buildAssSubtitles } from "@/lib/server/ffmpegFilters";

describe("Round 4 — TR-only auto-centered bilingual cues", () => {
    it("computes optical ink midpoint translationSolo (drops tall Nastaliq headroom, keeps Latin exact)", () => {
        const nastaliqSeam = getSubtitleTranslationVerticalLayout("9:16", "middle", 0, 32, 2.5, 8);
        expect(nastaliqSeam.translationSolo.anchor).toBe("top");
        expect(nastaliqSeam.translationSolo.assAlignment).toBe(8);
        const rawLineBoxTop = 1920 - nastaliqSeam.parent.marginPx - Math.round(32 * 2.5);
        const rawMidpoint = Math.round((rawLineBoxTop + nastaliqSeam.translation.marginPx) / 2);
        const seamY = 1920 - nastaliqSeam.parent.marginPx;
        const visibleParentTop = seamY - Math.round(32 * 1.35);
        expect(nastaliqSeam.translationSolo.marginPx).toBe(Math.round((visibleParentTop + nastaliqSeam.translation.marginPx) / 2));
        expect(nastaliqSeam.translationSolo.marginPx).toBeGreaterThan(rawMidpoint);

        const latinSeam = getSubtitleTranslationVerticalLayout("9:16", "middle", 0, 32, 1.26, 8);
        const latinParentTop = 1920 - latinSeam.parent.marginPx - Math.round(32 * 1.26);
        expect(latinSeam.translationSolo.marginPx).toBe(Math.round((latinParentTop + latinSeam.translation.marginPx) / 2));
    });

    it("retains TR-only cues in findSubtitleAtMediaTime and projectSubtitleListToTimeline", () => {
        const cues = [
            { id: "u1", start: 0, end: 2, text: "تینوں پیار کراں", translation: "Let me love you" },
            { id: "tr1", start: 2, end: 4, text: "", translation: "English only line" },
            { id: "empty", start: 4, end: 5, text: "   ", translation: "   " },
        ];
        expect(findSubtitleAtMediaTime(cues, 2.5)?.id).toBe("tr1");
        expect(findSubtitleAtMediaTime(cues, 4.5)).toBeUndefined();

        const draft = createDefaultVideoDraft();
        draft.scenes = [{ id: "sc-1", title: "Story", duration: 6 }];
        const projected = projectSubtitleListToTimeline(draft, cues, true);
        expect(projected).toHaveLength(2);
        expect(projected[1]).toMatchObject({ id: "tr1", text: "", translation: "English only line" });
    });

    it("buildAssSubtitles emits DefaultTranslationSolo without an empty main Dialogue for TR-only cues", () => {
        const draft = createDefaultVideoDraft();
        draft.aspectRatio = "9:16";
        draft.scenes = [{ id: "sc-1", title: "Story", duration: 6 }];
        draft.subtitles = [
            { id: "u1", start: 0, end: 2, text: "تینوں پیار کراں", translation: "Let me love you" },
            { id: "tr1", start: 2, end: 4, text: "", translation: "English only line" },
        ];
        const ass = buildAssSubtitles(draft, draft.scenes, [{ start: 0, end: 6 }], 1080, 1920, false, true, 6);
        expect(ass).not.toBeNull();
        expect(ass).toContain("Style: DefaultTranslationSolo,");
        expect(ass).toContain(",DefaultTranslationSolo,,0,0,0,,");
        expect(ass).toContain("English only line");
        // Only the bilingual Urdu cue emits a main Default Dialogue; the TR-only cue must not
        const mainDialogues = ass!.split("\n").filter((l) => l.includes(",Default,,0,0,0,,"));
        expect(mainDialogues).toHaveLength(1);
    });

    it("collectTimelineSrtExports routes TR-only cues into -translation.srt and excludes them from main .srt", () => {
        const draft = createDefaultVideoDraft();
        draft.videoName = "imran.mp4";
        draft.scenes = [{ id: "sc-1", title: "Story", duration: 6 }];
        draft.subtitles = [
            { id: "tr1", start: 2, end: 4, text: "", translation: "English only line" },
        ];
        const files = collectTimelineSrtExports(draft);
        expect(files).toHaveLength(1);
        expect(files[0]?.filename).toBe("imran-translation.srt");
        expect(files[0]?.isTranslation).toBe(true);
        expect(files[0]?.content).toContain("English only line");
    });
});
