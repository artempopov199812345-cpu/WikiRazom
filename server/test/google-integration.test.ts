/**
 * Google integration on the server (docs/google.md, docs/settings.md "google"): the google settings, the SPA policy
 * that depends on google.enabled, and POST /api/pages/:id/attachments/from-url. The network is never used: the
 * resolver and the transport are injected, and the default transport is only checked for its address guard.
 */
import { allowDirectAgentWrites } from "./helpers/agent-policy.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp, spaContentSecurityPolicy } from "../src/http.js";
import { type UpstreamResponse, httpsGet } from "../src/routes/attachments-from-url.js";
import { CHECK_KINDS, type SettingsStore, createSettingsStore, FIELDS, type FieldDef, parseFieldValue, runCheck } from "../src/settings/index.js";
import { createServices } from "../src/services.js";
import type { Actor, Level } from "../src/types.js";

// ---- fixtures -------------------------------------------------------------------------------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png-body")]);
const PDF = Buffer.from("%PDF-1.7\n% fake pdf body\n");
const CSV = Buffer.from("a,b\n1,2\n", "utf8");
const BINARY = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
const LIMIT = 1024 * 1024;
const PUBLIC_ADDRESS = "142.250.74.14";

const GOOGLE_BASE_CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
    "media-src 'self' blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'";

// ---- fake upstream -----------------------------------------------------------------------------

/** One scripted answer. `pulled` counts the chunks the server read, so a stream cut short is visible. */
interface Step {
    status: number;
    headers: Record<string, string>;
    chunks: Buffer[];
    hang: boolean;
    pulled: { n: number };
}

const step = (status: number, headers: Record<string, string> = {}, chunks: Buffer[] = []): Step => ({
    status,
    headers,
    chunks,
    hang: false,
    pulled: { n: 0 },
});
const redirect = (to: string): Step => step(302, { location: to });
const file = (body: Buffer, contentType = "image/png", extra: Record<string, string> = {}): Step =>
    step(200, { "content-type": contentType, ...extra }, [body]);

/** Scripted answers keyed by the exact URL. Anything else is a 404. */
let script = new Map<string, Step>();
/** Every URL the server asked for, in order: the proof that a refused address was never fetched. */
let fetched: string[] = [];
const resolveTable = new Map<string, string[]>();
const resolveFails = new Set<string>();

async function fakeResolve(host: string): Promise<string[]> {
    if (resolveFails.has(host)) throw new Error("ENOTFOUND");
    return resolveTable.get(host) ?? [PUBLIC_ADDRESS];
}

async function fakeGet(url: URL): Promise<UpstreamResponse> {
    fetched.push(url.href);
    const s = script.get(url.href) ?? step(404);
    if (s.hang) return new Promise<UpstreamResponse>(() => undefined);
    const body = (async function* () {
        for (const chunk of s.chunks) {
            s.pulled.n++;
            yield chunk;
        }
    })();
    return { status: s.status, headers: s.headers, body, destroy: () => undefined };
}

// ---- app and fixtures ---------------------------------------------------------------------------

let db: Db;
let store: SettingsStore;
let svc: Services;
let app: FastifyInstance;
let webDir: string;
let dataDir: string;
let admin: Actor;
let adminCookie: string;
let seq = 0;

const uid = (prefix: string): string => `${prefix}${++seq}${Date.now().toString(36)}`;
const ADMIN_EMAIL = "admin@google.test";
const ADMIN_PASSWORD = "admin-pass-123";

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    await allowDirectAgentWrites(db);
    dataDir = mkdtempSync(join(tmpdir(), "wrz-google-"));
    webDir = mkdtempSync(join(tmpdir(), "wrz-google-web-"));
    writeFileSync(join(webDir, "index.html"), '<!doctype html><title>WikiRazom</title><div id="root"></div>');
    const adminId = newId();
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
        adminId,
        ADMIN_EMAIL,
        "Адмін Google",
        await hashPassword(ADMIN_PASSWORD),
    ]);
    admin = { type: "user", id: adminId, name: "Адмін Google", email: ADMIN_EMAIL, isAdmin: true };
    store = await createSettingsStore(db, { dataDir, env: {}, log: () => undefined });
    // The upload limit is 1 MB for these tests, so the size cap can be exercised with small bodies.
    await store.update(admin, { "content.maxUploadMb": 1 });
    svc = createServices(db);
    app = await buildApp({
        db,
        services: svc,
        webDist: webDir,
        settings: store,
        attachmentFromUrl: { resolve: fakeResolve, get: fakeGet, timeoutMs: 250 },
    });
    adminCookie = await loginCookie(ADMIN_EMAIL, ADMIN_PASSWORD);
}, 120_000);

afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    store?.close();
    await db?.close();
    for (const dir of [dataDir, webDir]) if (dir) rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
    script = new Map();
    fetched = [];
    resolveTable.clear();
    resolveFails.clear();
    await db.query("DELETE FROM settings WHERE key LIKE 'google.%' OR key = 'content.attachmentsEnabled'");
    await store.reload();
});

async function loginCookie(email: string, password: string): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
    const raw = res.headers["set-cookie"];
    const header = Array.isArray(raw) ? raw[0] : (raw ?? "");
    const match = /wrz_session=([^;]+)/.exec(header);
    if (!match) throw new Error(`no session cookie (status ${res.statusCode})`);
    return `wrz_session=${match[1]}`;
}

/** A signed-in person with the given level on one page (null: no grant). */
async function person(pageId: string | null, level: Level | null): Promise<{ actor: Actor; cookie: string }> {
    const email = `${uid("p")}@google.test`;
    const user = await svc.createUser(admin, { email, name: uid("Людина"), password: "password-123" });
    if (pageId && level) await svc.setGrant(admin, { resourceType: "page", resourceId: pageId, principalType: "user", principalId: user.id, level });
    return {
        actor: { type: "user", id: user.id, name: user.name, email, isAdmin: false },
        cookie: await loginCookie(email, "password-123"),
    };
}

/** An agent whose token allows `maxLevel`, with `grant` on the page. */
async function agentToken(pageId: string, maxLevel: Level, grant: Level): Promise<string> {
    const ag = await svc.createAgent(admin, { name: uid("agent") });
    const { token } = await svc.createToken(admin, ag.id, { name: "main", maxLevel });
    await svc.setGrant(admin, { resourceType: "page", resourceId: pageId, principalType: "agent", principalId: ag.id, level: grant });
    return token;
}

async function newPage(): Promise<string> {
    const space = await svc.createSpace(admin, { key: uid("GG"), name: uid("Простір") });
    const page = await svc.createPage(admin, { spaceId: space.id, parentId: null, title: uid("Сторінка"), contentMd: "Текст" });
    return page.id;
}

function importFromUrl(pageId: string, url: string, auth: { cookie?: string; token?: string }) {
    const headers: Record<string, string> = {};
    if (auth.cookie) headers.cookie = auth.cookie;
    if (auth.token) headers.authorization = `Bearer ${auth.token}`;
    return app.inject({ method: "POST", url: `/api/pages/${pageId}/attachments/from-url`, headers, payload: { url } });
}

/** Parses a Content-Security-Policy into directive -> source list. */
function directives(csp: string): Record<string, string[]> {
    return Object.fromEntries(
        csp
            .split(";")
            .map((part) => part.trim())
            .filter((part) => part !== "")
            .map((part) => {
                const [name, ...sources] = part.split(/\s+/);
                return [name, sources];
            }),
    );
}

const field = (key: string): FieldDef => FIELDS.find((f) => f.key === key) as FieldDef;

// ---- settings: the google section -------------------------------------------------------------

describe("google settings: registry", () => {
    it("has the seven google fields, all in the google section and all client-scoped", () => {
        const google = FIELDS.filter((f) => f.key.startsWith("google."));
        expect(google.map((f) => f.key).sort()).toEqual(
            [
                "google.allowFolderImport",
                "google.apiKey",
                "google.appId",
                "google.clientId",
                "google.enabled",
                "google.hostedDomain",
                "google.maxFilesPerImport",
            ].sort(),
        );
        for (const f of google) {
            expect(f.section).toBe("google");
            expect(f.scope).toBe("client");
        }
    });

    it("has defaults that pass their own validation, with Google off", () => {
        expect(store.get("google.enabled")).toBe(false);
        expect(store.get("google.clientId")).toBe("");
        expect(store.get("google.maxFilesPerImport")).toBe(100);
        expect(store.get("google.allowFolderImport")).toBe(true);
        for (const f of FIELDS.filter((x) => x.key.startsWith("google.")) as readonly FieldDef[]) {
            if (f.type === "secret") continue;
            expect(parseFieldValue(f, f.default).ok, f.key).toBe(true);
        }
    });

    it("validates the client ID shape when it is set, and accepts an empty one", () => {
        expect(parseFieldValue(field("google.clientId"), "").ok).toBe(true);
        expect(parseFieldValue(field("google.clientId"), "123456789-abc123def.apps.googleusercontent.com").ok).toBe(true);
        expect(parseFieldValue(field("google.clientId"), "123-ABC.apps.googleusercontent.com").ok).toBe(false);
        expect(parseFieldValue(field("google.clientId"), "evil.com").ok).toBe(false);
        expect(parseFieldValue(field("google.clientId"), "1-abc.apps.googleusercontent.com.evil.com").ok).toBe(false);
    });

    it("keeps the app ID to digits and the API key free of whitespace", () => {
        expect(parseFieldValue(field("google.appId"), "123456789012").ok).toBe(true);
        expect(parseFieldValue(field("google.appId"), "proj-123").ok).toBe(false);
        expect(parseFieldValue(field("google.apiKey"), "AIzaSyTest-123").ok).toBe(true);
        expect(parseFieldValue(field("google.apiKey"), "AIza with space").ok).toBe(false);
    });

    it("limits the files per import to 1..500", () => {
        expect(parseFieldValue(field("google.maxFilesPerImport"), 500).ok).toBe(true);
        expect(parseFieldValue(field("google.maxFilesPerImport"), 0).ok).toBe(false);
        expect(parseFieldValue(field("google.maxFilesPerImport"), 501).ok).toBe(false);
    });

    it("writes the google values for signed-in people and never for anonymous callers", async () => {
        await store.update(admin, { "google.clientId": "123456789-abc123def.apps.googleusercontent.com", "google.apiKey": "AIzaSyClient" });
        const user = await person(null, null);
        const signedIn = await app.inject({ method: "GET", url: "/api/settings/client", headers: { cookie: user.cookie } });
        expect(signedIn.statusCode).toBe(200);
        expect(signedIn.json().values["google.clientId"]).toBe("123456789-abc123def.apps.googleusercontent.com");
        expect(signedIn.json().values["google.apiKey"]).toBe("AIzaSyClient");
        const anonymous = await app.inject({ method: "GET", url: "/api/settings/public" });
        expect(anonymous.json().values).not.toHaveProperty("google.apiKey");
    });
});

describe("google settings: live check", () => {
    it("is one of the check kinds", () => {
        expect(CHECK_KINDS).toContain("google");
    });

    it("reports a missing or malformed client ID, then a missing API key, then passes", async () => {
        await store.update(admin, { "google.clientId": null, "google.apiKey": null });
        expect((await runCheck("google", store, "admin@google.test")).ok).toBe(false);
        await store.update(admin, { "google.clientId": "not-a-client-id" }).catch(() => undefined);
        // A malformed value is refused by the store, so the check still sees the empty field.
        expect((await runCheck("google", store, "admin@google.test")).ok).toBe(false);
        await store.update(admin, { "google.clientId": "123456789-abc123def.apps.googleusercontent.com" });
        const noKey = await runCheck("google", store, "admin@google.test");
        expect(noKey).toMatchObject({ ok: false, message: "Не вказано ключ API для браузера" });
        await store.update(admin, { "google.apiKey": "AIzaSyCheck" });
        expect(await runCheck("google", store, "admin@google.test")).toMatchObject({ ok: true });
    });

    it("answers the admin check route, and refuses it to ordinary people", async () => {
        const user = await person(null, null);
        expect((await app.inject({ method: "POST", url: "/api/admin/settings/test/google", headers: { cookie: user.cookie } })).statusCode).toBe(403);
        const res = await app.inject({ method: "POST", url: "/api/admin/settings/test/google", headers: { cookie: adminCookie } });
        expect(res.statusCode).toBe(200);
        expect(res.json().ok).toBe(false);
    });
});

// ---- SPA policy --------------------------------------------------------------------------------

describe("SPA policy follows google.enabled", () => {
    it("with Google off the policy is the base policy, with no Google origin in it", async () => {
        const res = await app.inject({ method: "GET", url: "/" });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-security-policy"]).toBe(GOOGLE_BASE_CSP);
        expect(String(res.headers["content-security-policy"])).not.toContain("google");
        expect(String(res.headers["content-security-policy"])).not.toContain("gstatic");
    });

    it("with Google on it adds exactly the listed origins to the four directives and changes nothing else", () => {
        const base = directives(spaContentSecurityPolicy(false));
        const on = directives(spaContentSecurityPolicy(true));
        expect(on["script-src"]).toEqual(["'self'", "https://apis.google.com", "https://accounts.google.com"]);
        expect(on["frame-src"]).toEqual([
            "'self'",
            "https://docs.google.com",
            "https://drive.google.com",
            "https://accounts.google.com",
            "https://content.googleapis.com",
        ]);
        expect(on["connect-src"]).toEqual(["'self'", "https://www.googleapis.com", "https://content.googleapis.com", "https://sheets.googleapis.com"]);
        expect(on["img-src"]).toEqual(["'self'", "data:", "blob:", "https://*.googleusercontent.com", "https://drive-thirdparty.googleusercontent.com"]);
        for (const name of Object.keys(base)) {
            if (["script-src", "frame-src", "connect-src", "img-src"].includes(name)) continue;
            expect(on[name], name).toEqual(base[name]);
        }
        expect(Object.keys(on)).toEqual(Object.keys(base));
    });

    it("turns on at the next response after the admin saves google.enabled, and back off after a reset", async () => {
        expect(String((await app.inject({ method: "GET", url: "/" })).headers["content-security-policy"])).not.toContain("apis.google.com");
        const saved = await app.inject({
            method: "PATCH",
            url: "/api/admin/settings",
            headers: { cookie: adminCookie },
            payload: { values: { "google.enabled": true } },
        });
        expect(saved.statusCode).toBe(200);
        const on = String((await app.inject({ method: "GET", url: "/" })).headers["content-security-policy"]);
        expect(on).toContain("script-src 'self' https://apis.google.com https://accounts.google.com");
        const reset = await app.inject({
            method: "PATCH",
            url: "/api/admin/settings",
            headers: { cookie: adminCookie },
            payload: { values: { "google.enabled": null } },
        });
        expect(reset.statusCode).toBe(200);
        expect((await app.inject({ method: "GET", url: "/" })).headers["content-security-policy"]).toBe(GOOGLE_BASE_CSP);
    });

    it("builds the policy once and rebuilds it only after a change, so ordinary responses do not read the setting", async () => {
        await app.inject({ method: "GET", url: "/" });
        const spy = vi.spyOn(store, "get");
        await app.inject({ method: "GET", url: "/" });
        await app.inject({ method: "GET", url: "/" });
        expect(spy.mock.calls.filter((c) => c[0] === "google.enabled")).toHaveLength(0);
        await store.update(admin, { "google.enabled": true });
        const after = await app.inject({ method: "GET", url: "/" });
        expect(String(after.headers["content-security-policy"])).toContain("apis.google.com");
        expect(spy.mock.calls.filter((c) => c[0] === "google.enabled").length).toBeGreaterThan(0);
        spy.mockRestore();
        await store.update(admin, { "google.enabled": null });
    });

    it("picks up a change written by another server instance at the next re-read", async () => {
        await db.query(
            "INSERT INTO settings (key, value, updated_at) VALUES ('google.enabled', 'true'::jsonb, now()) " +
                "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        );
        await store.reload();
        expect(String((await app.inject({ method: "GET", url: "/" })).headers["content-security-policy"])).toContain("apis.google.com");
        await db.query("DELETE FROM settings WHERE key = 'google.enabled'");
        await store.reload();
        expect((await app.inject({ method: "GET", url: "/" })).headers["content-security-policy"]).toBe(GOOGLE_BASE_CSP);
    });

    it("keeps the other security headers of the shell", async () => {
        const res = await app.inject({ method: "GET", url: "/" });
        expect(res.headers["x-frame-options"]).toBe("DENY");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        expect(res.headers["permissions-policy"]).toBe("microphone=(self), camera=(), geolocation=(), payment=()");
    });
});

// ---- from-url: the URL and host rules ----------------------------------------------------------

describe("from-url: allowlist, checked on the parsed URL", () => {
    const refused = [
        "https://evil.com/a.png",
        "https://docs.google.com.evil.com/a.png",
        "https://evilgoogleusercontent.com/a.png",
        "https://googleusercontent.com/a.png",
        "https://docs.google.com./a.png",
        "https://142.250.74.14/a.png",
        "https://[2a00:1450:4001::1]/a.png",
        "http://docs.google.com/a.png",
        "https://user:pass@docs.google.com/a.png",
        "https://docs.google.com@evil.com/a.png",
        "https://docs.google.com:8443/a.png",
        "ftp://docs.google.com/a.png",
        "not a url",
    ];

    it.each(refused)("refuses %s with 400 and fetches nothing", async (url) => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        const res = await importFromUrl(pageId, url, { cookie: editor.cookie });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("bad_request");
        expect(fetched).toEqual([]);
    });

    it("accepts the exact hosts and a real subdomain of googleusercontent.com", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        for (const url of ["https://docs.google.com/a.png", "https://drive.google.com/b.png", "https://lh3.googleusercontent.com/c.png"]) {
            script.set(url, file(PNG));
        }
        for (const url of ["https://docs.google.com/a.png", "https://drive.google.com/b.png", "https://lh3.googleusercontent.com/c.png"]) {
            const res = await importFromUrl(pageId, url, { cookie: editor.cookie });
            expect(res.statusCode, url).toBe(201);
        }
    });

    it("refuses a redirect to a host outside the allowlist with 502, and never fetches that host", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/a.png", redirect("https://evil.com/a.png"));
        const res = await importFromUrl(pageId, "https://docs.google.com/a.png", { cookie: editor.cookie });
        expect(res.statusCode).toBe(502);
        expect(fetched).toEqual(["https://docs.google.com/a.png"]);
    });

    it("refuses a redirect to an IP literal or to a non-https address with 502", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/a.png", redirect("http://lh3.googleusercontent.com/a.png"));
        expect((await importFromUrl(pageId, "https://docs.google.com/a.png", { cookie: editor.cookie })).statusCode).toBe(502);
        script.set("https://docs.google.com/b.png", redirect("https://10.0.0.1/a.png"));
        expect((await importFromUrl(pageId, "https://docs.google.com/b.png", { cookie: editor.cookie })).statusCode).toBe(502);
        expect(fetched.some((u) => u.startsWith("http://") || u.includes("10.0.0.1"))).toBe(false);
    });

    it("follows exactly three redirects to allowlisted hosts, and refuses the fourth with 502", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        const hop = (n: number) => `https://lh${n}.googleusercontent.com/f.png`;
        script.set("https://docs.google.com/f.png", redirect(hop(1)));
        script.set(hop(1), redirect(hop(2)));
        script.set(hop(2), redirect(hop(3)));
        script.set(hop(3), file(PNG));
        const ok = await importFromUrl(pageId, "https://docs.google.com/f.png", { cookie: editor.cookie });
        expect(ok.statusCode).toBe(201);
        expect(fetched).toHaveLength(4);

        fetched = [];
        script.set(hop(3), redirect(hop(4)));
        script.set(hop(4), file(PNG));
        const tooMany = await importFromUrl(pageId, "https://docs.google.com/f.png", { cookie: editor.cookie });
        expect(tooMany.statusCode).toBe(502);
        expect(fetched).toHaveLength(4);
        expect(fetched).not.toContain(hop(4));
    });

    it("refuses a redirect whose target resolves to a private address, with 502", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        resolveTable.set("lh3.googleusercontent.com", ["10.0.0.7"]);
        script.set("https://docs.google.com/r.png", redirect("https://lh3.googleusercontent.com/r.png"));
        const res = await importFromUrl(pageId, "https://docs.google.com/r.png", { cookie: editor.cookie });
        expect(res.statusCode).toBe(502);
        expect(fetched).toEqual(["https://docs.google.com/r.png"]);
    });
});

describe("from-url: addresses", () => {
    const privateAnswers: [string, string[]][] = [
        ["private 10/8", ["10.1.2.3"]],
        ["loopback", ["127.0.0.1"]],
        ["link-local metadata", ["169.254.169.254"]],
        ["private 192.168/16", ["192.168.1.5"]],
        ["IPv6 loopback", ["::1"]],
        ["IPv6 unique local", ["fd00::1"]],
        ["mixed public and private", [PUBLIC_ADDRESS, "172.16.0.9"]],
    ];

    it.each(privateAnswers)("refuses a host that resolves to a %s address with 400, and fetches nothing", async (_label, answers) => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        resolveTable.set("docs.google.com", answers);
        const res = await importFromUrl(pageId, "https://docs.google.com/x.png", { cookie: editor.cookie });
        expect(res.statusCode).toBe(400);
        expect(fetched).toEqual([]);
    });

    it("refuses a name that does not resolve, or resolves to nothing, with 400", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        resolveFails.add("docs.google.com");
        expect((await importFromUrl(pageId, "https://docs.google.com/x.png", { cookie: editor.cookie })).statusCode).toBe(400);
        resolveFails.clear();
        resolveTable.set("docs.google.com", []);
        expect((await importFromUrl(pageId, "https://docs.google.com/x.png", { cookie: editor.cookie })).statusCode).toBe(400);
        expect(fetched).toEqual([]);
    });

    it("the default transport refuses a connection to a private address inside the socket lookup", async () => {
        // "localhost" resolves to a loopback address on every machine, so the guard must refuse before any connection.
        const signal = AbortSignal.timeout(2_000);
        await expect(httpsGet(new URL("https://localhost/x.png"), signal)).rejects.toMatchObject({ code: "SOURCE_PRIVATE" });
    });
});

// ---- from-url: size, type and naming --------------------------------------------------------------

describe("from-url: size cap", () => {
    it("refuses a declared length above the limit with 413 and reads no body", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        const url = "https://docs.google.com/big.png";
        script.set(url, step(200, { "content-type": "image/png", "content-length": String(LIMIT + 1) }, [PNG]));
        const res = await importFromUrl(pageId, url, { cookie: editor.cookie });
        expect(res.statusCode).toBe(413);
        expect(res.json().error.code).toBe("too_large");
        expect(script.get(url)?.pulled.n).toBe(0);
    });

    it("stops reading a stream once it passes the limit, with 413", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        const url = "https://docs.google.com/stream.png";
        const chunk = Buffer.alloc(64 * 1024, 7);
        const chunks = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...Array.from({ length: 40 }, () => chunk)];
        script.set(url, step(200, { "content-type": "image/png" }, chunks));
        const res = await importFromUrl(pageId, url, { cookie: editor.cookie });
        expect(res.statusCode).toBe(413);
        expect(script.get(url)?.pulled.n).toBeLessThan(chunks.length);
    });

    it("accepts a body of exactly the limit", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        const url = "https://docs.google.com/exact.png";
        const body = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(LIMIT - 8)]);
        script.set(url, file(body));
        const res = await importFromUrl(pageId, url, { cookie: editor.cookie });
        expect(res.statusCode).toBe(201);
        expect(res.json().sizeBytes).toBe(LIMIT);
    });
});

describe("from-url: type by the upload rules", () => {
    it("sniffs the type from the bytes, not from the declared Content-Type", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/doc", file(PDF, "image/png", { "content-disposition": 'attachment; filename="scan.png"' }));
        const res = await importFromUrl(pageId, "https://docs.google.com/doc", { cookie: editor.cookie });
        expect(res.statusCode).toBe(201);
        expect(res.json()).toMatchObject({ mimeType: "application/pdf", fileName: "scan.pdf" });
    });

    it("uses a text hint to pick CSV when the bytes allow both CSV and plain text", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/table", file(CSV, "text/csv"));
        const res = await importFromUrl(pageId, "https://docs.google.com/table", { cookie: editor.cookie });
        expect(res.statusCode).toBe(201);
        expect(res.json().mimeType).toBe("text/csv");
    });

    it("refuses bytes that match no allowed type with 415", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/bin", file(BINARY, "application/octet-stream"));
        const res = await importFromUrl(pageId, "https://docs.google.com/bin", { cookie: editor.cookie });
        expect(res.statusCode).toBe(415);
        expect(res.json().error.code).toBe("unsupported_type");
    });

    it("refuses a web page with 415, even when its text would pass as plain text", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/login", file(Buffer.from("<html>Увійдіть у Google</html>"), "text/html; charset=utf-8"));
        const res = await importFromUrl(pageId, "https://docs.google.com/login", { cookie: editor.cookie });
        expect(res.statusCode).toBe(415);
    });

    it("refuses an empty body with 400", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/empty.png", step(200, { "content-type": "image/png" }, []));
        expect((await importFromUrl(pageId, "https://docs.google.com/empty.png", { cookie: editor.cookie })).statusCode).toBe(400);
    });

    it("names the file from Content-Disposition (RFC 5987) with the extension of the detected type", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        const header = "attachment; filename*=UTF-8''%D0%97%D0%B2%D1%96%D1%82.pdf";
        script.set("https://docs.google.com/d/1", file(PDF, "application/pdf", { "content-disposition": header }));
        const res = await importFromUrl(pageId, "https://docs.google.com/d/1", { cookie: editor.cookie });
        expect(res.statusCode).toBe(201);
        expect(res.json().fileName).toBe("Звіт.pdf");
    });

    it("renames a sent name whose extension does not match the detected type", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/p", file(PNG, "image/webp", { "content-disposition": 'inline; filename="photo.webp"' }));
        const res = await importFromUrl(pageId, "https://docs.google.com/p", { cookie: editor.cookie });
        expect(res.json().fileName).toBe("photo.png");
    });

    it("takes the name from the URL path when nothing is sent, and adds the extension", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://lh3.googleusercontent.com/abc123", file(PNG));
        const res = await importFromUrl(pageId, "https://lh3.googleusercontent.com/abc123", { cookie: editor.cookie });
        expect(res.json().fileName).toBe("abc123.png");
    });

    it("strips directories and control characters from a sent name", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/q", file(PNG, "image/png", { "content-disposition": 'attachment; filename="../../etc/pass\x01wd.png"' }));
        const res = await importFromUrl(pageId, "https://docs.google.com/q", { cookie: editor.cookie });
        expect(res.json().fileName).toBe("pass_wd.png");
    });
});

describe("from-url: upstream failures", () => {
    it("answers 502 for an error status, and for an answer that never comes within the budget", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        expect((await importFromUrl(pageId, "https://docs.google.com/missing.png", { cookie: editor.cookie })).statusCode).toBe(502);
        script.set("https://docs.google.com/slow.png", { ...step(200), hang: true });
        const slow = await importFromUrl(pageId, "https://docs.google.com/slow.png", { cookie: editor.cookie });
        expect(slow.statusCode).toBe(502);
        expect(slow.json().error.message).toContain("не відповіло вчасно");
    });
});

// ---- from-url: access and success -------------------------------------------------------------

describe("from-url: access (the same rules as an upload)", () => {
    it("an editor imports the file; the attachment is listed and downloads with the same bytes", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://lh3.googleusercontent.com/img/1", file(PNG));
        const res = await importFromUrl(pageId, "https://lh3.googleusercontent.com/img/1", { cookie: editor.cookie });
        expect(res.statusCode).toBe(201);
        const dto = res.json();
        expect(dto).toMatchObject({ pageId, mimeType: "image/png", fileName: "1.png" });
        const download = await app.inject({ method: "GET", url: `/api/attachments/${dto.id}`, headers: { cookie: editor.cookie } });
        expect(download.statusCode).toBe(200);
        expect(download.rawPayload.equals(PNG)).toBe(true);
        const listed = await app.inject({ method: "GET", url: `/api/pages/${pageId}/attachments`, headers: { cookie: editor.cookie } });
        expect(listed.json().map((a: { id: string }) => a.id)).toContain(dto.id);
    });

    it("the administrator can import too", async () => {
        const pageId = await newPage();
        script.set("https://docs.google.com/admin.png", file(PNG));
        const res = await importFromUrl(pageId, "https://docs.google.com/admin.png", { cookie: adminCookie });
        expect(res.statusCode).toBe(201);
    });

    it("a reader gets 403 and nothing is fetched", async () => {
        const pageId = await newPage();
        const reader = await person(pageId, "read");
        script.set("https://docs.google.com/r.png", file(PNG));
        const res = await importFromUrl(pageId, "https://docs.google.com/r.png", { cookie: reader.cookie });
        expect(res.statusCode).toBe(403);
        expect(fetched).toEqual([]);
    });

    it("a person with no grant on the page gets 404 (the page is hidden) and nothing is fetched", async () => {
        const pageId = await newPage();
        const stranger = await person(null, null);
        const res = await importFromUrl(pageId, "https://docs.google.com/s.png", { cookie: stranger.cookie });
        expect(res.statusCode).toBe(404);
        expect(fetched).toEqual([]);
    });

    it("an agent with an edit token imports; an agent whose token stops at read gets 403 and nothing is fetched", async () => {
        const pageId = await newPage();
        const editToken = await agentToken(pageId, "edit", "edit");
        script.set("https://docs.google.com/agent.png", file(PNG));
        expect((await importFromUrl(pageId, "https://docs.google.com/agent.png", { token: editToken })).statusCode).toBe(201);

        const readToken = await agentToken(pageId, "read", "edit");
        fetched = [];
        const denied = await importFromUrl(pageId, "https://docs.google.com/agent.png", { token: readToken });
        expect(denied.statusCode).toBe(403);
        expect(fetched).toEqual([]);
    });

    it("anonymous callers get 401", async () => {
        const pageId = await newPage();
        const res = await importFromUrl(pageId, "https://docs.google.com/x.png", {});
        expect(res.statusCode).toBe(401);
        expect(fetched).toEqual([]);
    });

    it("with attachments turned off it refuses with 403 and fetches nothing", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        await store.update(admin, { "content.attachmentsEnabled": false });
        const res = await importFromUrl(pageId, "https://docs.google.com/off.png", { cookie: editor.cookie });
        expect(res.statusCode).toBe(403);
        expect(fetched).toEqual([]);
    });

    it("answers 400 for a missing url field", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        const res = await app.inject({ method: "POST", url: `/api/pages/${pageId}/attachments/from-url`, headers: { cookie: editor.cookie }, payload: {} });
        expect(res.statusCode).toBe(400);
    });

    it("writes one attachment.upload audit row per import, so a webhook fires once", async () => {
        const pageId = await newPage();
        const editor = await person(pageId, "edit");
        script.set("https://docs.google.com/once.png", file(PNG));
        const res = await importFromUrl(pageId, "https://docs.google.com/once.png", { cookie: editor.cookie });
        expect(res.statusCode).toBe(201);
        const rows = await db.query<{ action: string }>(
            "SELECT action FROM audit_log WHERE resource_type = 'attachment' AND resource_id = $1 AND action = 'attachment.upload'",
            [res.json().id],
        );
        expect(rows).toHaveLength(1);
    });
});
