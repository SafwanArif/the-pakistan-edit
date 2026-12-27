import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    classifyVideoResolutionTier, createDefaultVideoDraft, getDefaultVideoFraming, getSceneBoundaries,
    getVideoGradePresetId, hasLowResVideoClip, hasTranslationsInSubtitles, hasUrduScriptInSubtitles,
    interpolateKeyframe, resolveVideoGrade, resolveVideoSharpen, switchVideoAspectRatio,
} from "@/types/news";
import { compute45FrameLayout } from "@/components/templates/VideoCard/videoCardGeometry";
import { makeSceneFilterCtx } from "@/test/fixtures";
import {
    buildIngestFfmpegArgs,
    buildPreviewProxyFfmpegArgs,
    buildSpeechChunksFromSilence,
    buildWhisperLanguageFlags,
    classifyFrameTimestamps,
    computeExportVbvCeiling,
    createByteLimitTransform,
    createFileWebStream,
    parseCropdetectBoxes,
    parseFfmpegSilences,
    parseFfmpegProgressPercent,
    parseWhisperProgressLine,
    probeMediaFile,
    probeMp4EditListPreroll,
    resolveDetectedLetterboxCrop,
    resolveWhisperDtwPreset,
    selectWhisperModelFilename,
    spawnExec,
    withExportSlot,
} from "@/lib/server/videoMedia";
import {
    buildAssSubtitles,
    buildAudioFadeFilters,
    buildBroadcastAudioMasterFilter,
    buildSceneFramingPlan,
    escapeFfmpegFilterPath,
} from "@/lib/server/ffmpegFilters";
import {
    build45ProgressBarYExpr,
    buildAmbientSpillFilter,
    buildGlobalMotionFilters,
    buildHeadingOverlayFilters,
    buildProgressBarFilters,
    buildSceneFilterStages,
    buildVideoGradeFilter,
    isValidWordmarkMeta,
    shouldAllocateLoopAudioPad,
} from "@/lib/server/ffmpegSceneGraph";
import { GET as proxyAssetGet } from "@/app/api/proxy/asset/route";
import { GET as healthGet } from "@/app/api/health/route";
import { POST as exportPost } from "@/app/api/video/export/route";
import { POST as ingestPost } from "@/app/api/video/ingest/route";
import { POST as transcribePost } from "@/app/api/video/transcribe/route";

describe("Batch 8 — videoMedia pure helpers & concurrency primitives", () => {
    it("classifies CFR vs VFR timestamps cleanly and ignores non-finite values", () => {
        const cfr = Array.from({ length: 30 }, (_, i) => i / 30);
        expect(classifyFrameTimestamps(cfr).cfr).toBe(true);
        // 29.97fps frames in 1/90000 container timebase (~0.00033s jitter) stay CFR
        const ntsc2997 = Array.from({ length: 120 }, (_, i) => Number((i * (1001 / 30000) + (i % 3 === 0 ? 0.0003 : 0)).toFixed(6)));
        expect(classifyFrameTimestamps(ntsc2997).cfr).toBe(true);
        const vfr = [0, 0.033, 0.066, 0.15, 0.18, 0.30, 0.33];
        expect(classifyFrameTimestamps(vfr).cfr).toBe(false);
        expect(classifyFrameTimestamps([0, Number.NaN, 0.033]).cfr).toBe(true);
    });

    it("computes Level 4.2 VBV ceilings and parses FFmpeg/Whisper progress lines", () => {
        expect(computeExportVbvCeiling(undefined)).toBeNull();
        expect(computeExportVbvCeiling(4_000_000)).toEqual({ maxrateKbps: 16_000, bufsizeKbps: 32_000 });
        expect(computeExportVbvCeiling(20_000_000)).toEqual({ maxrateKbps: 30_000, bufsizeKbps: 60_000 });
        expect(computeExportVbvCeiling(40_000_000)).toEqual({ maxrateKbps: 50_000, bufsizeKbps: 100_000 });
        expect(computeExportVbvCeiling(80_000_000)).toEqual({ maxrateKbps: 50_000, bufsizeKbps: 100_000 });
        expect(parseFfmpegProgressPercent("out_time_us=5000000", 10, 99)).toBe(50);
        expect(parseFfmpegProgressPercent("out_time_us=15000000", 10, 99)).toBe(99);
        expect(parseFfmpegProgressPercent("speed=2.5x", 10, 99)).toBeNull();
        expect(parseWhisperProgressLine("whisper_print_progress_callback: progress =  42%", 10)).toBe(42);
        expect(parseWhisperProgressLine("whisper_print_progress_callback: progress = 100%", 60)).toBe(100);
        expect(parseWhisperProgressLine("[00:00:05.000 --> 00:00:10.000] Salam", 20)).toBe(50);
        expect(parseWhisperProgressLine("whisper_init_from_file_with_params: loading model", 60)).toBeNull();
    });

    it("enforces AbortSignal on queued withExportSlot waiters, concurrency=1, and hard ceiling on createByteLimitTransform", async () => {
        let releaseFirst!: () => void;
        let running = 0;
        let maxConcurrent = 0;
        const firstGate = new Promise<void>((r) => { releaseFirst = r; });
        const first = withExportSlot(async () => {
            running += 1;
            maxConcurrent = Math.max(maxConcurrent, running);
            await firstGate;
            running -= 1;
            return "first";
        });

        const ac = new AbortController();
        const second = withExportSlot(async () => "second", ac.signal);
        const third = withExportSlot(async () => {
            running += 1;
            maxConcurrent = Math.max(maxConcurrent, running);
            await new Promise<void>((r) => setTimeout(r, 10));
            running -= 1;
            return "third";
        });
        ac.abort();
        await expect(second).rejects.toThrow(/aborted/i);
        expect(running).toBe(1);

        releaseFirst();
        await expect(first).resolves.toBe("first");
        await expect(third).resolves.toBe("third");
        expect(maxConcurrent).toBe(1);

        const withinLimit = new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(new Uint8Array(4)); c.enqueue(new Uint8Array(4)); c.close(); },
        }).pipeThrough(createByteLimitTransform(10));
        expect((await new Response(withinLimit).arrayBuffer()).byteLength).toBe(8);

        const overLimit = new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(new Uint8Array(6)); c.enqueue(new Uint8Array(6)); c.close(); },
        }).pipeThrough(createByteLimitTransform(10));
        await expect(new Response(overLimit).arrayBuffer()).rejects.toThrow(/exceeds/i);
    });
});

describe("Batch 8 — ffmpegFilters & ffmpegSceneGraph parity and NaN hardening", () => {
    it("prevents /0.0000 glide div-by-zero (P276) and coalesces adjacent identical constant segments (P282)", () => {
        const draft = createDefaultVideoDraft();
        draft.keyframes = [
            { id: "k1", time: 1.0, zoom: 100, posX: 50, posY: 50, easing: "smooth" },
            { id: "k2", time: 1.00001, zoom: 120, posX: 50, posY: 50, easing: "smooth" },
            { id: "k3", time: 3.0, zoom: 120, posX: 50, posY: 50, easing: "smooth" },
            { id: "k4", time: 5.0, zoom: 120, posX: 80, posY: 50, easing: "smooth" },
        ];
        const plan = buildSceneFramingPlan(draft, 0, 6, { is45: true, canvasH: 1350, hContain: 608, scaleFill: 1.5 });
        expect(plan.scale45Info!.expr).not.toContain("/0.0000");
        expect(plan.posXExpr.startsWith("if(lt(t,3.0000),0.5000,")).toBe(true);
        expect(plan.boxHInfo!.minH).toBe(1350);
    });

    it("maintains exact numeric parity between FFmpeg 4:5 expressions and compute45FrameLayout across nonlinear glides", () => {
        const evalFfmpegExpr = (expr: string, tVal: number): number => {
            const jsExpr = expr
                .replace(/\bif\(/g, "__if(")
                .replace(/\blt\(/g, "__lt(")
                .replace(/\bmin\(/g, "Math.min(")
                .replace(/\bmax\(/g, "Math.max(")
                .replace(/\bcos\(/g, "Math.cos(")
                .replace(/\bPI\b/g, "Math.PI");
            const fn = new Function("t", "__if", "__lt", `return (${jsExpr});`);
            return Number(fn(tVal, (c: number, a: number, b: number) => (c ? a : b), (a: number, b: number) => (a < b ? 1 : 0)));
        };

        // Case 1: Zoom glide crossing the 100% Fill kink (50% -> 150%)
        const dims = { width: 1080, height: 1350 };
        const aspect = 16 / 9;
        const hContain = 1080 / aspect;
        const scaleFill = dims.height / hContain;
        const crossDraft = createDefaultVideoDraft();
        crossDraft.aspectRatio = "4:5";
        crossDraft.keyframes = [
            { id: "k1", time: 0, zoom: 50, posX: 50, posY: 100, easing: "smooth" },
            { id: "k2", time: 4, zoom: 150, posX: 50, posY: 100, easing: "smooth" },
        ];
        const crossPlan = buildSceneFramingPlan(crossDraft, 0, 4, { is45: true, canvasH: dims.height, hContain, scaleFill });
        const fb1 = getDefaultVideoFraming(crossDraft, "4:5");
        for (let step = 0; step <= 20; step++) {
            const t = (4 * step) / 20;
            const preview = compute45FrameLayout(dims, aspect, interpolateKeyframe(crossDraft.keyframes, t, fb1));
            expect(evalFfmpegExpr(crossPlan.scale45Info!.expr, t)).toBeCloseTo(preview.effScale, 2);
            expect(evalFfmpegExpr(crossPlan.boxHInfo!.expr, t)).toBeCloseTo(preview.containerH, 0);
        }

        // Case 2: Simultaneous zoom (0 -> 80) + posY (100 -> 0) non-monotonic quadratic arc (midpoint 222.75px exceeds both endpoints 0px & 148.5px)
        const arcDraft = createDefaultVideoDraft();
        arcDraft.aspectRatio = "4:5";
        arcDraft.keyframes = [
            { id: "k1", time: 0, zoom: 0, posX: 50, posY: 100, easing: "smooth" },
            { id: "k2", time: 4, zoom: 80, posX: 50, posY: 0, easing: "smooth" },
        ];
        const topExpr = buildSceneFramingPlan(arcDraft, 0, 4, { is45: true, canvasH: dims.height, hContain, scaleFill }).topYInfo!;
        expect(topExpr.isConstant).toBe(false);
        expect(topExpr.maxY).toBeGreaterThan(220);
        const fb2 = getDefaultVideoFraming(arcDraft, "4:5");
        for (let step = 0; step <= 20; step++) {
            const t = (4 * step) / 20;
            const preview = compute45FrameLayout(dims, aspect, interpolateKeyframe(arcDraft.keyframes, t, fb2));
            expect(evalFfmpegExpr(topExpr.expr, t)).toBeCloseTo(preview.topY, 0);
        }
    });

    it("generates escaped ASS subtitles with exact marginV table across aspect ratios (P264, P290)", () => {
        const draft = createDefaultVideoDraft();
        draft.subtitleFontSize = Number.NaN;
        draft.subtitleBackdrop = "glass";
        draft.subtitlePosition = "high";
        draft.subtitles = [{ id: "s1", start: 0, end: 2, text: "Line1\n{Tag}\\Path" }];
        const bounds = getSceneBoundaries(draft.scenes);
        const ass916 = buildAssSubtitles(draft, draft.scenes, bounds, 1080, 1920, false, true, 20);
        const defaultStyleLine = ass916?.split("\n").find((l) => l.startsWith("Style: Default,")) ?? "";
        const styleCols = defaultStyleLine.split(",");
        // Columns (0-indexed): BorderStyle=15, Outline=16, Shadow=17, Alignment=18, MarginL=19, MarginR=20, MarginV=21
        expect(styleCols[5]).toBe("&H78000000");
        expect(styleCols[6]).toBe("&H78000000");
        expect(styleCols[15]).toBe("3");
        expect(styleCols[16]).toBe("14");
        expect(styleCols[18]).toBe("2");
        expect(styleCols[19]).toBe("80");
        expect(styleCols[20]).toBe("160");
        expect(styleCols[21]).toBe("435");
        expect(ass916).toContain("Line1\\N\\{Tag\\}\\\u2060Path");
        expect(ass916).not.toContain("NaN");

        const ass45 = buildAssSubtitles({ ...draft, subtitlePosition: "middle" }, draft.scenes, bounds, 1080, 1350, true, false, 20);
        expect(ass45).toContain(",8,130,130,1070,1");
        const ass169 = buildAssSubtitles({ ...draft, subtitlePosition: "bottom" }, draft.scenes, bounds, 1920, 1080, false, false, 20);
        expect(ass169).toContain(",2,116,116,150,1");
        const assCentered916 = buildAssSubtitles({ ...draft, subtitleIgnoreSafeZone: true }, draft.scenes, bounds, 1080, 1920, false, true, 20);
        expect(assCentered916).toContain(",2,80,80,435,1");

        // Dual independent tracks (CC 1 Layer 0 + CC 2 Layer 1) with independent Y-shift and P. logo Gold / Green colors
        const dualAss = buildAssSubtitles({
            ...draft,
            subtitles: [{ id: "s1", start: 0, end: 2, text: "میرا دل تجھے ڈھونڈتا" }],
            subtitleColor: "green",
            subtitleBold: false,
            subtitleOffsetYByRatio: { "9:16": 50 },
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "s2-1", start: 0, end: 2, text: "English lyric line" }],
                position: "bottom",
                offsetYByRatio: { "9:16": -40 },
                font: "onest",
                backdrop: "shadow",
                fontSize: 30,
                color: "gold",
                bold: false,
                ignoreSafeZone: true,
            },
        }, draft.scenes, bounds, 1080, 1920, false, true, 20);
        expect(dualAss).toContain("Style: Default,Noto Nastaliq Urdu,120,");
        expect(dualAss).toContain("&H0068B04E,&H0068B04E,");
        expect(dualAss).toContain(",0,0,0,0,100,100,0.4,0,");
        expect(dualAss).toContain(",2,80,160,485,1");
        expect(dualAss).toContain("Style: Secondary,Onest Medium,38,&H004BA8D1,&H004BA8D1,&H28000000,&H36000000,");
        expect(dualAss).toContain(",1,1.15,2.5,2,70,70,205,1");
        expect(dualAss).toContain("Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\fsp0}");
        expect(dualAss).toContain("Dialogue: 1,0:00:00.00,0:00:02.00,Secondary,,0,0,0,,{\\blur2.2}English lyric line");

        // CC 2 alone still renders when CC 1 is disabled
        const cc2OnlyAss = buildAssSubtitles({
            ...draft,
            showSubtitles: false,
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "s2-only", start: 0, end: 2, text: "Secondary only" }],
                color: "gold",
            },
        }, draft.scenes, bounds, 1080, 1920, false, true, 20);
        expect(cc2OnlyAss).not.toContain("Style: Default,");
        expect(cc2OnlyAss).toContain("Style: Secondary,");
        expect(cc2OnlyAss).toContain("Dialogue: 1,0:00:00.00,0:00:02.00,Secondary,");

        // Custom-clip card own CC 1 & CC 2 cues burn into unified ASS even when Master draft tracks are empty
        const customAngleScenes = [
            { id: "s0", title: "Hook", duration: 4 },
            {
                id: "s1",
                title: "Angle",
                duration: 6,
                mediaUrl: "/api/video/ingest?id=custom-angle.mp4",
                clipStartOffset: 1,
                mediaDuration: 15,
                subtitles: [{ id: "cs1", start: 2.0, end: 4.0, text: "Angle primary" }],
                secondarySubtitles: [{ id: "cs2", start: 2.5, end: 4.5, text: "Angle secondary" }],
            },
        ];
        const customAngleAss = buildAssSubtitles({
            ...draft,
            subtitles: [{ id: "m0", start: 0.5, end: 2.0, text: "Hook cue" }],
            secondarySubtitles: { enabled: true, subtitles: [] },
            scenes: customAngleScenes,
        }, customAngleScenes, [{ start: 0, end: 4 }, { start: 4, end: 10 }], 1080, 1920, false, true, 20);
        expect(customAngleAss).toContain("Dialogue: 0,0:00:00.50,0:00:02.00,Default,,0,0,0,,Hook cue");
        expect(customAngleAss).toContain("Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,Angle primary");
        expect(customAngleAss).toContain("Dialogue: 1,0:00:05.50,0:00:07.50,Secondary,,0,0,0,,{\\xshad0\\yshad1.5\\blur1.4}Angle secondary");

        // 4:5 CC 2 with grow: "up" uses Alignment=2 and MarginV=220 (+40px UP from bottom anchor 180)
        const growUp45Ass = buildAssSubtitles({
            ...draft,
            showSubtitles: false,
            secondarySubtitles: {
                enabled: true,
                subtitles: [{ id: "s2-45", start: 0, end: 2, text: "Line 1\nLine 2" }],
                position: "bottom",
                offsetYByRatio: { "4:5": 40 },
                grow: "up",
            },
        }, draft.scenes, bounds, 1080, 1350, true, false, 20);
        expect(growUp45Ass).toContain(",2,120,120,220,1");

        expect(escapeFfmpegFilterPath("C:\\tools\\fonts\\a'b.ass")).toBe("C\\:/tools/fonts/a'\\\\\\''b.ass");
        expect(buildAudioFadeFilters(Number.NaN, 4, 0.5, 0.5, "full", "declick")).toEqual([
            "afade=t=in:st=0:d=0.500:curve=hsin",
            "afade=t=out:st=3.985:d=0.015:curve=hsin",
        ]);
    });

    it("centers portrait 9:16 video vertically in 4:5 mode at zoom<=100% (P277), guards NaN volume, and applies HDR tonemap", () => {
        const draft = createDefaultVideoDraft();
        draft.aspectRatio = "4:5";
        draft.volume = Number.NaN;
        const stage = buildSceneFilterStages(makeSceneFilterCtx(draft, { srcWidth: 1080, srcHeight: 1920, srcIsHdr: true }));
        expect(stage.filters.some((f) => f.includes("crop=1080:1350:x='(iw-1080)*0.5000':y='(ih-1350)/2'"))).toBe(true);
        expect(stage.filters.some((f) => f.includes("tonemap=hable:desat=0"))).toBe(true);
        expect(stage.filters.join("\n")).not.toContain("NaN");

        const sharedOverlayStage = buildSceneFilterStages(makeSceneFilterCtx(draft, {
            index: 1, srcWidth: 1080, srcHeight: 1920, srcIsHdr: false, mediaIdx: 1, overlayLabel: "ov_u0_1",
        }));
        expect(sharedOverlayStage.filters.some((f) => f.includes("[ov_u0_1]overlay=0:0"))).toBe(true);
    });

    it("samples zoomed/panned [fg_placed] edges directly on dynamic 4:5 dual-spill (zero unzoomed pre-scale) and bypasses no-op Lanczos on native-res 9:16/16:9", () => {
        const dyn45 = createDefaultVideoDraft();
        dyn45.aspectRatio = "4:5";
        dyn45.keyframes = [
            { id: "k1", time: 0, zoom: 0, posX: 50, posY: 50, easing: "smooth" },
            { id: "k2", time: 4, zoom: 80, posX: 50, posY: 50, easing: "smooth" },
        ];
        const dynStage = buildSceneFilterStages(makeSceneFilterCtx(dyn45, { overlayLabel: "ov_u0_0" }));
        const joinedDyn = dynStage.filters.join("\n");
        expect(joinedDyn).not.toContain("scale=1080:608:force_original_aspect_ratio=increase:flags=bilinear");
        expect(joinedDyn).toContain("split=3[fg_placed_0][bg_bot_raw_0][bg_top_raw_0]");
        expect(joinedDyn).toMatch(/\[bg_bot_raw_0\]crop=1080:274:0:'max\(0,min\(/);
        expect(joinedDyn).toMatch(/\[bg_top_raw_0\]crop=1080:274:0:'max\(0,min\(/);
        expect(joinedDyn).toContain("-274-2))':exact=1");
        expect(joinedDyn).toContain("+2))':exact=1");
        expect(joinedDyn).toContain("overlay=0:'max(0,round((");
        expect(joinedDyn).toContain("y='round((");

        // Native 1080x1920 -> 9:16 at 100% zoom bypasses no-op Lanczos scale+crop
        const native916 = createDefaultVideoDraft();
        native916.aspectRatio = "9:16";
        const fastStage = buildSceneFilterStages(makeSceneFilterCtx(native916, { srcWidth: 1080, srcHeight: 1920, overlayLabel: "ov_u0_0" }));
        expect(fastStage.filters[0]).toContain(",setsar=1[v_base_0]");
        expect(fastStage.filters[0]).not.toContain("flags=lanczos");

        // Zoomed 120% still runs full Lanczos scale+crop
        const zoomed916 = createDefaultVideoDraft();
        zoomed916.aspectRatio = "9:16";
        zoomed916.defaultFramingByRatio = { ...zoomed916.defaultFramingByRatio, "9:16": { zoom: 120, posX: 50, posY: 100 } };
        const zoomedStage = buildSceneFilterStages(makeSceneFilterCtx(zoomed916, { srcWidth: 1080, srcHeight: 1920, overlayLabel: "ov_u0_0" }));
        expect(zoomedStage.filters[0]).toContain("flags=lanczos,crop=1080:1920");
    });

    it("builds exact 1:1 FFmpeg eq color grade filter only on non-neutral drafts after HDR tonemap and before overlays", () => {
        const neutral = createDefaultVideoDraft();
        expect(buildVideoGradeFilter(neutral)).toBe("");

        const mobilePop = { ...neutral, gradeGamma: 106, gradeContrast: 105, gradeSaturation: 106 };
        expect(getVideoGradePresetId(neutral)).toBe("original");
        expect(getVideoGradePresetId(mobilePop)).toBe("mobile-pop");
        expect(getVideoGradePresetId({ ...mobilePop, gradeContrast: 110 })).toBe("custom");
        expect(resolveVideoGrade(mobilePop)).toMatchObject({ gammaPct: 106, contrastPct: 105, saturationPct: 106, isNeutral: false });
        expect(buildVideoGradeFilter(mobilePop)).toBe(",eq=contrast=1.05:gamma=1.06:saturation=1.06");

        const hdrGraded = buildSceneFilterStages(makeSceneFilterCtx(mobilePop, {
            srcWidth: 1080, srcHeight: 1920, srcIsHdr: true, overlayLabel: "ov_u0_0",
        }));
        const mediaPrepFilter = hdrGraded.filters[0]!;
        const tonemapPos = mediaPrepFilter.indexOf("tonemap=hable:desat=0");
        const eqPos = mediaPrepFilter.indexOf(",eq=contrast=1.05:gamma=1.06:saturation=1.06");
        expect(tonemapPos).toBeGreaterThan(-1);
        expect(eqPos).toBeGreaterThan(tonemapPos);

        const monoClamped = { ...neutral, gradeSaturation: 0, gradeGamma: Number.NaN, gradeContrast: 999 };
        expect(buildVideoGradeFilter(monoClamped)).toBe(",eq=contrast=1.30:saturation=0.00");
    });
});

describe("Batch 8 — Route SSRF, abort (499), and DoS (413) defenses (P257, P272, P283, P284, P293, P295, P297, P298)", () => {
    it("marks /api/health with Cache-Control: no-store", async () => {
        const res = await healthGet();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
    });

    it.each([
        "http://localhost/a.png",
        "http://127.0.0.1/a.png",
        "http://169.254.169.254/latest/meta-data",
        "http://224.0.0.1/a.png",
        "http://198.18.0.1/a.png",
        "http://[0:0:0:0:0:0:0:1]/a.png",
        "http://[0:0:0:0:0:ffff:7f00:1]/a.png",
        "http://[::7f00:1]/a.png",
        "http://[2002:7f00:1::]/a.png",
        "http://[2001:0::1]/a.png",
        "http://[ff02::1]/a.png",
        "http://[64:ff9b::1]/a.png",
        "https://user:pass@example.com/a.png",
        "https://example.com:6379/a.png",
        "file:///etc/passwd",
        `https://example.com/${"a".repeat(4100)}.png`,
    ])("blocks SSRF or oversized URL %s with HTTP 400", async (target) => {
        const res = await proxyAssetGet(new Request(`http://localhost/api/proxy/asset?url=${encodeURIComponent(target)}`));
        expect(res.status).toBe(400);
    });

    it("fails fast with 413 on oversized /api/video/ingest Content-Length (P295) and 499 on aborted requests (P284, P297)", async () => {
        const hugeRes = await ingestPost(new Request("http://localhost/api/video/ingest", {
            method: "POST",
            headers: { "content-length": "600000000" },
        }));
        expect(hugeRes.status).toBe(413);

        const aborted = AbortSignal.abort();
        expect((await exportPost(new Request("http://localhost/api/video/export", { method: "POST", signal: aborted }))).status).toBe(499);
        expect((await ingestPost(new Request("http://localhost/api/video/ingest", { method: "POST", signal: aborted }))).status).toBe(499);
        expect((await transcribePost(new Request("http://localhost/api/video/transcribe", { method: "POST", signal: aborted }))).status).toBe(499);
    });

    it("builds minimalist 4px trackless gold progress line filters with 4:5 below-footage attachment and Fill/Outro auto-docking", () => {
        const bar45 = buildProgressBarFilters("vsub", { width: 1080, height: 1350, totalDuration: 65, targetFps: 30, is916: false });
        expect(bar45.outputLabel).toBe("v_pbar");
        expect(bar45.filters).toHaveLength(2);
        expect(bar45.filters[0]).toContain("color=c=#d1a84b:s=1080x4:r=30");
        expect(bar45.filters[1]).toContain("[vsub][v_pbar_fg]overlay=x='-W+round(W*min(1,t/65.000000))':y=1346:shortest=1");

        const bar916 = buildProgressBarFilters("v_cat", { width: 1080, height: 1920, totalDuration: 60, targetFps: 30, is916: true });
        expect(bar916.filters[0]).toContain("s=1080x4:r=30");
        expect(bar916.filters[1]).toContain("[v_cat][v_pbar_fg]overlay=x='-W+round(W*min(1,t/60.000000))':y=0:shortest=1");

        // 4:5 Contain (0%, default centered posY=50) attaches below 608px centered box (top=371 -> y=979), while top-pinned posY=100 yields y=608
        const contain45 = createDefaultVideoDraft();
        contain45.aspectRatio = "4:5";
        expect(getDefaultVideoFraming(contain45, "4:5")).toEqual({ zoom: 0, posX: 50, posY: 50 });
        expect(switchVideoAspectRatio(createDefaultVideoDraft(), "4:5").defaultFramingByRatio?.["4:5"]).toEqual({ zoom: 0, posX: 50, posY: 50 });
        const containY = build45ProgressBarYExpr(contain45, [{ start: 0, dur: 60, srcWidth: 1920, srcHeight: 1080 }], 1080, 1350, 60, true);
        expect(containY).toBe("if(lt(t,59.9980),979,1346)");
        const topDocked45 = { ...contain45, defaultFramingByRatio: { ...contain45.defaultFramingByRatio, "4:5": { zoom: 0, posX: 50, posY: 100 } } };
        expect(build45ProgressBarYExpr(topDocked45, [{ start: 0, dur: 60, srcWidth: 1920, srcHeight: 1080 }], 1080, 1350, 60, true)).toBe("if(lt(t,59.9980),608,1346)");
        const attachedBar = buildProgressBarFilters("vsub", { width: 1080, height: 1350, totalDuration: 65, targetFps: 30, is916: false, yExpr: containY });
        expect(attachedBar.filters[1]).toContain("y='if(lt(t,59.9980),979,1346)':shortest=1");

        // 4:5 Fill (100%+) collapses cleanly to plain constant 1346 even with Outro
        const fill45 = createDefaultVideoDraft();
        fill45.aspectRatio = "4:5";
        fill45.defaultFramingByRatio = { ...fill45.defaultFramingByRatio, "4:5": { zoom: 120, posX: 50, posY: 100 } };
        expect(build45ProgressBarYExpr(fill45, [{ start: 0, dur: 60, srcWidth: 1920, srcHeight: 1080 }], 1080, 1350, 60, true)).toBe("1346");

        // Dynamic 4:5 zoom glide (0% -> 100%) emits clamped continuous min(1346, ...) expression
        const glide45 = createDefaultVideoDraft();
        glide45.aspectRatio = "4:5";
        glide45.keyframes = [
            { id: "k1", time: 0, zoom: 0, posX: 50, posY: 100, easing: "smooth" },
            { id: "k2", time: 4, zoom: 100, posX: 50, posY: 100, easing: "smooth" },
        ];
        const glideY = build45ProgressBarYExpr(glide45, [{ start: 0, dur: 4, srcWidth: 1920, srcHeight: 1080 }], 1080, 1350, 4, false);
        expect(glideY).toContain("round(min(1346,max(0,");
    });

    it("enforces single-pass broadcast alimiter -> loudnorm -14 LUFS / -1.5 dBTP @ 48kHz without highpass=f=80", () => {
        const master = buildBroadcastAudioMasterFilter();
        expect(master).toBe("[a_cat]alimiter=limit=0.841:attack=5:release=50,loudnorm=I=-14:TP=-1.5:LRA=11:linear=true,aresample=48000:resampler=soxr[anorm]");
        expect(master).not.toContain("TP=-1.0");
        expect(master).not.toContain("highpass=f=80");
    });

    it("emits anullsrc silence when scenes[i].muteAudio is true even on unmuted audio sources", () => {
        const draft = createDefaultVideoDraft();
        draft.scenes = [{ id: "s0", title: "Muted B-Roll", duration: 4, mediaUrl: "/broll.mp4", muteAudio: true }];
        const ctx = makeSceneFilterCtx(draft);
        ctx.srcHasAudio = true;
        const stage = buildSceneFilterStages(ctx);
        expect(stage.filters.some((f) => f.includes("anullsrc=r=48000:cl=stereo:d=4.000000,atrim=end_sample=192000"))).toBe(true);
    });

    it("omits audio fade-out on the last scene when enableOutro and outroAudioCarry are active", () => {
        const draft = createDefaultVideoDraft();
        draft.enableOutro = true;
        draft.outroAudioCarry = true;
        draft.scenes = [{ id: "s0", title: "Final Angle", duration: 4, mediaUrl: "/angle.mp4" }];
        const ctx = makeSceneFilterCtx(draft);
        ctx.srcHasAudio = true;
        const stage = buildSceneFilterStages(ctx);
        const audioFilter = stage.filters.find((f) => f.includes("[a_sc_0]")) ?? "";
        expect(audioFilter).not.toContain("afade=t=out");
    });

    it("builds lossless MKV remux args (+tag:v hvc1, stereo AAC downmix, avoid_negative_ts) and software H.264 fallback", () => {
        const h264OpusMkv = buildIngestFfmpegArgs({
            inputPath: "raw.mkv", outputPath: "out.mp4", sidecarPath: "out.mp4.tpe-audio.m4a",
            stripEditList: false, isMkv: true, startTime: 0,
            canCopyVideo: true, rawVideoCodec: "h264", copyAudio: false, inlineAudioSidecar: false, audioChannels: 2,
        });
        expect(h264OpusMkv).toContain("-c:v");
        expect(h264OpusMkv).toContain("copy");
        expect(h264OpusMkv).toContain("aac");
        expect(h264OpusMkv).not.toContain("-ac");
        expect(h264OpusMkv.join(" ")).toContain("-avoid_negative_ts make_zero -movflags +faststart out.mp4");

        const hevcSurroundMkv = buildIngestFfmpegArgs({
            inputPath: "raw.mkv", outputPath: "out.mp4",
            stripEditList: false, isMkv: true, startTime: -0.02,
            canCopyVideo: true, rawVideoCodec: "hevc", copyAudio: false, inlineAudioSidecar: false, audioChannels: 6,
        });
        expect(hevcSurroundMkv.join(" ")).toContain("-c:v copy -tag:v hvc1");
        expect(hevcSurroundMkv.join(" ")).toContain("-b:a 192k -ar 48000 -ac 2");
        expect(hevcSurroundMkv.join(" ")).toContain("-avoid_negative_ts make_zero");

        const fallbackMkv = buildIngestFfmpegArgs({
            inputPath: "raw.mkv", outputPath: "out.mp4",
            stripEditList: false, isMkv: true, startTime: 0,
            canCopyVideo: false, rawVideoCodec: "prores", copyAudio: false, inlineAudioSidecar: false,
        });
        expect(fallbackMkv.join(" ")).toContain("-c:v libx264 -crf 14 -preset fast -pix_fmt yuv420p");
        expect(fallbackMkv.join(" ")).not.toContain("nvenc");
        expect(fallbackMkv.join(" ")).not.toContain("videotoolbox");

        const elstMp4 = buildIngestFfmpegArgs({
            inputPath: "raw.mp4", outputPath: "out.mp4",
            stripEditList: true, syncAudioFilter: true, trimStartSec: 2.5,
            isMkv: false, startTime: 0, canCopyVideo: false, rawVideoCodec: "vp9", copyAudio: false, inlineAudioSidecar: false, audioChannels: 2,
        });
        expect(elstMp4).not.toContain("-ignore_editlist");
        expect(elstMp4).not.toContain("-avoid_negative_ts");
        expect(elstMp4.join(" ")).toContain("-i raw.mp4 -ss 2.500000 -map 0:V:0");
        expect(elstMp4.join(" ")).toContain("-af aresample=async=1:first_pts=0 -c:a aac");
    });

    it("detects MP4 edit-list pre-roll discard packets and aligns keyframe-cut MP4s via FFmpeg ingest", async () => {
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tpe-elst-test-"));
        const src = path.join(tmpDir, "src.mp4");
        const cut = path.join(tmpDir, "cut.mp4");
        const out = path.join(tmpDir, "out.mp4");
        try {
            await spawnExec("ffmpeg", [
                "-y", "-v", "error",
                "-f", "lavfi", "-i", "testsrc=d=8:r=24:s=160x90",
                "-f", "lavfi", "-i", "sine=f=440:d=8",
                "-c:v", "libx264", "-g", "96", "-keyint_min", "96", "-sc_threshold", "0",
                "-c:a", "aac", "-ar", "48000", src,
            ], { timeoutMs: 20_000 });
            await spawnExec("ffmpeg", ["-y", "-v", "error", "-ss", "3", "-i", src, "-c", "copy", cut], { timeoutMs: 20_000 });

            const preroll = await probeMp4EditListPreroll(cut);
            expect(preroll.hasVideoPreroll).toBe(true);
            expect(preroll.hasAudioPreroll).toBe(true);

            const args = buildIngestFfmpegArgs({
                inputPath: cut, outputPath: out, stripEditList: true,
                syncAudioFilter: true, isMkv: false, startTime: 0, canCopyVideo: false, rawVideoCodec: "h264",
                copyAudio: false, inlineAudioSidecar: false, audioChannels: 1,
            });
            await spawnExec("ffmpeg", args, { timeoutMs: 20_000 });
            const probed = await probeMediaFile(out);
            expect(probed.probeOk).toBe(true);
            expect(Math.abs(probed.mediaInfo.avDurationDeltaSec ?? 0)).toBeLessThan(0.1);
            expect(probed.durationSec).toBeCloseTo(5.0, 1);
        } finally {
            await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    });

    it("parses cropdetect lines and skips malformed or negative boxes", () => {
        const stderr = [
            "[Parsed_cropdetect_0 @ 000001] x1:0 x2:1919 y1:138 y2:941 w:1920 h:804 x:0 y:138 pts:12000 crop=1920:804:0:138",
            "[Parsed_cropdetect_0 @ 000001] x1:1920 x2:0 y1:1080 y2:0 w:-16 h:-16 x:1920 y:1080 pts:0 crop=-16:-16:1920:1080",
            "[Parsed_cropdetect_0 @ 000001] w:16 h:16 x:952 y:532 crop=16:16:952:532",
        ].join("\n");
        expect(parseCropdetectBoxes(stderr)).toEqual([
            { x: 0, y: 138, width: 1920, height: 804 },
            { x: 952, y: 532, width: 16, height: 16 },
        ]);
    });

    it("resolves symmetric widescreen letterbox & pillarbox bars while rejecting dark-sky or noise false positives", () => {
        // 2.39:1 scope inside 1920x1080 with one blank black probe frame and one slightly darker top/bottom frame
        expect(resolveDetectedLetterboxCrop([
            { x: 952, y: 532, width: 16, height: 16 },
            { x: 0, y: 140, width: 1920, height: 800 },
            { x: 0, y: 138, width: 1920, height: 804 },
        ], 1920, 1080)).toEqual({ x: 0, y: 138, width: 1920, height: 804 });

        // Asymmetric dark-sky frame (top=200, bottom=0) must be rejected
        expect(resolveDetectedLetterboxCrop([
            { x: 0, y: 200, width: 1920, height: 880 },
        ], 1920, 1080)).toBeUndefined();

        // Noise crop (< 4% reduction) must be rejected
        expect(resolveDetectedLetterboxCrop([
            { x: 0, y: 10, width: 1920, height: 1060 },
        ], 1920, 1080)).toBeUndefined();

        // 4:3 pillarboxes inside 1920x1080
        expect(resolveDetectedLetterboxCrop([
            { x: 240, y: 0, width: 1440, height: 1080 },
        ], 1920, 1080)).toEqual({ x: 240, y: 0, width: 1440, height: 1080 });
    });

    it("applies virtual srcCrop before HDR tonemap and 4:5 contain framing in buildSceneFilterStages while ignoring images", () => {
        const draft = createDefaultVideoDraft();
        draft.aspectRatio = "4:5";
        draft.defaultFramingByRatio = { ...draft.defaultFramingByRatio, "4:5": { zoom: 0, posX: 50, posY: 100 } };
        const ctx = makeSceneFilterCtx(draft);
        ctx.width = 1080;
        ctx.height = 1350;
        ctx.is45 = true;
        ctx.srcWidth = 1920;
        ctx.srcHeight = 1080;
        ctx.srcIsHdr = true;
        ctx.srcCrop = { x: 0, y: 132, width: 1920, height: 816 };

        const videoStage = buildSceneFilterStages(ctx);
        const videoJoined = videoStage.filters.join("\n");
        expect(videoJoined).toContain("crop=1920:816:0:132:exact=1,zscale=t=linear");
        // 4:5 Contain on 1920x816 resolves hContain = 459 -> snapped even boxH = 460 (not uncropped 16:9 608)
        expect(videoJoined).toContain("scale=1080:460");

        const oddTrimStage = buildSceneFilterStages({ ...ctx, srcIsHdr: false, srcCrop: { x: 0, y: 133, width: 1920, height: 815 } });
        expect(oddTrimStage.filters.join("\n")).toContain("crop=1920:815:0:133:exact=1");

        const imageCtx = { ...ctx, isImage: true, srcIsHdr: false };
        const imageStage = buildSceneFilterStages(imageCtx);
        expect(imageStage.filters.join("\n")).not.toContain("crop=1920:816:0:132");
    });

    it("emits FFmpeg vertical crop panY expressions on >100% zoom and preserves /2 when centered at 50%", () => {
        const draft = createDefaultVideoDraft();
        draft.aspectRatio = "4:5";
        draft.defaultFramingByRatio = { ...draft.defaultFramingByRatio, "4:5": { zoom: 140, posX: 50, posY: 100, panY: 20 } };
        const ctx = makeSceneFilterCtx(draft);
        ctx.width = 1080;
        ctx.height = 1350;
        ctx.is45 = true;
        const customStage = buildSceneFilterStages(ctx);
        expect(customStage.filters.join("\n")).toContain("crop=1080:1350:x='(iw-1080)*0.5000':y='(ih-1350)*(0.2000)'");

        draft.defaultFramingByRatio = { ...draft.defaultFramingByRatio, "4:5": { zoom: 140, posX: 50, posY: 100, panY: 50 } };
        const centeredStage = buildSceneFilterStages({ ...ctx, draft });
        expect(centeredStage.filters.join("\n")).toContain("y='(ih-1350)/2'");
    });

    it("streams byte ranges and cancels cleanly without ERR_INVALID_STATE in createFileWebStream", async () => {
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tpe-stream-test-"));
        const tmpFile = path.join(tmpDir, "sample.bin");
        const payload = Buffer.alloc(1024 * 1024);
        for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
        await fs.promises.writeFile(tmpFile, payload);

        try {
            const ranged = createFileWebStream(tmpFile, { start: 100, end: 299 });
            const rangedBytes = new Uint8Array(await new Response(ranged).arrayBuffer());
            expect(rangedBytes.byteLength).toBe(200);
            expect(rangedBytes[0]).toBe(100 & 0xff);
            expect(rangedBytes[199]).toBe(299 & 0xff);

            const cancelable = createFileWebStream(tmpFile, { unlinkOnClose: true });
            const reader = cancelable.getReader();
            const firstChunk = await reader.read();
            expect(firstChunk.done).toBe(false);
            await expect(reader.cancel("abort scrub")).resolves.toBeUndefined();
            await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });

            await vi.waitFor(() => {
                expect(fs.existsSync(tmpFile)).toBe(false);
            });
        } finally {
            await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    });

    it("builds software 1s-GOP zero-B-frame fastdecode preview proxy args without hardware encoders", () => {
        const withAudio = buildPreviewProxyFfmpegArgs("master.mp4", "master.mp4.tpe-preview.mp4", 23.976, true).join(" ");
        expect(withAudio).toContain("-c:v libx264 -preset ultrafast -tune fastdecode -crf 23 -pix_fmt yuv420p -g 24 -keyint_min 24 -sc_threshold 0 -bf 0");
        expect(withAudio).toContain("-c:a copy");
        expect(withAudio).toContain("-movflags +faststart");
        expect(withAudio).not.toContain("nvenc");
        expect(withAudio).not.toContain("videotoolbox");

        const noAudio = buildPreviewProxyFfmpegArgs("master.mp4", "master.mp4.tpe-preview.mp4", 60, false).join(" ");
        expect(noAudio).toContain("-an -sn -dn");
        expect(noAudio).toContain("-g 60 -keyint_min 60");
    });

    it("parses speech-band silencedetect intervals, isolates long non-speech gaps against Whisper 30s drift, and resolves DTW presets", () => {
        const stderr = [
            "[Parsed_silencedetect_2] silence_start: 11.4",
            "[Parsed_silencedetect_2] silence_end: 40.8 | silence_duration: 29.4",
            "[Parsed_silencedetect_2] silence_start: 58.6",
            "[Parsed_silencedetect_2] silence_end: 59.8 | silence_duration: 1.2",
            "[Parsed_silencedetect_2] silence_start: 72.8",
            "[Parsed_silencedetect_2] silence_end: 74.8 | silence_duration: 2.0",
            "[Parsed_silencedetect_2] silence_start: 98.5",
        ].join("\n");
        const silences = parseFfmpegSilences(stderr, 101.7);
        expect(silences).toEqual([
            { start: 11.4, end: 40.8 },
            { start: 58.6, end: 59.8 },
            { start: 72.8, end: 74.8 },
            { start: 98.5, end: 101.7 },
        ]);

        const chunks = buildSpeechChunksFromSilence(silences, 101.7);
        // Must split before/after the 29.4s gap and split dialogue windows at <=24s boundaries without overlap
        expect(chunks).toHaveLength(4);
        expect(chunks[0]!.start).toBe(0);
        expect(chunks[0]!.end).toBeCloseTo(11.65, 2);
        expect(chunks[1]!.start).toBeCloseTo(40.55, 2);
        for (let i = 1; i < chunks.length; i++) {
            expect(chunks[i]!.start).toBeGreaterThanOrEqual(chunks[i - 1]!.end);
            expect(chunks[i]!.end - chunks[i]!.start).toBeLessThanOrEqual(24.5);
        }

        // All-silent clip must still produce a single fallback window rather than empty array
        expect(buildSpeechChunksFromSilence([{ start: 0, end: 45 }], 45)).toEqual([{ start: 0, end: 45 }]);

        // Continuous audio stays bounded in a single <=28s window without redundant subdivision flag
        const autoChunks = buildSpeechChunksFromSilence([], 24, { maxChunkSec: 20 });
        expect(autoChunks).toHaveLength(1);
        expect(autoChunks[0]).toEqual({ start: 0, end: 24 });

        // Language flags avoid non-ASCII Windows argv prompts while keeping -l ur clean
        expect(buildWhisperLanguageFlags("en")).toEqual(["-l", "en"]);
        expect(buildWhisperLanguageFlags("ur")).toEqual(["-l", "ur", "-mc", "0"]);

        // Model selection routes ENGLISH -> full-precision small and URDU -> large-v3-turbo
        const installed = ["ggml-small.bin", "ggml-large-v3-turbo-q5_0.bin"];
        expect(selectWhisperModelFilename(installed, "en")).toBe("ggml-small.bin");
        expect(selectWhisperModelFilename(["ggml-large-v3-turbo-q5_0.bin"], "en")).toBe("ggml-large-v3-turbo-q5_0.bin");
        expect(selectWhisperModelFilename(installed, "ur")).toBe("ggml-large-v3-turbo-q5_0.bin");
        expect(selectWhisperModelFilename(["ggml-medium.bin", "ggml-small.bin"], "ur")).toBe("ggml-medium.bin");
        expect(selectWhisperModelFilename([])).toBeNull();

        expect(resolveWhisperDtwPreset("ggml-small.bin")).toBe("small");
        expect(resolveWhisperDtwPreset("ggml-large-v3-turbo-q8_0.bin")).toBe("large.v3.turbo");
        expect(resolveWhisperDtwPreset("ggml-medium.en.bin")).toBe("medium.en");
        expect(resolveWhisperDtwPreset("custom-model.bin")).toBeNull();
    });

    it("builds 1:1 3-tier Gaussian ambient blur + scrim filters matching AmbientBlurStack geometry", () => {
        const bot = buildAmbientSpillFilter(1080, "fg_src", "bg_spill", 274, 334, 744, false).join("\n");
        expect(bot).toContain("gblur=sigma=12");
        expect(bot).toContain("gblur=sigma=6");
        expect(bot).toContain("gblur=sigma=1.5");
        expect(bot).toContain("lutyuv=y='16+(val-16)*0.55':u='128+(val-128)*1.55'");
        expect(bot).toContain("lutyuv=y='16+(val-16)*0.75':u='128+(val-128)*1.30'");
        expect(bot).toContain("alphamerge");
        expect(bot).toContain("pad=1080:744:0:0:color=black[bg_spill]");
        expect(bot).not.toContain("boxblur");
        expect(bot).not.toContain("brightness=-0.22");

        const topPadded = buildAmbientSpillFilter(1080, "fg_top", "bg_top", 274, 0, 420, true).join("\n");
        expect(topPadded).toContain("(359-Y)");
        expect(topPadded).toContain("(271-Y)");
        expect(topPadded).toContain("(179-Y)");
        expect(topPadded).toContain("overlay=0:88:format=yuv420");
        expect(topPadded).toContain("overlay=0:180:format=yuv420");
        expect(topPadded).toContain("pad=1080:420:0:60:color=black[bg_top]");

        const topCropped = buildAmbientSpillFilter(1080, "fg_top", "bg_top", 274, 0, 120, true).join("\n");
        expect(topCropped).toContain(",crop=1080:120:0:240[bg_top]");
    });

    it("enforces Stage-1 Broadcast CFR timebase, PTS ordering, cut-safe ASS/SNAP thresholds, 4:5 seams, single-decode sprites & long-CFR tolerance", () => {
        // 1. OVERLAY_OUTPUT_TAIL settb=1/120000 & setpts before fps=24000/1001 + end_frame + apad/atrim/soxr
        const bar = buildProgressBarFilters("vsub", { width: 1080, height: 1920, totalDuration: 10, targetFps: 24000 / 1001, fpsRatio: "24000/1001", is916: true });
        expect(bar.filters[0]).toContain("r=24000/1001");
        expect(bar.filters[1]).toContain("settb=1/120000[v_pbar]");

        const sceneDraft = createDefaultVideoDraft();
        sceneDraft.aspectRatio = "4:5";
        sceneDraft.scenes = [{ id: "s0", title: "Hook", duration: 4 }];
        sceneDraft.keyframes = [
            { id: "k0", time: 0, zoom: 0, posX: 50, posY: 50, easing: "smooth" },
            { id: "k1", time: 4, zoom: 100, posX: 50, posY: 50, easing: "smooth" },
        ];
        const ctx = makeSceneFilterCtx(sceneDraft, {
            fpsRatio: "24000/1001",
            targetFps: 24000 / 1001,
            frameCount: 96,
            sampleCount: 192192,
            srcWidth: 1920,
            srcHeight: 1080,
        });
        const stage = buildSceneFilterStages(ctx);
        const joined = stage.filters.join("\n");
        expect(joined).toContain("setpts=PTS-STARTPTS,fps=fps=24000/1001:round=near,trim=end_frame=96,setpts=PTS-STARTPTS");
        expect(joined).toContain("aresample=48000:resampler=soxr");
        expect(joined).toContain("apad=whole_len=192192,atrim=end_sample=192192");
        // 4:5 Fill & top seam guards in dynamic branch
        expect(joined).toContain("),1350),0,1))'[bg_bot_ready_0]");
        expect(joined).toContain("if(gt(round(");

        // 2. Half-frame shifted SNAP cut threshold in buildSceneFramingPlan
        const snapDraft = createDefaultVideoDraft();
        snapDraft.keyframes = [
            { id: "s1", time: 2, zoom: 140, posX: 50, posY: 50, easing: "snap", pre: { time: 2, zoom: 100, posX: 50, posY: 50 } },
        ];
        const plan = buildSceneFramingPlan(snapDraft, 0, 4, { frameDurationSec: 1001 / 24000 });
        expect(plan.zoomExpr).toContain("1.9791");

        // 3. Cut-safe .ASS boundary flooring vs interior rounding
        const subDraft = createDefaultVideoDraft();
        subDraft.scenes = [
            { id: "a", title: "Hook", duration: 2.002 },
            { id: "b", title: "Story", duration: 4 },
        ];
        subDraft.subtitles = [
            { id: "c1", start: 0.125, end: 2.002, text: "Hook caption" },
            { id: "c2", start: 2.002, end: 3.556, text: "Story caption" },
        ];
        const bounds = [
            { start: 0, end: 2.002 },
            { start: 2.002, end: 6.002 },
        ];
        const ass = buildAssSubtitles(subDraft, subDraft.scenes, bounds, 1080, 1920, false, true, 60) ?? "";
        expect(ass).toContain("Dialogue: 0,0:00:00.13,0:00:02.00");
        expect(ass).toContain("Dialogue: 0,0:00:02.00,0:00:03.56");

        // 4. Long CFR 1% jitter tolerance vs VFR rejection
        const pts2400 = Array.from({ length: 2400 }, (_, idx) => {
            const base = (idx * 1001) / 24000;
            // Two single-tick +/-1ms MKV jitter frames out of 2399 intervals (<1%)
            return idx === 500 || idx === 1200 ? base + 0.001 : base;
        });
        expect(classifyFrameTimestamps(pts2400).cfr).toBe(true);
        const ptsVfr = pts2400.map((t, idx) => (idx % 2 === 1 ? t + 0.012 : t));
        expect(classifyFrameTimestamps(ptsVfr).cfr).toBe(false);

        // 5. Single-decode PNG sprite loop filters
        const gm = buildGlobalMotionFilters("v_cat", {
            emblem: { inputIdx: 5, meta: { x: 100, y: 100, cellW: 64, cellH: 64, cols: 8, frameCount: 16, fps: 30, cueDuration: 0.5, cues: [0] } },
            slashes: { inputIdx: 6, meta: { x1: 800, y1: 100, x2: 816, y2: 100, w: 16, h: 28 } },
            mainDuration: 10,
            hasOutro: false,
            fpsRatio: "24000/1001",
            frameCount: 240,
        });
        expect(gm.filters.some((f) => f.includes("loop=loop=-1:size=1:start=0,fps=fps=24000/1001:round=near,trim=end_frame=240,setpts=PTS-STARTPTS,"))).toBe(true);

        // 6. Per-scene timed heading composites ABOVE persistent chrome/scrim with 1:1 Editorial Lift & half-open Cut
        const timedDraft = createDefaultVideoDraft();
        timedDraft.aspectRatio = "9:16";
        timedDraft.scenes = [{ id: "scene-1", title: "Hook", duration: 10, headingEnd: 4.5 }];
        const timedStage = buildSceneFilterStages({
            ...makeSceneFilterCtx(timedDraft, { duration: 10 }),
            headingOverlayLabel: "hd_u0_0",
        });
        expect(timedStage.filters.some((f) => f.includes("[ov_u0_0]overlay=0:0:format=auto:alpha=straight:eof_action=repeat:repeatlast=1[v_chr_0]"))).toBe(true);
        expect(timedStage.filters.some((f) => f.includes("fade=t=out:st=4.0800:d=0.4200:alpha=1[hd_anim_0]"))).toBe(true);
        expect(timedStage.filters.some((f) => f.includes("[v_chr_0][hd_anim_0]overlay=x=0:y='between(t,4.0800,4.5000)*(-10)*(1-cos(PI*(t-4.0800)/0.4200))/2':enable='gte(t,0.0000)*lt(t,4.5000)'"))).toBe(true);
        expect(timedStage.filters.some((f) => f.includes("[v_sc_0]"))).toBe(true);

        // Static fallback still consumes headingOverlayLabel when timing collapses (zero unconnected pad crash)
        const untimedWithHd = buildSceneFilterStages({
            ...makeSceneFilterCtx({ ...timedDraft, scenes: [{ id: "scene-1", title: "Hook", duration: 4, headingEnd: 6 }] }, { duration: 4 }),
            headingOverlayLabel: "hd_u0_0",
        });
        expect(untimedWithHd.filters.some((f) => f.includes("[v_chr_0][hd_u0_0]overlay=0:0:"))).toBe(true);

        // carryOutroAudio: false forces EOF de-click even when draft has outroAudioCarry enabled and fadeOut is off
        const noCarryStage = buildSceneFilterStages({
            ...makeSceneFilterCtx({ ...timedDraft, enableOutro: true, outroAudioCarry: true, scenes: [{ id: "scene-1", title: "Hook", duration: 10, fadeOut: false }] }, { duration: 10 }),
            carryOutroAudio: false,
        });
        expect(noCarryStage.filters.some((f) => f.includes("afade=t=out:st=9.985:d=0.015:curve=hsin"))).toBe(true);

        // Emblem Frame-0 resting dot guard + chronological LTR/RTL sheen precedence
        const gmZero = buildGlobalMotionFilters("v_cat", {
            emblem: { inputIdx: 5, meta: { x: 100, y: 100, cellW: 64, cellH: 64, cols: 8, frameCount: 16, fps: 30, cueDuration: 0.5, cues: [0] } },
            wordmark: {
                inputIdx: 6,
                meta: {
                    x: 100, y: 100, cellW: 64, cellH: 64, cols: 8, frameCount: 40, fps: 30,
                    enableWipe: false, wipeFrames: 0, restIndex: 0, sheenStartIndex: 1, sheenFrames: 10, sheenDuration: 0.5,
                    sheenCues: [1.0], rtlSheenStartIndex: 11, rtlSheenCues: [1.1],
                },
            },
            mainDuration: 10,
            hasOutro: false,
            fpsRatio: "30",
            frameCount: 300,
        });
        expect(gmZero.filters.some((f) => f.includes("gte(t,0.005)*lt(t,0.500)"))).toBe(true);
        const wmFilter = gmZero.filters.find((f) => f.includes("sendcmd") || f.includes("select=")) ?? gmZero.filters.join(" ");
        expect(wmFilter.indexOf("gte(t,1.100)")).toBeGreaterThan(-1);
        expect(wmFilter.indexOf("gte(t,1.100)")).toBeLessThan(wmFilter.indexOf("gte(t,1.000)"));

        // CUT transition omits fade chain while using half-open enable='gte(t,...)*lt(t,...)'
        const cutFilters = buildHeadingOverlayFilters(
            "v_base_0",
            "hd_u0_0",
            "v_hd_0",
            0,
            { isTimed: true, hasCustomStart: true, hasCustomEnd: true, start: 1, end: 5, style: "cut", inDur: 0, outDur: 0 },
            "30",
            30,
            300
        );
        expect(cutFilters).toEqual([
            "[v_base_0][hd_u0_0]overlay=x=0:y=0:enable='gte(t,1.0000)*lt(t,5.0000)':format=auto:alpha=straight:eof_action=repeat:repeatlast=1,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,settb=1/120000[v_hd_0]",
        ]);
    });

    it("guards multi-pass loop audio pad allocation, wordmark sheen bounds, and HDR->SDR ingest tonemapping", () => {
        expect(shouldAllocateLoopAudioPad({ hasAudio: true, exportAudioVol: 0, sceneMuted: false, carryOutroFromThisScene: false })).toBe(false);
        expect(shouldAllocateLoopAudioPad({ hasAudio: true, exportAudioVol: 1, sceneMuted: true, carryOutroFromThisScene: false })).toBe(false);
        expect(shouldAllocateLoopAudioPad({ hasAudio: false, exportAudioVol: 1, sceneMuted: false, carryOutroFromThisScene: false })).toBe(false);
        expect(shouldAllocateLoopAudioPad({ hasAudio: true, exportAudioVol: 1, sceneMuted: false, carryOutroFromThisScene: true })).toBe(false);
        expect(shouldAllocateLoopAudioPad({ hasAudio: true, exportAudioVol: 0.8, sceneMuted: false, carryOutroFromThisScene: false })).toBe(true);

        const baseWm = {
            x: 100, y: 100, cellW: 64, cellH: 64, cols: 8, frameCount: 25, fps: 30,
            restIndex: 0, wipeFrames: 0, sheenFrames: 10, sheenDuration: 0.5,
            sheenStartIndex: 1, rtlSheenStartIndex: 11, sheenCues: [1.0], rtlSheenCues: [],
        };
        expect(isValidWordmarkMeta(baseWm)).toBe(true);
        expect(isValidWordmarkMeta({ ...baseWm, sheenStartIndex: 16 })).toBe(false); // 16 + 10 > 25
        expect(isValidWordmarkMeta({ ...baseWm, rtlSheenStartIndex: 20 })).toBe(false); // 20 + 10 > 25
        expect(isValidWordmarkMeta({ ...baseWm, sheenStartIndex: -1 })).toBe(false);
        expect(isValidWordmarkMeta({ ...baseWm, sheenFrames: 0, sheenStartIndex: 25 })).toBe(true);
        expect(isValidWordmarkMeta({ ...baseWm, sheenFrames: 0, sheenStartIndex: 26 })).toBe(false);

        const hdrArgs = buildIngestFfmpegArgs({
            inputPath: "/tmp/hdr.mov",
            outputPath: "/tmp/out.mp4",
            stripEditList: false,
            isMkv: false,
            startTime: 0,
            canCopyVideo: false,
            rawVideoCodec: "hevc",
            isHdr: true,
            copyAudio: true,
            inlineAudioSidecar: false,
        });
        expect(hdrArgs.join(" ")).toContain("tonemap=hable");
        expect(hdrArgs.join(" ")).toContain("zscale=p=bt709:t=bt709:m=bt709:r=tv");
    });

    it("emits sub-frame atrim=end_sample before apad when audioEndSamples < sampleCount and skips it for Outro carry", () => {
        const draft = createDefaultVideoDraft();
        draft.aspectRatio = "9:16";
        draft.scenes = [{ id: "scene-1", title: "Hook", duration: 4, fadeOut: false }];
        const sampleCount = 192_000;
        const audioEndSamples = 191_000;

        const trimmedStage = buildSceneFilterStages({
            ...makeSceneFilterCtx(draft, { duration: 4 }),
            sampleCount,
            audioEndSamples,
            carryOutroAudio: false,
        });
        const trimmedAudio = trimmedStage.filters.find((f) => f.endsWith("[a_sc_0]")) ?? "";
        const trimIdx = trimmedAudio.indexOf(`atrim=end_sample=${audioEndSamples}`);
        const padIdx = trimmedAudio.indexOf(`apad=whole_len=${sampleCount}`);
        expect(trimIdx).toBeGreaterThan(-1);
        expect(padIdx).toBeGreaterThan(trimIdx);

        const carryStage = buildSceneFilterStages({
            ...makeSceneFilterCtx({ ...draft, enableOutro: true, outroAudioCarry: true }, { duration: 4 }),
            sampleCount,
            audioEndSamples,
            carryOutroAudio: true,
        });
        const carryAudio = carryStage.filters.find((f) => f.endsWith("[a_sc_0]")) ?? "";
        expect(carryAudio).not.toContain(`atrim=end_sample=${audioEndSamples}`);

        const fullStage = buildSceneFilterStages({
            ...makeSceneFilterCtx(draft, { duration: 4 }),
            sampleCount,
            carryOutroAudio: false,
        });
        const fullAudio = fullStage.filters.find((f) => f.endsWith("[a_sc_0]")) ?? "";
        expect(fullAudio).not.toContain(`atrim=end_sample=${audioEndSamples}`);
        expect(fullAudio).toContain(`apad=whole_len=${sampleCount},atrim=end_sample=${sampleCount}`);
    });

    it("classifies resolution tiers, resolves CAS + pre-denoise presets, and gates FFmpeg sharpen filters per scene", () => {
        expect(classifyVideoResolutionTier(1920, 1080)).toBe("1080p");
        expect(classifyVideoResolutionTier(1080, 1920)).toBe("1080p");
        expect(classifyVideoResolutionTier(3840, 2160)).toBe("4k");
        expect(classifyVideoResolutionTier(2560, 1440)).toBe("4k");
        expect(classifyVideoResolutionTier(1280, 720)).toBe("720p");
        expect(classifyVideoResolutionTier(640, 480)).toBe("sd");
        expect(classifyVideoResolutionTier(undefined, 1080)).toBe("unknown");

        const offDraft = { ...createDefaultVideoDraft(), gradeSharpenMode: "off" as const };
        expect(resolveVideoSharpen(offDraft, 1280, 720)).toMatchObject({ isActive: false, pct: 0, casStrength: 0, denoiseFilter: null });

        const autoDraft = { ...createDefaultVideoDraft(), gradeSharpenMode: "auto" as const };
        expect(resolveVideoSharpen(autoDraft, 3840, 2160)).toMatchObject({ isActive: false, tier: "4k", pct: 0, denoiseFilter: null });
        expect(resolveVideoSharpen(autoDraft, 1920, 1080)).toMatchObject({ isActive: true, tier: "1080p", pct: 22, casStrength: 0.22, denoiseFilter: null });
        expect(resolveVideoSharpen(autoDraft, 1280, 720)).toMatchObject({ isActive: true, tier: "720p", pct: 35, casStrength: 0.35, denoiseFilter: "hqdn3d=1.2:1.2:3:3" });
        expect(resolveVideoSharpen(autoDraft, 640, 480)).toMatchObject({ isActive: true, tier: "sd", pct: 45, casStrength: 0.45, denoiseFilter: "hqdn3d=2.0:1.5:4:4" });

        const customDraft = { ...createDefaultVideoDraft(), gradeSharpenMode: "custom" as const, gradeSharpen: 95 };
        expect(resolveVideoSharpen(customDraft, 1280, 720)).toMatchObject({ isActive: true, pct: 60, casStrength: 0.6, denoiseFilter: "hqdn3d=1.2:1.2:3:3" });
        expect(resolveVideoSharpen(customDraft, 1920, 1080)).toMatchObject({ isActive: true, pct: 60, casStrength: 0.6, denoiseFilter: null });
        expect(resolveVideoSharpen({ ...customDraft, gradeSharpen: 0 }, 1280, 720)).toMatchObject({ isActive: false, pct: 0 });

        // hasLowResVideoClip detects both low-res Master AND 4K Master + 720p custom angle card
        const base4k = {
            sourceMediaInfo: { width: 3840, height: 2160, exactFps: 30, nominalFps: 30, fpsNum: 30, fpsDen: 1, isHdr: false, hasAudio: true },
            scenes: [{ id: "s1", title: "Hook", duration: 4 }],
        };
        expect(hasLowResVideoClip(base4k)).toBe(false);
        expect(hasLowResVideoClip({
            ...base4k,
            scenes: [...base4k.scenes, { id: "s2", title: "Angle", duration: 5, mediaUrl: "/a.mp4", mediaType: "video" as const, mediaWidth: 1280, mediaHeight: 720 }],
        })).toBe(true);
        expect(hasLowResVideoClip({
            ...base4k,
            sourceMediaInfo: { ...base4k.sourceMediaInfo, width: 1920, height: 1080 },
        })).toBe(true);

        // FFmpeg stage checks: OFF & 4K auto emit zero sharpen/denoise
        const offJoined = buildSceneFilterStages(makeSceneFilterCtx(offDraft, { srcWidth: 1280, srcHeight: 720 })).filters.join(" ");
        expect(offJoined).not.toContain("cas=");
        expect(offJoined).not.toContain("hqdn3d=");

        const auto4kJoined = buildSceneFilterStages(makeSceneFilterCtx(autoDraft, { srcWidth: 3840, srcHeight: 2160 })).filters.join(" ");
        expect(auto4kJoined).not.toContain("cas=");
        expect(auto4kJoined).not.toContain("hqdn3d=");

        // 1080p auto: post-scale cas=0.22 before fade & overlay, zero denoise
        const auto1080Filters = buildSceneFilterStages(makeSceneFilterCtx(autoDraft, { srcWidth: 1920, srcHeight: 1080 })).filters;
        const auto1080Joined = auto1080Filters.join(" ");
        expect(auto1080Joined).not.toContain("hqdn3d=");
        expect(auto1080Joined).toContain("[v_base_0]cas=strength=0.22[v_shp_0]");
        expect(auto1080Joined).not.toContain("],cas=");
        const casIdx = auto1080Joined.indexOf("cas=strength=0.22[v_shp_0]");
        const ovIdx = auto1080Joined.indexOf("[ov_u0_0]overlay=");
        expect(casIdx).toBeGreaterThan(-1);
        expect(ovIdx).toBeGreaterThan(casIdx);

        // 720p auto with dynamic 4:5 zoom: pre-scale hqdn3d AND post-scale cas=0.35
        const dyn720 = {
            ...autoDraft,
            aspectRatio: "4:5" as const,
            keyframes: [
                { id: "k1", time: 0, zoom: 0, posX: 50, posY: 50, easing: "smooth" as const },
                { id: "k2", time: 4, zoom: 120, posX: 50, posY: 50, easing: "smooth" as const },
            ],
        };
        const auto720Joined = buildSceneFilterStages(makeSceneFilterCtx(dyn720, { srcWidth: 1280, srcHeight: 720, is45: true, width: 1080, height: 1350 })).filters.join(" ");
        const denoiseIdx = auto720Joined.indexOf("hqdn3d=1.2:1.2:3:3");
        const scaleIdx = auto720Joined.indexOf("eval=frame");
        const cas720Idx = auto720Joined.indexOf("cas=strength=0.35[v_shp_0]");
        expect(denoiseIdx).toBeGreaterThan(-1);
        expect(scaleIdx).toBeGreaterThan(denoiseIdx);
        expect(cas720Idx).toBeGreaterThan(scaleIdx);

        // Still images never receive cas or hqdn3d
        const imgJoined = buildSceneFilterStages(makeSceneFilterCtx(autoDraft, { srcWidth: 640, srcHeight: 480, isImage: true })).filters.join(" ");
        expect(imgJoined).not.toContain("cas=");
        expect(imgJoined).not.toContain("hqdn3d=");
    });

    it("computes analytical per-frame scaled dims inside dynamic-zoom crop expressions (zero stale iw/ih)", () => {
        const draft45 = createDefaultVideoDraft();
        draft45.aspectRatio = "4:5";
        draft45.keyframes = [
            { id: "k1", time: 0, zoom: 100, posX: 67, posY: 100, panY: 30, easing: "smooth" },
            { id: "k2", time: 4, zoom: 150, posX: 67, posY: 100, panY: 30, easing: "smooth" },
        ];
        const stage45 = buildSceneFilterStages(makeSceneFilterCtx(draft45, {
            srcWidth: 1920,
            srcHeight: 1080,
            is45: true,
            width: 1080,
            height: 1350,
            duration: 5,
        })).filters.join("\n");
        expect(stage45).toContain("scale=w='max(1080,ceil(2400.0000*");
        expect(stage45).toContain("h='max(1350,ceil(1350.0000*");
        expect(stage45).toContain(":eval=frame:flags=lanczos,crop=1080:1350:x='max(0,(max(1080,ceil(2400.0000*");
        expect(stage45).not.toMatch(/crop=1080:1350:[^,\n]*\b(iw|ih)\b/);

        const draft916 = createDefaultVideoDraft();
        draft916.aspectRatio = "9:16";
        draft916.keyframes = [
            { id: "k1", time: 0, zoom: 100, posX: 67, posY: 100, panY: 50, easing: "smooth" },
            { id: "k2", time: 4, zoom: 140, posX: 25, posY: 100, panY: 50, easing: "smooth" },
        ];
        const stage916 = buildSceneFilterStages(makeSceneFilterCtx(draft916, {
            srcWidth: 1920,
            srcHeight: 1080,
            is45: false,
            width: 1080,
            height: 1920,
            duration: 5,
        })).filters.join("\n");
        expect(stage916).toContain("scale=w='max(1080,ceil(3413.3333*");
        expect(stage916).toContain("h='max(1920,ceil(1920.0000*");
        expect(stage916).toContain(":eval=frame:flags=lanczos,crop=1080:1920:x='max(0,(max(1080,ceil(3413.3333*");
        expect(stage916).not.toMatch(/crop=1080:1920:[^,\n]*\b(iw|ih)\b/);
    });

    it("B24, B25 & B27: pre-crop sharpen classification, pre-normalized loop tpad, dual-speaker ASS reset, and hidden custom-scene styling isolation", () => {
        // B24: 4K video cropped down to 1080p height must classify sharpen/denoise from pre-crop native 3840x2160
        const cropped4k = createDefaultVideoDraft();
        cropped4k.gradeSharpenMode = "auto";
        const stageCropped4k = buildSceneFilterStages(makeSceneFilterCtx(cropped4k, {
            srcWidth: 3840,
            srcHeight: 2160,
            srcCrop: { x: 0, y: 540, width: 3840, height: 1080 },
            is45: true,
            width: 1080,
            height: 1350,
            duration: 4,
        })).filters.join("\n");
        expect(stageCropped4k).not.toContain("cas=");
        expect(stageCropped4k).not.toContain("hqdn3d=");

        // B25: videoInputPreNormalizedFps adds safety tpad before exact frame trim
        const loopStage = buildSceneFilterStages(makeSceneFilterCtx(createDefaultVideoDraft(), {
            videoInputPreNormalizedFps: true,
            frameCount: 120,
            duration: 4,
        })).filters.join("\n");
        expect(loopStage).toContain("tpad=stop_mode=clone:stop_duration=0.25,trim=end_frame=120");

        // B27: dual-speaker ASS line 2 resets with \r after Urdu line 1
        const dualDraft = createDefaultVideoDraft();
        dualDraft.subtitleFont = "plus-jakarta";
        dualDraft.subtitles = [{ id: "d1", start: 0, end: 3, text: "- پاکستان زندہ باد\n- English reply" }];
        const dualScenes = [{ id: "s1", title: "Hook", duration: 4 }];
        const ass = buildAssSubtitles(dualDraft, dualScenes, getSceneBoundaries(dualScenes), 1080, 1350, true, false, 10);
        expect(ass).toMatch(/\\N\{\\r[^}]*\}- English reply/);

        // B27: hidden unlinked custom Urdu/translated scene does not contaminate Master track checks, while linked hidden scene does
        const hiddenUnlinked = [
            { id: "s0", title: "Hook", duration: 4, hidden: true, mediaType: "video" as const, mediaUrl: "/h.mp4", subtitles: [{ id: "u1", start: 0, end: 2, text: "اردو", translation: "Urdu" }] },
            { id: "s1", title: "Story", duration: 6 },
        ];
        expect(hasUrduScriptInSubtitles([], hiddenUnlinked, "primary")).toBe(false);
        expect(hasTranslationsInSubtitles([], hiddenUnlinked, "primary")).toBe(false);

        const hiddenLinked = [
            hiddenUnlinked[0]!,
            { id: "s1", title: "ReHook", duration: 4, hookSourceSceneId: "s0" },
        ];
        expect(hasUrduScriptInSubtitles([], hiddenLinked, "primary")).toBe(true);
        expect(hasTranslationsInSubtitles([], hiddenLinked, "primary")).toBe(true);
    });

    it("R2-0: tags HDR ingest/proxy transcodes as BT.709 TV and subdivides continuous >24s speech spans", () => {
        const hdrIngest = buildIngestFfmpegArgs({
            inputPath: "in.mov", outputPath: "out.mp4", stripEditList: false, syncAudioFilter: false,
            isMkv: false, startTime: 0, canCopyVideo: false, rawVideoCodec: "hevc", isHdr: true,
            copyAudio: true, inlineAudioSidecar: false,
        });
        expect(hdrIngest).toContain("-colorspace");
        expect(hdrIngest).toContain("bt709");
        expect(hdrIngest).toContain("-color_trc");
        expect(hdrIngest).toContain("-color_range");
        expect(hdrIngest).toContain("tv");

        const hdrProxy = buildPreviewProxyFfmpegArgs("in.mp4", "proxy.mp4", 30, true, true);
        expect(hdrProxy.some((a) => a.includes("tonemap=hable"))).toBe(true);
        expect(hdrProxy).toContain("-colorspace");
        expect(hdrProxy).toContain("bt709");

        const sdrProxy = buildPreviewProxyFfmpegArgs("in.mp4", "proxy.mp4", 30, true, false);
        expect(sdrProxy.some((a) => a.includes("tonemap=hable"))).toBe(false);

        const chunks = buildSpeechChunksFromSilence([], 60);
        expect(chunks.length).toBeGreaterThanOrEqual(3);
        for (const ch of chunks) {
            expect(ch.end - ch.start).toBeLessThanOrEqual(24.8);
        }
    });
});
