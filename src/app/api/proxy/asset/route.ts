import { NextResponse } from "next/server";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { createByteLimitTransform, jsonNoStore } from "@/lib/server/videoMedia";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

const isPrivateIpv4Octets = (a: number, b: number, c: number): boolean =>
    a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99) // 192.88.99.0/24 6to4 relay anycast
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113);

const expandIpv6 = (ip: string): number[] | null => {
    const [headRaw, tailRaw, extra] = ip.split("::");
    if (extra !== undefined) return null;
    const parsePart = (part: string): number[] | null => {
        if (!part) return [];
        const groups: number[] = [];
        for (const seg of part.split(":")) {
            if (seg.includes(".")) {
                if (!net.isIPv4(seg)) return null;
                const [a, b, c, d] = seg.split(".").map(Number) as [number, number, number, number];
                groups.push((a << 8) | b, (c << 8) | d);
            } else if (/^[0-9a-f]{1,4}$/i.test(seg)) {
                groups.push(parseInt(seg, 16));
            } else {
                return null;
            }
        }
        return groups;
    };
    const head = parsePart(headRaw ?? "");
    const tail = tailRaw !== undefined ? parsePart(tailRaw) : [];
    if (!head || !tail) return null;
    if (tailRaw === undefined) return head.length === 8 ? head : null;
    const missing = 8 - head.length - tail.length;
    return missing >= 1 ? [...head, ...new Array<number>(missing).fill(0), ...tail] : null;
};

const isPrivateIpv6 = (ip: string): boolean => {
    const g = expandIpv6(ip);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5] = g as [number, number, number, number, number, number, number, number];
    const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
    return (zero4 && g4 === 0 && g5 === 0) // ::/96 (::, ::1, IPv4-compatible)
        || (zero4 && ((g4 === 0 && g5 === 0xffff) || (g4 === 0xffff && g5 === 0))) // IPv4-mapped/translated
        || (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 1)) // NAT64
        || (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) // 100::/64 discard
        || (g0 === 0x2001 && (g1 === 0 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0))) // Teredo, doc & 2001:2::/48 benchmarking
        || g0 === 0x2002 // 6to4 IPv4 tunnel
        || (g0 === 0x3fff && (g1 & 0xf000) === 0) // RFC 9637 3fff::/20 documentation
        || (g0 & 0xfe00) === 0xfc00 // fc00::/7 unique local
        || (g0 & 0xffc0) === 0xfe80 // fe80::/10 link-local
        || (g0 & 0xffc0) === 0xfec0 // fec0::/10 deprecated site-local
        || (g0 & 0xff00) === 0xff00; // ff00::/8 multicast
};

const isPrivateOrReservedHost = (rawHost: string): boolean => {
    const host = normalizeHost(rawHost);
    if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost") || host.endsWith(".home.arpa")) return true;
    if (net.isIPv4(host)) {
        const [a, b, c] = host.split(".").map(Number) as [number, number, number, number];
        return isPrivateIpv4Octets(a, b, c);
    }
    return net.isIPv6(host) || host.includes(":") ? isPrivateIpv6(host) : false;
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

        const rawContentType = Array.isArray(response.headers["content-type"])
            ? response.headers["content-type"][0]
            : response.headers["content-type"];
        const mime = (rawContentType || "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!ALLOWED_RASTER_IMAGE_MIMES.has(mime)) {
            destroyBody();
            return jsonNoStore({ error: "Invalid asset type" }, 415);
        }

        const rawContentLength = Array.isArray(response.headers["content-length"])
            ? response.headers["content-length"][0]
            : response.headers["content-length"];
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
        return jsonNoStore({ error: errorMsg }, 502);
    }
}
