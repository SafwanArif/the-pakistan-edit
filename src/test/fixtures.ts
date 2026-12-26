import { createDefaultVideoDraft, type VideoDraft } from "@/types/news";
import type { buildSceneFilterStages } from "@/lib/server/ffmpegSceneGraph";
import type { resolvePlaybackSyncAction } from "@/components/templates/VideoCard/avSyncHelpers";

export const makeVideoDraft = (overrides: Partial<VideoDraft> = {}): VideoDraft => ({
    ...createDefaultVideoDraft(),
    ...overrides,
});

export const makeSceneFilterCtx = (
    draft: VideoDraft,
    overrides: Partial<Parameters<typeof buildSceneFilterStages>[0]> = {}
): Parameters<typeof buildSceneFilterStages>[0] => ({
    index: 0,
    scenes: draft.scenes,
    draft,
    start: 0,
    duration: 4,
    width: draft.aspectRatio === "16:9" ? 1920 : 1080,
    height: draft.aspectRatio === "4:5" ? 1350 : draft.aspectRatio === "16:9" ? 1080 : 1920,
    targetFps: 30,
    is45: draft.aspectRatio === "4:5",
    isImage: false,
    srcWidth: 1920,
    srcHeight: 1080,
    srcHasAudio: true,
    mediaIdx: 0,
    overlayLabel: "ov_u0_0",
    customLoopVideoSource: null,
    customLoopAudioSource: null,
    loopTrim: "",
    aLoopTrim: "",
    ...overrides,
});

export const syncActionInput = (
    overrides: Partial<Parameters<typeof resolvePlaybackSyncAction>[0]> = {}
): Parameters<typeof resolvePlaybackSyncAction>[0] => ({
    isOutro: false,
    isScrubbing: false,
    isPlaying: false,
    wasPlaying: false,
    wasScrubbing: false,
    isExplicitSeek: false,
    ...overrides,
});

export const concatBytes = (...chunks: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
    let off = 0;
    for (const c of chunks) {
        out.set(c, off);
        off += c.length;
    }
    return out;
};

export const makeBox = (type: string, ...payloads: Uint8Array[]): Uint8Array => {
    const body = concatBytes(...payloads);
    const box = new Uint8Array(8 + body.length);
    new DataView(box.buffer).setUint32(0, box.length, false);
    for (let i = 0; i < 4; i++) box[4 + i] = type.charCodeAt(i);
    box.set(body, 8);
    return box;
};

export const makeMvhd = (timescale: number, duration: number): Uint8Array => {
    const body = new Uint8Array(24);
    const view = new DataView(body.buffer);
    view.setUint32(12, timescale, false);
    view.setUint32(16, duration, false);
    return makeBox("mvhd", body);
};

const makeTkhd = (width: number, height: number): Uint8Array => {
    const body = new Uint8Array(84);
    const view = new DataView(body.buffer);
    view.setUint32(76, width * 65536, false);
    view.setUint32(80, height * 65536, false);
    return makeBox("tkhd", body);
};

const makeMdhd = (timescale: number, duration: number): Uint8Array => {
    const body = new Uint8Array(24);
    const view = new DataView(body.buffer);
    view.setUint32(12, timescale, false);
    view.setUint32(16, duration, false);
    return makeBox("mdhd", body);
};

export const makeHdlr = (kind: "vide" | "soun"): Uint8Array => {
    const body = new Uint8Array(12);
    for (let i = 0; i < 4; i++) body[8 + i] = kind.charCodeAt(i);
    return makeBox("hdlr", body);
};

const makeVisualStsd = (codec: string, width: number, height: number): Uint8Array => {
    const entry = new Uint8Array(40);
    const view = new DataView(entry.buffer);
    view.setUint32(0, entry.length, false);
    for (let i = 0; i < 4; i++) entry[4 + i] = codec.charCodeAt(i);
    view.setUint16(32, width, false);
    view.setUint16(34, height, false);
    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(4, 1, false);
    return makeBox("stsd", header, entry);
};

const makeAudioStsd = (codec: string, channels: number, sampleRate: number): Uint8Array => {
    const entry = new Uint8Array(36);
    const view = new DataView(entry.buffer);
    view.setUint32(0, entry.length, false);
    for (let i = 0; i < 4; i++) entry[4 + i] = codec.charCodeAt(i);
    view.setUint16(24, channels, false);
    view.setUint32(32, sampleRate << 16, false);
    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(4, 1, false);
    return makeBox("stsd", header, entry);
};

export const makeStts = (sampleCount: number, sampleDelta: number): Uint8Array => {
    const body = new Uint8Array(16);
    const view = new DataView(body.buffer);
    view.setUint32(4, 1, false);
    view.setUint32(8, sampleCount, false);
    view.setUint32(12, sampleDelta, false);
    return makeBox("stts", body);
};

export const makeStss = (indices: number[]): Uint8Array => {
    const body = new Uint8Array(8 + indices.length * 4);
    const view = new DataView(body.buffer);
    view.setUint32(4, indices.length, false);
    indices.forEach((idx, i) => view.setUint32(8 + i * 4, idx, false));
    return makeBox("stss", body);
};

export const makeStsc = (): Uint8Array => {
    const body = new Uint8Array(20);
    const view = new DataView(body.buffer);
    view.setUint32(4, 1, false);
    view.setUint32(8, 1, false);
    view.setUint32(12, 1, false);
    view.setUint32(16, 1, false);
    return makeBox("stsc", body);
};

export const makeStsz = (sizes: number[] | number): Uint8Array => {
    if (typeof sizes === "number") {
        const body = new Uint8Array(12);
        const view = new DataView(body.buffer);
        view.setUint32(4, sizes, false);
        view.setUint32(8, 1, false);
        return makeBox("stsz", body);
    }
    const body = new Uint8Array(12 + sizes.length * 4);
    const view = new DataView(body.buffer);
    view.setUint32(8, sizes.length, false);
    sizes.forEach((sz, i) => view.setUint32(12 + i * 4, sz, false));
    return makeBox("stsz", body);
};

export const makeStco = (offsets: number[]): Uint8Array => {
    const body = new Uint8Array(8 + offsets.length * 4);
    const view = new DataView(body.buffer);
    view.setUint32(4, offsets.length, false);
    offsets.forEach((off, i) => view.setUint32(8 + i * 4, off, false));
    return makeBox("stco", body);
};

export const makeVideoTrak = (
    width: number,
    height: number,
    timescale: number,
    duration: number,
    codec: string,
    ...extraStblBoxes: Uint8Array[]
): Uint8Array =>
    makeBox(
        "trak",
        makeTkhd(width, height),
        makeBox("mdia", makeMdhd(timescale, duration), makeHdlr("vide"), makeBox("minf", makeBox("stbl", makeVisualStsd(codec, width, height), ...extraStblBoxes)))
    );

export const makeAudioTrak = (
    timescale: number,
    duration: number,
    codec: string,
    channels: number,
    sampleRate: number,
    opts?: { edts?: Uint8Array; extraStblBoxes?: Uint8Array[] }
): Uint8Array =>
    makeBox(
        "trak",
        ...(opts?.edts ? [opts.edts] : []),
        makeBox("mdia", makeMdhd(timescale, duration), makeHdlr("soun"), makeBox("minf", makeBox("stbl", makeAudioStsd(codec, channels, sampleRate), ...(opts?.extraStblBoxes ?? []))))
    );
