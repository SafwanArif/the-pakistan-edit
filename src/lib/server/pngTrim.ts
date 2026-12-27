import type { Buffer } from "node:buffer";

export const FLAG_CACHE_DIR_NAME = "tpe-flags";
export const MAX_FLAG_PNG_BYTES = 512 * 1024;
export const SAFE_FLAG_CODE_RE = /^[0-9a-f]{4,6}(?:-[0-9a-f]{4,6}){1,7}$/;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_IEND = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82] as const;

/** Verifies the 8-byte PNG signature. */
export const isValidPngBuffer = (buf: Uint8Array): boolean => {
    if (buf.length < 8) return false;
    for (let i = 0; i < PNG_SIG.length; i++) if (buf[i] !== PNG_SIG[i]) return false;
    return true;
};

/**
 * Crops fully transparent (`alpha === 0`) borders from a PNG using Next.js's installed `sharp` (`libvips`).
 * Scans the extracted alpha channel directly because `sharp.trim()` measures RGB+A distance and misses
 * transparent pixels with non-zero RGB bytes. Falls back cleanly to returning `buf` untouched on error.
 */
export const trimPngTransparentBorder = async (buf: Buffer): Promise<Buffer> => {
    if (buf.length < 36 || !isValidPngBuffer(buf)) return buf;
    for (let i = 0; i < PNG_IEND.length; i++) if (buf[buf.length - PNG_IEND.length + i] !== PNG_IEND[i]) return buf;
    try {
        const sharpMod = await import("sharp");
        const sharp = sharpMod.default;
        const { data, info } = await sharp(buf)
            .ensureAlpha()
            .extractChannel("alpha")
            .raw()
            .toBuffer({ resolveWithObject: true });

        const { width, height } = info;
        if (width < 1 || height < 1 || data.length < width * height) return buf;

        let minX = width, minY = height, maxX = -1, maxY = -1;
        for (let y = 0; y < height; y++) {
            const row = y * width;
            for (let x = 0; x < width; x++) {
                if (data[row + x] === 0) continue;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
        if (maxX < minX || maxY < minY) return buf;
        const cropW = maxX - minX + 1;
        const cropH = maxY - minY + 1;
        if (cropW === width && cropH === height) return buf;

        return await sharp(buf)
            .extract({ left: minX, top: minY, width: cropW, height: cropH })
            .keepIccProfile()
            .png()
            .toBuffer();
    } catch {
        return buf;
    }
};
