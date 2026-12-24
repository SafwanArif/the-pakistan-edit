import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, type VideoDraft } from "@/types/news";
import { getMasterChecklistItems } from "../MasterChecklistPopover";
import { getSceneCheckItems, getOutroCheckItems } from "../SceneChecklistPopover";
import { normalizeEditorialPrefix } from "../EditorialTools";
import { countVisibleChars, evaluateOcrCopyRules, evaluateOutroCopyRules, formatOutroTagBar, replacePakistanWithFlag, stripEditorialMarkup } from "../../utils/textUtils";

const makeDraft = (overrides: Partial<VideoDraft> = {}): VideoDraft => ({
    ...createDefaultVideoDraft(),
    ...overrides,
});

describe("getMasterChecklistItems", () => {
    it("scores Whisper Subtitles card from 0/2 (red) through 2/2 (green) without penalizing No Backdrop", () => {
        const zeroDraft = makeDraft({
            aspectRatio: "9:16",
            subtitleFontSize: 32,
            subtitleBackdrop: "none",
            subtitles: [],
        });
        const zeroItem = getMasterChecklistItems(zeroDraft).find((i) => i.id === "whisper-cc");
        expect(zeroItem?.tone).toBe("red");
        expect(zeroItem?.passed).toBe(false);
        expect(zeroItem?.label).toContain("(0/2)");

        const oneDraft = makeDraft({
            aspectRatio: "9:16",
            subtitleFontSize: 48,
            subtitleBackdrop: "none",
            subtitles: [],
        });
        const oneItem = getMasterChecklistItems(oneDraft).find((i) => i.id === "whisper-cc");
        expect(oneItem?.tone).toBe("yellow");
        expect(oneItem?.passed).toBe(false);
        expect(oneItem?.label).toContain("(1/2)");

        const twoDraft = makeDraft({
            aspectRatio: "9:16",
            subtitleFontSize: 48,
            subtitleBackdrop: "none",
            showSubtitles: true,
            subtitles: [{ id: "s1", start: 0, end: 2, text: "Test caption" }],
        });
        const twoItem = getMasterChecklistItems(twoDraft).find((i) => i.id === "whisper-cc");
        expect(twoItem?.tone).toBe("green");
        expect(twoItem?.passed).toBe(true);
        expect(twoItem?.label).toContain("(2/2)");

        const wrongSizeDraft = makeDraft({
            aspectRatio: "9:16",
            subtitleFontSize: 36,
            subtitleBackdrop: "none",
            showSubtitles: true,
            subtitles: [{ id: "s1", start: 0, end: 2, text: "Test caption" }],
        });
        const wrongSizeItem = getMasterChecklistItems(wrongSizeDraft).find((i) => i.id === "whisper-cc");
        expect(wrongSizeItem?.fixLabel).toBe("Optimise CC");
        const fixed = wrongSizeItem?.onFix?.(wrongSizeDraft);
        expect(fixed?.subtitleFontSize).toBeUndefined();
        expect(fixed?.subtitleBackdrop).toBe("none");
    });

    it("enforces Title & Subheading OCR S-SEO rules with grapheme counts and 1-click 🇵🇰 compaction", () => {
        expect(stripEditorialMarkup("==Zayn==: 🇵🇰 🇺🇸\n**$13B** in ~~72~~ factories")).toBe("Zayn: 🇵🇰 🇺🇸\n$13B in 72 factories");
        expect(countVisibleChars("🇵🇰")).toBe(1);
        expect(countVisibleChars("🇺🇸")).toBe(1);
        expect(countVisibleChars("🏴󠁧󠁢󠁥󠁮󠁧󠁿")).toBe(1);
        expect(replacePakistanWithFlag("A Pakistani firm built Pakistan's first chip.")).toBe("A 🇵🇰 firm built 🇵🇰's first chip.");

        const validDraft = makeDraft({
            scenes: [{
                id: "scene-1",
                title: "==Arsalan==: 🇵🇰 🇺🇸\nBuilt **$13B** in 72 factories",
                subtitle: "One firm bypassed banks and scaled exports across 🇵🇰 before anyone noticed the supply shift.",
                duration: 4,
            }],
        });
        const validMaster = getMasterChecklistItems(validDraft).find((i) => i.id === "ocr-keywords");
        expect(validMaster?.passed).toBe(true);
        expect(validMaster?.tone).toBe("green");
        expect(validMaster?.label).toContain("(4/4)");
        expect(validMaster?.detail).toContain("Anchor ✓");

        const validHookItems = getSceneCheckItems("hook", validDraft.scenes[0]!, validDraft);
        expect(validHookItems.find((i) => i.id === "hook-title-chars")?.ok).toBe(true);
        expect(validHookItems.find((i) => i.id === "hook-title-structure")?.ok).toBe(true);
        expect(validHookItems.find((i) => i.id === "hook-title-anchor")?.ok).toBe(true);
        expect(validHookItems.find((i) => i.id === "hook-sub-chars")?.ok).toBe(true);
        expect(validHookItems.find((i) => i.id === "hook-sub-flag")).toBeUndefined();

        const orphanEval = evaluateOcrCopyRules("Zayn Malik: Sings\nin Urdu", "Short tight tension copy here.");
        expect(orphanEval.titleStructureOk).toBe(false);
        expect(orphanEval.titleStructureHint).toContain("orphan words");

        const tooLongEval = evaluateOcrCopyRules(
            "Entity Name:\nThis title is intentionally way longer than forty six characters",
            "A".repeat(115)
        );
        expect(tooLongEval.titleLengthOk).toBe(false);
        expect(tooLongEval.subLengthOk).toBe(false);

        const flagDraft = makeDraft({
            scenes: [{
                id: "scene-1",
                title: "SBP: 🇵🇰\n$13B reserves shift",
                subtitle: "Why Pakistani exporters moved liquidity out before the rate decision.",
                duration: 4,
            }],
        });
        const flagMaster = getMasterChecklistItems(flagDraft).find((i) => i.id === "ocr-keywords");
        expect(flagMaster?.passed).toBe(false);
        expect(flagMaster?.fixLabel).toBe("Use 🇵🇰");
        const fixedMaster = flagMaster?.onFix?.(flagDraft);
        expect(fixedMaster?.scenes[0]?.subtitle).toBe("Why 🇵🇰 exporters moved liquidity out before the rate decision.");
        expect(fixedMaster?.subtitle).toBe("Why 🇵🇰 exporters moved liquidity out before the rate decision.");

        let updatedSub = "";
        const flagHookItems = getSceneCheckItems("hook", flagDraft.scenes[0]!, flagDraft, {
            onUpdateScene: (patch) => { updatedSub = patch.subtitle ?? ""; },
        });
        const flagHook = flagHookItems.find((i) => i.id === "hook-sub-flag");
        expect(flagHook?.ok).toBe(false);
        flagHook?.fix?.();
        expect(updatedSub).toBe("Why 🇵🇰 exporters moved liquidity out before the rate decision.");
    });

    it("gates Creator Rewards 60s+ minimum runtime check", () => {
        const shortDraft = makeDraft({
            enableOutro: false,
            scenes: [{ id: "scene-1", title: "H", subtitle: "S", duration: 20 }],
        });
        const rewardsShort = getMasterChecklistItems(shortDraft).find((i) => i.id === "rewards-60s");
        expect(rewardsShort?.passed).toBe(false);

        const longDraft = makeDraft({
            enableOutro: false,
            scenes: [{ id: "scene-1", title: "H", subtitle: "S", duration: 60 }],
        });
        const rewardsLong = getMasterChecklistItems(longDraft).find((i) => i.id === "rewards-60s");
        expect(rewardsLong?.passed).toBe(true);
    });

    it("fails fade-pacing when Hook fadeOut is explicitly disabled (no false-pass on raw duration)", () => {
        const disabledFadeDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, fadeOut: false },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 4, fadeIn: true, shareHookText: true },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 52, fadeIn: true },
            ],
        });
        const fadeOff = getMasterChecklistItems(disabledFadeDraft).find((i) => i.id === "fade-pacing");
        expect(fadeOff?.passed).toBe(false);
        expect(fadeOff?.detail).toContain("01 out 0.00s");

        const enabledFadeDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, fadeOut: true },
                { id: "rehook-1", title: "R", subtitle: "S", duration: 4, fadeIn: true, shareHookText: true },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 52, fadeIn: true },
            ],
        });
        const fadeOn = getMasterChecklistItems(enabledFadeDraft).find((i) => i.id === "fade-pacing");
        expect(fadeOn?.passed).toBe(true);

        // Two-scene timeline without a Re-Hook must not report phantom Re-Hook metrics or crash on Fix
        const noReHookDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "H", subtitle: "S", duration: 4, fadeOut: false },
                { id: "scene-2", title: "Story", subtitle: "S", duration: 56, fadeIn: true },
            ],
        });
        const noReHookItem = getMasterChecklistItems(noReHookDraft).find((i) => i.id === "fade-pacing");
        expect(noReHookItem?.passed).toBe(false);
        expect(noReHookItem?.detail).not.toContain("02 in");
        const fixedNoReHook = noReHookItem?.onFix?.(noReHookDraft);
        expect(fixedNoReHook?.scenes[0]?.fadeOut).toBe(true);
        expect(fixedNoReHook?.scenes[1]?.fadeIn).toBe(true);
    });

    it("flags 0% volume as muted in lufs-audio checklist item and restores volume=1 on Fix", () => {
        const zeroVolDraft = makeDraft({ volume: 0, isMuted: false, normalizeAudio: true });
        const audioItem = getMasterChecklistItems(zeroVolDraft).find((i) => i.id === "lufs-audio");
        expect(audioItem?.passed).toBe(false);
        const fixed = audioItem?.onFix?.(zeroVolDraft);
        expect(fixed?.isMuted).toBe(false);
        expect(fixed?.volume).toBe(1);
        expect(fixed?.normalizeAudio).toBe(true);
    });
});

describe("getSceneCheckItems & normalizeEditorialPrefix (Portion E Stage 2)", () => {
    it("counts all supported closed emphasis syntaxes and face detection in Hook mode (Bug #27)", () => {
        const draft = makeDraft({
            videoUrl: "clip.mp4",
            subtitles: [{ id: "s1", start: 0.2, end: 2.0, text: "Breaking" }],
        });
        const hookScene = {
            ...draft.scenes[0]!,
            duration: 4,
            title: "WHY ==GOLD== AND ~~GREEN~~ **BOLD** MATTERS?",
            subtitle: "Verified breakdown of the policy shift for viewers.",
        };
        const items = getSceneCheckItems("hook", hookScene, draft, { faceDetected: true });
        expect(items.find((i) => i.label.includes("Selective focal emphasis"))?.ok).toBe(true);
        expect(items.find((i) => i.label.includes("eye-contact trigger detected"))?.ok).toBe(true);
        expect(items.find((i) => i.id === "hook-speech")).toBeUndefined();
    });

    it("evaluates Re-Hook visual shift and Urdu non-redundancy without CC dead-air checks", () => {
        const draft = makeDraft({
            scenes: [
                { id: "scene-1", title: "HOOK?", subtitle: "Context", duration: 4, clipStartOffset: 2 },
                { id: "rehook-1", title: "WAIT", subtitle: "", duration: 4, clipStartOffset: 6, shareHookText: true },
                { id: "scene-2", title: "STORY", subtitle: "Full story details here today.", duration: 20 },
            ],
            subtitles: [{ id: "re", start: 6.1, end: 8.5, text: "The real shift happens now" }],
        });
        const items = getSceneCheckItems("rehook", draft.scenes[1]!, draft);
        expect(items.find((i) => i.id === "rehook-shift")?.ok).toBe(true);
        expect(items.find((i) => i.id === "rehook-speech")).toBeUndefined();

        const defaultOffsetDraft = makeDraft({
            scenes: [
                { id: "scene-1", title: "پاکستان معیشت", subtitle: "نئی پالیسی", duration: 4, clipStartOffset: 10 },
                { id: "rehook-1", title: "اصل موڑ", subtitle: "", duration: 4, shareHookText: true },
                { id: "scene-2", title: "تفصیل", subtitle: "مکمل رپورٹ", duration: 20 },
            ],
            subtitles: [{ id: "u1", start: 0.2, end: 2.0, text: "پاکستان میں بڑا اعلان" }],
        });
        const urduItems = getSceneCheckItems("rehook", defaultOffsetDraft.scenes[1]!, defaultOffsetDraft);
        expect(urduItems.find((i) => i.id === "rehook-shift")?.ok).toBe(true);
        const urduHookItems = getSceneCheckItems("hook", defaultOffsetDraft.scenes[0]!, defaultOffsetDraft);
        expect(urduHookItems.find((i) => i.label.includes("non-redundant"))?.ok).toBe(true);
    });

    it("evaluates setup scene checks cleanly", () => {
        const draft = makeDraft({
            keyframes: [{ id: "k1", time: 12, zoom: 110, posX: 50, easing: "smooth" }],
        });
        const story = {
            id: "s",
            title: "WHAT THE NEW BUDGET ACTUALLY CHANGES",
            subtitle: "Breaking down every tax bracket and household cost across regions.",
            duration: 24,
            clipStartOffset: 5,
            fadeIn: true,
        };
        const items = getSceneCheckItems("setup", story, draft, { sceneBounds: { start: 8, end: 32 } });
        expect(items.every((i) => i.ok)).toBe(true);
    });

    it("normalizes custom editorial prefixes without duplicating colons or saving blanks (Bug #23)", () => {
        expect(normalizeEditorialPrefix("credit")).toBe("CREDIT:");
        expect(normalizeEditorialPrefix(" CREDIT: ")).toBe("CREDIT:");
        expect(normalizeEditorialPrefix("credit:::")).toBe("CREDIT:");
        expect(normalizeEditorialPrefix("")).toBeNull();
        expect(normalizeEditorialPrefix("   ")).toBeNull();
        expect(normalizeEditorialPrefix(":::")).toBeNull();
    });

    it("excludes hidden scenes from active totals and counts custom-clip + CC2 subtitle tracks in whisper-cc", () => {
        const hiddenDraft = makeDraft({
            aspectRatio: "9:16",
            subtitleFontSize: 48,
            subtitleBackdrop: "shadow",
            showSubtitles: false,
            scenes: [
                { id: "h1", title: "H", subtitle: "S", duration: 4 },
                { id: "s1", title: "Story", subtitle: "S", duration: 56, mediaUrl: "/api/video/ingest?id=custom1", mediaType: "video", subtitles: [{ id: "c1", start: 0, end: 2, text: "Custom CC1" }], showSubtitles: true },
                { id: "hidden-angle", title: "Hidden", subtitle: "S", duration: 15, hidden: true, mediaUrl: "/api/video/ingest?id=hidden", mediaType: "video", subtitles: [{ id: "hsub", start: 0, end: 2, text: "Hidden" }] },
            ],
        });
        const items = getMasterChecklistItems(hiddenDraft);
        const transform = items.find((i) => i.id === "rewards-transform");
        expect(transform?.detail).toContain("2 acts");
        expect(transform?.passed).toBe(true); // custom media on visible s1 counts
        const whisper = items.find((i) => i.id === "whisper-cc");
        expect(whisper?.passed).toBe(true);
        expect(whisper?.detail).toContain("1 CC"); // excludes hidden-angle's cue

        // Master CC2 hidden on Master must not falsely count as active captions
        const hiddenCc2Draft = makeDraft({
            aspectRatio: "9:16",
            subtitleFontSize: 48,
            subtitleBackdrop: "shadow",
            showSubtitles: false,
            secondarySubtitles: {
                enabled: true,
                hideOnMaster: true,
                subtitles: [{ id: "m2", start: 0, end: 2, text: "Hidden Master CC2" }],
                position: "bottom",
                color: "white",
                bold: false,
                font: "plus-jakarta",
            },
            scenes: [{ id: "h1", title: "H", subtitle: "S", duration: 10 }],
        });
        expect(getMasterChecklistItems(hiddenCc2Draft).find((i) => i.id === "whisper-cc")?.passed).toBe(false);

        // Hidden Hook scene returns no checklist items
        expect(getSceneCheckItems("hook", { id: "h0", title: "H", subtitle: "S", duration: 4, hidden: true }, hiddenDraft)).toEqual([]);
    });

    it("enforces Outro 3-paragraph editorial payoff & 4-entity ALL CAPS Tag Bar checklist rules", () => {
        const p1 = "Shahid Khan arrived in America with five hundred dollars and built a global auto parts supplier from the ground up."; // 116c
        const p2 = "In that pivotal interview moment, he revealed how acquiring Flex-N-Gate forced a brutal turnaround that unlocked major Detroit manufacturing deals."; // 145c
        const p3 = "Today his plants span three continents, turning a single factory bet into an enduring global manufacturing legacy."; // 113c
        expect(p1.length).toBeGreaterThanOrEqual(110);
        expect(p1.length).toBeLessThanOrEqual(150);
        expect(p2.length).toBeGreaterThanOrEqual(135);
        expect(p2.length).toBeLessThanOrEqual(155);
        expect(p3.length).toBeGreaterThanOrEqual(100);
        expect(p3.length).toBeLessThanOrEqual(130);

        const perfectDraft = makeDraft({
            sourceName: "60 Minutes",
            outroCta: `${p1}\n\n${p2}\n\n${p3}`,
            outroFiledUnder: "SHAHID KHAN • FLEX-N-GATE • FOUNDERS • MANUFACTURING",
        });
        const perfectChecks = getOutroCheckItems(perfectDraft);
        expect(perfectChecks).toHaveLength(8);
        expect(perfectChecks.every((c) => c.ok)).toBe(true);

        // Default placeholder fails paragraph count & P1/P2/P3
        const defaultChecks = getOutroCheckItems(makeDraft());
        expect(defaultChecks.find((c) => c.id === "outro-para-count")?.ok).toBe(false);
        expect(defaultChecks.find((c) => c.id === "outro-p1")?.ok).toBe(false);
        expect(defaultChecks.find((c) => c.id === "outro-p2")?.ok).toBe(false);
        expect(defaultChecks.find((c) => c.id === "outro-p3")?.ok).toBe(false);

        // 4 paragraphs fails max-3 check
        expect(evaluateOutroCopyRules("One\n\nTwo\n\nThree\n\nFour", "").paragraphCountOk).toBe(false);

        // Lowercase + uneven bullet spacing gets flagged with 1-click ALL CAPS normalization
        expect(formatOutroTagBar("shahid khan•flex-n-gate •  Founders•manufacturing")).toBe("SHAHID KHAN • FLEX-N-GATE • FOUNDERS • MANUFACTURING");
        const lowerDraft = makeDraft({
            sourceName: "60 Minutes",
            outroCta: `${p1}\n\n${p2}\n\n${p3}`,
            outroFiledUnder: "shahid khan•flex-n-gate • founders • manufacturing",
        });
        let patchedTagBar = "";
        const lowerChecks = getOutroCheckItems(lowerDraft, {
            onUpdateOutro: (patch) => { patchedTagBar = patch.outroFiledUnder ?? ""; },
        });
        const capsCheck = lowerChecks.find((c) => c.id === "outro-tag-caps");
        expect(capsCheck?.ok).toBe(false);
        expect(capsCheck?.fixLabel).toBe("ALL CAPS");
        capsCheck?.fix?.();
        expect(patchedTagBar).toBe("SHAHID KHAN • FLEX-N-GATE • FOUNDERS • MANUFACTURING");

        // PAKISTAN / PAKISTANI in Tag Bar fails no-Pakistan check
        const pkDraft = makeDraft({
            outroFiledUnder: "SHAHID KHAN • FLEX-N-GATE • PAKISTAN • MANUFACTURING",
        });
        expect(getOutroCheckItems(pkDraft).find((c) => c.id === "outro-tag-no-pk")?.ok).toBe(false);

        // Only 3 entities fails tag count check
        const threeTagDraft = makeDraft({
            outroFiledUnder: "SHAHID KHAN • FLEX-N-GATE • MANUFACTURING",
        });
        expect(getOutroCheckItems(threeTagDraft).find((c) => c.id === "outro-tag-count")?.ok).toBe(false);
    });
});
