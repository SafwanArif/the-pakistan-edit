import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FLAG_CACHE_DIR_NAME, isValidPngBuffer, MAX_FLAG_PNG_BYTES, SAFE_FLAG_CODE_RE, trimPngTransparentBorder } from "@/lib/server/pngTrim";
import { createByteLimitTransform, jsonNoStore } from "@/lib/server/videoMedia";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const APPLE_EMOJI_160_CDN = "https://cdn.jsdelivr.net/gh/iamcal/emoji-data@master/img-apple-160";
const APPLE_EMOJI_64_FALLBACK_CDN = "https://cdn.jsdelivr.net/npm/emoji-datasource-apple/img/apple/64";
const IMMUTABLE_HEADERS = {
    "Content-Type": "image/png",
    "Cache-Control": "public, max-age=31536000, immutable",
    "Cross-Origin-Resource-Policy": "same-origin",
} as const;

const toResponseView = (buf: Buffer): Uint8Array<ArrayBuffer> =>
    new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);

let flagCacheDirPromise: Promise<string | null> | null = null;
const resolveFlagCacheDir = (): Promise<string | null> => {
    if (!flagCacheDirPromise) {
        flagCacheDirPromise = (async () => {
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
            flagCacheDirPromise = null;
            return null;
        })();
    }
    return flagCacheDirPromise;
};

/** Serves Apple waving flag PNGs from same-origin disk cache, lazily fetching once from upstream jsDelivr. */
export async function GET(request: Request, ctx: { params: Promise<{ code: string }> }): Promise<Response> {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    const { code: rawCode } = await ctx.params;
    const code = (rawCode || "").trim();
    if (!SAFE_FLAG_CODE_RE.test(code)) {
        return jsonNoStore({ error: "Invalid flag codepoint" }, 400);
    }

    const cacheDir = await resolveFlagCacheDir();
    const cachedPath = cacheDir ? path.join(cacheDir, `${code}.png`) : null;
    if (cachedPath) {
        try {
            const cachedBuf = await fs.promises.readFile(cachedPath);
            if (isValidPngBuffer(cachedBuf)) {
                return new Response(toResponseView(cachedBuf), { status: 200, headers: IMMUTABLE_HEADERS });
            }
        } catch { /* cache miss */ }
    }

    const timeoutSignal = AbortSignal.timeout(8000);
    const fetchSignal = AbortSignal.any([request.signal, timeoutSignal]);
    try {
        let upstream = await fetch(`${APPLE_EMOJI_160_CDN}/${code}.png`, { signal: fetchSignal });
        if (!upstream.ok) {
            void upstream.body?.cancel().catch(() => {});
            upstream = await fetch(`${APPLE_EMOJI_64_FALLBACK_CDN}/${code}.png`, { signal: fetchSignal });
        }
        if (upstream.status === 404) {
            void upstream.body?.cancel().catch(() => {});
            return jsonNoStore({ error: "Flag not found" }, 404);
        }
        const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
        if (!upstream.ok || !contentType.includes("image/png")) {
            void upstream.body?.cancel().catch(() => {});
            return jsonNoStore({ error: "Invalid upstream flag response" }, 502);
        }
        const rawContentLength = Number(upstream.headers.get("content-length") || 0);
        if (Number.isFinite(rawContentLength) && rawContentLength > MAX_FLAG_PNG_BYTES) {
            void upstream.body?.cancel().catch(() => {});
            return jsonNoStore({ error: "Upstream flag exceeds size limit" }, 502);
        }
        if (!upstream.body) {
            return jsonNoStore({ error: "Invalid PNG payload" }, 502);
        }
        const limitedStream = upstream.body.pipeThrough(createByteLimitTransform(MAX_FLAG_PNG_BYTES));
        let rawArrayBuf: ArrayBuffer;
        try {
            rawArrayBuf = await new Response(limitedStream).arrayBuffer();
        } catch {
            if (request.signal.aborted) return new Response(null, { status: 499 });
            if (timeoutSignal.aborted) return jsonNoStore({ error: "Flag fetch timed out" }, 504);
            return jsonNoStore({ error: "Upstream flag exceeds size limit" }, 502);
        }
        const buf = Buffer.from(rawArrayBuf);
        if (!isValidPngBuffer(buf)) {
            return jsonNoStore({ error: "Invalid PNG payload" }, 502);
        }
        const trimmed = await trimPngTransparentBorder(buf);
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
        return new Response(toResponseView(finalBuf), { status: 200, headers: IMMUTABLE_HEADERS });
    } catch {
        if (request.signal.aborted) return new Response(null, { status: 499 });
        if (timeoutSignal.aborted) return jsonNoStore({ error: "Flag fetch timed out" }, 504);
        return jsonNoStore({ error: "Flag fetch failed" }, 502);
    }
}
