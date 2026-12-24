import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FLAG_CACHE_DIR_NAME, isValidPngBuffer, SAFE_FLAG_CODE_RE, trimPngTransparentBorder } from "@/lib/server/pngTrim";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const APPLE_EMOJI_160_CDN = "https://cdn.jsdelivr.net/gh/iamcal/emoji-data@master/img-apple-160";
const APPLE_EMOJI_64_FALLBACK_CDN = "https://cdn.jsdelivr.net/npm/emoji-datasource-apple/img/apple/64";
const MAX_FLAG_BYTES = 2 * 1024 * 1024;
const IMMUTABLE_HEADERS = {
    "Content-Type": "image/png",
    "Cache-Control": "public, max-age=31536000, immutable",
    "Cross-Origin-Resource-Policy": "same-origin",
} as const;

const resolveFlagCacheDir = async (): Promise<string | null> => {
    const candidates = [
        path.join(process.cwd(), ".next", "cache", FLAG_CACHE_DIR_NAME),
        path.join(os.tmpdir(), FLAG_CACHE_DIR_NAME),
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
export async function GET(request: Request, ctx: { params: Promise<{ code: string }> }): Promise<Response> {
    if (request.signal.aborted) return new Response(null, { status: 499 });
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

    const fetchSignal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    try {
        let upstream = await fetch(`${APPLE_EMOJI_160_CDN}/${code}.png`, { signal: fetchSignal });
        if (upstream.status === 404 || !upstream.ok) {
            upstream = await fetch(`${APPLE_EMOJI_64_FALLBACK_CDN}/${code}.png`, { signal: fetchSignal });
        }
        if (upstream.status === 404) {
            return Response.json({ error: "Flag not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
        }
        const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
        if (!upstream.ok || !contentType.includes("image/png")) {
            return Response.json({ error: "Invalid upstream flag response" }, { status: 502, headers: { "Cache-Control": "no-store" } });
        }
        const rawContentLength = Number(upstream.headers.get("content-length") || 0);
        if (Number.isFinite(rawContentLength) && rawContentLength > MAX_FLAG_BYTES) {
            return Response.json({ error: "Upstream flag exceeds size limit" }, { status: 502, headers: { "Cache-Control": "no-store" } });
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.byteLength > MAX_FLAG_BYTES || !isValidPngBuffer(buf)) {
            return Response.json({ error: "Invalid PNG payload" }, { status: 502, headers: { "Cache-Control": "no-store" } });
        }
        const trimmed = trimPngTransparentBorder(buf);
        const finalBuf = isValidPngBuffer(trimmed) ? trimmed : buf;
        if (cachedPath) {
            const tmpPath = `${cachedPath}.tmp-${crypto.randomUUID()}`;
            try {
                await fs.promises.writeFile(tmpPath, finalBuf);
                await fs.promises.rename(tmpPath, cachedPath);
            } catch {
                await fs.promises.unlink(tmpPath).catch(() => {});
            }
        }
        return new Response(Uint8Array.from(finalBuf), { status: 200, headers: IMMUTABLE_HEADERS });
    } catch {
        if (request.signal.aborted) return new Response(null, { status: 499 });
        return Response.json({ error: "Flag fetch timed out" }, { status: 502, headers: { "Cache-Control": "no-store" } });
    }
}
