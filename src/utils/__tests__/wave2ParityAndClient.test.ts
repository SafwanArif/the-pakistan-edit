import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft } from "@/types/news";
import { buildAssSubtitles, buildAudioFadeFilters, buildSceneFramingPlan, escapeFfmpegFilterPath } from "@/lib/server/ffmpegFilters";
import { buildSceneFilterStages } from "@/lib/server/ffmpegSceneGraph";
import { getSceneBoundaries, getSceneMediaSpans } from "@/utils/sceneTimeline";
import { projectSubtitlesToTimeline, resolveSceneMediaSlices } from "@/utils/subtitleTimeline";
import { wrapMediaTime } from "@/utils/videoTimeline";
import { createInitialSubtitleTrayState, subtitleTrayReducer } from "@/app/admin/components/SubtitleEditorTray";
import { sanitizeHydratedDraft } from "@/app/admin/hooks/useEditorialState";
import { extractAudioM4aBlob } from "@/app/admin/utils/m4aAudioRemuxer";
import { consumeNdjsonStream } from "@/app/admin/utils/ndjsonStream";
import { isSafeMediaUrl, setTextFast } from "@/app/admin/utils/domUtils";
import { sanitize } from "@/app/admin/utils/textUtils";
import { parseMoovBuffer } from "@/app/admin/utils/clientMediaInspector";
import { resolveExportMotionFlags } from "@/app/admin/utils/exportMotionSprites";
import { concatBytes, makeAudioTrak, makeBox, makeMvhd, makeSceneFilterCtx, makeStss, makeStts, makeVideoTrak } from "@/test/fixtures";

describe("Wave 2 — FFmpeg, Urdu BiDi, and Timeline Parity", () => {
    it("emits {\\fsp0} and FSI-PDI RTL isolation on Urdu/digit-prefixed ASS cues and escapes apostrophes", () => {
        const draft = createDefaultVideoDraft();
        draft.subtitles = [
            { id: "u1", start: 0, end: 2, text: "2026 میں پاکستان" },
            { id: "u2", start: 2, end: 4, text: "- پہلی آواز\n- دوسری آواز" },
        ];
        const bounds = getSceneBoundaries(draft.scenes);
        const ass = buildAssSubtitles(draft, draft.scenes, bounds, 1080, 1920, false, true, 20) ?? "";
        expect(ass).toContain("Style: Default,Noto Nastaliq Urdu,120,&H0068B04E,&H0068B04E,&HB8000000,&H66000000,-1,");
        expect(ass).toContain("{\\fsp0\\xshad0\\yshad1.5\\blur1.4}\u2068\u200F2026 میں پاکستان\u2069");
        expect(ass).toContain("{\\fsp0\\xshad0\\yshad1.5\\blur1.4}\u2068\u200F- پہلی آواز\u2069\\N{\\fsp0\\xshad0\\yshad1.5\\blur1.4\\c&H0075C2E2&}\u2068\u200F- دوسری آواز\u2069");
        expect(escapeFfmpegFilterPath("D:\\O'Brien\\subs.ass")).toBe("D\\:/O'\\\\\\''Brien/subs.ass");
    });

    it("folds static-zoom Photo Ken Burns into single Lanczos scale+crop and splits single matte in ambient-off 4:5", () => {
        const photoDraft = createDefaultVideoDraft();
        photoDraft.aspectRatio = "9:16";
        const photoStage = buildSceneFilterStages(makeSceneFilterCtx(photoDraft, { isImage: true }));
        const baseFilter = photoStage.filters[0]!;
        expect(baseFilter).toContain("*(1+0.04*min(1,t/4.000000))");
        expect(baseFilter.match(/flags=lanczos/g)).toHaveLength(1);

        const dyn45 = createDefaultVideoDraft();
        dyn45.aspectRatio = "4:5";
        dyn45.enableAmbientBlur = false;
        dyn45.keyframes = [
            { id: "k1", time: 0, zoom: 0, posX: 50, posY: 50, easing: "smooth" },
            { id: "k2", time: 4, zoom: 100, posX: 50, posY: 50, easing: "smooth" },
        ];
        const stage45 = buildSceneFilterStages(makeSceneFilterCtx(dyn45));
        expect(stage45.filters.filter((f) => f.includes("color=c=#000000"))).toHaveLength(1);
        expect(stage45.filters[0]).toContain(",split=3[canvas_0][bot_bar_0][top_bar_0]");
    });

    it("merges adjacent subtitle cues before minCueDuration and clamps overlaps to prevent libass stacking", () => {
        const draft = createDefaultVideoDraft();
        draft.videoDuration = 15;
        draft.scenes = [
            { id: "s1", title: "H", subtitle: "", duration: 6, clipStartOffset: 0 },
            { id: "s2", title: "S", subtitle: "", duration: 6, clipStartOffset: 6 },
        ];
        draft.subtitles = [
            { id: "c1", start: 0, end: 4, text: "First cue" },
            { id: "c2", start: 3.5, end: 7, text: "Overlapping cue" },
        ];
        const projected = projectSubtitlesToTimeline(draft, { minCueDuration: 0.05 });
        expect(projected).toHaveLength(2);
        expect(projected[0]!.end).toBeLessThanOrEqual(projected[1]!.start);
    });

    it("honors Hook clipStartOffset across loop wraps, custom B-roll spans, boundary Cut Keyframe, and 15ms audio declick", () => {
        const draft = createDefaultVideoDraft();
        draft.videoDuration = 12;
        draft.scenes = [
            { id: "h", title: "H", subtitle: "", duration: 10, clipStartOffset: 9 },
            { id: "b", title: "B", subtitle: "", duration: 4, mediaUrl: "https://cdn.example/b.mp4" },
            { id: "s", title: "S", subtitle: "", duration: 8, clipStartOffset: 2 },
        ];
        const spans = getSceneMediaSpans(draft.scenes);
        expect(spans[0]!.loopAnchorStart).toBe(9);
        expect(spans[2]!.loopAnchorStart).toBe(2);
        // After Hook (offset 9) hits 12s clip end at timeline t=3, t=3.5 wraps back to 9.5 instead of 0.5
        expect(wrapMediaTime(draft, 3.5, 12)).toBeCloseTo(9.5, 4);
        const slices = resolveSceneMediaSlices(draft, 0, 10, 12, spans[0]!.loopAnchorStart);
        expect(slices[0]).toEqual({ timelineStart: 0, timelineEnd: 3, mediaStart: 9, mediaEnd: 12 });
        expect(slices[1]).toEqual({ timelineStart: 3, timelineEnd: 6, mediaStart: 9, mediaEnd: 12 });

        const cutDraft = createDefaultVideoDraft();
        cutDraft.keyframes = [
            { id: "k1", time: 4, zoom: 130, posX: 70, posY: 50, easing: "snap", pre: { zoom: 100, posX: 50, posY: 50 } },
        ];
        const preBoundaryPlan = buildSceneFramingPlan(cutDraft, 0, 4);
        const postBoundaryPlan = buildSceneFramingPlan(cutDraft, 4, 4);
        expect(preBoundaryPlan.staticZoomFactor).toBeCloseTo(1, 3);
        expect(postBoundaryPlan.staticZoomFactor).toBeCloseTo(1.3, 3);

        expect(buildAudioFadeFilters(1, 5, 0, 0, "declick", "declick")).toEqual([
            "afade=t=in:st=0:d=0.015:curve=hsin",
            "afade=t=out:st=4.985:d=0.015:curve=hsin",
        ]);
    });
});

describe("Wave 2 — Client reducers, hydration guards, remux & DOM helpers", () => {
    it("subtitleTrayReducer preserves pre-Whisper undo snapshot on SYNC_SESSION and handles cleanup accept/undo", () => {
        const sub1 = [{ id: "1", start: 0, end: 2, text: "Um hello world" }];
        const sub2 = [{ id: "2", start: 0, end: 2, text: "Fresh run" }];
        let st = createInitialSubtitleTrayState("v1::1", sub1);
        st = subtitleTrayReducer(st, { type: "SYNC_SESSION", nextSessionKey: "v1::2", subtitles: sub2 });
        expect(st.undoStack).toHaveLength(1);
        expect(st.undoStack[0]!.subtitles).toEqual(sub1);

        st = subtitleTrayReducer(st, { type: "OPEN_FILLER_REVIEW" });
        expect(st.activeSubPanel).toBe("cleanup");
        const nextSubs = [{ id: "2", start: 0, end: 2, text: "Clean" }];
        st = subtitleTrayReducer(st, {
            type: "COMMIT_CLEANUP_STEP",
            segmentId: "2",
            prevSubs: sub2,
            nextSubs,
            curIdx: 0,
            nextReviewIdx: 0,
            hasRemaining: false,
        });
        expect(st.undoStack).toHaveLength(2);
        st = subtitleTrayReducer(st, { type: "UNDO_CLEANUP" });
        expect(st.trackedCleanupSubs).toEqual(sub2);

        // B22: switching primary <-> secondary must NOT push CC 1 cues onto CC 2's undoStack
        const cc1 = [{ id: "c1", start: 0, end: 2, text: "Primary line" }];
        const cc2 = [{ id: "c2", start: 0, end: 2, text: "Secondary line" }];
        let stTrack = createInitialSubtitleTrayState("master::/v.mp4::1::primary", cc1);
        stTrack = subtitleTrayReducer(stTrack, {
            type: "SYNC_SESSION",
            nextSessionKey: "master::/v.mp4::1::secondary",
            subtitles: cc2,
        });
        expect(stTrack.undoStack).toHaveLength(0);
        // Same-track generation bump still preserves undo history
        const cc2Fresh = [{ id: "c2b", start: 0, end: 2, text: "Secondary rerun" }];
        stTrack = subtitleTrayReducer(stTrack, {
            type: "SYNC_SESSION",
            nextSessionKey: "master::/v.mp4::2::secondary",
            subtitles: cc2Fresh,
        });
        expect(stTrack.undoStack).toHaveLength(1);
        expect(stTrack.undoStack[0]!.subtitles).toEqual(cc2);
    });

    it("sanitizeHydratedDraft coerces malformed fields, m4aAudioRemuxer rejects unsupported FourCC, and consumeNdjsonStream catches bad JSON", async () => {
        const hydrated = sanitizeHydratedDraft({
            headline: 123,
            category: null,
            image: "blob:https://example.com/expired",
            extraSlides: [{ heading: "OK", content: "Body" }, null, "bad", [1, 2]],
        });
        expect(typeof hydrated.headline).toBe("string");
        expect(typeof hydrated.category).toBe("string");
        expect(hydrated.image).toBe("");
        expect(hydrated.extraSlides).toHaveLength(1);

        const moovAc3 = makeBox(
            "moov",
            makeMvhd(1000, 10000),
            makeVideoTrak(1080, 1920, 30000, 300000, "avc1", makeStts(300, 1000), makeStss([1])),
            makeAudioTrak(48000, 480000, "ac-3", 2, 48000)
        );
        const ftyp = new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
        const ac3Mp4 = concatBytes(makeBox("ftyp", ftyp), moovAc3, makeBox("mdat", new Uint8Array(16)));
        expect(await extractAudioM4aBlob(new Blob([new Uint8Array(ac3Mp4)]))).toBeNull();

        const badNdjson = new Response('{"stage":"OK"}\nnot-valid-json\n');
        await expect(consumeNdjsonStream(badNdjson, () => {})).rejects.toThrow(/Malformed telemetry event/);
    });

    it("validates URLs safely, guards single-text-node setTextFast, strips pure-Urdu ZIP trailing hyphen, and detects single-count VFR stts", () => {
        expect(isSafeMediaUrl("https://cdn.example/img.jpg")).toBe(true);
        expect(isSafeMediaUrl("/api/video/ingest?id=media-1.mp4")).toBe(true);
        expect(isSafeMediaUrl("data:image/png;base64,AAAA", true)).toBe(true);
        expect(isSafeMediaUrl("javascript:alert(1)", true)).toBe(false);
        expect(isSafeMediaUrl("//evil.example/a.png", true)).toBe(false);

        const textChild = { nodeType: 3, nodeValue: "old" };
        const singleNodeEl = { childNodes: [textChild], firstChild: textChild, textContent: "old" } as unknown as Element;
        setTextFast(singleNodeEl, "new");
        expect(textChild.nodeValue).toBe("new");

        const multiNodeEl = { childNodes: [textChild, { nodeType: 1 }], firstChild: textChild, textContent: "old" } as unknown as Element;
        setTextFast(multiNodeEl, "replaced");
        expect(multiNodeEl.textContent).toBe("replaced");

        const urStem = ["TT2", "the-pakistan-edit", "news", sanitize("پاکستان")].filter(Boolean).join("-").replace(/-+$/, "");
        expect(urStem).toBe("TT2-the-pakistan-edit-news");

        // Multi-entry stts with count === 1 (common on smartphone recordings) triggers VFR detection
        const variableStts = (() => {
            const payload = new Uint8Array(8 + 4 * 8);
            const v = new DataView(payload.buffer);
            v.setUint32(4, 4, false);
            v.setUint32(8, 1, false); v.setUint32(12, 1000, false);
            v.setUint32(16, 1, false); v.setUint32(20, 1500, false);
            v.setUint32(24, 1, false); v.setUint32(28, 2200, false);
            v.setUint32(32, 1, false); v.setUint32(36, 1000, false);
            return makeBox("stts", payload);
        })();
        const vfrMoov = makeBox("moov", makeMvhd(1000, 5000), makeVideoTrak(1080, 1920, 30000, 4200, "avc1", variableStts, makeStss([1])));
        const parsed = parseMoovBuffer(vfrMoov.buffer as ArrayBuffer);
        expect(parsed?.mediaInfo.isVfr).toBe(true);
    });

    it("gates wordmark sheen on enableMotion in resolveExportMotionFlags", () => {
        const draft = createDefaultVideoDraft();
        draft.sheenCues = [{ id: "sh-1", time: 1.0 }];
        draft.motionWordmark = false;
        draft.enableMotion = true;
        expect(resolveExportMotionFlags(draft).animateWordmark).toBe(true);
        draft.enableMotion = false;
        expect(resolveExportMotionFlags(draft).animateWordmark).toBe(false);
    });

    it("rejects truncated trailing NDJSON and accepts Opus/fLaC fourccs while rejecting empty blobs in m4aAudioRemuxer", async () => {
        const truncated = new Response('{"stage":"ENCODING"}\n{"stage":"CUT_OFF');
        await expect(consumeNdjsonStream(truncated, () => {})).rejects.toThrow(/Malformed telemetry event/);

        expect(await extractAudioM4aBlob(new Blob([]))).toBeNull();

        const ftyp = makeBox("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
        const mdatPayload = new Uint8Array(64);
        const mdat = makeBox("mdat", mdatPayload);
        const makeStsc = () => {
            const b = new Uint8Array(20);
            const v = new DataView(b.buffer);
            v.setUint32(4, 1, false); v.setUint32(8, 1, false); v.setUint32(12, 1, false); v.setUint32(16, 1, false);
            return makeBox("stsc", b);
        };
        const makeStsz = (size: number) => {
            const b = new Uint8Array(12);
            const v = new DataView(b.buffer);
            v.setUint32(4, size, false); v.setUint32(8, 1, false);
            return makeBox("stsz", b);
        };
        const makeStco = (offset: number) => {
            const b = new Uint8Array(12);
            const v = new DataView(b.buffer);
            v.setUint32(4, 1, false); v.setUint32(8, offset, false);
            return makeBox("stco", b);
        };
        for (const codec of ["Opus", "fLaC"]) {
            const moovProbe = makeBox("moov", makeMvhd(1000, 1000), makeAudioTrak(48000, 48000, codec, 2, 48000, {
                extraStblBoxes: [makeStsc(), makeStsz(64), makeStco(0)],
            }));
            const mdatDataOffset = ftyp.length + moovProbe.length + 8;
            const moov = makeBox("moov", makeMvhd(1000, 1000), makeAudioTrak(48000, 48000, codec, 2, 48000, {
                extraStblBoxes: [makeStsc(), makeStsz(64), makeStco(mdatDataOffset)],
            }));
            const mp4 = concatBytes(ftyp, moov, mdat);
            const m4a = await extractAudioM4aBlob(new Blob([new Uint8Array(mp4)]));
            expect(m4a, `expected ${codec} track to remux`).not.toBeNull();
            expect(m4a?.type).toBe("audio/mp4");
        }
    });
});
