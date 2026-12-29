import { createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { encodeStream, ifNoneMatchHits, isCompressibleType, negotiateEncoding, weakEtag } from "../src/runtime/compress.js";
import { precompressDir } from "../scripts/precompress.js";

const ADMIN_EMAIL = "admin@runtime-compress.test";
const ADMIN_PASSWORD = "admin-pass-123";

let db: Db;
let app: FastifyInstance;
let webDir: string;
let adminCookie: string;
let pageId: string;

const ASSET_BODY = `export const bundle = "${"wikirazom ".repeat(400)}";\n`;

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    await db.query(
        "INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)",
        [newId(), ADMIN_EMAIL, "Адмін", await hashPassword(ADMIN_PASSWORD)],
    );
    webDir = mkdtempSync(join(tmpdir(), "wrz-runtime-web-"));
    mkdirSync(join(webDir, "assets"));
    writeFileSync(join(webDir, "index.html"), `<!doctype html><title>WikiRazom</title><div id="root"></div>${" ".repeat(1200)}`);
    writeFileSync(join(webDir, "assets", "app-1a2b3c4d.js"), ASSET_BODY);
    writeFileSync(join(webDir, "assets", "logo-9f8e7d.png"), Buffer.alloc(2048, 7));
    // Same step the web build runs: .br and .gz siblings for @fastify/static's preCompressed option.
    const written = await precompressDir(webDir);
    expect(written.files).toBeGreaterThanOrEqual(2);
    app = await buildApp({ db, webDist: webDir });
    adminCookie = await login();
    // A page with a few KB of Markdown: a JSON body well above the 1 KB compression threshold.
    const space = await app.inject({ method: "POST", url: "/api/spaces", headers: { cookie: adminCookie }, payload: { key: "CMP", name: "Стиснення" } });
    expect(space.statusCode).toBe(201);
    const body = Array.from({ length: 80 }, (_, i) => `Абзац ${i}: текст для перевірки стиснення відповіді API.`).join("\n\n");
    const page = await app.inject({ method: "POST", url: "/api/pages", headers: { cookie: adminCookie }, payload: { spaceId: space.json().id, title: "Великий текст", contentMd: body } });
    expect(page.statusCode).toBe(201);
    pageId = page.json().id;
}, 60_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
    if (webDir) rmSync(webDir, { recursive: true, force: true });
});

async function login(): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
    const header = String(res.headers["set-cookie"] ?? "");
    const match = /wrz_session=([^;]+)/.exec(header);
    return `wrz_session=${match?.[1] ?? ""}`;
}

describe("Accept-Encoding negotiation", () => {
    it("prefers brotli, then gzip, and honours q=0 and *", () => {
        expect(negotiateEncoding("gzip, deflate, br")).toBe("br");
        expect(negotiateEncoding("gzip")).toBe("gzip");
        expect(negotiateEncoding("br;q=0, gzip")).toBe("gzip");
        expect(negotiateEncoding("gzip;q=0, *;q=0")).toBeNull();
        expect(negotiateEncoding("*")).toBe("br");
        expect(negotiateEncoding("identity")).toBeNull();
        expect(negotiateEncoding(undefined)).toBeNull();
        expect(negotiateEncoding("")).toBeNull();
    });

    it("compresses text-like types only, never event streams or binaries", () => {
        expect(isCompressibleType("application/json; charset=utf-8")).toBe(true);
        expect(isCompressibleType("text/html; charset=utf-8")).toBe(true);
        expect(isCompressibleType("image/svg+xml")).toBe(true);
        expect(isCompressibleType("text/event-stream")).toBe(false);
        expect(isCompressibleType("image/png")).toBe(false);
        expect(isCompressibleType("application/zip")).toBe(false);
        expect(isCompressibleType(undefined)).toBe(false);
    });
});

describe("response compression", () => {
    it("serves a large JSON body as brotli when the client accepts it", async () => {
        const res = await app.inject({
            method: "GET",
            url: `/api/pages/${pageId}`,
            headers: { cookie: adminCookie, "accept-encoding": "gzip, br" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-encoding"]).toBe("br");
        expect(res.headers.vary).toContain("Accept-Encoding");
        expect(res.headers["content-length"]).toBeUndefined();
        const json = JSON.parse(brotliDecompressSync(res.rawPayload).toString("utf8"));
        expect(json.title).toBe("Великий текст");
    });

    it("falls back to gzip when brotli is refused", async () => {
        const res = await app.inject({
            method: "GET",
            url: `/api/pages/${pageId}`,
            headers: { cookie: adminCookie, "accept-encoding": "gzip;q=1, br;q=0" },
        });
        expect(res.headers["content-encoding"]).toBe("gzip");
        expect(JSON.parse(gunzipSync(res.rawPayload).toString("utf8")).title).toBe("Великий текст");
    });

    it("sends identity when the client accepts neither", async () => {
        const res = await app.inject({ method: "GET", url: `/api/pages/${pageId}`, headers: { cookie: adminCookie } });
        expect(res.headers["content-encoding"]).toBeUndefined();
        expect(res.json().title).toBe("Великий текст");
    });

    it("leaves responses under 1 KB uncompressed", async () => {
        const res = await app.inject({ method: "GET", url: "/api/health", headers: { "accept-encoding": "br, gzip" } });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-encoding"]).toBeUndefined();
        expect(res.json()).toEqual({ ok: true });
    });
});

describe("ETag and conditional GET", () => {
    it("answers 304 to a matching If-None-Match and keeps the validator", async () => {
        const first = await app.inject({ method: "GET", url: "/api/spaces", headers: { cookie: adminCookie } });
        expect(first.statusCode).toBe(200);
        const etag = first.headers.etag;
        expect(etag).toMatch(/^W\/"[0-9a-f]{24}"$/);
        expect(first.headers["cache-control"]).toBe("private, no-cache");

        const again = await app.inject({ method: "GET", url: "/api/spaces", headers: { cookie: adminCookie, "if-none-match": String(etag) } });
        expect(again.statusCode).toBe(304);
        expect(again.body).toBe("");
        expect(again.headers.etag).toBe(etag);
    });

    it("does not answer 304 for a different tag", async () => {
        const res = await app.inject({ method: "GET", url: "/api/spaces", headers: { cookie: adminCookie, "if-none-match": 'W/"0000"' } });
        expect(res.statusCode).toBe(200);
    });

    it("matches tags with the weak comparison and the * wildcard", () => {
        const tag = weakEtag("hello");
        expect(ifNoneMatchHits(tag, tag)).toBe(true);
        expect(ifNoneMatchHits(tag.replace("W/", ""), tag)).toBe(true);
        expect(ifNoneMatchHits(`"x", ${tag}`, tag)).toBe(true);
        expect(ifNoneMatchHits("*", tag)).toBe(true);
        expect(ifNoneMatchHits(undefined, tag)).toBe(false);
    });
});

describe("static assets", () => {
    it("caches hashed bundles for a year and revalidates index.html", async () => {
        const asset = await app.inject({ method: "GET", url: "/assets/app-1a2b3c4d.js" });
        expect(asset.statusCode).toBe(200);
        expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

        const index = await app.inject({ method: "GET", url: "/" });
        expect(index.statusCode).toBe(200);
        expect(index.headers["cache-control"]).toBe("no-cache");

        const spa = await app.inject({ method: "GET", url: "/spaces/some-page" });
        expect(spa.statusCode).toBe(200);
        expect(spa.headers["cache-control"]).toBe("no-cache");
    });

    it("serves the precompressed sibling for br, gzip, and the original otherwise", async () => {
        const original = Buffer.from(ASSET_BODY, "utf8");

        const br = await app.inject({ method: "GET", url: "/assets/app-1a2b3c4d.js", headers: { "accept-encoding": "br" } });
        expect(br.headers["content-encoding"]).toBe("br");
        expect(brotliDecompressSync(br.rawPayload).equals(original)).toBe(true);

        const gz = await app.inject({ method: "GET", url: "/assets/app-1a2b3c4d.js", headers: { "accept-encoding": "gzip" } });
        expect(gz.headers["content-encoding"]).toBe("gzip");
        expect(gunzipSync(gz.rawPayload).equals(original)).toBe(true);

        const plain = await app.inject({ method: "GET", url: "/assets/app-1a2b3c4d.js" });
        expect(plain.headers["content-encoding"]).toBeUndefined();
        expect(plain.rawPayload.equals(original)).toBe(true);
    });

    it("closes the file when the download is cut off", async () => {
        const file = join(webDir, "big.txt");
        writeFileSync(file, "рядок ".repeat(100_000));
        const source = createReadStream(file);
        const encoded = encodeStream(source, "gzip");
        await once(encoded, "readable");
        encoded.destroy();
        await new Promise((resolve) => source.once("close", resolve));
        expect(source.destroyed).toBe(true);
    });

    it("does not compress ranged or already-compressed responses", async () => {
        const ranged = await app.inject({ method: "GET", url: "/assets/app-1a2b3c4d.js", headers: { "accept-encoding": "br", range: "bytes=0-9" } });
        expect(ranged.statusCode).toBe(206);
        expect(ranged.headers["content-encoding"]).toBeUndefined();
        expect(ranged.body).toBe(ASSET_BODY.slice(0, 10));

        const png = await app.inject({ method: "GET", url: "/assets/logo-9f8e7d.png", headers: { "accept-encoding": "br" } });
        expect(png.headers["content-encoding"]).toBeUndefined();
    });
});
