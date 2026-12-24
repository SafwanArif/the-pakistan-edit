import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/assets/flag/[code]/route";
import { FLAG_CACHE_DIR_NAME, isValidPngBuffer, SAFE_FLAG_CODE_RE, trimPngTransparentBorder } from "@/lib/server/pngTrim";

describe("Apple flag proxy route & PNG validation", () => {
    it("rejects invalid and traversal flag codes with 400", async () => {
        expect(SAFE_FLAG_CODE_RE.test("1f1f9-1f1f7")).toBe(true);
        expect(SAFE_FLAG_CODE_RE.test("1f3f4-e0067-e0062-e0065-e006e-e0067-e007f")).toBe(true);
        expect(SAFE_FLAG_CODE_RE.test("../secret")).toBe(false);
        expect(SAFE_FLAG_CODE_RE.test("1F1F9-1F1F7")).toBe(false);
        expect(SAFE_FLAG_CODE_RE.test("single")).toBe(false);

        const res = await GET(new Request("http://localhost/api/assets/flag/..bad"), {
            params: Promise.resolve({ code: "..bad" }),
        });
        expect(res.status).toBe(400);
        expect(res.headers.get("cache-control")).toBe("no-store");
    });

    it("validates 8-byte PNG signature and size bounds", () => {
        const valid = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
        const badMagic = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00, 0x01]);
        const tooShort = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        expect(isValidPngBuffer(valid)).toBe(true);
        expect(isValidPngBuffer(badMagic)).toBe(false);
        expect(isValidPngBuffer(tooShort)).toBe(false);
    });

    it("serves disk-cached PNG bytes with immutable same-origin headers", async () => {
        const testCode = "dead-beef-cafe";
        const cacheDir = path.join(process.cwd(), ".next", "cache", FLAG_CACHE_DIR_NAME);
        const cacheFile = path.join(cacheDir, `${testCode}.png`);
        const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
        await fs.promises.mkdir(cacheDir, { recursive: true });
        await fs.promises.writeFile(cacheFile, samplePng);
        try {
            const res = await GET(new Request(`http://localhost/api/assets/flag/${testCode}`), {
                params: Promise.resolve({ code: testCode }),
            });
            expect(res.status).toBe(200);
            expect(res.headers.get("content-type")).toBe("image/png");
            expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
            expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
            const body = Buffer.from(await res.arrayBuffer());
            expect(body.equals(samplePng)).toBe(true);
        } finally {
            await fs.promises.unlink(cacheFile).catch(() => {});
        }
    });
});

const makeChunk = (type: string, data: Uint8Array): Buffer => {
    const out = Buffer.allocUnsafe(12 + data.byteLength);
    out.writeUInt32BE(data.byteLength, 0);
    out.write(type, 4, 4, "ascii");
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.byteLength)) >>> 0, 8 + data.byteLength);
    return out;
};

const encodeTestPng = (
    width: number,
    height: number,
    colorType: number,
    scanlines: Buffer,
    extraChunks: Buffer[] = [],
): Buffer => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = colorType;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    return Buffer.concat([
        sig,
        makeChunk("IHDR", ihdr),
        ...extraChunks,
        makeChunk("IDAT", zlib.deflateSync(scanlines)),
        makeChunk("IEND", Buffer.alloc(0)),
    ]);
};

describe("trimPngTransparentBorder — auto-trimming transparent flag borders", () => {
    it("trims a padded 160x160 RGBA sprite down to the exact opaque 142x102 flag bounds", () => {
        const W = 160;
        const H = 160;
        const raw = Buffer.alloc((W * 4 + 1) * H, 0);
        for (let y = 29; y < 131; y++) {
            const rowBase = y * (W * 4 + 1) + 1;
            for (let x = 9; x < 151; x++) {
                const px = rowBase + x * 4;
                raw[px] = 200;
                raw[px + 1] = 16;
                raw[px + 2] = 46;
                raw[px + 3] = 255;
            }
        }
        // Apply PNG Sub filter (type 1) to row 29 and Paeth (type 4) to row 30 to exercise unfiltering
        raw[29 * (W * 4 + 1)] = 1;
        for (let i = W * 4; i >= 5; i--) {
            raw[29 * (W * 4 + 1) + i] = (raw[29 * (W * 4 + 1) + i]! - raw[29 * (W * 4 + 1) + i - 4]!) & 0xff;
        }

        const padded = encodeTestPng(W, H, 6, raw);
        const trimmed = trimPngTransparentBorder(padded);

        expect(isValidPngBuffer(trimmed)).toBe(true);
        expect(trimmed.readUInt32BE(16)).toBe(142);
        expect(trimmed.readUInt32BE(20)).toBe(102);
        expect(trimmed[24]).toBe(8);
        expect(trimmed[25]).toBe(6);
    });

    it("trims indexed palette (colorType 3) PNGs using PLTE + tRNS transparency", () => {
        const W = 20;
        const H = 16;
        // Palette: 0 = transparent, 1 = red, 2 = white
        const plte = Buffer.from([0, 0, 0, 206, 17, 38, 255, 255, 255]);
        const trns = Buffer.from([0, 255, 255]);
        const raw = Buffer.alloc((W + 1) * H, 0);
        for (let y = 3; y < 13; y++) {
            for (let x = 2; x < 17; x++) {
                raw[y * (W + 1) + 1 + x] = x === 9 ? 1 : 2;
            }
        }
        const indexedPng = encodeTestPng(W, H, 3, raw, [makeChunk("PLTE", plte), makeChunk("tRNS", trns)]);
        const trimmed = trimPngTransparentBorder(indexedPng);

        expect(isValidPngBuffer(trimmed)).toBe(true);
        expect(trimmed.readUInt32BE(16)).toBe(15);
        expect(trimmed.readUInt32BE(20)).toBe(10);
        expect(trimmed[25]).toBe(6);
    });

    it("leaves already-tight opaque flag PNGs untouched", () => {
        const W = 10;
        const H = 8;
        const raw = Buffer.alloc((W * 4 + 1) * H, 0);
        for (let y = 0; y < H; y++) {
            const rowBase = y * (W * 4 + 1) + 1;
            for (let x = 0; x < W; x++) {
                const px = rowBase + x * 4;
                raw[px] = 17;
                raw[px + 1] = 87;
                raw[px + 2] = 64;
                raw[px + 3] = 255;
            }
        }
        const tightPng = encodeTestPng(W, H, 6, raw);
        const result = trimPngTransparentBorder(tightPng);
        expect(result).toBe(tightPng);
    });

    it("rejects corrupted CRCs, missing IEND, invalid PLTE, and preserves sRGB color profile chunks", () => {
        const W = 8;
        const H = 8;
        const raw = Buffer.alloc((W * 4 + 1) * H, 0);
        for (let y = 2; y < 6; y++) {
            for (let x = 2; x < 6; x++) {
                const px = y * (W * 4 + 1) + 1 + x * 4;
                raw[px] = 17; raw[px + 1] = 87; raw[px + 2] = 64; raw[px + 3] = 255;
            }
        }
        const srgbChunk = makeChunk("sRGB", Buffer.from([0]));
        const valid = encodeTestPng(W, H, 6, raw, [srgbChunk]);
        const trimmed = trimPngTransparentBorder(valid);
        expect(trimmed.includes(Buffer.from("sRGB", "ascii"))).toBe(true);
        expect(trimmed.readUInt32BE(16)).toBe(4);
        expect(trimmed.readUInt32BE(20)).toBe(4);

        // Corrupt last byte of IHDR CRC -> returns original Buffer untouched
        const badCrc = Buffer.from(valid);
        badCrc[8 + 4 + 13 + 3]! ^= 0xff;
        expect(trimPngTransparentBorder(badCrc)).toBe(badCrc);

        // Missing IEND chunk -> returns original Buffer untouched
        const noIend = valid.subarray(0, valid.byteLength - 12);
        expect(trimPngTransparentBorder(noIend)).toBe(noIend);

        // Invalid PLTE length (not divisible by 3) -> returns original Buffer untouched
        const badPlte = encodeTestPng(W, H, 3, Buffer.alloc((W + 1) * H, 0), [makeChunk("PLTE", Buffer.from([1, 2, 3, 4]))]);
        expect(trimPngTransparentBorder(badPlte)).toBe(badPlte);
    });
});
