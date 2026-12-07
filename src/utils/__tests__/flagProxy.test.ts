import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GET, isValidPngBuffer, SAFE_FLAG_CODE_RE } from "@/app/api/assets/flag/[code]/route";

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
        const cacheDir = path.join(process.cwd(), ".next", "cache", "tpe-flags");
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
