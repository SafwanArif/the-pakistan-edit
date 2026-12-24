import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, type VideoDraft } from "@/types/news";
import { sampleMasterTimelineWaveform, sampleSceneTimelineWaveform } from "@/app/admin/utils/waveformPeaks";

const makeWaveformDraft = (overrides: Partial<VideoDraft> = {}): VideoDraft => ({
    ...createDefaultVideoDraft(),
    videoUrl: "/api/video/ingest?id=media-wave.mp4",
    videoDuration: 20,
    enableOutro: true,
    outroDuration: 4,
    scenes: [
        { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 10 },
        { id: "rehook-1", title: "Re-Hook", duration: 4, clipStartOffset: 15 },
        { id: "scene-2", title: "Story", duration: 8, clipStartOffset: 0 },
        { id: "scene-3", title: "Photo", duration: 4, mediaType: "image", mediaUrl: "/img.jpg" },
        { id: "scene-4", title: "Muted B-Roll", duration: 4, clipStartOffset: 0, muteAudio: true },
    ],
    ...overrides,
});

describe("waveformPeaks scrubber samplers", () => {
    // 20 bins representing 20s -> 1s per bin (index === integer second)
    const peaks = Array.from({ length: 20 }, (_, i) => Number(((i + 1) / 20).toFixed(2)));

    it("maps Hook/Re-Hook/Story peaks 1:1 and zeroes Outro, Photo, custom B-roll, and muteAudio scenes", () => {
        // Total duration = 4 (Hook @10..14) + 4 (Re-Hook @15..19) + 8 (Story @0..8) + 4 (Photo) + 4 (Muted) + 4 (Outro) = 28s
        const draft = makeWaveformDraft();
        const bars = sampleMasterTimelineWaveform(draft, peaks, 28);
        expect(bars).toHaveLength(28);
        // Hook bar 0 -> media 10s -> peak[10] = 0.55
        expect(bars[0]).toBeCloseTo(peaks[10]!, 3);
        // Re-Hook bar 4 -> media 15s -> peak[15] = 0.80
        expect(bars[4]).toBeCloseTo(peaks[15]!, 3);
        // Story bar 8 -> media 0s -> peak[0] = 0.05
        expect(bars[8]).toBeCloseTo(peaks[0]!, 3);
        // Photo bars 16..19 -> 0
        expect(bars[16]).toBe(0);
        // Muted scene bars 20..23 -> 0
        expect(bars[20]).toBe(0);
        // Outro bars 24..27 -> 0
        expect(bars[24]).toBe(0);
    });

    it("zeroes custom external video B-roll scenes so master waveform does not show wrong voice", () => {
        const draft = makeWaveformDraft({
            enableOutro: false,
            scenes: [
                { id: "s1", title: "Story", duration: 4 },
                { id: "s2", title: "B-Roll", duration: 4, mediaType: "video", mediaUrl: "/api/video/ingest?id=media-broll.mp4" },
            ],
        });
        const bars = sampleMasterTimelineWaveform(draft, peaks, 8);
        expect(bars[0]).toBeGreaterThan(0);
        expect(bars[5]).toBe(0);
    });

    it("samples single scene card slices and returns empty array when muted or missing peaks", () => {
        const sceneBars = sampleSceneTimelineWaveform(peaks, 20, 10, 4, 4, false);
        expect(Array.from(sceneBars).map((n) => Number(n.toFixed(2)))).toEqual([0.55, 0.6, 0.65, 0.7]);
        expect(sampleSceneTimelineWaveform(peaks, 20, 10, 4, 4, true)).toHaveLength(0);
        expect(sampleMasterTimelineWaveform(makeWaveformDraft(), undefined, 20)).toHaveLength(0);
    });

    it("wraps Story waveforms around clipStartOffset (never re-attaching excised [0, storyOffset] intro) and isolates scene seams", () => {
        // Distinct loud intro peaks[0..4] = 0.99 vs quiet body peaks[5..19] = 0.15
        const introLoudPeaks = Array.from({ length: 20 }, (_, i) => (i < 5 ? 0.99 : 0.15));
        const trimmedOverflowDraft = makeWaveformDraft({
            enableOutro: false,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 10 },
                { id: "rehook-1", title: "Re-Hook", duration: 4, clipStartOffset: 15 },
                { id: "scene-2", title: "Story", duration: 20, clipStartOffset: 5 },
            ],
        });
        const masterBars = sampleMasterTimelineWaveform(trimmedOverflowDraft, introLoudPeaks, 28);
        // Story spans bars 8..27 (media 5..20, then wraps to loopAnchor=5..10 — never peaks[0..4]!)
        for (let b = 8; b < 28; b++) {
            expect(masterBars[b]).toBeCloseTo(0.15, 3);
        }

        const cardBars = sampleSceneTimelineWaveform(introLoudPeaks, 20, 5, 20, 20, false, 5);
        for (let b = 0; b < cardBars.length; b++) {
            expect(cardBars[b]).toBeCloseTo(0.15, 3);
        }

        // Hook -> Story boundary (Hook ends on loud peak[19]=0.95, Story starts at media 5=0.10): Story bar 4 must not bleed Hook tail
        const seamPeaks = Array.from({ length: 20 }, (_, i) => (i >= 10 ? 0.95 : 0.10));
        const seamDraft = makeWaveformDraft({
            enableOutro: false,
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 10 },
                { id: "scene-2", title: "Story", duration: 4, clipStartOffset: 5 },
            ],
        });
        const seamBars = sampleMasterTimelineWaveform(seamDraft, seamPeaks, 8);
        expect(seamBars[3]).toBeCloseTo(0.95, 3);
        expect(seamBars[4]).toBeCloseTo(0.10, 3);
    });

    it("continues and tapers master waveform bars across Outro when outroAudioCarry is enabled", () => {
        const flatPeaks = Array.from({ length: 20 }, () => 0.8);
        const carryDraft = makeWaveformDraft({
            enableOutro: true,
            outroDuration: 4,
            outroAudioCarry: true,
            outroAudioFade: "fade-1.5",
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 0 },
                { id: "scene-2", title: "Story", duration: 8 },
            ],
        });
        const bars = sampleMasterTimelineWaveform(carryDraft, flatPeaks, 16);
        // Outro spans bars 12..15 (12..16s). First Outro bar (12.5s) is full 0.8, final bar (15.5s) is tapered by hsin tail fade
        expect(bars[12]).toBeCloseTo(0.8, 3);
        expect(bars[14]).toBeCloseTo(0.8, 3);
        expect(bars[15]!).toBeGreaterThan(0);
        expect(bars[15]!).toBeLessThan(0.5);

        // Clip ending 2s into a 4s Outro stops waveform bars cleanly at 14s and leaves [14..16s] flat silent
        const partialTailDraft = makeWaveformDraft({
            videoDuration: 14,
            enableOutro: true,
            outroDuration: 4,
            outroAudioCarry: true,
            outroAudioFade: "fade-1.5",
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 0 },
                { id: "scene-2", title: "Story", duration: 8 },
            ],
        });
        const partialBars = sampleMasterTimelineWaveform(partialTailDraft, flatPeaks, 16);
        expect(partialBars[12]).toBeCloseTo(0.8, 3);
        expect(partialBars[13]!).toBeGreaterThan(0);
        expect(partialBars[13]!).toBeLessThan(0.8);
        expect(partialBars[14]).toBe(0);
        expect(partialBars[15]).toBe(0);
    });

    it("clamps Outro EOF waveform bars without wrapping back to loud clip start", () => {
        const loudStartPeaks = Array.from({ length: 16 }, (_, i) => (i < 4 ? 0.99 : 0.2));
        const eofDraft = makeWaveformDraft({
            videoDuration: 15,
            enableOutro: true,
            outroDuration: 4,
            outroAudioCarry: true,
            outroAudioFade: "hard",
            scenes: [
                { id: "scene-1", title: "Hook", duration: 4, clipStartOffset: 0 },
                { id: "scene-2", title: "Story", duration: 9, clipStartOffset: 4 },
            ],
        });
        // Story spans 4..13 (media 4..13); Outro spans 13..17, clip ends at 15 -> bar 14 samples [14..15] (0.2), NOT wrapped [0..1] (0.99)
        const bars = sampleMasterTimelineWaveform(eofDraft, loudStartPeaks, 17);
        expect(bars[14]).toBeCloseTo(0.2, 3);
        expect(bars[15]).toBe(0);
        expect(bars[16]).toBe(0);
    });
});
