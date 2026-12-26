import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import type http from "node:http";
import https from "node:https";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createDefaultVideoDraft } from "@/types/news";
import {
    CACHE_DIR,
    createFfmpegProgressListener,
    createFileWebStream,
    createNdjsonResponse,
    pinCachedMedia,
    isMediaPinned,
    probeMediaFile,
    requestMediaDelete,
    resolveAndPinCachedVideo,
    spawnExec,
} from "@/lib/server/videoMedia";
import { FLAG_CACHE_DIR_NAME, MAX_FLAG_PNG_BYTES } from "@/lib/server/pngTrim";
import { GET as flagGet } from "@/app/api/assets/flag/[code]/route";
import { GET as proxyAssetGet } from "@/app/api/proxy/asset/route";
import { POST as exportPost } from "@/app/api/video/export/route";
import { GET as ingestGet, HEAD as ingestHead } from "@/app/api/video/ingest/route";
import { POST as transcribePost } from "@/app/api/video/transcribe/route";
import { rechunkWhisperTranscript } from "@/lib/server/whisperRechunk";

const makeMockHttpClientResponse = (statusCode: number, headers: Record<string, string>, chunks: Uint8Array[] = []) => {
    const stream = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
    stream.statusCode = statusCode;
    stream.headers = headers;
    queueMicrotask(() => {
        for (const chunk of chunks) stream.write(chunk);
        stream.end();
    });
    return stream;
};

describe("Wave 2 — videoMedia runtime primitives", () => {
    it("spawnExec captures stdout, respects close-wait, handles AbortSignal, timeoutMs, stderr 4KB cap, stdout cap, and exit signals", async () => {
        const ok = await spawnExec(process.execPath, ["-e", "process.stdout.write('hello'); process.stderr.write('warn');"]);
        expect(ok.stdout).toBe("hello");
        expect(ok.stderr).toBe("warn");

        const ac = new AbortController();
        const abortPromise = spawnExec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { signal: ac.signal });
        setTimeout(() => ac.abort(), 30);
        await expect(abortPromise).rejects.toThrow(/aborted/i);

        await expect(
            spawnExec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 40 })
        ).rejects.toThrow(/timed out/i);

        await expect(
            spawnExec(process.execPath, ["-e", "process.stdout.write('a'.repeat(4096));"], { maxStdoutBytes: 512 })
        ).rejects.toThrow(/exceeded/i);

        await expect(
            spawnExec(process.execPath, ["-e", "process.stderr.write('x'.repeat(6000)); process.exit(2);"])
        ).rejects.toSatisfy((err: unknown) => err instanceof Error && err.message.length === 4096);

        await expect(
            spawnExec(process.execPath, ["-e", "process.exit(7);"])
        ).rejects.toThrow(/exited with code 7/);
    });

    it("pinCachedMedia refcounts active pins and triggers deferred requestMediaDelete when last pin releases", async () => {
        const id = `media-test-pin-${crypto.randomUUID().slice(0, 8)}.mp4`;
        const fullPath = path.join(CACHE_DIR, id);
        await fs.promises.mkdir(CACHE_DIR, { recursive: true });
        await fs.promises.writeFile(fullPath, "stub-mp4");
        try {
            const unpin1 = pinCachedMedia([fullPath]);
            const unpin2 = pinCachedMedia([fullPath]);
            const deleted: string[] = [];
            await requestMediaDelete(id, async (name) => {
                deleted.push(name);
                await fs.promises.unlink(path.join(CACHE_DIR, name)).catch(() => {});
            });
            expect(deleted).toEqual([]);
            expect(fs.existsSync(fullPath)).toBe(true);

            unpin1();
            expect(deleted).toEqual([]);
            expect(fs.existsSync(fullPath)).toBe(true);

            unpin2();
            await new Promise<void>((r) => setTimeout(r, 20));
            expect(deleted).toEqual([id]);
            expect(fs.existsSync(fullPath)).toBe(false);
        } finally {
            await fs.promises.unlink(fullPath).catch(() => {});
        }
    });

    it("createFfmpegProgressListener deduplicates pct, computes ETA, and invokes onEnd", () => {
        const updates: Array<{ pct: number; speed?: string }> = [];
        let ended = 0;
        const onLine = createFfmpegProgressListener(10, {
            maxPct: 99,
            onUpdate: ({ pct, speed }) => updates.push({ pct, speed }),
            onEnd: () => { ended += 1; },
        });
        onLine("speed=2.0x");
        onLine("out_time_us=2000000");
        onLine("out_time_us=2000000");
        onLine("out_time_us=5000000");
        onLine("progress=end");
        expect(updates).toEqual([
            { pct: 20, speed: "2.0x" },
            { pct: 50, speed: "2.0x" },
        ]);
        expect(ended).toBe(1);
    });

    it("createNdjsonResponse, createFileWebStream, resolveCachedVideoPath, and probeMediaFile handle normal & error paths", async () => {
        const ac = new AbortController();
        const res = createNdjsonResponse(ac.signal, async (send) => {
            send({ stage: "ONE" });
            send({ stage: "TWO" });
        });
        expect(res.headers.get("content-type")).toContain("application/x-ndjson");
        expect(await res.text()).toBe('{"stage":"ONE"}\n{"stage":"TWO"}\n');

        const id = `media-test-stream-${crypto.randomUUID().slice(0, 8)}.mp4`;
        const fullPath = path.join(CACHE_DIR, id);
        await fs.promises.mkdir(CACHE_DIR, { recursive: true });
        await fs.promises.writeFile(fullPath, "0123456789");
        try {
            const pinned = await resolveAndPinCachedVideo(`/api/video/ingest?id=${id}`);
            expect(pinned?.path).toBe(fullPath);
            pinned?.unpin();
            expect(await resolveAndPinCachedVideo("/api/video/ingest?id=../etc/passwd")).toBeNull();
            const sliced = await new Response(createFileWebStream(fullPath, { start: 2, end: 5 })).text();
            expect(sliced).toBe("2345");
        } finally {
            await fs.promises.unlink(fullPath).catch(() => {});
        }

        const missingProbe = await probeMediaFile(path.join(CACHE_DIR, "does-not-exist-999.mp4"));
        expect(missingProbe.probeOk).toBe(false);
        expect(missingProbe.hasAudio).toBe(false);
    });
});

describe("Wave 2 — API routes hardening (proxy/asset, ingest HTTP 206, export, transcribe)", () => {
    it("/api/proxy/asset blocks cross-site sec-fetch-site, newly added SSRF ranges, SVG MIME, and private DNS/redirects", async () => {
        const xsite = await proxyAssetGet(new Request("http://localhost/api/proxy/asset?url=https://example.com/a.png", {
            headers: { "sec-fetch-site": "cross-site" },
        }));
        expect(xsite.status).toBe(403);

        for (const target of [
            "http://foo.localhost/a.png",
            "http://router.home.arpa/a.png",
            "http://192.88.99.1/a.png",
            "http://[fec0::1]/a.png",
            "http://[2001:2::1]/a.png",
            "http://[3fff::1]/a.png",
        ]) {
            const blocked = await proxyAssetGet(new Request(`http://localhost/api/proxy/asset?url=${encodeURIComponent(target)}`));
            expect(blocked.status).toBe(400);
        }

        // DNS resolves to private IP -> 400
        vi.spyOn(dns, "lookup").mockResolvedValueOnce([{ address: "10.0.0.8", family: 4 }] as never);
        const rebindRes = await proxyAssetGet(new Request("http://localhost/api/proxy/asset?url=https://rebind.example/a.png"));
        expect(rebindRes.status).toBe(400);

        // Public DNS -> reject non-raster SVG with 415
        vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
        vi.spyOn(https, "request").mockImplementation(((_opts: unknown, cb: (res: http.IncomingMessage) => void) => {
            cb(makeMockHttpClientResponse(200, { "content-type": "image/svg+xml" }) as unknown as http.IncomingMessage);
            return { on: () => {}, end: () => {} } as unknown as http.ClientRequest;
        }) as never);
        const svgRes = await proxyAssetGet(new Request("http://localhost/api/proxy/asset?url=https://cdn.example/vector.svg"));
        expect(svgRes.status).toBe(415);

        // Redirect hop to private IP blocked cleanly with 400
        vi.spyOn(https, "request").mockImplementation(((_opts: unknown, cb: (res: http.IncomingMessage) => void) => {
            cb(makeMockHttpClientResponse(302, { location: "http://127.0.0.1/secret.png" }) as unknown as http.IncomingMessage);
            return { on: () => {}, end: () => {} } as unknown as http.ClientRequest;
        }) as never);
        const redirectPrivate = await proxyAssetGet(new Request("http://localhost/api/proxy/asset?url=https://cdn.example/hop.png"));
        expect(redirectPrivate.status).toBe(400);
    });

    it("/api/video/ingest supports RFC 9110 ETag/304, HEAD ?frameIndex, single-range 206, If-Range & multi-range 200", async () => {
        const id = `media-test-206-${crypto.randomUUID().slice(0, 8)}.mp4`;
        const fullPath = path.join(CACHE_DIR, id);
        const fiName = `${id}.tpe-frame-index.json`;
        const fiPath = path.join(CACHE_DIR, fiName);
        await fs.promises.mkdir(CACHE_DIR, { recursive: true });
        await fs.promises.writeFile(fullPath, "ABCDEFGHIJ");
        await fs.promises.writeFile(fiPath, JSON.stringify({ fps: 30, cfr: true, keyframes: [0] }));
        try {
            const headRes = await ingestHead(new Request(`http://localhost/api/video/ingest?id=${id}`, { method: "HEAD" }));
            expect(headRes.status).toBe(200);
            const etag = headRes.headers.get("etag");
            expect(etag).toBe(`"${id}-10"`);

            const headFi = await ingestHead(new Request(`http://localhost/api/video/ingest?frameIndex=${encodeURIComponent(fiName)}`, { method: "HEAD" }));
            expect(headFi.status).toBe(200);
            expect(headFi.headers.get("content-type")).toBe("application/json");

            const notMod = await ingestGet(new Request(`http://localhost/api/video/ingest?id=${id}`, {
                headers: { "if-none-match": etag! },
            }));
            expect(notMod.status).toBe(304);

            const partial = await ingestGet(new Request(`http://localhost/api/video/ingest?id=${id}`, {
                headers: { range: "bytes=1-4", "if-range": etag! },
            }));
            expect(partial.status).toBe(206);
            expect(partial.headers.get("content-range")).toBe("bytes 1-4/10");
            expect(await partial.text()).toBe("BCDE");

            const multiRange = await ingestGet(new Request(`http://localhost/api/video/ingest?id=${id}`, {
                headers: { range: "bytes=0-1, 4-5" },
            }));
            expect(multiRange.status).toBe(200);
            expect(await multiRange.text()).toBe("ABCDEFGHIJ");

            const badRange = await ingestGet(new Request(`http://localhost/api/video/ingest?id=${id}`, {
                headers: { range: "bytes=999-1000" },
            }));
            expect(badRange.status).toBe(416);
        } finally {
            await fs.promises.unlink(fullPath).catch(() => {});
            await fs.promises.unlink(fiPath).catch(() => {});
        }
    });

    it("/api/video/export rejects invalid overlayMap and >600s timelines; /api/video/transcribe handles invalid payloads and strips ♪♫", async () => {
        const draft = createDefaultVideoDraft();
        const fdBadMap = new FormData();
        fdBadMap.set("draft", JSON.stringify(draft));
        fdBadMap.set("overlayMap", "not-json");
        const badMapRes = await exportPost(new Request("http://localhost/api/video/export", { method: "POST", body: fdBadMap }));
        expect(badMapRes.status).toBe(400);

        const badJson = await transcribePost(new Request("http://localhost/api/video/transcribe", { method: "POST", body: "{" }));
        expect(badJson.status).toBe(400);

        const missingVid = await transcribePost(new Request("http://localhost/api/video/transcribe", {
            method: "POST",
            body: JSON.stringify({ videoUrl: "/api/video/ingest?id=media-nonexistent.mp4" }),
        }));
        expect(missingVid.status).toBe(400);

        const cleaned = rechunkWhisperTranscript([
            { offsets: { from: 0, to: 1500 }, text: "[Music] ♪ Breaking update ♫ (applause)" },
        ]);
        expect(cleaned.map((s) => s.text).join(" ")).toBe("Breaking update");
    });

    it("B11, B28, B29 & B35: enforces flag 256KB streaming cap, unlinks on stream cancel close, pins atomically, rejects missing custom scene clips, and caps transcribe JSON", async () => {
        // B28: createFileWebStream unlinks temp file cleanly after cancel() once fd closes
        const tmpFile = path.join(CACHE_DIR, `tmp-cancel-${crypto.randomUUID().slice(0, 8)}.bin`);
        await fs.promises.mkdir(CACHE_DIR, { recursive: true });
        await fs.promises.writeFile(tmpFile, Buffer.alloc(64 * 1024, 0x41));
        const cancelStream = createFileWebStream(tmpFile, { unlinkOnClose: true });
        await cancelStream.cancel();
        await new Promise((r) => setTimeout(r, 80));
        expect(fs.existsSync(tmpFile)).toBe(false);

        // B29: resolveAndPinCachedVideo pins before returning and releases cleanly on missing files
        const pinId = `media-pin-${crypto.randomUUID().slice(0, 8)}.mp4`;
        const pinPath = path.join(CACHE_DIR, pinId);
        await fs.promises.writeFile(pinPath, "DATA");
        try {
            const pinned = await resolveAndPinCachedVideo(`/api/video/ingest?id=${pinId}`);
            expect(pinned?.path).toBe(pinPath);
            expect(isMediaPinned(pinId)).toBe(true);
            pinned?.unpin();
            expect(isMediaPinned(pinId)).toBe(false);

            const missingId = `media-missing-${crypto.randomUUID().slice(0, 8)}.mp4`;
            expect(await resolveAndPinCachedVideo(`/api/video/ingest?id=${missingId}`)).toBeNull();
            expect(isMediaPinned(missingId)).toBe(false);

            // B29: export fails fast with 400 if a custom /api/video/ingest scene clip is missing
            const missingSceneDraft = createDefaultVideoDraft();
            missingSceneDraft.videoUrl = `/api/video/ingest?id=${pinId}`;
            missingSceneDraft.scenes = [
                { id: "s1", title: "Hook", duration: 4 },
                { id: "s2", title: "Custom", duration: 4, mediaType: "video", mediaUrl: `/api/video/ingest?id=${missingId}` },
            ];
            const fdMissing = new FormData();
            fdMissing.set("draft", JSON.stringify(missingSceneDraft));
            fdMissing.set("overlayMap", JSON.stringify([0, 0]));
            const missingSceneRes = await exportPost(new Request("http://localhost/api/video/export", { method: "POST", body: fdMissing }));
            expect(missingSceneRes.status).toBe(400);
            expect(isMediaPinned(pinId)).toBe(false);
        } finally {
            await fs.promises.unlink(pinPath).catch(() => {});
        }

        // B35: transcribe rejects >1MB JSON payload with 413 even without Content-Length
        const oversizedRes = await transcribePost(new Request("http://localhost/api/video/transcribe", {
            method: "POST",
            body: "x".repeat(1024 * 1024 + 16),
        }));
        expect(oversizedRes.status).toBe(413);

        // B11: flag proxy enforces MAX_FLAG_PNG_BYTES (256KB) and cancels oversized upstream stream
        const flagCode = "1f1ff-1f1ff";
        const flagCachePath = path.join(process.cwd(), ".next", "cache", FLAG_CACHE_DIR_NAME, `${flagCode}.png`);
        await fs.promises.unlink(flagCachePath).catch(() => {});
        let bodyCancelled = false;
        const hugePng = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(MAX_FLAG_PNG_BYTES + 1024));
                controller.close();
            },
            cancel() { bodyCancelled = true; },
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(hugePng, {
            status: 200,
            headers: { "content-type": "image/png", "content-length": String(MAX_FLAG_PNG_BYTES + 1024) },
        }));
        try {
            const flagRes = await flagGet(
                new Request(`http://localhost/api/assets/flag/${flagCode}`),
                { params: Promise.resolve({ code: flagCode }) }
            );
            expect(flagRes.status).toBe(502);
            expect(bodyCancelled).toBe(true);
        } finally {
            await fs.promises.unlink(flagCachePath).catch(() => {});
        }
    });
});
