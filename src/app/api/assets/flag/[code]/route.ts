import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const SAFE_FLAG_CODE_RE = /^[0-9a-f]{4,6}(?:-[0-9a-f]{4,6}){1,7}$/;
const APPLE_EMOJI_CDN = "https://cdn.jsdelivr.net/npm/emoji-datasource-apple/img/apple/64";
const MAX_FLAG_PNG_BYTES = 262_144;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMMUTABLE_HEADERS = {
    "Content-Type": "image/png",
    "Cache-Control": "public, max-age=31536000, immutable",
    "Cross-Origin-Resource-Policy": "same-origin",
} as const;

/** Verifies an 8-byte PNG header signature and enforces a 256KB ceiling on proxied flag sprites. */
export const isValidPngBuffer = (buf: Uint8Array): boolean => {
    if (buf.byteLength <= PNG_MAGIC.byteLength || buf.byteLength > MAX_FLAG_PNG_BYTES) return false;
    for (let i = 0; i < PNG_MAGIC.byteLength; i++) {
        if (buf[i] !== PNG_MAGIC[i]) return false;
    }
    return true;
};

const resolveFlagCacheDir = async (): Promise<string | null> => {
    const candidates = [
        path.join(process.cwd(), ".next", "cache", "tpe-flags"),
        path.join(os.tmpdir(), "tpe-flags"),
    ];
    for (const dir of candidates) {
        try {
            await fs.promises.mkdir(dir, { recursive: true });
            return dir;
        } catch { /* try next writable cache dir */ }
    }
    return null;
};

/** Serves Apple waving flag PNGs from same-origin disk cache, lazily fetching once from upstream jsDelivr. */
export async function GET(_request: Request, ctx: { params: Promise<{ code: string }> }): Promise<Response> {
    const { code: rawCode } = await ctx.params;
    const code = (rawCode || "").trim();
    if (!SAFE_FLAG_CODE_RE.test(code)) {
        return Response.json({ error: "Invalid flag codepoint" }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }

    const cacheDir = await resolveFlagCacheDir();
    const cachedPath = cacheDir ? path.join(cacheDir, `${code}.png`) : null;
    if (cachedPath) {
        try {
            const cachedBuf = await fs.promises.readFile(cachedPath);
            if (isValidPngBuffer(cachedBuf)) {
                return new Response(cachedBuf, { status: 200, headers: IMMUTABLE_HEADERS });
            }
        } catch { /* cache miss */ }
    }

    try {
        const upstream = await fetch(`${APPLE_EMOJI_CDN}/${code}.png`, { signal: AbortSignal.timeout(8000) });
        if (upstream.status === 404) {
            return Response.json({ error: "Flag not found" }, { status: 404, headers: { "Cache-Control": "public, max-age=3600" } });
        }
        const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
        if (!upstream.ok || !contentType.includes("image/png")) {
            return Response.json({ error: "Invalid upstream flag response" }, { status: 502, headers: { "Cache-Control": "no-store" } });
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (!isValidPngBuffer(buf)) {
            return Response.json({ error: "Invalid PNG payload" }, { status: 502, headers: { "Cache-Control": "no-store" } });
        }
        if (cachedPath) {
            const tmpPath = `${cachedPath}.tmp-${crypto.randomUUID()}`;
            try {
                await fs.promises.writeFile(tmpPath, buf);
                await fs.promises.rename(tmpPath, cachedPath);
            } catch {
                await fs.promises.unlink(tmpPath).catch(() => {});
            }
        }
        return new Response(buf, { status: 200, headers: IMMUTABLE_HEADERS });
    } catch {
        return Response.json({ error: "Flag fetch timed out" }, { status: 502, headers: { "Cache-Control": "no-store" } });
    }
}
