import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ALLOWED_MIME_TYPES } from "../src/attachments.js";
import { hashPassword } from "../src/auth.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { registerAiRoutes } from "../src/routes/ai.js";
import { registerSettingsRoutes } from "../src/routes/settings.js";
import { createServices } from "../src/services.js";
import {
    AI_MODEL_IDS,
    activeSettings,
    createSettingsStore,
    FIELDS,
    type FieldDef,
    parseFieldValue,
    type SettingsStore,
    settingValue,
    UPLOAD_TYPE_OPTIONS,
} from "../src/settings/index.js";
import { parseMail, startSmtp } from "./helpers/smtp-fake.js";

// ---- fake Anthropic upstream -----------------------------------------------------------

interface Recorded {
    headers: IncomingMessage["headers"];
    body: { model: string; max_tokens: number; stream?: boolean; system: string; messages: { role: string; content: string }[] };
}

interface Upstream {
    url: string;
    mode: "ok" | "unauthorized" | "missing-model";
    requests: Recorded[];
    close(): Promise<void>;
}

const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function startUpstream(): Promise<Upstream> {
    const up: Upstream = { url: "", mode: "ok", requests: [], close: async () => undefined };
    const server: Server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Recorded["body"];
        up.requests.push({ headers: req.headers, body });
        if (up.mode === "unauthorized") {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
            return;
        }
        if (up.mode === "missing-model") {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "model not found" } }));
            return;
        }
        if (!body.stream) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "msg_1", type: "message", model: body.model, content: [{ type: "text", text: "pong" }] }));
            return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
            [
                frame("message_start", { type: "message_start", message: { model: body.model, usage: { input_tokens: 5, output_tokens: 1 } } }),
                frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Відповідь [1]." } }),
                frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
                frame("message_stop", { type: "message_stop" }),
            ].join(""),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    up.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    up.close = async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    return up;
}

// ---- environment and fixtures -----------------------------------------------------------

const KEY = "sk-ant-test-SECRETKEY-0123456789";
const DB_KEY = "sk-ant-api-DBSTORED-7731AAAA";
const ADMIN_EMAIL = "admin@settings.test";
const ADMIN_PASSWORD = "admin-pass-123";

/** The one environment object the store reads. Mutated in place, never replaced. */
const testEnv: NodeJS.ProcessEnv = {};
let upstream: Upstream;
const baseEnv = (): NodeJS.ProcessEnv => ({ ANTHROPIC_API_KEY: KEY, AI_BASE_URL: upstream.url });

function setEnv(patch: NodeJS.ProcessEnv = {}): void {
    for (const k of Object.keys(testEnv)) delete testEnv[k];
    Object.assign(testEnv, baseEnv(), patch);
}

const logs: string[] = [];
let dataDir: string;
let db: Db;
let store: SettingsStore;
let app: FastifyInstance;
let adminCookie: string;
let seq = 0;

/** Unique suffix so names never collide inside the shared in-memory database. */
const uid = (prefix: string): string => `${prefix}${++seq}${Date.now().toString(36)}`;

beforeAll(async () => {
    upstream = await startUpstream();
    setEnv();
    dataDir = mkdtempSync(join(tmpdir(), "wrz-settings-"));
    db = await openDb({ pgliteDir: "memory" });
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
        newId(),
        ADMIN_EMAIL,
        "Адмін",
        await hashPassword(ADMIN_PASSWORD),
    ]);
    store = await createSettingsStore(db, { dataDir, env: testEnv, log: (m) => logs.push(m) });
    const services = createServices(db);
    app = await buildApp({ db, services });
    // http.ts wires these once the orchestrator adds the lines; until then the test registers them itself.
    if (!app.hasRoute({ method: "GET", url: "/api/settings/public" })) registerSettingsRoutes(app, { db, services }, store);
    if (!app.hasRoute({ method: "GET", url: "/api/ai/status" })) registerAiRoutes(app, { db, services }, store);
    await app.listen({ port: 0, host: "127.0.0.1" });
    adminCookie = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
}, 60_000);

afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await db?.close();
    await upstream?.close();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

/** Every test starts from the environment baseline, no database settings and an empty upstream log. */
beforeEach(async () => {
    setEnv();
    logs.length = 0;
    upstream.requests.length = 0;
    upstream.mode = "ok";
    await db.query("DELETE FROM settings WHERE key = ANY($1::text[])", [FIELDS.map((f) => f.key)]);
    await store.reload();
});

// ---- helpers --------------------------------------------------------------------------------

interface Auth {
    cookie?: string;
    token?: string;
}

function call(method: string, url: string, auth: Auth = {}, payload?: unknown) {
    const headers: Record<string, string> = {};
    if (auth.cookie) headers.cookie = auth.cookie;
    if (auth.token) headers.authorization = `Bearer ${auth.token}`;
    return app.inject({ method: method as "GET", url, headers, payload: payload as string | undefined });
}

async function login(email: string, password: string): Promise<string> {
    const res = await call("POST", "/api/auth/login", {}, { email, password });
    const raw = res.headers["set-cookie"];
    const header = Array.isArray(raw) ? raw[0] : (raw ?? "");
    const match = /wrz_session=([^;]+)/.exec(header);
    return match ? `wrz_session=${match[1]}` : "";
}

async function makeUser(name: string): Promise<{ id: string; cookie: string }> {
    const email = `${uid("u")}@settings.test`;
    const created = await call("POST", "/api/admin/users", { cookie: adminCookie }, { email, name, password: "password-123" });
    expect(created.statusCode).toBe(201);
    return { id: created.json().id as string, cookie: await login(email, "password-123") };
}

async function makeAgentToken(): Promise<string> {
    const agent = await call("POST", "/api/admin/agents", { cookie: adminCookie }, { name: uid("agent") });
    expect(agent.statusCode).toBe(201);
    const tok = await call("POST", `/api/admin/agents/${agent.json().id}/tokens`, { cookie: adminCookie }, { name: "main", maxLevel: "read" });
    expect(tok.statusCode).toBe(201);
    return tok.json().token as string;
}

async function makeSpace(): Promise<string> {
    const res = await call("POST", "/api/spaces", { cookie: adminCookie }, { key: uid("SP"), name: uid("Простір") });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
}

async function makePage(spaceId: string, title: string, contentMd: string): Promise<string> {
    const res = await call("POST", "/api/pages", { cookie: adminCookie }, { spaceId, title, contentMd });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
}

/** Admin patch of settings. */
function patch(values: Record<string, unknown>, auth: Auth = { cookie: adminCookie }) {
    return call("PATCH", "/api/admin/settings", auth, { values });
}

interface FieldRow {
    key: string;
    source: string;
    value?: unknown;
    set?: boolean;
    hint?: string | null;
    secret?: boolean;
    options?: { value: string }[];
}

function viewFields(view: { sections: { fields: FieldRow[] }[] }): Map<string, FieldRow> {
    const out = new Map<string, FieldRow>();
    for (const section of view.sections) for (const f of section.fields) out.set(f.key, f);
    return out;
}

async function adminView(): Promise<Map<string, FieldRow>> {
    const res = await call("GET", "/api/admin/settings", { cookie: adminCookie });
    expect(res.statusCode).toBe(200);
    return viewFields(res.json());
}

interface Frame {
    event: string;
    data: Record<string, unknown>;
}

function parseSse(text: string): Frame[] {
    return text
        .split("\n\n")
        .filter((block) => block.trim() !== "")
        .map((block) => {
            const lines = block.split("\n");
            const event = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "message";
            const data = lines.filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
            return { event, data: JSON.parse(data) as Record<string, unknown> };
        });
}

const lastUpstream = (): Recorded => upstream.requests[upstream.requests.length - 1];

/** Builds a multipart body with one file under the field "file". */
function multipart(fileName: string, mime: string, data: Buffer): { body: Buffer; contentType: string } {
    const boundary = `----wrz${uid("b")}`;
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`, "utf8");
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    return { body: Buffer.concat([head, data, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngOf = (size: number): Buffer => Buffer.concat([PNG_HEADER, Buffer.alloc(size - PNG_HEADER.length)]);

function upload(pageId: string, fileName: string, mime: string, data: Buffer) {
    const m = multipart(fileName, mime, data);
    return app.inject({
        method: "POST",
        url: `/api/pages/${pageId}/attachments`,
        headers: { cookie: adminCookie, "content-type": m.contentType },
        payload: m.body,
    });
}

/** Every field whose value is secret must never show up in a response body. */
const secretValues = (): string[] => [KEY, DB_KEY];

// ---- registry ---------------------------------------------------------------------------

describe("registry", () => {
    it("has unique keys, known sections and defaults that pass their own validation", () => {
        const keys = FIELDS.map((f) => f.key);
        expect(new Set(keys).size).toBe(keys.length);
        for (const f of FIELDS as readonly FieldDef[]) {
            if (f.type === "secret") {
                expect(f.default).toBeNull();
                continue;
            }
            const checked = parseFieldValue(f, f.default);
            expect(checked.ok, `${f.key}: ${checked.ok ? "" : checked.message}`).toBe(true);
        }
    });

    it("never marks a secret as public or client, and offers options only where a select needs them", () => {
        for (const f of FIELDS as readonly FieldDef[]) {
            if (f.type === "secret") expect(f.scope).toBe("admin");
            if (f.type === "select") expect(f.options.length).toBeGreaterThan(1);
        }
    });

    it("keeps the upload type list in step with the attachment rules", () => {
        expect(UPLOAD_TYPE_OPTIONS.map((o) => o.value).sort()).toEqual([...ALLOWED_MIME_TYPES].sort());
    });

    it("allows only the two models of the contract", () => {
        expect([...AI_MODEL_IDS].sort()).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
    });

    it("validates values: steps, ranges, options, timezones, times and lists", () => {
        const field = (key: string) => FIELDS.find((f) => f.key === key) as FieldDef;
        expect(parseFieldValue(field("appearance.fontScale"), 95).ok).toBe(true);
        expect(parseFieldValue(field("appearance.fontScale"), 93).ok).toBe(false);
        expect(parseFieldValue(field("appearance.fontScale"), 130).ok).toBe(false);
        expect(FIELDS.some((f) => (f.key as string) === "ai.temperature")).toBe(false);
        expect(parseFieldValue(field("general.language"), "de").ok).toBe(false);
        expect(parseFieldValue(field("general.language"), "en").ok).toBe(true);
        expect(parseFieldValue(field("general.timezone"), "Mars/Olympus").ok).toBe(false);
        expect(parseFieldValue(field("general.timezone"), "Europe/Kyiv").ok).toBe(true);
        expect(parseFieldValue(field("digest.time"), "9:00").ok).toBe(false);
        expect(parseFieldValue(field("digest.time"), "09:30").ok).toBe(true);
        const types = parseFieldValue(field("content.allowedUploadTypes"), ["image/png", "image/png"]);
        expect(types).toEqual({ ok: true, value: ["image/png"] });
        expect(parseFieldValue(field("security.allowedEmailDomains"), ["not a domain"]).ok).toBe(false);
    });
});

// ---- precedence -------------------------------------------------------------------------

describe("precedence: database ?? environment ?? default", () => {
    it("uses the default when neither the database nor the environment sets the value", async () => {
        expect(store.get("content.maxUploadMb")).toBe(20);
        expect(store.source("content.maxUploadMb")).toBe("default");
        const field = (await adminView()).get("content.maxUploadMb");
        expect(field).toMatchObject({ value: 20, source: "default", default: 20, envVar: "MAX_UPLOAD_MB" });
    });

    it("uses the environment variable over the default, and reports the env source", async () => {
        setEnv({ MAX_UPLOAD_MB: "5" });
        expect(store.get("content.maxUploadMb")).toBe(5);
        expect((await adminView()).get("content.maxUploadMb")).toMatchObject({ value: 5, source: "env" });
    });

    it("uses the database value over the environment, and keeps it when the environment changes", async () => {
        setEnv({ MAX_UPLOAD_MB: "5" });
        const res = await patch({ "content.maxUploadMb": 7 });
        expect(res.statusCode).toBe(200);
        expect(store.get("content.maxUploadMb")).toBe(7);
        expect(store.source("content.maxUploadMb")).toBe("db");
        setEnv({ MAX_UPLOAD_MB: "9" });
        expect(store.get("content.maxUploadMb")).toBe(7);
    });

    it("resets a field to the environment with null, and to the default when no environment value exists", async () => {
        setEnv({ MAX_UPLOAD_MB: "5" });
        await patch({ "content.maxUploadMb": 7 });
        const reset = await patch({ "content.maxUploadMb": null });
        expect(reset.statusCode).toBe(200);
        expect(store.get("content.maxUploadMb")).toBe(5);
        expect((reset.json() as { sections: unknown[] }).sections.length).toBeGreaterThan(0);

        setEnv();
        await patch({ "content.maxUploadMb": 7 });
        await patch({ "content.maxUploadMb": null });
        expect(store.get("content.maxUploadMb")).toBe(20);
        expect(store.source("content.maxUploadMb")).toBe("default");
    });

    it("ignores an unusable environment value, with a warning that never names the value", () => {
        setEnv({ MAX_UPLOAD_MB: "очень много" });
        expect(store.get("content.maxUploadMb")).toBe(20);
        expect(logs.some((l) => l.includes("MAX_UPLOAD_MB"))).toBe(true);
        expect(logs.join("\n")).not.toContain("очень много");
    });

    it("maps the digest day and hour from their numeric environment variables", () => {
        setEnv({ DIGEST_DAY: "5", DIGEST_HOUR: "8" });
        expect(store.get("digest.weekday")).toBe("friday");
        expect(store.get("digest.time")).toBe("08:00");
    });

    it("settingValue reads the active store, so upload checks see the same value as the admin form", () => {
        setEnv({ MAX_UPLOAD_MB: "3" });
        expect(activeSettings()).toBe(store);
        expect(settingValue("content.maxUploadMb")).toBe(3);
    });
});

// ---- validation and writes ------------------------------------------------------------------

describe("validation and writes", () => {
    it("refuses unknown keys with 400 and writes nothing", async () => {
        const res = await patch({ "no.such.key": 1 });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("bad_request");
        expect(res.json().error.message).toContain("no.such.key");
    });

    it.each([
        ["wrong type", { "search.resultsLimit": "багато" }],
        ["out of range", { "search.resultsLimit": 99 }],
        ["step mismatch", { "appearance.fontScale": 93 }],
        ["select outside the options", { "general.language": "de" }],
        ["model outside the allowlist", { "ai.answerModel": "claude-opus-5" }],
        ["unknown timezone", { "general.timezone": "Mars/Olympus" }],
        ["time not HH:MM", { "digest.time": "9:00" }],
        ["digest recipient with a name", { "digest.smtpTo": ["Team<team@x.example>"] }],
        ["digest webhook with a password", { "digest.webhookUrl": "https://hook:secret@example.com/x" }],
        ["empty secret", { "ai.apiKey": "" }],
        ["bad url", { "general.publicUrl": "ftp://wiki.example.com" }],
        ["values is an array", "array"],
    ])("refuses %s with 400", async (_label, values) => {
        const payload = values === "array" ? { values: [] } : { values };
        const res = await call("PATCH", "/api/admin/settings", { cookie: adminCookie }, payload);
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("bad_request");
    });

    it("rejects the whole request when one value is invalid: nothing is written", async () => {
        const res = await patch({ "search.resultsLimit": 30, "search.snippetLength": 10 });
        expect(res.statusCode).toBe(400);
        expect(store.get("search.resultsLimit")).toBe(20);
    });

    it("writes valid values, returns the admin view and applies them at once", async () => {
        const res = await patch({ "general.workspaceName": "  Нова назва  ", "search.resultsLimit": 30, "appearance.fontScale": 110 });
        expect(res.statusCode).toBe(200);
        const fields = viewFields(res.json());
        expect(fields.get("general.workspaceName")).toMatchObject({ value: "Нова назва", source: "db" });
        expect(fields.get("search.resultsLimit")).toMatchObject({ value: 30, source: "db" });
        expect(store.get("appearance.fontScale")).toBe(110);
    });

    it("reports a change to listeners with the changed keys, and stays silent on a no-op", async () => {
        const seen: string[][] = [];
        const off = store.onChange((changed) => seen.push(changed));
        try {
            await patch({ "search.resultsLimit": 31 });
            expect(seen.at(-1)).toEqual(["search.resultsLimit"]);
            const before = seen.length;
            await patch({ "search.resultsLimit": 31 });
            expect(seen.length).toBe(before);
        } finally {
            off();
        }
    });
});

// ---- scopes and access ----------------------------------------------------------------------

describe("access and scopes", () => {
    it("refuses the admin endpoints to ordinary users and agents with 403, and to anonymous callers with 401", async () => {
        const user = await makeUser("Читач");
        const token = await makeAgentToken();
        for (const auth of [{ cookie: user.cookie }, { token }]) {
            expect((await call("GET", "/api/admin/settings", auth)).statusCode).toBe(403);
            expect((await patch({ "search.resultsLimit": 25 }, auth)).statusCode).toBe(403);
            expect((await call("POST", "/api/admin/settings/test/ai", auth)).statusCode).toBe(403);
        }
        expect((await call("GET", "/api/admin/settings", {})).statusCode).toBe(401);
        expect((await call("PATCH", "/api/admin/settings", {}, { values: {} })).statusCode).toBe(401);
        expect(store.get("search.resultsLimit")).toBe(20);
    });

    it("serves the client view to signed-in people only", async () => {
        const user = await makeUser("Учасник");
        const res = await call("GET", "/api/settings/client", { cookie: user.cookie });
        expect(res.statusCode).toBe(200);
        const values = res.json().values as Record<string, unknown>;
        expect(Object.keys(values).sort()).toEqual(
            FIELDS.filter((f) => f.scope === "public" || f.scope === "client").map((f) => f.key).sort(),
        );
        expect(values["appearance.accent"]).toBe("brand");
        expect(values["ai.apiKey"]).toBeUndefined();
        expect(values["security.sessionDays"]).toBeUndefined();

        expect((await call("GET", "/api/settings/client", {})).statusCode).toBe(401);
        expect((await call("GET", "/api/settings/client", { token: await makeAgentToken() })).statusCode).toBe(403);
    });

    it("serves the public view without a session and with only the public scope", async () => {
        const res = await call("GET", "/api/settings/public", {});
        expect(res.statusCode).toBe(200);
        const values = res.json().values as Record<string, unknown>;
        expect(Object.keys(values).sort()).toEqual(FIELDS.filter((f) => f.scope === "public").map((f) => f.key).sort());
        expect(Object.keys(values).some((k) => k.startsWith("ai.") || k.startsWith("security."))).toBe(false);
        expect(values["general.workspaceName"]).toBe("WikiRazom");
    });

    it("tells the browser the values of the admin form through the same store, so both views agree", async () => {
        await patch({ "general.workspaceName": "Спільна назва" });
        const pub = await call("GET", "/api/settings/public", {});
        expect((pub.json().values as Record<string, unknown>)["general.workspaceName"]).toBe("Спільна назва");
        const fields = await adminView();
        expect(fields.get("general.workspaceName")).toMatchObject({ value: "Спільна назва", source: "db" });
    });
});

// ---- audit ----------------------------------------------------------------------------------

describe("audit", () => {
    it("writes one settings.update row per change with changed keys and from/to for non-secret values", async () => {
        const before = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM audit_log WHERE action = 'settings.update'");
        await patch({ "search.resultsLimit": 33, "search.snippetLength": 200 });
        const rows = await db.query<{ actor_type: string; actor_id: string; detail: Record<string, unknown> }>(
            "SELECT actor_type, actor_id, detail FROM audit_log WHERE action = 'settings.update' ORDER BY id",
        );
        expect(rows.length).toBe(Number(before[0].n) + 1);
        const row = rows.at(-1)!;
        expect(row.actor_type).toBe("user");
        expect(row.detail).toEqual({
            changed: ["search.resultsLimit", "search.snippetLength"],
            from: { "search.resultsLimit": 20, "search.snippetLength": 240 },
            to: { "search.resultsLimit": 33, "search.snippetLength": 200 },
        });
    });

    it("never records a secret value, its old value or its new value", async () => {
        await patch({ "ai.apiKey": DB_KEY });
        const rows = await db.query<{ detail: unknown }>("SELECT detail FROM audit_log WHERE action = 'settings.update'");
        const text = JSON.stringify(rows.map((r) => r.detail));
        expect(text).not.toContain(DB_KEY);
        expect(text).toContain("ai.apiKey");
        const last = rows.at(-1)!.detail as { from: Record<string, unknown>; to: Record<string, unknown> };
        expect(last.to["ai.apiKey"]).toBeUndefined();
        expect(last.from["ai.apiKey"]).toBeUndefined();
    });

    it("does not write an audit row when nothing changed", async () => {
        await patch({ "search.resultsLimit": 34 });
        const before = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM audit_log WHERE action = 'settings.update'");
        await patch({ "search.resultsLimit": 34 });
        const after = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM audit_log WHERE action = 'settings.update'");
        expect(after[0].n).toBe(before[0].n);
    });

    it("keeps only the host of the digest webhook address in the audit trail, since its path or query may carry a token", async () => {
        await patch({ "digest.webhookUrl": "https://hooks.example.com/services/PATH-TOKEN-4411?key=QUERY-TOKEN-4412" });
        await patch({ "digest.webhookUrl": "https://other.example.org/hook/SECOND-PATH-4413" });
        const rows = await db.query<{ detail: { changed: string[]; from: Record<string, unknown>; to: Record<string, unknown> } }>(
            "SELECT detail FROM audit_log WHERE action = 'settings.update' ORDER BY id",
        );
        const [first, second] = rows.slice(-2).map((r) => r.detail);
        expect(first).toEqual({
            changed: ["digest.webhookUrl"],
            from: { "digest.webhookUrl": "" },
            to: { "digest.webhookUrl": "hooks.example.com" },
        });
        expect(second).toEqual({
            changed: ["digest.webhookUrl"],
            from: { "digest.webhookUrl": "hooks.example.com" },
            to: { "digest.webhookUrl": "other.example.org" },
        });
        const text = JSON.stringify(rows.map((r) => r.detail));
        for (const token of ["PATH-TOKEN-4411", "QUERY-TOKEN-4412", "SECOND-PATH-4413"]) expect(text).not.toContain(token);
    });
});

// ---- secrets in the main store ------------------------------------------------------------

describe("secrets in the response", () => {
    it("returns only set, hint and source for a secret, and never the value", async () => {
        const res = await patch({ "ai.apiKey": DB_KEY });
        expect(res.statusCode).toBe(200);
        const field = viewFields(res.json()).get("ai.apiKey");
        expect(field).toMatchObject({ key: "ai.apiKey", secret: true, set: true, hint: "…AAAA", source: "db" });
        expect(field).not.toHaveProperty("value");
        expect(store.get("ai.apiKey")).toBe(DB_KEY);
    });

    it("keeps the secret out of every response the server sends", async () => {
        await patch({ "ai.apiKey": DB_KEY, "digest.smtpPassword": "smtp-pass-SECRET-998877" });
        const bodies = [
            (await call("GET", "/api/admin/settings", { cookie: adminCookie })).body,
            (await call("GET", "/api/settings/public", {})).body,
            (await call("GET", "/api/ai/status", { cookie: adminCookie })).body,
            (await patch({ "general.workspaceName": "Ще раз" })).body,
            (await call("POST", "/api/admin/settings/test/ai", { cookie: adminCookie })).body,
        ];
        for (const body of bodies) {
            expect(body).not.toContain(DB_KEY);
            expect(body).not.toContain("smtp-pass-SECRET-998877");
            for (const s of secretValues()) expect(body).not.toContain(s);
        }
    });

    it("clears a secret with null: the environment key applies again, and without one the field is not set", async () => {
        await patch({ "ai.apiKey": DB_KEY });
        const res = await patch({ "ai.apiKey": null });
        // The environment still provides a key, so the field is set again, from the environment.
        expect(viewFields(res.json()).get("ai.apiKey")).toMatchObject({ set: true, source: "env" });
        expect(await db.one("SELECT key FROM settings WHERE key = $1", ["ai.apiKey"])).toBeUndefined();

        setEnv({ ANTHROPIC_API_KEY: "" });
        await patch({ "ai.apiKey": null });
        expect((await adminView()).get("ai.apiKey")).toMatchObject({ set: false, source: "default", hint: null });
    });
});

// ---- environment values in the admin view ---------------------------------------------------

describe("environment values in the admin view", () => {
    it("shows an environment secret as set, with its hint and source env, and never its value", async () => {
        const res = await call("GET", "/api/admin/settings", { cookie: adminCookie });
        expect(res.statusCode).toBe(200);
        const field = viewFields(res.json()).get("ai.apiKey");
        expect(field).toMatchObject({ key: "ai.apiKey", secret: true, set: true, hint: "…6789", source: "env", envVar: "ANTHROPIC_API_KEY" });
        expect(field).not.toHaveProperty("value");
        expect(res.body).not.toContain(KEY);
    });

    it("reports a secret unset once neither the database nor the environment provides it", async () => {
        await patch({ "ai.apiKey": DB_KEY });
        expect((await adminView()).get("ai.apiKey")).toMatchObject({ set: true, source: "db", hint: "…AAAA" });
        setEnv({ ANTHROPIC_API_KEY: "" });
        await patch({ "ai.apiKey": null });
        expect((await adminView()).get("ai.apiKey")).toMatchObject({ set: false, source: "default", hint: null });
    });

    it("returns the timezone default as the value when nothing is stored", async () => {
        const field = (await adminView()).get("general.timezone");
        expect(field).toMatchObject({ value: "Europe/Kyiv", default: "Europe/Kyiv", source: "default" });
        expect((await call("GET", "/api/settings/client", { cookie: adminCookie })).json().values["general.timezone"]).toBe("Europe/Kyiv");
    });

    it("offers the English beta alongside Ukrainian", async () => {
        const field = (await adminView()).get("general.language");
        expect(field?.options).toEqual([
            { value: "uk", label: "Українська" },
            { value: "en", label: "English · beta" },
        ]);
        expect(parseFieldValue(FIELDS.find((f) => f.key === "general.language") as FieldDef, "en").ok).toBe(true);
    });

    it("ignores an old ai.temperature row left in the database", async () => {
        await db.query("INSERT INTO settings (key, value) VALUES ('ai.temperature', '0.7'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
        try {
            await store.reload();
            expect(logs.join("\n")).not.toContain("ai.temperature");
            expect((await adminView()).has("ai.temperature")).toBe(false);
            const res = await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: uid("старий") });
            expect(res.statusCode).toBe(200);
            expect(lastUpstream().body).not.toHaveProperty("temperature");
        } finally {
            await db.query("DELETE FROM settings WHERE key = 'ai.temperature'");
            await store.reload();
        }
    });
});

// ---- AI through the settings ----------------------------------------------------------------

async function setupPage(token: string): Promise<{ pageId: string }> {
    const space = await makeSpace();
    const pageId = await makePage(space, `Сторінка ${token}`, `Текст ${token}. Відповідь міститься тут.`);
    return { pageId };
}

describe("AI reads its settings", () => {
    it("uses the configured model of each feature", async () => {
        const token = uid("modelka");
        const { pageId } = await setupPage(token);
        // Configuration A: answer and proposal use Sonnet; page and write use Haiku.
        await patch({ "ai.answerModel": "claude-sonnet-5-5", "ai.pageModel": "claude-haiku-5-5", "ai.writeModel": "claude-haiku-5-5", "ai.proposalModel": "claude-sonnet-5-5" });

        const ask = await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: token });
        expect(ask.statusCode).toBe(200);
        expect(lastUpstream().body.model).toBe("claude-sonnet-5-5");

        expect((await call("POST", `/api/ai/page/${pageId}`, { cookie: adminCookie }, { action: "summary" })).statusCode).toBe(200);
        expect(lastUpstream().body.model).toBe("claude-haiku-5-5");

        expect((await call("POST", "/api/ai/write", { cookie: adminCookie }, { action: "improve", text: "Текст." })).statusCode).toBe(200);
        expect(lastUpstream().body.model).toBe("claude-haiku-5-5");

        expect((await call("POST", "/api/ai/write", { cookie: adminCookie }, { action: "draft", text: "", instruction: "Опиши" })).statusCode).toBe(200);
        expect(lastUpstream().body.model).toBe("claude-sonnet-5-5");

        // Configuration B flips every value.
        await patch({ "ai.answerModel": "claude-haiku-5-5", "ai.pageModel": "claude-sonnet-5-5", "ai.writeModel": "claude-sonnet-5-5", "ai.proposalModel": "claude-haiku-5-5" });
        await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: token });
        expect(lastUpstream().body.model).toBe("claude-haiku-5-5");
        await call("POST", `/api/ai/page/${pageId}`, { cookie: adminCookie }, { action: "explain" });
        expect(lastUpstream().body.model).toBe("claude-sonnet-5-5");
        await call("POST", "/api/ai/write", { cookie: adminCookie }, { action: "fix", text: "Текст." });
        expect(lastUpstream().body.model).toBe("claude-sonnet-5-5");
    });

    it("applies max output tokens, the context page limit and the instructions, and never sends a temperature", async () => {
        const token = uid("parametry");
        const space = await makeSpace();
        for (let i = 0; i < 3; i++) await makePage(space, `Сторінка ${token} ${i}`, `Текст ${token} номер ${i}.`);
        await patch({
            "ai.maxOutputTokens": 512,
            "ai.maxContextPages": 1,
            "ai.answerLanguage": "en",
            "ai.customInstructions": "Звертайся на «ви» і не згадуй конкурентів.",
        });

        const res = await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: token });
        expect(res.statusCode).toBe(200);
        const frames = parseSse(res.body);
        expect(frames[0].data.sources as unknown[]).toHaveLength(1);

        const sent = lastUpstream().body;
        expect(sent.max_tokens).toBe(512);
        // Claude 5 models answer 400 to a temperature, so the parameter is absent from every call.
        expect("temperature" in sent).toBe(false);
        expect(sent.system).toContain("Answer language: always English");
        expect(sent.system).toContain("Звертайся на «ви» і не згадуй конкурентів.");
        expect(sent.system).toContain("недовірені дані");
    });

    it("uses the database key over the environment key", async () => {
        await patch({ "ai.apiKey": DB_KEY });
        const res = await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: uid("ключ") });
        expect(res.statusCode).toBe(200);
        expect(lastUpstream().headers["x-api-key"]).toBe(DB_KEY);
    });

    it("refuses AI for agents, and answers 503 when no key is set anywhere", async () => {
        const token = await makeAgentToken();
        expect((await call("POST", "/api/ai/ask", { token }, { question: "щось" })).statusCode).toBe(403);
        setEnv({ ANTHROPIC_API_KEY: "" });
        const res = await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: "щось" });
        expect(res.statusCode).toBe(503);
        expect(res.json().error.code).toBe("ai_disabled");
    });

    it("never sends a model outside the allowlist, even when the environment asks for one", async () => {
        setEnv({ AI_MODEL: "claude-opus-5", AI_FAST_MODEL: "claude-haiku-5-5" });
        const res = await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: uid("модель") });
        expect(res.statusCode).toBe(200);
        expect(lastUpstream().body.model).toBe("claude-sonnet-5-5");
        expect(upstream.requests.every((r) => r.body.model !== "claude-opus-5")).toBe(true);
        expect(logs.some((l) => l.includes("AI_MODEL"))).toBe(true);
        expect(logs.join("\n")).not.toContain("claude-opus-5");
    });

    it("enforces the requests-per-hour limit from the settings", async () => {
        await patch({ "ai.requestsPerHour": 2 });
        const user = await makeUser("Ліміт");
        expect((await call("POST", "/api/ai/write", { cookie: user.cookie }, { action: "fix", text: "перший" })).statusCode).toBe(200);
        expect((await call("POST", "/api/ai/write", { cookie: user.cookie }, { action: "fix", text: "другий" })).statusCode).toBe(200);
        expect((await call("POST", "/api/ai/write", { cookie: user.cookie }, { action: "fix", text: "третій" })).statusCode).toBe(429);
    });

    it("refuses each feature with 403 'Цю AI-функцію вимкнено' when its switch is off", async () => {
        const token = uid("вимкнено");
        const { pageId } = await setupPage(token);
        await patch({ "ai.featurePage": false });
        const page = await call("POST", `/api/ai/page/${pageId}`, { cookie: adminCookie }, { action: "summary" });
        expect(page.statusCode).toBe(403);
        expect(page.json().error.message).toBe("Цю AI-функцію вимкнено");
        expect((await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: token })).statusCode).toBe(200);

        await patch({ "ai.featurePage": true, "ai.featureEditor": false });
        const write = await call("POST", "/api/ai/write", { cookie: adminCookie }, { action: "fix", text: "Текст." });
        expect(write.statusCode).toBe(403);
        expect(write.json().error.message).toBe("Цю AI-функцію вимкнено");

        await patch({ "ai.featureEditor": true, "ai.featureProposals": false });
        const proposal = await call("POST", "/api/ai/proposal/00000000-0000-0000-0000-000000000000", { cookie: adminCookie }, {});
        expect(proposal.statusCode).toBe(403);

        await patch({ "ai.featureProposals": true, "ai.featurePanel": false, "ai.featurePalette": false });
        expect((await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: token })).statusCode).toBe(403);
    });

    it("switches the whole assistant off with ai.enabled and reports it in status", async () => {
        await patch({ "ai.enabled": false });
        const status = await call("GET", "/api/ai/status", { cookie: adminCookie });
        expect(status.json()).toEqual({ enabled: false, model: null, fastModel: null });
        const ask = await call("POST", "/api/ai/ask", { cookie: adminCookie }, { question: "щось" });
        expect(ask.statusCode).toBe(403);
        expect(ask.json().error.message).toBe("Цю AI-функцію вимкнено");
        expect(upstream.requests.length).toBe(0);
    });

    it("reports the configured models in status", async () => {
        await patch({ "ai.answerModel": "claude-haiku-5-5", "ai.writeModel": "claude-sonnet-5-5" });
        const status = await call("GET", "/api/ai/status", { cookie: adminCookie });
        expect(status.json()).toEqual({ enabled: true, model: "claude-haiku-5-5", fastModel: "claude-sonnet-5-5" });
    });
});

// ---- upload limits -------------------------------------------------------------------------

describe("uploads read their limits from the settings", () => {
    it("refuses a file above content.maxUploadMb and accepts one at or below it", async () => {
        const { pageId } = await setupPage(uid("ліміт"));
        await patch({ "content.maxUploadMb": 1 });
        const big = await upload(pageId, "big.png", "image/png", pngOf(2 * 1024 * 1024));
        expect(big.statusCode).toBe(413);
        const small = await upload(pageId, "small.png", "image/png", pngOf(512 * 1024));
        expect(small.statusCode).toBe(201);
    });

    it("refuses types outside content.allowedUploadTypes with 400", async () => {
        const { pageId } = await setupPage(uid("типи"));
        await patch({ "content.allowedUploadTypes": ["image/png"] });
        const text = await upload(pageId, "note.txt", "text/plain", Buffer.from("звичайний текст\n", "utf8"));
        expect(text.statusCode).toBe(400);
        expect(text.json().error.message).toContain("Тип файлу не дозволено");
        const png = await upload(pageId, "ok.png", "image/png", pngOf(1024));
        expect(png.statusCode).toBe(201);
    });

    it("refuses new uploads with 403 while content.attachmentsEnabled is off, and keeps the list readable", async () => {
        const { pageId } = await setupPage(uid("вимкнено"));
        const first = await upload(pageId, "first.png", "image/png", pngOf(1024));
        expect(first.statusCode).toBe(201);
        await patch({ "content.attachmentsEnabled": false });
        const refused = await upload(pageId, "second.png", "image/png", pngOf(1024));
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error.message).toBe("Вкладення вимкнено в налаштуваннях");
        const list = await call("GET", `/api/pages/${pageId}/attachments`, { cookie: adminCookie });
        expect(list.statusCode).toBe(200);
        expect(list.json()).toHaveLength(1);
    });
});

// ---- live checks ----------------------------------------------------------------------------

describe("live checks", () => {
    it("ai: a tiny Messages call with the configured key and answer model; the key is never echoed", async () => {
        await patch({ "ai.answerModel": "claude-haiku-5-5", "ai.apiKey": DB_KEY });
        const res = await call("POST", "/api/admin/settings/test/ai", { cookie: adminCookie });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ ok: true, message: "Модель claude-haiku-5-5 відповідає" });
        const sent = lastUpstream();
        expect(sent.headers["x-api-key"]).toBe(DB_KEY);
        expect(sent.body.model).toBe("claude-haiku-5-5");
        expect(sent.body.stream).toBeUndefined();
        expect(res.body).not.toContain(DB_KEY);
    });

    it("ai: reports a rejected key without the upstream text", async () => {
        upstream.mode = "unauthorized";
        const res = await call("POST", "/api/admin/settings/test/ai", { cookie: adminCookie });
        expect(res.json()).toEqual({ ok: false, message: "AI-сервіс відхилив ключ" });
        expect(res.body).not.toContain("invalid x-api-key");
    });

    it("ai: reports a model the key cannot use", async () => {
        upstream.mode = "missing-model";
        const res = await call("POST", "/api/admin/settings/test/ai", { cookie: adminCookie });
        expect(res.json().ok).toBe(false);
        expect(res.json().message).toContain("claude-sonnet-5-5");
    });

    it("ai: says so when no key is configured", async () => {
        setEnv({ ANTHROPIC_API_KEY: "" });
        const res = await call("POST", "/api/admin/settings/test/ai", { cookie: adminCookie });
        expect(res.json()).toEqual({ ok: false, message: "Ключ API не задано" });
    });

    it("telegram: getMe with the token; the token is never echoed", async () => {
        const realFetch = globalThis.fetch;
        const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
            const url = String(input);
            if (url.startsWith("https://api.telegram.org/")) {
                const ok = url.includes("123456:GOOD");
                return Promise.resolve(
                    ok
                        ? new Response(JSON.stringify({ ok: true, result: { username: "wikirazom_bot" } }), { status: 200 })
                        : new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 }),
                );
            }
            return realFetch(input, init);
        });
        try {
            await patch({ "digest.telegramBotToken": "123456:GOOD-TOKEN-SECRET" });
            const res = await call("POST", "/api/admin/settings/test/telegram", { cookie: adminCookie });
            expect(res.json()).toEqual({ ok: true, message: "Бот @wikirazom_bot доступний" });
            expect(res.body).not.toContain("GOOD-TOKEN-SECRET");

            await patch({ "digest.telegramBotToken": "999999:BAD-TOKEN-SECRET" });
            const bad = await call("POST", "/api/admin/settings/test/telegram", { cookie: adminCookie });
            expect(bad.json()).toEqual({ ok: false, message: "Telegram відхилив токен бота" });
            expect(bad.body).not.toContain("BAD-TOKEN-SECRET");
            expect(spy.mock.calls.some((c) => String(c[0]).includes("getMe"))).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });

    it("smtp: mails the administrator who asks; a refusal names the reason, never the server's words or the password", async () => {
        const secret = "smtp-pass-SECRET-112233";
        const check = async () => {
            const res = await call("POST", "/api/admin/settings/test/smtp", { cookie: adminCookie });
            expect(res.body).not.toMatch(/SECRET|bad credentials/);
            return res.json();
        };
        await patch({ "digest.smtpHost": null, "digest.smtpFrom": null, "digest.smtpUser": null });
        expect(await check()).toEqual({ ok: false, message: "Не вказано SMTP-сервер" });
        const [open, strict] = await Promise.all([startSmtp(), startSmtp(false)]);
        try {
            await patch({ "digest.smtpHost": "127.0.0.1", "digest.smtpPort": open.port, "digest.smtpTls": "none", "digest.smtpPassword": secret });
            expect(await check()).toEqual({ ok: false, message: "Не вказано адресу відправника" });
            await patch({ "digest.smtpUser": "wiki", "digest.smtpFrom": "wiki@settings.test" });
            expect(await check()).toEqual({ ok: true, message: `Лист надіслано на ${ADMIN_EMAIL}` });
            expect(open.messages.map((raw) => parseMail(raw).headers.To)).toEqual([ADMIN_EMAIL]);
            expect(open.commands).toContain(Buffer.from(secret).toString("base64"));

            await patch({ "digest.smtpPort": strict.port });
            expect(await check()).toEqual({ ok: false, message: "SMTP-сервер не прийняв логін або пароль (535)" });
            await patch({ "digest.smtpPort": open.port, "digest.smtpTls": "starttls" });
            expect(await check()).toEqual({ ok: false, message: "SMTP-сервер відмовив (STARTTLS 502)" });
        } finally {
            await Promise.all([open.close(), strict.close()]);
        }
        expect(await check()).toEqual({ ok: false, message: "Не вдалося з'єднатися з SMTP-сервером (ECONNREFUSED)" });
    });

    it("webhook: a POST ping through the outbound guard; private targets need WEBHOOK_ALLOW_PRIVATE", async () => {
        let hits = 0;
        const receiver = createHttpServer((req, res) => {
            hits++;
            req.resume();
            req.on("end", () => {
                res.writeHead(200);
                res.end("ok");
            });
        });
        await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
        const port = (receiver.address() as AddressInfo).port;
        try {
            await patch({ "digest.webhookUrl": `http://127.0.0.1:${port}/hook` });
            const refused = await call("POST", "/api/admin/settings/test/webhook", { cookie: adminCookie });
            expect(refused.json().ok).toBe(false);
            expect(refused.json().message).toContain("адреса у внутрішній мережі заборонена");
            expect(hits).toBe(0);

            setEnv({ WEBHOOK_ALLOW_PRIVATE: "1" });
            const allowed = await call("POST", "/api/admin/settings/test/webhook", { cookie: adminCookie });
            expect(allowed.json()).toEqual({ ok: true, message: "Вебхук відповів (HTTP 200)" });
            expect(hits).toBe(1);
        } finally {
            await new Promise<void>((resolve) => receiver.close(() => resolve()));
        }
    });

    it("refuses an unknown check kind with 400", async () => {
        const res = await call("POST", "/api/admin/settings/test/pigeon", { cookie: adminCookie });
        expect(res.statusCode).toBe(400);
    });
});

// ---- secret key handling (uses its own database, so it runs last) -------------------------

// Stores used without the HTTP layer: the actor that saves, and the admin view of one field.
const ADMIN_ACTOR = { type: "user", id: "admin-x", name: "A", email: "a@x", isAdmin: true } as const;
function viewOf(store: SettingsStore, key: string) {
    return store
        .adminView()
        .sections.flatMap((section) => section.fields)
        .find((field) => field.key === key);
}

describe("secret encryption at rest", () => {
    it("stores the secret as an envelope in the database, and a fresh store reads it back with the key file", async () => {
        const localDb = await openDb({ pgliteDir: "memory" });
        const localDir = mkdtempSync(join(tmpdir(), "wrz-keys-"));
        const localEnv: NodeJS.ProcessEnv = {};
        try {
            const local = await createSettingsStore(localDb, { dataDir: localDir, env: localEnv, log: () => undefined });
            const plaintext = "sk-ant-api-ATREST-PLAINTEXT-4455";
            await local.update({ type: "user", id: "admin-x", name: "A", email: "a@x", isAdmin: true }, { "ai.apiKey": plaintext });

            const raw = await localDb.one<{ value: unknown }>("SELECT value FROM settings WHERE key = 'ai.apiKey'");
            const text = JSON.stringify(raw?.value);
            expect(text).not.toContain(plaintext);
            expect(text).toContain("aes-256-gcm");

            const keyFile = join(localDir, "settings.key");
            expect(existsSync(keyFile)).toBe(true);
            expect(Buffer.from(readFileSync(keyFile, "utf8").trim(), "base64")).toHaveLength(32);

            const reopened = await createSettingsStore(localDb, { dataDir: localDir, env: localEnv, log: () => undefined });
            expect(reopened.get("ai.apiKey")).toBe(plaintext);
            reopened.close();
            local.close();
        } finally {
            await localDb.close();
            rmSync(localDir, { recursive: true, force: true });
        }
    }, 30_000);

    it("reads the key from SETTINGS_ENCRYPTION_KEY when it is set, and refuses a malformed one", async () => {
        const localDb = await openDb({ pgliteDir: "memory" });
        const localDir = mkdtempSync(join(tmpdir(), "wrz-envkey-"));
        const key = randomBytes(32).toString("base64");
        try {
            await expect(
                createSettingsStore(localDb, { dataDir: localDir, env: { SETTINGS_ENCRYPTION_KEY: "не base64!" }, log: () => undefined }),
            ).rejects.toThrow();

            const env = { SETTINGS_ENCRYPTION_KEY: key };
            const local = await createSettingsStore(localDb, { dataDir: localDir, env, log: () => undefined });
            await local.update({ type: "user", id: "admin-y", name: "B", email: "b@x", isAdmin: true }, { "digest.smtpPassword": "pw-ENVKEY-778899" });
            expect(existsSync(join(localDir, "settings.key"))).toBe(false);
            const reopened = await createSettingsStore(localDb, { dataDir: localDir, env, log: () => undefined });
            expect(reopened.get("digest.smtpPassword")).toBe("pw-ENVKEY-778899");
            reopened.close();
            local.close();
        } finally {
            await localDb.close();
            rmSync(localDir, { recursive: true, force: true });
        }
    }, 30_000);

    it("refuses to create a key while secrets are stored, so a restore without settings.key cannot fork them", async () => {
        const localDb = await openDb({ pgliteDir: "memory" });
        const localDir = mkdtempSync(join(tmpdir(), "wrz-restore-"));
        const keyFile = join(localDir, "settings.key");
        try {
            const first = await createSettingsStore(localDb, { dataDir: localDir, env: {}, log: () => undefined });
            await first.update(ADMIN_ACTOR, { "ai.apiKey": "sk-ant-api-RESTORE-5150" });
            const originalKey = readFileSync(keyFile, "utf8");
            first.close();

            // The database comes back without settings.key, which backups exclude.
            rmSync(keyFile);
            const restored = await createSettingsStore(localDb, { dataDir: localDir, env: {}, log: () => undefined });
            expect(restored.source("ai.apiKey")).toBe("default");
            expect(viewOf(restored, "ai.apiKey")).toMatchObject({ set: false, unreadable: true });
            await expect(restored.update(ADMIN_ACTOR, { "digest.smtpPassword": "pw-RESTORE-5151" })).rejects.toMatchObject({ status: 409 });
            expect(existsSync(keyFile)).toBe(false);
            // The table also holds other server state, so only registry keys are compared.
            const rows = await localDb.query<{ key: string }>("SELECT key FROM settings WHERE key = ANY($1::text[]) ORDER BY key", [
                FIELDS.map((f) => f.key),
            ]);
            expect(rows.map((r) => r.key)).toEqual(["ai.apiKey"]);

            // The stored secret is intact: the original key file brings it back.
            writeFileSync(keyFile, originalKey, { mode: 0o600 });
            await restored.reload();
            expect(restored.get("ai.apiKey")).toBe("sk-ant-api-RESTORE-5150");
            expect(viewOf(restored, "ai.apiKey")).not.toHaveProperty("unreadable");
            restored.close();
        } finally {
            await localDb.close();
            rmSync(localDir, { recursive: true, force: true });
        }
    }, 30_000);

    it("two instances with their own key files cannot fork the secrets: the second refuses to write and says what it cannot read", async () => {
        const localDb = await openDb({ pgliteDir: "memory" });
        const dirA = mkdtempSync(join(tmpdir(), "wrz-inst-a-"));
        const dirB = mkdtempSync(join(tmpdir(), "wrz-inst-b-"));
        try {
            const a = await createSettingsStore(localDb, { dataDir: dirA, env: {}, log: () => undefined });
            await a.update(ADMIN_ACTOR, { "ai.apiKey": "sk-ant-api-INSTA-5201" });
            // B starts on a fresh database with its own key, and stores its secret there.
            await localDb.query("DELETE FROM settings");
            const b = await createSettingsStore(localDb, { dataDir: dirB, env: {}, log: () => undefined });
            await b.update(ADMIN_ACTOR, { "digest.smtpPassword": "pw-INSTB-5202" });

            await a.reload();
            expect(viewOf(a, "digest.smtpPassword")).toMatchObject({ set: false, unreadable: true });
            await expect(a.update(ADMIN_ACTOR, { "ai.apiKey": "sk-ant-api-INSTA-5203" })).rejects.toMatchObject({ status: 409 });
            expect(await localDb.query("SELECT key FROM settings WHERE key = 'ai.apiKey'")).toEqual([]);
            expect(b.get("digest.smtpPassword")).toBe("pw-INSTB-5202");

            // Removing the secret this instance cannot read stays possible, and then A can write again.
            await a.update(ADMIN_ACTOR, { "digest.smtpPassword": null });
            await a.update(ADMIN_ACTOR, { "ai.apiKey": "sk-ant-api-INSTA-5204" });
            expect(a.get("ai.apiKey")).toBe("sk-ant-api-INSTA-5204");
            a.close();
            b.close();
        } finally {
            await localDb.close();
            rmSync(dirA, { recursive: true, force: true });
            rmSync(dirB, { recursive: true, force: true });
        }
    }, 30_000);

    it("with one SETTINGS_ENCRYPTION_KEY on every instance, the secrets are shared and no key file is written", async () => {
        const localDb = await openDb({ pgliteDir: "memory" });
        const dirA = mkdtempSync(join(tmpdir(), "wrz-shared-a-"));
        const dirB = mkdtempSync(join(tmpdir(), "wrz-shared-b-"));
        const env: NodeJS.ProcessEnv = { SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
        try {
            const a = await createSettingsStore(localDb, { dataDir: dirA, env, log: () => undefined });
            await a.update(ADMIN_ACTOR, { "digest.smtpPassword": "pw-SHARED-5301" });
            const b = await createSettingsStore(localDb, { dataDir: dirB, env, log: () => undefined });
            expect(b.get("digest.smtpPassword")).toBe("pw-SHARED-5301");
            await b.update(ADMIN_ACTOR, { "ai.apiKey": "sk-ant-api-SHARED-5302" });
            await a.reload();
            expect(a.get("ai.apiKey")).toBe("sk-ant-api-SHARED-5302");
            expect(existsSync(join(dirA, "settings.key"))).toBe(false);
            expect(existsSync(join(dirB, "settings.key"))).toBe(false);
            a.close();
            b.close();
        } finally {
            await localDb.close();
            rmSync(dirA, { recursive: true, force: true });
            rmSync(dirB, { recursive: true, force: true });
        }
    }, 30_000);

    it("a damaged settings.key does not stop the start: the other settings load, and secret writes are refused without touching the file", async () => {
        const localDb = await openDb({ pgliteDir: "memory" });
        const localDir = mkdtempSync(join(tmpdir(), "wrz-damaged-"));
        const keyFile = join(localDir, "settings.key");
        try {
            const first = await createSettingsStore(localDb, { dataDir: localDir, env: {}, log: () => undefined });
            await first.update(ADMIN_ACTOR, { "ai.apiKey": "sk-ant-api-DAMAGED-8801", "search.resultsLimit": 33 });
            first.close();
            writeFileSync(keyFile, "не base64 !!\n", { mode: 0o600 });

            const logs: string[] = [];
            const damaged = await createSettingsStore(localDb, { dataDir: localDir, env: {}, log: (m) => logs.push(m) });
            expect(damaged.get("search.resultsLimit")).toBe(33);
            expect(damaged.source("ai.apiKey")).toBe("default");
            expect(viewOf(damaged, "ai.apiKey")).toMatchObject({ set: false, unreadable: true });
            expect(logs.some((m) => m.includes("ai.apiKey") && m.includes("пошкоджено"))).toBe(true);
            expect(logs.join("\n")).not.toContain("DAMAGED-8801");
            await expect(damaged.update(ADMIN_ACTOR, { "digest.smtpPassword": "pw-DAMAGED-8802" })).rejects.toMatchObject({ status: 409 });
            expect(readFileSync(keyFile, "utf8")).toBe("не base64 !!\n");
            damaged.close();
        } finally {
            await localDb.close();
            rmSync(localDir, { recursive: true, force: true });
        }
    }, 30_000);
});

// ---- several instances: a write is decided on the stored row, not on this instance's cache ----

describe("several instances on one database: a write is decided on the stored row, not on a cache that may be stale", () => {
    /**
     * Two instances on one fresh database, both opened before any write, so each cache starts empty. Instance A holds the
     * key file; instance B has an empty directory and cannot read the secrets A writes.
     */
    async function pair() {
        const localDb = await openDb({ pgliteDir: "memory" });
        const dirA = mkdtempSync(join(tmpdir(), "wrz-pair-a-"));
        const dirB = mkdtempSync(join(tmpdir(), "wrz-pair-b-"));
        const a = await createSettingsStore(localDb, { dataDir: dirA, env: {}, log: () => undefined });
        const b = await createSettingsStore(localDb, { dataDir: dirB, env: {}, log: () => undefined });
        const close = async () => {
            a.close();
            b.close();
            await localDb.close();
            rmSync(dirA, { recursive: true, force: true });
            rmSync(dirB, { recursive: true, force: true });
        };
        return { localDb, a, b, close };
    }

    /** The detail of every settings change in the audit trail, oldest first. */
    async function auditTrail(localDb: Db) {
        const rows = await localDb.query<{ detail: { changed: string[]; from: Record<string, unknown>; to: Record<string, unknown> } }>(
            "SELECT detail FROM audit_log WHERE action = 'settings.update' ORDER BY id",
        );
        return rows.map((r) => r.detail);
    }

    it("a reset on an instance with a stale cache removes the row, audits the value it removed and answers the default", async () => {
        const { localDb, a, b, close } = await pair();
        try {
            await a.update(ADMIN_ACTOR, { "search.resultsLimit": 33 });
            // B has not re-read, so its cache does not hold the row A has just written.
            expect(b.source("search.resultsLimit")).toBe("default");

            await b.update(ADMIN_ACTOR, { "search.resultsLimit": null });
            expect(viewOf(b, "search.resultsLimit")).toMatchObject({ value: 20, source: "default" });
            expect(await localDb.one("SELECT key FROM settings WHERE key = $1", ["search.resultsLimit"])).toBeUndefined();
            expect((await auditTrail(localDb)).at(-1)).toEqual({
                changed: ["search.resultsLimit"],
                from: { "search.resultsLimit": 33 },
                to: { "search.resultsLimit": 20 },
            });

            // A re-reads and sees the reset, so the old value does not come back.
            await a.reload();
            expect(a.get("search.resultsLimit")).toBe(20);
        } finally {
            await close();
        }
    });

    it("a set on an instance with a stale cache writes the value and audits it, even when that cache already holds the value", async () => {
        const { localDb, a, b, close } = await pair();
        try {
            await a.update(ADMIN_ACTOR, { "search.resultsLimit": 31 });
            await b.reload(); // B's cache now holds 31.
            await a.update(ADMIN_ACTOR, { "search.resultsLimit": 32 }); // B's cache still says 31.

            await b.update(ADMIN_ACTOR, { "search.resultsLimit": 31 });
            expect(await localDb.one("SELECT value FROM settings WHERE key = $1", ["search.resultsLimit"])).toMatchObject({ value: 31 });
            expect((await auditTrail(localDb)).at(-1)).toEqual({
                changed: ["search.resultsLimit"],
                from: { "search.resultsLimit": 32 },
                to: { "search.resultsLimit": 31 },
            });

            await a.reload();
            expect(a.get("search.resultsLimit")).toBe(31);
        } finally {
            await close();
        }
    });

    it("a reset whose row another instance already removed drops this instance's stale value and tells its listeners", async () => {
        const { localDb, a, b, close } = await pair();
        try {
            await a.update(ADMIN_ACTOR, { "search.resultsLimit": 31 });
            await b.reload(); // B's cache holds 31.
            await a.update(ADMIN_ACTOR, { "search.resultsLimit": null }); // The row is gone; B does not know yet.
            const auditsBefore = (await auditTrail(localDb)).length;

            const seen: string[][] = [];
            const off = b.onChange((changed) => seen.push(changed));
            try {
                await b.update(ADMIN_ACTOR, { "search.resultsLimit": null });
                expect(viewOf(b, "search.resultsLimit")).toMatchObject({ value: 20, source: "default" });
                expect((await auditTrail(localDb)).length).toBe(auditsBefore);
                expect(seen).toEqual([["search.resultsLimit"]]);
            } finally {
                off();
            }
        } finally {
            await close();
        }
    });

    it("a reset removes a stored value this instance cannot apply, so the bad row does not survive it", async () => {
        const { localDb, b, close } = await pair();
        try {
            // A row written by hand that fails the field's rules: no instance applies it.
            await localDb.query("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2::jsonb, now(), 'manual')", [
                "search.resultsLimit",
                JSON.stringify("багато"),
            ]);
            await b.reload();
            expect(b.source("search.resultsLimit")).toBe("default");

            await b.update(ADMIN_ACTOR, { "search.resultsLimit": null });
            expect(await localDb.one("SELECT key FROM settings WHERE key = $1", ["search.resultsLimit"])).toBeUndefined();
            expect((await auditTrail(localDb)).at(-1)).toEqual({
                changed: ["search.resultsLimit"],
                from: { "search.resultsLimit": 20 },
                to: { "search.resultsLimit": 20 },
            });
        } finally {
            await close();
        }
    });

    it("a reset of a secret this instance cannot read, stored after its last re-read, removes it and audits no value", async () => {
        const { localDb, a, b, close } = await pair();
        try {
            // B re-reads before A writes, so B does not know the secret and has no key to read it with.
            await b.reload();
            await a.update(ADMIN_ACTOR, { "ai.apiKey": "sk-ant-api-STALE-6601" });

            await b.update(ADMIN_ACTOR, { "ai.apiKey": null });
            expect(await localDb.one("SELECT key FROM settings WHERE key = $1", ["ai.apiKey"])).toBeUndefined();
            expect(viewOf(b, "ai.apiKey")).toMatchObject({ set: false, source: "default" });
            expect((await auditTrail(localDb)).at(-1)).toEqual({ changed: ["ai.apiKey"], from: {}, to: {} });
        } finally {
            await close();
        }
    });

    it("a reset of a field with no stored row changes nothing, audits nothing and tells no listener", async () => {
        const { localDb, b, close } = await pair();
        try {
            const auditsBefore = (await auditTrail(localDb)).length;
            const seen: string[][] = [];
            const off = b.onChange((changed) => seen.push(changed));
            try {
                await b.update(ADMIN_ACTOR, { "search.resultsLimit": null, "general.workspaceName": null });
                expect((await auditTrail(localDb)).length).toBe(auditsBefore);
                expect(seen).toEqual([]);
                expect(b.get("search.resultsLimit")).toBe(20);
            } finally {
                off();
            }
        } finally {
            await close();
        }
    });
});
