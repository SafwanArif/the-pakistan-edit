import { describe, expect, it } from "vitest";
import { createDefaultVideoDraft, type VideoDraft } from "@/types/news";
import {
    MAX_VIDEO_PROJECT_BYTES,
    VIDEO_PROJECT_FORMAT,
    VIDEO_PROJECT_VERSION,
    buildVideoProjectEnvelope,
    getVideoProjectFilename,
    parseVideoProjectFile,
} from "../videoProjectFile";

describe("videoProjectFile lightweight serializer & validator", () => {
    it("serializes full Video Studio timeline while stripping bulky frame logs and transient blob: URLs", () => {
        const draft: VideoDraft = {
            ...createDefaultVideoDraft(),
            videoUrl: "blob:https://studio.local/1234-5678",
            videoName: "Zayn ==Kahan Hai Tu==.mkv",
            videoDuration: 45.2,
            category: "MUSIC",
            headline: "ZAYN'S FIRST URDU SONG",
            sourceFps: 23.976,
            sourceKeyframeTimes: [0, 2.5, 5.0],
            sourceFrameIndex: {
                mediaUrl: "/api/video/ingest?id=master.mkv",
                fps: 23.976,
                nominalFps: 24,
                startTime: 0,
                duration: 45.2,
                frameCount: 2,
                cfr: true,
                keyframes: [0],
                pts: [0, 0.0417],
                audioPeaks: [0.1, 0.5],
            },
            outroAudioCarry: true,
            outroAudioFade: "fade-3",
            outroAudioDuration: 4.5,
            starCues: [{ id: "star-1", time: 4.5 }],
            sheenCues: [{ id: "sheen-1", time: 6.0, direction: "rtl" }],
            keyframes: [
                {
                    id: "kf-1",
                    time: 12.0,
                    zoom: 125,
                    posX: 42,
                    posY: 50,
                    easing: "snap",
                    pre: { time: 10.0, zoom: 100, posX: 50, posY: 50 },
                },
            ],
            subtitles: [{ id: "u1", start: 1.0, end: 3.0, text: "آنکھوں میں آنسو نہیں ہے", translation: "There are no tears in the eyes." }],
            scenes: [
                { id: "scene-1", title: "Hook", duration: 5.5, clipStartOffset: 10.0 },
                {
                    id: "angle-3",
                    title: "Angle",
                    duration: 8.0,
                    mediaUrl: "blob:https://studio.local/broll-99",
                    mediaName: "aur_broll.mp4",
                    mediaType: "video",
                    mediaDuration: 19.4,
                    clipStartOffset: 3.2,
                    subtitles: [{ id: "cu1", start: 3.5, end: 6.0, text: "کہاں ہے تُو", translation: "Where are you" }],
                    showSubtitles: true,
                },
            ],
        };

        const envelope = buildVideoProjectEnvelope(draft);
        expect(envelope.format).toBe(VIDEO_PROJECT_FORMAT);
        expect(envelope.version).toBe(VIDEO_PROJECT_VERSION);
        expect(envelope.draft.sourceFrameIndex).toBeUndefined();
        expect(envelope.draft.sourceKeyframeTimes).toBeUndefined();
        // Transient blob: URLs stripped cleanly, while file names & custom scene captions survive intact
        expect(envelope.draft.videoUrl).toBe("");
        expect(envelope.draft.videoName).toBe("Zayn ==Kahan Hai Tu==.mkv");
        expect(envelope.draft.scenes[1]?.mediaUrl).toBeUndefined();
        expect(envelope.draft.scenes[1]?.mediaName).toBe("aur_broll.mp4");
        expect(envelope.draft.scenes[1]?.subtitles).toEqual([{ id: "cu1", start: 3.5, end: 6.0, text: "کہاں ہے تُو", translation: "Where are you" }]);

        expect(envelope.mediaManifest).toEqual([
            { scope: "master", name: "Zayn ==Kahan Hai Tu==.mkv", mediaType: "video", duration: 45.2 },
            {
                scope: "scene",
                sceneId: "angle-3",
                sceneIndex: 1,
                sceneLabel: "02. STORY",
                name: "aur_broll.mp4",
                mediaType: "video",
                duration: 19.4,
            },
        ]);

        const parsed = parseVideoProjectFile(JSON.stringify(envelope));
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.draft.videoName).toBe("Zayn ==Kahan Hai Tu==.mkv");
        expect(parsed.draft.outroAudioCarry).toBe(true);
        expect(parsed.draft.outroAudioFade).toBe("fade-3");
        expect(parsed.draft.outroAudioDuration).toBe(4.5);
        expect(parsed.draft.keyframes?.[0]?.pre).toEqual({ time: 10.0, zoom: 100, posX: 50, posY: 50 });
        expect(parsed.draft.subtitles).toEqual([{ id: "u1", start: 1.0, end: 3.0, text: "آنکھوں میں آنسو نہیں ہے", translation: "There are no tears in the eyes." }]);
        expect(parsed.draft.scenes[1]?.mediaName).toBe("aur_broll.mp4");
        expect(parsed.draft.scenes[1]?.subtitles).toEqual([{ id: "cu1", start: 3.5, end: 6.0, text: "کہاں ہے تُو", translation: "Where are you" }]);
        expect(parsed.mediaManifest).toHaveLength(2);
    });

    it("silently strips legacy secondarySubtitles from root and scenes when parsing older .tpe.json files", () => {
        const legacyPayload = {
            format: VIDEO_PROJECT_FORMAT,
            version: VIDEO_PROJECT_VERSION,
            draft: {
                ...createDefaultVideoDraft(),
                secondarySubtitles: { enabled: true, subtitles: [{ id: "old", start: 0, end: 2, text: "Old CC2" }] },
                scenes: [
                    {
                        id: "s1",
                        title: "Hook",
                        duration: 5,
                        subtitles: [{ id: "k1", start: 0, end: 2, text: "Keep" }],
                        secondarySubtitles: [{ id: "drop", start: 0, end: 2, text: "Drop me" }],
                    },
                ],
            },
        };
        const parsed = parseVideoProjectFile(JSON.stringify(legacyPayload));
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect("secondarySubtitles" in parsed.draft).toBe(false);
        expect("secondarySubtitles" in (parsed.draft.scenes[0] ?? {})).toBe(false);
        expect(parsed.draft.scenes[0]?.subtitles).toEqual([{ id: "k1", start: 0, end: 2, text: "Keep" }]);
    });

    it("rejects empty, oversized, malformed, or wrong-format/version project files", () => {
        expect(parseVideoProjectFile("")).toEqual({ ok: false, error: "Project file is empty." });
        expect(parseVideoProjectFile("{bad-json")).toEqual({ ok: false, error: "Invalid JSON syntax in project file." });
        expect(parseVideoProjectFile("x".repeat(MAX_VIDEO_PROJECT_BYTES + 1))).toEqual({
            ok: false,
            error: "Project .tpe.json file exceeds 10 MB limit.",
        });
        expect(parseVideoProjectFile(JSON.stringify({ format: "wrong", version: 1, draft: {} })).ok).toBe(false);
        expect(parseVideoProjectFile(JSON.stringify({ format: VIDEO_PROJECT_FORMAT, version: 99, draft: {} })).ok).toBe(false);
        expect(parseVideoProjectFile(JSON.stringify({ format: VIDEO_PROJECT_FORMAT, version: 1, draft: null })).ok).toBe(false);
    });

    it("derives clean .tpe.json filenames from videoName or headline keyword", () => {
        expect(getVideoProjectFilename({ videoName: "zayn:edit?.mp4", headline: "Ignored", category: "MUSIC" })).toBe("zayn-edit-.tpe.json");
        expect(getVideoProjectFilename({ videoName: "", headline: "PAKISTAN ==STATE BANK== BRIEF", category: "FINANCE" })).toBe("state-bank.tpe.json");
        expect(getVideoProjectFilename({ videoName: "", headline: "", category: "GEOPOLITICS" })).toBe("geopolitics.tpe.json");
    });

    it("unhides Scene 0 when all scenes are hidden, prunes dangling hookSourceSceneId, and strips unsafe URLs", () => {
        const draft: VideoDraft = {
            ...createDefaultVideoDraft(),
            videoUrl: "javascript:alert(1)",
            scenes: [
                { id: "s1", title: "Hook", duration: 5, hidden: true, hookSourceSceneId: "deleted-scene" },
                { id: "s2", title: "Story", duration: 10, hidden: true, mediaUrl: "data:text/html,<script>", mediaType: "image" },
            ],
        };
        const raw = JSON.stringify({
            format: VIDEO_PROJECT_FORMAT,
            version: VIDEO_PROJECT_VERSION,
            savedAt: new Date().toISOString(),
            mediaManifest: [],
            draft,
        });
        const parsed = parseVideoProjectFile(raw);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.draft.videoUrl).toBe("");
        expect(parsed.draft.scenes[0]?.hidden).toBeUndefined();
        expect(parsed.draft.scenes[0]?.hookSourceSceneId).toBeUndefined();
        expect(parsed.draft.scenes[1]?.mediaUrl).toBeUndefined();
    });

    it("preserves sceneId on mediaManifest entries for deterministic relink matching after reordering", () => {
        const draft: VideoDraft = {
            ...createDefaultVideoDraft(),
            videoUrl: "/api/video/ingest?id=master.mp4",
            videoName: "master.mp4",
            scenes: [
                { id: "hook-1", title: "Hook", duration: 4 },
                { id: "angle-custom-9", title: "Angle", duration: 10, mediaUrl: "/api/video/ingest?id=angle.mp4", mediaName: "angle.mp4", mediaType: "video", mediaDuration: 15 },
            ],
        };
        const envelope = buildVideoProjectEnvelope(draft);
        const parsed = parseVideoProjectFile(JSON.stringify(envelope));
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        const sceneRef = parsed.mediaManifest.find((m) => m.scope === "scene");
        expect(sceneRef?.sceneId).toBe("angle-custom-9");
        expect(sceneRef?.name).toBe("angle.mp4");
    });

    it("B34: sanitizes malformed .tpe.json shapes without throwing uncaught TypeErrors", () => {
        const raw = JSON.stringify({
            format: VIDEO_PROJECT_FORMAT,
            version: VIDEO_PROJECT_VERSION,
            savedAt: new Date().toISOString(),
            mediaManifest: [null, { scope: "scene" }, 42],
            draft: {
                aspectRatio: "21:9",
                videoUrl: 42,
                scenes: "bad",
                starCues: [null, { id: "ok", time: 1.5 }, { id: "bad", time: "x" }],
            },
        });
        const parsed = parseVideoProjectFile(raw);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.draft.aspectRatio).toBe(createDefaultVideoDraft().aspectRatio);
        expect(parsed.draft.videoUrl).toBe("");
        expect(parsed.draft.scenes.length).toBeGreaterThan(0);
        expect(parsed.draft.starCues).toEqual([{ id: "ok", time: 1.5 }]);

        const rawArrayScenes = JSON.stringify({
            format: VIDEO_PROJECT_FORMAT,
            version: VIDEO_PROJECT_VERSION,
            draft: {
                aspectRatio: "9:16",
                videoUrl: "",
                scenes: [null, { id: "s1", title: 123, duration: -5, mediaUrl: 99, hookSourceSceneId: 7 }],
            },
        });
        const parsed2 = parseVideoProjectFile(rawArrayScenes);
        expect(parsed2.ok).toBe(true);
        if (!parsed2.ok) return;
        expect(parsed2.draft.scenes).toHaveLength(1);
        expect(parsed2.draft.scenes[0]?.title).toBe("");
        expect(parsed2.draft.scenes[0]?.mediaUrl).toBeUndefined();
        expect(parsed2.draft.scenes[0]?.hookSourceSceneId).toBeUndefined();
    });

    it("rejects legacy v1 project envelopes cleanly after Schema v2 cutover", () => {
        const res = parseVideoProjectFile(JSON.stringify({
            format: VIDEO_PROJECT_FORMAT,
            version: 1,
            draft: createDefaultVideoDraft(),
        }));
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error).toMatch(/version: 1/i);
    });
});
