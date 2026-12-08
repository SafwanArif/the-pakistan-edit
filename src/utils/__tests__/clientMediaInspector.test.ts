import { describe, expect, it } from "vitest";
import {
    classifyPlaybackProfile,
    extractKeyframeTimesFromFrameIndex,
    findNearestKeyframe,
    inspectVideoBlob,
    parseMoovBuffer,
} from "@/app/admin/utils/clientMediaInspector";
import { extractAudioM4aBlob } from "@/app/admin/utils/m4aAudioRemuxer";
import { concatBytes, makeAudioTrak, makeBox, makeMvhd, makeStss, makeStts, makeVideoTrak } from "@/test/fixtures";

const makeElst = (mediaTime: number, duration: number): Uint8Array => {
    const body = new Uint8Array(20);
    const view = new DataView(body.buffer);
    view.setUint32(4, 1, false);
    view.setUint32(8, duration, false);
    view.setInt32(12, mediaTime, false);
    return makeBox("elst", body);
};

describe("clientMediaInspector", () => {
    it("parses synthetic H.264 1s-GOP MP4 with audio and classifies as 'standard'", async () => {
        const moov = makeBox(
            "moov",
            makeMvhd(1000, 10000),
            makeVideoTrak(1080, 1920, 30000, 300000, "avc1", makeStts(300, 1000), makeStss([1, 31, 61, 91])),
            makeAudioTrak(48000, 480000, "mp4a", 2, 48000, { edts: makeBox("edts", makeElst(1024, 480000)) })
        );
        const ftypPayload = new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
        const mp4 = concatBytes(makeBox("ftyp", ftypPayload), moov, makeBox("mdat", new Uint8Array(32)));
        const res = await inspectVideoBlob(new Blob([mp4.buffer as ArrayBuffer]));

        expect(res).not.toBeNull();
        expect(res!.mediaInfo).toMatchObject({
            videoCodec: "h264",
            audioCodec: "aac",
            hasAudio: true,
            width: 1080,
            height: 1920,
            exactFps: 30,
            audioChannels: 2,
            audioSampleRate: 48000,
            maxGopSec: 7, // tail gap from 3s to 10s
            moovBeforeMdat: true,
        });
        expect(res!.keyframeTimes).toEqual([0, 1, 2, 3]);

        // With 1s maxGop, mobile short H.264 is 'standard'
        expect(classifyPlaybackProfile({ ...res!.mediaInfo, maxGopSec: 1 }, true, true)).toBe("standard");
        // Long-GOP clip with server 1s-GOP preview proxy promotes to 'standard' over HTTP 206, never for blob: URLs
        expect(classifyPlaybackProfile({ ...res!.mediaInfo, maxGopSec: 10.01, hasPreviewProxy: true }, true, false)).toBe("standard");
        expect(classifyPlaybackProfile({ ...res!.mediaInfo, maxGopSec: 10.01, hasPreviewProxy: true }, true, true)).toBe("decoupled-audio-lock");
    });

    it("parses tail-moov video without audio and never enables decoupled audio lock", async () => {
        const moov = makeBox(
            "moov",
            makeMvhd(1000, 10000),
            makeVideoTrak(3840, 2160, 25000, 250000, "av01", makeStts(250, 1000), makeStss([1, 126]))
        );
        const buf = moov.buffer.slice(moov.byteOffset, moov.byteOffset + moov.byteLength) as ArrayBuffer;
        const parsed = parseMoovBuffer(buf, { container: "mp4", moovBeforeMdat: false, fileSize: 80_000_000 });
        expect(parsed!.mediaInfo.hasAudio).toBe(false);
        expect(classifyPlaybackProfile(parsed!.mediaInfo, true, true)).toBe("keyframe-scrub");
    });

    it("binary-searches nearest keyframe safely", () => {
        expect(findNearestKeyframe([0, 5, 10, 15, 20], 11.4)).toBe(10);
        expect(findNearestKeyframe([0, 5, 10, 15, 20], 13.8)).toBe(15);
        expect(findNearestKeyframe([], 10)).toBeNull();
    });

    it("converts SourceFrameIndex frame indices into seconds for both CFR and VFR clips", () => {
        expect(extractKeyframeTimesFromFrameIndex(undefined)).toBeUndefined();
        expect(extractKeyframeTimesFromFrameIndex({
            mediaUrl: "/api/video/ingest?name=test.mp4",
            fps: 25,
            nominalFps: 25,
            startTime: 0,
            duration: 15,
            frameCount: 375,
            cfr: true,
            keyframes: [0, 125, 250],
            pts: [],
        })).toEqual([0, 5, 10]);

        expect(extractKeyframeTimesFromFrameIndex({
            mediaUrl: "/api/video/ingest?name=vfr.mp4",
            fps: 30,
            nominalFps: 30,
            startTime: 0,
            duration: 10,
            frameCount: 5,
            cfr: false,
            keyframes: [0, 2, 4],
            pts: [0, 0.033, 2.415, 3.1, 6.789],
        })).toEqual([0, 2.415, 6.789]);
    });

    it("detects fragmented MP4 (`mvex`) and All-Intra MP4 (`!hasStss`) cleanly", () => {
        const fragMoov = makeBox(
            "moov",
            makeMvhd(1000, 0),
            makeBox("mvex", new Uint8Array(16)),
            makeVideoTrak(1080, 1920, 30000, 0, "avc1"),
            makeAudioTrak(48000, 0, "mp4a", 2, 48000)
        );
        const fragBuf = fragMoov.buffer.slice(fragMoov.byteOffset, fragMoov.byteOffset + fragMoov.byteLength) as ArrayBuffer;
        const fragParsed = parseMoovBuffer(fragBuf, { container: "mp4", moovBeforeMdat: true });
        expect(fragParsed?.mediaInfo.isFragmented).toBe(true);
        expect(classifyPlaybackProfile(fragParsed?.mediaInfo, true, true)).toBe("decoupled-audio-lock");

        const intraMoov = makeBox(
            "moov",
            makeMvhd(1000, 10000),
            makeVideoTrak(1080, 1920, 30000, 300000, "avc1", makeStts(300, 1000)),
            makeAudioTrak(48000, 480000, "mp4a", 2, 48000)
        );
        const intraBuf = intraMoov.buffer.slice(intraMoov.byteOffset, intraMoov.byteOffset + intraMoov.byteLength) as ArrayBuffer;
        const intraParsed = parseMoovBuffer(intraBuf, { container: "mp4", moovBeforeMdat: true });
        expect(intraParsed?.mediaInfo.maxGopSec).toBe(0.033);
        expect(classifyPlaybackProfile(intraParsed?.mediaInfo, true, true)).toBe("standard");
    });

    it("detects WebM and Matroska (MKV) EBML header codecs", async () => {
        const ebml = new Uint8Array(64);
        ebml[0] = 0x1a;
        ebml[1] = 0x45;
        ebml[2] = 0xdf;
        ebml[3] = 0xa3;
        const encoder = new TextEncoder();
        ebml.set(encoder.encode("V_VP9"), 16);
        ebml.set(encoder.encode("A_OPUS"), 32);
        const res = await inspectVideoBlob(new Blob([ebml.buffer as ArrayBuffer]));
        expect(res?.mediaInfo.container).toBe("webm");
        expect(res?.mediaInfo.videoCodec).toBe("vp9");
        expect(res?.mediaInfo.audioCodec).toBe("opus");
        expect(res?.mediaInfo.hasAudio).toBe(true);

        const mkv = new Uint8Array(96);
        mkv.set([0x1a, 0x45, 0xdf, 0xa3], 0);
        mkv.set(encoder.encode("matroska"), 8);
        mkv.set(encoder.encode("V_MPEGH/ISO/HEVC"), 24);
        mkv.set(encoder.encode("A_FLAC"), 56);
        const mkvRes = await inspectVideoBlob(new Blob([mkv.buffer as ArrayBuffer]));
        expect(mkvRes?.mediaInfo.container).toBe("mkv");
        expect(mkvRes?.mediaInfo.videoCodec).toBe("hevc");
        expect(mkvRes?.mediaInfo.audioCodec).toBe("flac");
        expect(mkvRes?.mediaInfo.hasAudio).toBe(true);
    });

    it("extracts a valid +faststart audio-only .m4a Blob from synthetic MP4 and returns null for fragmented/WebM", async () => {
        const audioChunk1 = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
        const audioChunk2 = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
        const videoChunk = new Uint8Array(64).fill(0xff);

        const makeStsc = () => {
            const body = new Uint8Array(20);
            const v = new DataView(body.buffer);
            v.setUint32(4, 1, false);
            v.setUint32(8, 1, false);
            v.setUint32(12, 1, false);
            v.setUint32(16, 1, false);
            return makeBox("stsc", body);
        };
        const makeStsz = (sizes: number[]) => {
            const body = new Uint8Array(12 + sizes.length * 4);
            const v = new DataView(body.buffer);
            v.setUint32(8, sizes.length, false);
            sizes.forEach((sz, i) => v.setUint32(12 + i * 4, sz, false));
            return makeBox("stsz", body);
        };
        const makeStco = (offsets: number[]) => {
            const body = new Uint8Array(8 + offsets.length * 4);
            const v = new DataView(body.buffer);
            v.setUint32(4, offsets.length, false);
            offsets.forEach((off, i) => v.setUint32(8 + i * 4, off, false));
            return makeBox("stco", body);
        };

        const buildMp4WithOffsets = (off1: number, off2: number) => {
            const ftyp = makeBox("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
            const moov = makeBox(
                "moov",
                makeMvhd(1000, 10000),
                makeVideoTrak(1920, 1080, 30000, 300000, "avc1"),
                makeAudioTrak(48000, 480000, "mp4a", 2, 48000, { extraStblBoxes: [makeStts(2, 1024), makeStsc(), makeStsz([4, 6]), makeStco([off1, off2])] })
            );
            const mdat = makeBox("mdat", videoChunk, audioChunk1, videoChunk, audioChunk2);
            return { ftyp, moov, mdat, full: concatBytes(ftyp, moov, mdat) };
        };

        const probe = buildMp4WithOffsets(0, 0);
        const mdatPayloadStart = probe.ftyp.length + probe.moov.length + 8;
        const off1 = mdatPayloadStart + videoChunk.length;
        const off2 = off1 + audioChunk1.length + videoChunk.length;
        const { full } = buildMp4WithOffsets(off1, off2);

        const m4a = await extractAudioM4aBlob(new Blob([full.buffer as ArrayBuffer]));
        expect(m4a).not.toBeNull();
        expect(m4a!.type).toBe("audio/mp4");
        const m4aBytes = new Uint8Array(await m4a!.arrayBuffer());
        expect(new TextDecoder("latin1").decode(m4aBytes.slice(4, 12))).toBe("ftypM4A ");
        expect(Array.from(m4aBytes.slice(m4aBytes.length - 10))).toEqual([...audioChunk1, ...audioChunk2]);

        // Empty-edit elst delay test (A16): entry 0 mediaTime=-1 (500ms in movie timescale 1000), entry 1 mediaTime=0
        const elstBody = new Uint8Array(8 + 24);
        const ev = new DataView(elstBody.buffer);
        ev.setUint32(4, 2, false);
        ev.setUint32(8, 500, false);
        ev.setInt32(12, -1, false);
        ev.setUint32(20, 9500, false);
        ev.setInt32(24, 0, false);
        const delayMoov = makeBox(
            "moov",
            makeMvhd(1000, 10000),
            makeVideoTrak(1080, 1920, 30000, 300000, "avc1"),
            makeAudioTrak(48000, 480000, "mp4a", 2, 48000, { edts: makeBox("edts", makeBox("elst", elstBody)) })
        );
        const delayParsed = parseMoovBuffer(delayMoov.buffer.slice(delayMoov.byteOffset, delayMoov.byteOffset + delayMoov.byteLength) as ArrayBuffer);
        expect(delayParsed?.mediaInfo.audioDelaySec).toBe(0.5);

        const webm = new Uint8Array(64);
        webm.set([0x1a, 0x45, 0xdf, 0xa3], 0);
        expect(await extractAudioM4aBlob(new Blob([webm.buffer as ArrayBuffer]))).toBeNull();
    });
});
