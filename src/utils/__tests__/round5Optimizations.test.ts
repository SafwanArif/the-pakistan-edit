import { describe, expect, it, vi, afterEach } from "vitest";
import { createDefaultVideoDraft } from "../../types/news";
import { VideoDraftResolver } from "../../app/admin/utils/dataAccessors";
import { buildGlobalMotionFilters, buildOutroMotionFilters, buildSceneFilterStages } from "../../lib/server/ffmpegSceneGraph";
import { insertTextAtCursor, wrapSelectionWithSyntax } from "../../app/admin/utils/domUtils";
import { GET as exportGet, POST as exportPost } from "../../app/api/video/export/route";
import { SAFE_EXPORT_ID_RE } from "../../lib/server/videoMedia";
import { POST as transcribePost } from "../../app/api/video/transcribe/route";

describe("Round 5 regression tests", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it("VideoDraftResolver updates global draft.sourceName and draft.creditName on Scene 02+ when no per-scene override exists", () => {
        const draft = createDefaultVideoDraft();
        draft.sourceName = "Dawn News";
        draft.creditName = "Reuters";
        // Park at t=10s (Scene 03 / Story)
        const updatedSource = VideoDraftResolver.set("video-sourceName", "==Dawn== News", draft, 10);
        expect(updatedSource.sourceName).toBe("==Dawn== News");
        expect(updatedSource.scenes[2]?.sourceName).toBeUndefined();
        expect(VideoDraftResolver.get("video-sourceName", updatedSource, 10)).toBe("==Dawn== News");

        const updatedCredit = VideoDraftResolver.set("video-creditName", "**Reuters**", updatedSource, 10);
        expect(updatedCredit.creditName).toBe("**Reuters**");
        expect(updatedCredit.scenes[2]?.creditName).toBeUndefined();
        expect(VideoDraftResolver.get("video-creditName", updatedCredit, 10)).toBe("**Reuters**");
    });

    it("VideoDraftResolver still updates an explicit per-scene sourceName override when set", () => {
        const draft = createDefaultVideoDraft();
        draft.sourceName = "Global Source";
        draft.scenes[2] = { ...draft.scenes[2]!, sourceName: "Scene 3 Source" };

        const updated = VideoDraftResolver.set("video-sourceName", "==Scene 3== Source", draft, 10);
        expect(updated.scenes[2]?.sourceName).toBe("==Scene 3== Source");
        expect(updated.sourceName).toBe("Global Source");
    });

    it("ffmpegSceneGraph locks Frame 0 branding solid with zero alpha fade-in and builds global & outro motion filters", () => {
        const draft = createDefaultVideoDraft();
        draft.enableMotion = true;

        const baseCtx = {
            scenes: draft.scenes,
            draft,
            start: 0,
            duration: 4,
            width: 1080,
            height: 1920,
            targetFps: 30,
            is45: false,
            isImage: false,
            srcWidth: 1080,
            srcHeight: 1920,
            srcHasAudio: true,
            mediaIdx: 0,
            overlayIdx: 1,
            customLoopVideoSource: null,
            customLoopAudioSource: null,
            loopTrim: "",
            aLoopTrim: "",
        };

        const scene0 = buildSceneFilterStages({ ...baseCtx, index: 0 });
        expect(scene0.filters.some((f) => f.includes("fade=t=in:st=0:d=0.22:alpha=1"))).toBe(false);
        expect(scene0.filters.some((f) => f.includes("overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1,scale=out_color_matrix=bt709:out_range=tv"))).toBe(true);

        const scene1 = buildSceneFilterStages({ ...baseCtx, index: 1, start: 4 });
        expect(scene1.filters.some((f) => f.includes("fade=t=in:st=0:d=0.22:alpha=1"))).toBe(false);
        expect(scene1.filters.some((f) => f.includes("overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1,scale=out_color_matrix=bt709:out_range=tv"))).toBe(true);

        const globalMotion = buildGlobalMotionFilters("v_cat", {
            emblem: { inputIdx: 5, meta: { x: 107, y: 178, cellW: 64, cellH: 64, cols: 72, frameCount: 72, fps: 30, cueDuration: 2.35, cues: [0, 12] } },
            wordmark: { inputIdx: 6, meta: { x: 48, y: 202, cellW: 152, cellH: 72, cols: 41, frameCount: 41, fps: 30, enableWipe: true, wipeFrames: 19, restIndex: 19, sheenStartIndex: 20, sheenFrames: 21, sheenDuration: 0.7, sheenCues: [5.5] } },
            slashes: { inputIdx: 7, meta: { x1: 800, y1: 150, x2: 812, y2: 150, w: 16, h: 28 } },
            mainDuration: 20,
            hasOutro: true,
        });
        expect(globalMotion.outputLabel).toBe("v_mot_fin");
        expect(globalMotion.filters.some((f) => f.includes("crop=64:64") && f.includes("between(t,12.000,14.350)"))).toBe(true);
        expect(globalMotion.filters.some((f) => f.includes("crop=152:72") && f.includes("between(t,5.500,6.200)"))).toBe(true);
        expect(globalMotion.filters.some((f) => f.includes("cos(2*PI*T/2.4)"))).toBe(true);
        expect(globalMotion.filters.some((f) => f.includes("eof_action=pass:enable='lt(t,19.9980)'"))).toBe(true);
        expect(globalMotion.filters.at(-1)).toContain("scale=out_color_matrix=bt709:out_range=tv,format=yuv420p");

        const outroMotion = buildOutroMotionFilters("v_outro_base", {
            emblem: { inputIdx: 8, meta: { x: 500, y: 700, cellW: 128, cellH: 128, cols: 64, frameCount: 72, fps: 30, cueDuration: 2.35, cues: [0] } },
        });
        expect(outroMotion.outputLabel).toBe("v_outro_emb");
        expect(outroMotion.filters[0]).toContain("mod(");

        expect(SAFE_EXPORT_ID_RE.test("export-1795732785618-a1b2c3d4.mp4")).toBe(true);
        expect(SAFE_EXPORT_ID_RE.test("../media-123.mp4")).toBe(false);
    });

    it("GET /api/video/export rejects malformed export ids with 400", async () => {
        const res = await exportGet(new Request("http://localhost/api/video/export?id=../../etc/passwd"));
        expect(res.status).toBe(400);
    });

    it("POST /api/video/export and /api/video/transcribe short-circuit with 501 on VERCEL=1", async () => {
        vi.stubEnv("VERCEL", "1");

        const exportRes = await exportPost(new Request("http://localhost/api/video/export", { method: "POST" }));
        expect(exportRes.status).toBe(501);

        const transcribeRes = await transcribePost(new Request("http://localhost/api/video/transcribe", { method: "POST" }));
        expect(transcribeRes.status).toBe(501);
    });

    it("domUtils slices live el.value so Android IME composition indices never drift against stale React props", () => {
        const fakeEl = {
            value: "Breaking Lahore News",
            selectionStart: 9,
            selectionEnd: 15,
            focus: vi.fn(),
            setSelectionRange: vi.fn(),
        };
        vi.stubGlobal("document", {
            getElementById: (id: string) => (id === "input-video-headline" ? fakeEl : null),
            contains: () => true,
        });
        vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
            cb(0);
            return 1;
        });

        let result = "";
        // Stale React value prop intentionally shorter than live DOM el.value
        wrapSelectionWithSyntax("video-headline", "Breaking", "==", "==", (next) => { result = next; });
        expect(result).toBe("Breaking ==Lahore== News");

        let inserted = "";
        fakeEl.selectionStart = 8;
        fakeEl.selectionEnd = 8;
        insertTextAtCursor("video-headline", "Stale", " 🇵🇰", (next) => { inserted = next; });
        expect(inserted).toBe("Breaking 🇵🇰 Lahore News");
    });
});
