import JSZip from "jszip";
import {
    type VideoDraft, type VideoAspectRatio, EXPORT_MAX_SCENE_DURATION_SEC, getDefaultVideoFraming, getVideoHeadingOffsetY, getVideoHeadingPreset, getVideoHeadingScrim, interpolateKeyframe,
    isSharedReHookScene, getOutroSheenTime, downloadBlob, rationalToFloat, resolveEffectiveSceneMedia, resolveExportRationalFps,
    resolveQuantizedExportTimeline, resolveRationalFps, resolveSceneHeadingTiming,
} from "@/types/news";
import { VIDEO_FORMAT_CONFIGS } from "@/config/omnichannel";
import { VideoCard, type VideoExportMotionMask } from "@/components/templates/VideoCard/index";
import { compute45FrameLayout, getInitialMediaAspect, shouldHide45HeadingScrim } from "@/components/templates/VideoCard/videoCardGeometry";
import { sanitize, getAnchorKeyword } from "./textUtils";
import { createDomCaptureSession } from "./domCaptureSession";
import { assertNotAborted, setExportStatus, type ExportStatusCallback } from "./exportStatus";
import { postFormDataNdjson } from "./ndjsonStream";
import {
    measureMotionAnchorsFromDom,
    renderEmblemSpriteSheet,
    renderSlashSprite,
    renderWordmarkSpriteSheet,
    resolveExportMotionFlags,
    type ExportMotionManifest,
    type MeasuredMotionAnchors,
} from "./exportMotionSprites";

const formatMb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

interface ExportStreamResult {
    downloadUrl: string;
    sizeBytes?: number;
}

/** Uploads export FormData via shared XHR NDJSON streamer and returns the finished MP4 download URL. */
const postExportWithProgress = async (
    formData: FormData,
    onStatus: ExportStatusCallback,
    signal?: AbortSignal
): Promise<ExportStreamResult> => {
    let result: ExportStreamResult | null = null;
    await postFormDataNdjson<{
        stage?: string; percent?: number; speed?: string; etaSec?: number;
        downloadUrl?: string; sizeBytes?: number; error?: string;
    }>("/api/video/export", formData, {
        signal,
        abortMessage: "Export cancelled",
        networkErrorMessage: "Network error during MP4 export",
        onUploadProgress: (loaded, total) => {
            const pct = Math.min(20, Math.round(14 + (loaded / total) * 6));
            setExportStatus(onStatus, {
                status: "Uploading export assets to studio server...",
                percent: pct,
                detail: total > 1048576 ? `${formatMb(loaded)} / ${formatMb(total)}` : null,
            });
        },
        onEvent: (evt) => {
            if (evt.stage) {
                const detail = [evt.speed, typeof evt.etaSec === "number" && evt.etaSec > 0 ? `~${evt.etaSec}s left` : ""].filter(Boolean).join(" · ") || null;
                setExportStatus(onStatus, { status: evt.stage, percent: typeof evt.percent === "number" ? evt.percent : undefined, detail });
            }
            if (evt.downloadUrl) result = { downloadUrl: evt.downloadUrl, sizeBytes: evt.sizeBytes };
        },
    });
    if (!result) throw new Error("Export completed without download URL");
    return result;
};

/** Streams the finished MP4 with real byte-level download progress (crucial for mobile Wi-Fi downloads). */
const downloadMp4WithProgress = async (
    downloadUrl: string,
    expectedBytes: number | undefined,
    onStatus: ExportStatusCallback,
    signal?: AbortSignal
): Promise<Blob> => {
    const res = await fetch(downloadUrl, { signal, cache: "no-store" });
    if (!res.ok) throw new Error(`Failed to download finished MP4 (${res.status})`);
    const totalBytes = Number(res.headers.get("content-length") || expectedBytes || 0);
    if (!res.body || !Number.isFinite(totalBytes) || totalBytes <= 0) {
        return res.blob();
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    let lastPct = -1;
    let completed = false;
    try {
        while (true) {
            assertNotAborted(signal);
            const { done, value } = await reader.read();
            if (done) { completed = true; break; }
            if (value) {
                chunks.push(value.buffer instanceof ArrayBuffer ? (value as Uint8Array<ArrayBuffer>) : new Uint8Array(value));
                received += value.byteLength;
                const dlPct = Math.min(99, Math.round(95 + (received / totalBytes) * 4));
                if (dlPct !== lastPct) {
                    lastPct = dlPct;
                    setExportStatus(onStatus, {
                        status: "Downloading broadcast MP4...",
                        percent: dlPct,
                        detail: `${formatMb(received)} / ${formatMb(totalBytes)}`,
                    });
                }
            }
        }
    } finally {
        if (!completed) await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    return new Blob(chunks, { type: "video/mp4" });
};

/** Exports transparent PNG overlays for TikTok 9:16, 4:5, and 16:9 canvases (`pixelRatio: 1`, cached fonts). */
export const runVideoOverlayExport = async (
    draft: VideoDraft,
    onStatus: ExportStatusCallback,
    signal?: AbortSignal
) => {
    setExportStatus(onStatus, { status: "Initialising Institutional Overlay Pipeline...", percent: 2 });
    const aspectRatios: VideoAspectRatio[] = ["9:16", "4:5", "16:9"];
    const zip = new JSZip();

    assertNotAborted(signal);
        const anchorKW = getAnchorKeyword(draft.headline || draft.category || "video");
        zip.file("seo-metadata.txt", `THE PAKISTAN EDIT - VIDEO OVERLAY BUNDLE\n\nANCHOR: ${anchorKW}\nCATEGORY: ${draft.category}\nTAG: the-pakistan-edit-video`);

        const session = await createDomCaptureSession({ transparent: true, signal });
        try {
            for (let i = 0; i < aspectRatios.length; i++) {
                assertNotAborted(signal);
                const aspectRatio = aspectRatios[i]!;
                const format = VIDEO_FORMAT_CONFIGS[aspectRatio];
                setExportStatus(onStatus, {
                    status: `Rendering ${format.label} Overlay...`,
                    percent: Math.round((i / aspectRatios.length) * 85) + 5,
                    detail: `${i + 1} / ${aspectRatios.length} formats`,
                });

                const blob = await session.capture(
                    <VideoCard draft={{ ...draft, aspectRatio }} overlayOnly={true} />,
                    {
                        width: format.width,
                        height: format.height,
                        pixelRatio: 1,
                        quality: 1,
                        backgroundColor: "transparent",
                        skipAutoScale: true,
                        timeoutMessage: `Overlay render timed out for ${format.label}.`,
                    },
                    signal
                );
                assertNotAborted(signal);
                if (!blob || blob.size === 0) throw new Error(`Overlay render failed for ${format.label}.`);
                zip.file(`overlay_tiktok_${aspectRatio.replace(":", "x")}_${format.width}x${format.height}_${sanitize(anchorKW)}.png`, blob);
            }
        } finally {
            session.dispose();
        }

        assertNotAborted(signal);
        setExportStatus(onStatus, { status: "Generating ZIP Archive...", percent: 94 });
        const zipBlob = await zip.generateAsync({ type: "blob" });
        assertNotAborted(signal);
        downloadBlob(zipBlob, `tpe-video-overlays-${anchorKW}.zip`);
        setExportStatus(onStatus, { status: "Overlays exported successfully!", percent: 100 }, 1500);
};

/** Exports a broadcast-grade H.264 / 48kHz AAC MP4 via native server-side FFmpeg compositing with live progress & brand motion. */
export const runVideoMP4Export = async (
    draft: VideoDraft,
    onStatus: ExportStatusCallback,
    signal?: AbortSignal
) => {
    const { width, height } = VIDEO_FORMAT_CONFIGS[draft.aspectRatio] ?? VIDEO_FORMAT_CONFIGS["9:16"];
    const exportFps = resolveExportRationalFps(resolveRationalFps(draft));
    const targetFps = rationalToFloat(exportFps);
    const {
        quantizedScenes: scenes,
        bounds: sceneBounds,
        totalDuration: outroStart,
        exportDraft: rippledDraft,
    } = resolveQuantizedExportTimeline(draft, exportFps, EXPORT_MAX_SCENE_DURATION_SEC);
    const headingPreset = getVideoHeadingPreset(rippledDraft, rippledDraft.aspectRatio);
    const headingOffsetY = getVideoHeadingOffsetY(rippledDraft, rippledDraft.aspectRatio);
    const headingScrim = getVideoHeadingScrim(rippledDraft);
    const motionFlags = resolveExportMotionFlags(rippledDraft);

    assertNotAborted(signal);
    setExportStatus(onStatus, { status: "Preparing broadcast MP4 export...", percent: 2 });
    if (!draft.videoUrl?.includes("/api/video/ingest")) {
        throw new Error(
            draft.videoUrl?.startsWith("blob:")
                ? "Final MP4 compositing requires the local FFmpeg studio server — use PNG Overlays (.ZIP) or run locally for MP4 export."
                : "Please upload a video clip first so FFmpeg can composite the stream."
        );
    }
    if (scenes.length === 0 && !draft.enableOutro) throw new Error("Add at least one scene before exporting.");

    const formData = new FormData();
    const exportDraft = { ...rippledDraft, sourceFrameIndex: undefined, sourceKeyframeTimes: undefined };
    formData.append("draft", JSON.stringify(exportDraft));

    const mainMask: VideoExportMotionMask | undefined =
        motionFlags.animateEmblem || motionFlags.animateWordmark || motionFlags.animateSlashes
            ? { hideDot: motionFlags.animateEmblem, hideWordmark: motionFlags.animateWordmark, hideSlashes: motionFlags.animateSlashes }
            : undefined;
    const outroMask: VideoExportMotionMask | undefined =
        motionFlags.animateOutroEmblem || motionFlags.animateOutroWordmark
            ? { hideDot: motionFlags.animateOutroEmblem, hideWordmark: motionFlags.animateOutroWordmark }
            : undefined;

    let mainAnchors: MeasuredMotionAnchors | null = null;
    let outroAnchors: MeasuredMotionAnchors | null = null;

        const session = await createDomCaptureSession({ fallbackToBody: true, transparent: true, signal });
        const captureOverlay = async (
            overrideDraft: VideoDraft,
            currentTime: number,
            mask?: VideoExportMotionMask,
            onAfterReady?: (rootEl: HTMLElement) => void,
            overlaySceneIndex?: number
        ): Promise<Blob> => {
            const blob = await session.capture(
                <VideoCard draft={overrideDraft} overlayOnly={true} overlaySceneIndex={overlaySceneIndex} currentTime={currentTime} exportMotionMask={mask} />,
                {
                    width, height, pixelRatio: 1, backgroundColor: "transparent",
                    skipAutoScale: true, timeoutMessage: "Scene overlay render timed out after 8s.",
                    onAfterReady,
                },
                signal
            );
            assertNotAborted(signal);
            if (!blob || blob.size === 0) throw new Error("Scene overlay render failed — DOM fonts not loaded.");
            return blob;
        };

        try {
            const overlayIndexByKey = new Map<string, number>();
            const overlayMap: number[] = [];
            let uniqueOverlayCount = 0;
            const headingOverlayIndexByKey = new Map<string, number>();
            const headingOverlayMap: number[] = [];
            let uniqueHeadingCount = 0;
            const totalStaticSteps = scenes.length + (draft.enableOutro ? 1 : 0);
            for (let i = 0; i < scenes.length; i++) {
                assertNotAborted(signal);
                const s = scenes[i]!;
                const textScene = isSharedReHookScene(scenes, i) ? scenes[0]! : s;
                const resolvedSource = s.sourceName || draft.sourceName || "";
                const resolvedCredit = s.creditName || draft.creditName || "";
                const sceneStart = sceneBounds[i]!.start;
                const effMedia = resolveEffectiveSceneMedia(scenes, s);
                const is45Export = rippledDraft.aspectRatio === "4:5";
                const sceneLayout45 = is45Export ? compute45FrameLayout(
                    { width, height },
                    getInitialMediaAspect(effMedia.mediaUrl ? { ...rippledDraft, cropBlackBars: false } : rippledDraft),
                    rippledDraft.keyframes?.length ? interpolateKeyframe(rippledDraft.keyframes, sceneStart, getDefaultVideoFraming(rippledDraft, "4:5")) : getDefaultVideoFraming(rippledDraft, "4:5")
                ) : null;
                const sceneTopScrimHidden = is45Export && rippledDraft.enableAmbientBlur !== false && (sceneLayout45?.topY ?? 0) > 2;
                const sceneHeadingScrimHidden = shouldHide45HeadingScrim(
                    is45Export, headingScrim, headingPreset, headingOffsetY,
                    sceneLayout45?.topY ?? 0, sceneLayout45?.botInset ?? 0
                );
                const headingTiming = resolveSceneHeadingTiming(s);
                const hasHeadingCopy = Boolean((textScene.title || "").trim() || (textScene.subtitle || "").trim());
                const splitHeading = headingTiming.isTimed && hasHeadingCopy;

                const cacheKey = splitHeading
                    ? JSON.stringify(["chrome", resolvedSource, resolvedCredit, draft.category || "", sceneTopScrimHidden])
                    : JSON.stringify([
                        textScene.title || "", textScene.subtitle || "", resolvedSource, resolvedCredit,
                        draft.category || "", headingPreset, headingOffsetY, headingScrim, sceneTopScrimHidden, sceneHeadingScrimHidden,
                    ]);
                let uniqueIdx = overlayIndexByKey.get(cacheKey);
                if (uniqueIdx === undefined) {
                    const pct = Math.round(((i + 1) / Math.max(1, totalStaticSteps)) * 10) + 2;
                    setExportStatus(onStatus, {
                        status: "Rendering scene overlays...",
                        percent: pct,
                        detail: `Scene ${i + 1} / ${scenes.length}`,
                    });
                    const ovBlob = await captureOverlay(
                        { ...rippledDraft, headline: textScene.title, subtitle: textScene.subtitle, sourceName: resolvedSource, creditName: resolvedCredit },
                        sceneStart,
                        splitHeading ? { ...mainMask, hideHeading: true } : mainMask,
                        !mainAnchors && mainMask ? (el) => { mainAnchors = measureMotionAnchorsFromDom(el); } : undefined,
                        i
                    );
                    assertNotAborted(signal);
                    uniqueIdx = uniqueOverlayCount++;
                    overlayIndexByKey.set(cacheKey, uniqueIdx);
                    formData.append(`overlay_u${uniqueIdx}`, ovBlob, `overlay_u${uniqueIdx}.png`);
                }
                overlayMap.push(uniqueIdx);

                if (splitHeading) {
                    const hdKey = JSON.stringify(["heading", textScene.title || "", textScene.subtitle || "", headingPreset, headingOffsetY, headingScrim, sceneHeadingScrimHidden]);
                    let hIdx = headingOverlayIndexByKey.get(hdKey);
                    if (hIdx === undefined) {
                        const hdBlob = await captureOverlay(
                            { ...rippledDraft, headline: textScene.title, subtitle: textScene.subtitle, sourceName: resolvedSource, creditName: resolvedCredit },
                            sceneStart,
                            { ...mainMask, headingOnly: true },
                            undefined,
                            i
                        );
                        assertNotAborted(signal);
                        hIdx = uniqueHeadingCount++;
                        headingOverlayIndexByKey.set(hdKey, hIdx);
                        formData.append(`headingOverlay_u${hIdx}`, hdBlob, `headingOverlay_u${hIdx}.png`);
                    }
                    headingOverlayMap.push(hIdx);
                } else {
                    headingOverlayMap.push(-1);
                }

                if (effMedia.mediaUrl && !effMedia.mediaUrl.startsWith("/api/video/ingest")) {
                    const fetchUrl = effMedia.mediaUrl.startsWith("data:") || effMedia.mediaUrl.startsWith("blob:") || effMedia.mediaUrl.startsWith("/")
                        ? effMedia.mediaUrl
                        : /^https?:\/\//i.test(effMedia.mediaUrl)
                            ? `/api/proxy/asset?url=${encodeURIComponent(effMedia.mediaUrl)}`
                            : null;
                    if (fetchUrl) {
                        const mediaRes = await fetch(fetchUrl, { signal });
                        if (!mediaRes.ok) throw new Error(`Failed to read scene ${i + 1} media (${mediaRes.status}).`);
                        const mediaBlob = await mediaRes.blob();
                        if (mediaBlob.size === 0) throw new Error(`Scene ${i + 1} media is empty.`);
                        formData.append(`sceneMedia_${i}`, mediaBlob, `scene_${i}`);
                    }
                }
            }
            formData.append("overlayMap", JSON.stringify(overlayMap));
            if (headingOverlayMap.some((idx) => idx >= 0)) {
                formData.append("headingOverlayMap", JSON.stringify(headingOverlayMap));
            }

            if (draft.enableOutro) {
                assertNotAborted(signal);
                setExportStatus(onStatus, { status: "Rendering branded outro card...", percent: 12 });
                const outroBlob = await captureOverlay(
                    { ...rippledDraft, scenes: [], enableOutro: true },
                    outroStart,
                    outroMask,
                    outroMask ? (el) => { outroAnchors = measureMotionAnchorsFromDom(el); } : undefined
                );
                assertNotAborted(signal);
                formData.append("outroOverlay", outroBlob, "outro.png");
            }
        } finally {
            session.dispose();
        }

        // Render compact GPU-canvas brand motion sprites (< 40 KB total, < 35ms)
        const manifest: ExportMotionManifest = {};
        const logoCfg = {
            enableLogo: draft.enableLogo !== false,
            enableWordmark: draft.motionWordmark !== false,
            starCues: motionFlags.starCues,
            sheenCues: motionFlags.sheenCues,
            morphDuration: draft.starMorphDuration,
            holdDuration: draft.starHoldDuration,
            starScale: draft.starScale,
            spinMode: draft.starSpinMode,
            sequence: draft.starSequence,
            holdFeel: draft.starHoldFeel,
        };

        if (mainAnchors || outroAnchors) {
            setExportStatus(onStatus, { status: "Rendering brand motion sprites...", percent: 14 });
            const outroSheenDir = draft.outroSheenDirection ?? draft.sheenDirection ?? "ltr";
            const outroSheenCues = draft.outroSheen !== false ? [{ id: "outro-sheen", time: getOutroSheenTime(logoCfg), direction: outroSheenDir }] : [];
            const [emblemRes, wordmarkRes, slashRes, outroEmblemRes, outroWordmarkRes] = await Promise.all([
                mainAnchors && motionFlags.animateEmblem ? renderEmblemSpriteSheet(logoCfg, mainAnchors, targetFps, motionFlags.starCues) : null,
                mainAnchors && motionFlags.animateWordmark ? renderWordmarkSpriteSheet(mainAnchors, targetFps, { enableWipe: motionFlags.animateWipe, sheenCues: motionFlags.sheenCues, sheenDirection: draft.sheenDirection }) : null,
                mainAnchors && motionFlags.animateSlashes ? renderSlashSprite(mainAnchors) : null,
                outroAnchors && motionFlags.animateOutroEmblem ? renderEmblemSpriteSheet(logoCfg, outroAnchors, targetFps, [{ id: "outro-star", time: 0 }]) : null,
                outroAnchors && motionFlags.animateOutroWordmark ? renderWordmarkSpriteSheet(outroAnchors, targetFps, { enableWipe: motionFlags.animateWipe, sheenCues: outroSheenCues, sheenDirection: outroSheenDir }) : null,
            ]);
            assertNotAborted(signal);

            if (emblemRes) { manifest.emblem = emblemRes.meta; formData.append("emblemSprite", emblemRes.blob, "emblem.png"); }
            if (wordmarkRes) { manifest.wordmark = wordmarkRes.meta; formData.append("wordmarkSprite", wordmarkRes.blob, "wordmark.png"); }
            if (slashRes) { manifest.slashes = slashRes.meta; formData.append("slashSprite", slashRes.blob, "slash.png"); }
            if (outroEmblemRes) { manifest.outroEmblem = outroEmblemRes.meta; formData.append("outroEmblemSprite", outroEmblemRes.blob, "outro-emblem.png"); }
            if (outroWordmarkRes) { manifest.outroWordmark = outroWordmarkRes.meta; formData.append("outroWordmarkSprite", outroWordmarkRes.blob, "outro-wordmark.png"); }
            if (Object.keys(manifest).length > 0) formData.append("motionManifest", JSON.stringify(manifest));
        }

        assertNotAborted(signal);
        const { downloadUrl, sizeBytes } = await postExportWithProgress(formData, onStatus, signal);
        assertNotAborted(signal);

        const mp4Blob = await downloadMp4WithProgress(downloadUrl, sizeBytes, onStatus, signal);
        assertNotAborted(signal);
        downloadBlob(mp4Blob, `the-pakistan-edit-${getAnchorKeyword(draft.headline || draft.category || "video")}.mp4`);
        setExportStatus(onStatus, { status: "✅ Broadcast MP4 exported!", percent: 100 }, 2000);
};
