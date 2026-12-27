import { NextResponse } from "next/server";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { createByteLimitTransform, jsonNoStore } from "@/lib/server/videoMedia";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_URL_LENGTH = 4096;
const MAX_REDIRECTS = 3;
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const BLOCKED_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "::", "0.0.0.0", "metadata.google.internal"]);
const ALLOWED_RASTER_IMAGE_MIMES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/avif",
    "image/gif",
    "image/apng",
    "image/bmp",
    "image/x-icon",
    "image/vnd.microsoft.icon",
    "image/heic",
    "image/heif",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const normalizeHost = (raw: string): string =>
    raw.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]?.replace(/\.+$/, "") ?? "";

const PRIVATE_IPV4 = new net.BlockList();
for (const [netAddr, prefix] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
    ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) PRIVATE_IPV4.addSubnet(netAddr, prefix, "ipv4");
const PRIVATE_IPV6 = new net.BlockList();
for (const [netAddr, prefix] of [
    ["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
    ["100::", 64], ["2001::", 32], ["2001:2::", 48], ["2001:db8::", 32],
    ["2002::", 16], ["3fff::", 20], ["fc00::", 7], ["fe80::", 10],
    ["fec0::", 10], ["ff00::", 8],
] as const) PRIVATE_IPV6.addSubnet(netAddr, prefix, "ipv6");

const isPrivateOrReservedHost = (rawHost: string): boolean => {
    const host = normalizeHost(rawHost);
    if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost") || host.endsWith(".home.arpa")) return true;
    const ipVer = net.isIP(host);
    if (ipVer === 4) return PRIVATE_IPV4.check(host, "ipv4");
    if (ipVer === 6) return PRIVATE_IPV6.check(host, "ipv6");
    return host.includes(":");
};

interface PinnedAddress {
    address: string;
    family: 4 | 6;
}

const PROXY_REQUEST_HEADERS: Readonly<Record<string, string>> = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Fetch-Dest": "image",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Site": "cross-site",
    "Referer": "https://www.google.com/",
};

const validateAndPinTarget = async (
    rawUrl: string,
    signal: AbortSignal
): Promise<{ parsedUrl: URL; pinned: PinnedAddress } | NextResponse> => {
    if (!rawUrl || rawUrl.length > MAX_URL_LENGTH) {
        return jsonNoStore({ error: "Missing or invalid URL parameter" }, 400);
    }
    let parsedUrl: URL;
    try { parsedUrl = new URL(rawUrl); } catch { return jsonNoStore({ error: "Invalid URL" }, 400); }

    const cleanHost = normalizeHost(parsedUrl.hostname);
    if (
        (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")
        || parsedUrl.username || parsedUrl.password
        || !ALLOWED_PORTS.has(parsedUrl.port)
        || isPrivateOrReservedHost(cleanHost)
    ) {
        return jsonNoStore({ error: "Unsupported URL target" }, 400);
    }

    const ipKind = net.isIP(cleanHost);
    if (ipKind === 4 || ipKind === 6) {
        return { parsedUrl, pinned: { address: cleanHost, family: ipKind } };
    }

    try {
        const resolved = await new Promise<Array<{ address: string; family: number }>>((resolveDns, rejectDns) => {
            if (signal.aborted) { rejectDns(signal.reason ?? new DOMException("DNS lookup aborted", "AbortError")); return; }
            const onAbort = () => rejectDns(signal.reason ?? new DOMException("DNS lookup aborted", "AbortError"));
            signal.addEventListener("abort", onAbort, { once: true });
            dns.lookup(cleanHost, { all: true }).then(
                (res) => { signal.removeEventListener("abort", onAbort); resolveDns(res); },
                (err) => { signal.removeEventListener("abort", onAbort); rejectDns(err); }
            );
        });
        if (resolved.length === 0 || resolved.some((entry) => isPrivateOrReservedHost(entry.address))) {
            return jsonNoStore({ error: "Unsupported URL target" }, 400);
        }
        const first = resolved[0]!;
        const family: 4 | 6 = first.family === 6 || net.isIPv6(first.address) ? 6 : 4;
        return { parsedUrl, pinned: { address: first.address, family } };
    } catch (err) {
        if (signal.aborted) throw err;
        return jsonNoStore({ error: "Failed to resolve target host" }, 400);
    }
};

/** Opens an HTTP/HTTPS GET pinned to the pre-validated IP (prevents DNS rebinding TOCTOU while keeping TLS SNI). */
const openPinnedGet = (parsedUrl: URL, pinned: PinnedAddress, signal: AbortSignal): Promise<http.IncomingMessage> =>
    new Promise((resolveReq, rejectReq) => {
        if (signal.aborted) { rejectReq(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
        const isHttps = parsedUrl.protocol === "https:";
        const cleanHost = normalizeHost(parsedUrl.hostname);
        const port = parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80);
        const pinnedLookup = (
            _hostname: string,
            options: unknown,
            cb: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
        ) => {
            if (options && typeof options === "object" && (options as { all?: boolean }).all) {
                cb(null, [{ address: pinned.address, family: pinned.family }]);
            } else {
                cb(null, pinned.address, pinned.family);
            }
        };

        const req = (isHttps ? https : http).request(
            {
                protocol: parsedUrl.protocol,
                hostname: parsedUrl.hostname,
                port,
                path: `${parsedUrl.pathname}${parsedUrl.search}`,
                method: "GET",
                headers: { ...PROXY_REQUEST_HEADERS, Host: parsedUrl.host },
                lookup: pinnedLookup as unknown as http.RequestOptions["lookup"],
                ...(isHttps ? { servername: net.isIP(cleanHost) === 0 ? cleanHost : undefined } : {}),
                signal,
            },
            (res) => resolveReq(res)
        );
        req.on("error", rejectReq);
        req.end();
    });

/** Proxies external image assets same-origin with DNS-pinned SSRF protection and up to 3 validated redirects. */
export async function GET(request: Request) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    if (request.headers.get("sec-fetch-site") === "cross-site") {
        return jsonNoStore({ error: "Cross-site proxy requests are forbidden" }, 403);
    }
    const imageUrl = new URL(request.url).searchParams.get("url");
    if (!imageUrl || imageUrl.length > MAX_URL_LENGTH) {
        return jsonNoStore({ error: "Missing or invalid URL parameter" }, 400);
    }

    const timeoutSignal = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([request.signal, timeoutSignal]);

    try {
        let currentUrl = imageUrl;
        let response: http.IncomingMessage | null = null;

        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const target = await validateAndPinTarget(currentUrl, signal);
            if (target instanceof NextResponse) return target;

            const res = await openPinnedGet(target.parsedUrl, target.pinned, signal);
            const status = res.statusCode ?? 0;

            if (REDIRECT_STATUSES.has(status)) {
                const location = res.headers.location;
                res.resume();
                res.destroy();
                if (!location || hop === MAX_REDIRECTS) {
                    return jsonNoStore({ error: "Too many redirects" }, 502);
                }
                try { currentUrl = new URL(location, target.parsedUrl).toString(); } catch {
                    return jsonNoStore({ error: "Invalid redirect URL" }, 502);
                }
                continue;
            }

            response = res;
            break;
        }

        if (!response) return jsonNoStore({ error: "Upstream fault" }, 502);
        const status = response.statusCode ?? 0;
        const destroyBody = () => { response.resume(); response.destroy(); };
        if (status < 200 || status >= 300) {
            destroyBody();
            return jsonNoStore({ error: `Upstream fault: ${status}` }, 502);
        }

        const rawContentType = response.headers["content-type"];
        const mime = (rawContentType || "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!ALLOWED_RASTER_IMAGE_MIMES.has(mime)) {
            destroyBody();
            return jsonNoStore({ error: "Invalid asset type" }, 415);
        }

        const rawContentLength = response.headers["content-length"];
        const contentLength = Number(rawContentLength || 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
            destroyBody();
            return jsonNoStore({ error: "Image exceeds 25MB limit" }, 413);
        }

        const webStream = Readable.toWeb(response) as ReadableStream<Uint8Array>;
        const safeBody = webStream.pipeThrough(createByteLimitTransform(MAX_IMAGE_BYTES));
        return new Response(safeBody, {
            headers: {
                "Content-Type": mime,
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'none'; sandbox",
                "Cross-Origin-Resource-Policy": "same-origin",
                "Cache-Control": "private, max-age=86400",
            },
        });
    } catch (e) {
        if (timeoutSignal.aborted || (e instanceof Error && e.name === "TimeoutError")) {
            return jsonNoStore({ error: "Upstream image request timed out" }, 504);
        }
        if (request.signal.aborted || (e instanceof Error && e.name === "AbortError")) {
            return new Response(null, { status: 499 });
        }
        const errorMsg = e instanceof Error ? e.message : "Proxy Failure";
        console.error("ASSET_PROXY_FAULT:", errorMsg);
        return jsonNoStore({ error: "Upstream image fetch failed" }, 502);
    }
}
