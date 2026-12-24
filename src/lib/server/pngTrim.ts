import zlib from "node:zlib";

export const SAFE_FLAG_CODE_RE = /^[0-9a-f]{4,6}(?:-[0-9a-f]{4,6}){1,7}$/;
export const FLAG_CACHE_DIR_NAME = "tpe-flags-160";

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_FLAG_PNG_BYTES = 262_144;
const MAX_DIMENSION = 1024;

/** Verifies an 8-byte PNG header signature and enforces a 256KB ceiling on proxied flag sprites. */
export const isValidPngBuffer = (buf: Uint8Array): boolean => {
    if (buf.byteLength <= PNG_SIG.byteLength || buf.byteLength > MAX_FLAG_PNG_BYTES) return false;
    for (let i = 0; i < PNG_SIG.byteLength; i++) {
        if (buf[i] !== PNG_SIG[i]) return false;
    }
    return true;
};

interface ParsedPngChunks {
    width: number;
    height: number;
    bitDepth: number;
    colorType: number;
    compression: number;
    filter: number;
    interlace: number;
    plte: Buffer | null;
    trns: Buffer | null;
    idat: Buffer[];
    ancillaryColorChunks: Array<{ type: string; data: Buffer }>;
}

const paethPredictor = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
};

const parsePngChunks = (buf: Buffer): ParsedPngChunks | null => {
    if (buf.byteLength < PNG_SIG.byteLength) return null;
    for (let i = 0; i < PNG_SIG.byteLength; i++) {
        if (buf[i] !== PNG_SIG[i]) return null;
    }

    let ihdr: Buffer | null = null;
    let plte: Buffer | null = null;
    let trns: Buffer | null = null;
    const idat: Buffer[] = [];
    const ancillaryColorChunks: Array<{ type: string; data: Buffer }> = [];
    let sawIend = false;
    let offset = PNG_SIG.byteLength;

    while (offset + 12 <= buf.byteLength) {
        const length = buf.readUInt32BE(offset);
        if (length > 0x7fffffff) return null;
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buf.byteLength) return null;

        const expectedCrc = buf.readUInt32BE(dataEnd);
        const actualCrc = zlib.crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
        if (actualCrc !== expectedCrc) return null;

        const type = buf.toString("ascii", offset + 4, dataStart);
        const data = buf.subarray(dataStart, dataEnd);

        if (type === "IHDR") {
            if (offset !== PNG_SIG.byteLength || ihdr !== null || length !== 13) return null;
            ihdr = data;
        } else if (!ihdr) {
            return null;
        } else if (type === "PLTE") {
            if (length === 0 || length % 3 !== 0 || length > 768) return null;
            plte = data;
        } else if (type === "tRNS") {
            trns = data;
        } else if (type === "IDAT") {
            idat.push(data);
        } else if (type === "iCCP" || type === "sRGB" || type === "gAMA" || type === "cHRM") {
            ancillaryColorChunks.push({ type, data });
        } else if (type === "IEND") {
            sawIend = true;
            break;
        }

        offset = dataEnd + 4;
    }

    if (!ihdr || ihdr.byteLength !== 13 || idat.length === 0 || !sawIend) return null;

    return {
        width: ihdr.readUInt32BE(0),
        height: ihdr.readUInt32BE(4),
        bitDepth: ihdr[8] ?? 0,
        colorType: ihdr[9] ?? 0,
        compression: ihdr[10] ?? 0,
        filter: ihdr[11] ?? 0,
        interlace: ihdr[12] ?? 0,
        plte,
        trns,
        idat,
        ancillaryColorChunks,
    };
};

const unfilterScanlines = (inflated: Buffer, width: number, height: number, bpp: number): Uint8Array | null => {
    const stride = width * bpp;
    const unfiltered = new Uint8Array(stride * height);

    for (let y = 0; y < height; y++) {
        const srcRowStart = y * (stride + 1);
        const filterType = inflated[srcRowStart] ?? -1;
        const rowOffset = y * stride;
        const prevRowOffset = (y - 1) * stride;

        for (let x = 0; x < stride; x++) {
            const rawByte = inflated[srcRowStart + 1 + x] ?? 0;
            const a = x >= bpp ? (unfiltered[rowOffset + x - bpp] ?? 0) : 0;
            const b = y > 0 ? (unfiltered[prevRowOffset + x] ?? 0) : 0;
            const c = x >= bpp && y > 0 ? (unfiltered[prevRowOffset + x - bpp] ?? 0) : 0;

            let value: number;
            if (filterType === 0) value = rawByte;
            else if (filterType === 1) value = (rawByte + a) & 0xff;
            else if (filterType === 2) value = (rawByte + b) & 0xff;
            else if (filterType === 3) value = (rawByte + ((a + b) >> 1)) & 0xff;
            else if (filterType === 4) value = (rawByte + paethPredictor(a, b, c)) & 0xff;
            else return null;

            unfiltered[rowOffset + x] = value;
        }
    }

    return unfiltered;
};

const toRgbaPixels = (unfiltered: Uint8Array, parsed: ParsedPngChunks): Uint8Array | null => {
    const pixelCount = parsed.width * parsed.height;
    if (parsed.colorType === 6) return unfiltered;

    const rgba = new Uint8Array(pixelCount * 4);
    if (parsed.colorType === 4) {
        for (let i = 0; i < pixelCount; i++) {
            const g = unfiltered[i * 2] ?? 0;
            const a = unfiltered[i * 2 + 1] ?? 0;
            const out = i * 4;
            rgba[out] = g;
            rgba[out + 1] = g;
            rgba[out + 2] = g;
            rgba[out + 3] = a;
        }
        return rgba;
    }

    if (parsed.colorType === 3 && parsed.plte && parsed.plte.byteLength >= 3) {
        const plte = parsed.plte;
        const trns = parsed.trns;
        for (let i = 0; i < pixelCount; i++) {
            const idx = unfiltered[i] ?? 0;
            const palOffset = idx * 3;
            const out = i * 4;
            rgba[out] = palOffset + 2 < plte.byteLength ? (plte[palOffset] ?? 0) : 0;
            rgba[out + 1] = palOffset + 2 < plte.byteLength ? (plte[palOffset + 1] ?? 0) : 0;
            rgba[out + 2] = palOffset + 2 < plte.byteLength ? (plte[palOffset + 2] ?? 0) : 0;
            rgba[out + 3] = trns && idx < trns.byteLength ? (trns[idx] ?? 255) : 255;
        }
        return rgba;
    }

    return null;
};

const makePngChunk = (type: string, data: Uint8Array): Buffer => {
    const chunk = Buffer.allocUnsafe(12 + data.byteLength);
    chunk.writeUInt32BE(data.byteLength, 0);
    chunk.write(type, 4, 4, "ascii");
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(chunk, 8);
    chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, 8 + data.byteLength)) >>> 0, 8 + data.byteLength);
    return chunk;
};

const encodeRgbaPng = (
    rgba: Uint8Array,
    srcWidth: number,
    minX: number,
    minY: number,
    cropW: number,
    cropH: number,
    ancillaryColorChunks: ReadonlyArray<{ type: string; data: Buffer }>
): Buffer => {
    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(cropW, 0);
    ihdr.writeUInt32BE(cropH, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const cropStride = cropW * 4;
    const raw = Buffer.allocUnsafe((cropStride + 1) * cropH);
    const rgbaBuf = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);

    for (let y = 0; y < cropH; y++) {
        const dstRow = y * (cropStride + 1);
        raw[dstRow] = 0;
        const srcStart = ((minY + y) * srcWidth + minX) * 4;
        rgbaBuf.copy(raw, dstRow + 1, srcStart, srcStart + cropStride);
    }

    const compressed = zlib.deflateSync(raw, { level: 6 });
    return Buffer.concat([
        PNG_SIG,
        makePngChunk("IHDR", ihdr),
        ...ancillaryColorChunks.map((c) => makePngChunk(c.type, c.data)),
        makePngChunk("IDAT", compressed),
        makePngChunk("IEND", Buffer.alloc(0)),
    ]);
};

/** Trims outer transparent rows and columns (alpha === 0) from 8-bit PNG sprites; returns the input Buffer untouched on unsupported/malformed/already-tight PNGs. */
export const trimPngTransparentBorder = (buf: Buffer): Buffer => {
    try {
        const parsed = parsePngChunks(buf);
        if (!parsed) return buf;

        const { width, height, bitDepth, colorType, compression, filter, interlace } = parsed;
        if (
            width < 1 || width > MAX_DIMENSION ||
            height < 1 || height > MAX_DIMENSION ||
            bitDepth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0
        ) {
            return buf;
        }

        const bpp = colorType === 6 ? 4 : colorType === 4 ? 2 : colorType === 3 ? 1 : 0;
        if (bpp === 0) return buf;
        if (colorType === 3 && (!parsed.plte || parsed.plte.byteLength < 3)) return buf;
        // Opaque indexed palette PNGs have alpha === 255 everywhere; skip inflate/unfilter
        if (colorType === 3 && !parsed.trns) return buf;

        const expectedRawLength = (width * bpp + 1) * height;
        const inflated = zlib.inflateSync(Buffer.concat(parsed.idat), { maxOutputLength: expectedRawLength });
        if (inflated.byteLength !== expectedRawLength) return buf;

        const unfiltered = unfilterScanlines(inflated, width, height, bpp);
        if (!unfiltered) return buf;

        const rgba = toRgbaPixels(unfiltered, parsed);
        if (!rgba) return buf;

        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;

        for (let y = 0; y < height; y++) {
            const rowBase = y * width;
            for (let x = 0; x < width; x++) {
                if ((rgba[(rowBase + x) * 4 + 3] ?? 0) > 0) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }

        if (maxX < minX || (minX === 0 && minY === 0 && maxX === width - 1 && maxY === height - 1)) {
            return buf;
        }

        return encodeRgbaPng(rgba, width, minX, minY, maxX - minX + 1, maxY - minY + 1, parsed.ancillaryColorChunks);
    } catch {
        return buf;
    }
};
