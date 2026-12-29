/**
 * Adversarial tests for integrations and operations: webhooks, digest, SMTP, Telegram split, studio bridge.
 * Each `it` asserts the secure / correct behaviour. Failing cases are real findings (or labelled "design").
 * Do not weaken assertions to make these pass.
 */
import { allowDirectAgentWrites } from "./helpers/agent-policy.js";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// DNS mock: only the host "rebind.adversarial.test" is affected. The first lookup (creation-time check) answers a
// public address; every later lookup answers loopback, as a rebinding DNS server would. Other hosts pass through.
const dnsState = vi.hoisted(() => {
    const REBIND_HOST = "rebind.adversarial.test";
    const state = {
        calls: 0,
        answer(host: string): { address: string; family: number }[] | null {
            if (host !== REBIND_HOST) return null;
            state.calls++;
            return state.calls === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
        },
    };
    return state;
});

vi.mock("node:dns", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:dns")>();
    const lookup = (host: string, options: unknown, callback?: unknown) => {
        const cb = (typeof options === "function" ? options : callback) as (...args: unknown[]) => void;
        const opts = (typeof options === "function" ? {} : (options ?? {})) as { all?: boolean };
        const answer = dnsState.answer(host);
        if (!answer) return (actual.lookup as unknown as (...a: unknown[]) => void)(host, options, callback);
        process.nextTick(() => (opts.all ? cb(null, answer) : cb(null, answer[0].address, answer[0].family)));
        return undefined;
    };
    return { ...actual, lookup, default: { ...actual, lookup } };
});

vi.mock("node:dns/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:dns/promises")>();
    const lookup = async (host: string, options?: unknown) => {
        const answer = dnsState.answer(host);
        if (!answer) return (actual.lookup as unknown as (...a: unknown[]) => Promise<unknown>)(host, options);
        return answer;
    };
    return { ...actual, lookup };
});

import { hashPassword } from "../src/auth.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildDigest, checkDigestEnv, Digest, DigestScheduler, isoDay, splitForTelegram } from "../src/digest.js";
import { buildApp } from "../src/http.js";
import { postBody } from "../src/outbound.js";
import { sendMail } from "../src/smtp.js";
import { setSetting } from "../src/settings.js";
import { createServices } from "../src/services.js";
import { createStudio, type StudioBridge } from "../src/studio.js";
import type { Actor, Level } from "../src/types.js";
import {
    normalizeEvents,
    sendWebhook,
    signWebhook,
    verifyWebhookSignature,
    WebhookDispatcher,
    type WebhookPayload,
} from "../src/webhooks.js";
import { type Hit, type Receiver, safeJson, sleep, startReceiver, waitFor } from "./helpers/webhook-receiver.js";

// ============================================================================
// Webhooks
// ============================================================================

/** True when the string has no unpaired UTF-16 surrogate (portable; no lib dependency). */
const wellFormed = (s: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe("webhooks (adversarial)", () => {
    let db: Db;
    let svc: Services;
    let app: FastifyInstance;
    let admin: Actor;
    let adminCookie: string;
    let receiver: Receiver;
    let dispatcher: WebhookDispatcher;
    const errors: unknown[] = [];
    let savedAllowPrivate: string | undefined;
    let seq = 0;
    const uid = (p: string): string => `${p}${++seq}${Date.now().toString(36)}`;

    const ADMIN_EMAIL = "admin@adv-hook.test";
    const ADMIN_PASSWORD = "admin-pass-123";

    const hitsFor = (path: string): Hit[] => receiver.hits.filter((h) => h.path === path);

    async function space(): Promise<{ id: string }> {
        return svc.createSpace(admin, { key: uid("AW"), name: uid("Простір") });
    }

    async function makeHook(events: string[], spaceIds: string[] | null = null): Promise<{ id: string; secret: string; path: string }> {
        const path = `/hook/${uid("h")}`;
        const created = await svc.createWebhook(admin, { url: `${receiver.base}${path}`, events, spaceIds });
        return { id: created.id, secret: created.secret as string, path };
    }

    async function flush(d: WebhookDispatcher = dispatcher): Promise<void> {
        await d.tick();
        await d.idle();
    }

    /** Runs fn with WEBHOOK_ALLOW_PRIVATE unset, then restores the suite setting. */
    async function withPrivateRefused<T>(fn: () => Promise<T>): Promise<T> {
        const saved = process.env.WEBHOOK_ALLOW_PRIVATE;
        delete process.env.WEBHOOK_ALLOW_PRIVATE;
        try {
            return await fn();
        } finally {
            if (saved === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE;
            else process.env.WEBHOOK_ALLOW_PRIVATE = saved;
        }
    }

    /** Dispatcher with settle 0 and short retry pauses. Created rows must be older than the hook's created_at window. */
    const newDispatcher = (retryDelaysMs = [1, 1, 1]) =>
        new WebhookDispatcher(db, { settleMs: 0, retryDelaysMs, timeoutMs: 2_000, onError: (err) => errors.push(err) });

    beforeAll(async () => {
        savedAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE;
        process.env.WEBHOOK_ALLOW_PRIVATE = "1";
        db = await openDb({ pgliteDir: "memory" });
        svc = createServices(db);
        const id = newId();
        await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
            id,
            ADMIN_EMAIL,
            "Адмін",
            await hashPassword(ADMIN_PASSWORD),
        ]);
        admin = { type: "user", id, name: "Адмін", email: ADMIN_EMAIL, isAdmin: true };
        receiver = await startReceiver();
        app = await buildApp({ db });
        const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
        const raw = res.headers["set-cookie"];
        const match = /wrz_session=([^;]+)/.exec(Array.isArray(raw) ? raw[0] : (raw ?? ""));
        if (!match) throw new Error("login failed");
        adminCookie = `wrz_session=${match[1]}`;
        dispatcher = newDispatcher();
    }, 60_000);

    afterAll(async () => {
        if (savedAllowPrivate === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE;
        else process.env.WEBHOOK_ALLOW_PRIVATE = savedAllowPrivate;
        await app?.close();
        await receiver?.close();
        await db?.close();
    });

    // ---- signing ---------------------------------------------------------------

    describe("HMAC signing", () => {
        it("verifies exact bytes: one trailing space in the body breaks the signature", () => {
            const now = Math.floor(Date.now() / 1000);
            const body = '{"event":"page.create"}';
            const headers = { timestamp: String(now), delivery: "d-exact", signature: signWebhook("whsec_x", now, "d-exact", body) };
            expect(verifyWebhookSignature("whsec_x", headers, body)).toBe(true);
            expect(verifyWebhookSignature("whsec_x", headers, `${body} `)).toBe(false);
        });

        it("binds the timestamp: a signature checked with timestamp+1 is rejected", () => {
            const now = Math.floor(Date.now() / 1000);
            const body = "{}";
            const headers = { timestamp: String(now + 1), delivery: "d-ts", signature: signWebhook("whsec_x", now, "d-ts", body) };
            expect(verifyWebhookSignature("whsec_x", headers, body, 300, now * 1000)).toBe(false);
        });

        it("rejects a non-integer or empty timestamp instead of coercing it", () => {
            const now = Math.floor(Date.now() / 1000);
            for (const ts of ["", "1.5", "abc", " "]) {
                const headers = { timestamp: ts, delivery: "d", signature: signWebhook("whsec_x", now, "d", "{}") };
                expect(verifyWebhookSignature("whsec_x", headers, "{}", 300, now * 1000), `ts=${JSON.stringify(ts)}`).toBe(false);
            }
        });

        it("signs each real delivery with that delivery's own timestamp and id", async () => {
            const sp = await space();
            const hook = await makeHook(["page.create"]);
            await svc.createPage(admin, { spaceId: sp.id, title: uid("Підпис") });
            await flush();
            const [hit] = hitsFor(hook.path);
            expect(hit).toBeDefined();
            const headers = {
                timestamp: String(hit.headers["x-wikirazom-timestamp"]),
                delivery: String(hit.headers["x-wikirazom-delivery"]),
                signature: String(hit.headers["x-wikirazom-signature"]),
            };
            expect(verifyWebhookSignature(hook.secret, headers, hit.body)).toBe(true);
            expect(verifyWebhookSignature(hook.secret, { ...headers, delivery: `${headers.delivery}x` }, hit.body)).toBe(false);
        });
    });

    // ---- delivery identity and replay --------------------------------------------

    describe("delivery identity", () => {
        it("retries of one delivery reuse the id and re-sign each attempt with a fresh timestamp", async () => {
            const sp = await space();
            const hook = await makeHook(["page.create"]);
            receiver.script(hook.path, [500, 500, 200]);
            await svc.createPage(admin, { spaceId: sp.id, title: uid("Ретрай") });
            await flush();
            const hits = hitsFor(hook.path);
            expect(hits).toHaveLength(3);
            expect(new Set(hits.map((h) => h.headers["x-wikirazom-delivery"])).size).toBe(1);
            for (const h of hits) {
                const ok = verifyWebhookSignature(
                    hook.secret,
                    { timestamp: String(h.headers["x-wikirazom-timestamp"]), delivery: String(h.headers["x-wikirazom-delivery"]), signature: String(h.headers["x-wikirazom-signature"]) },
                    h.body,
                );
                expect(ok).toBe(true);
            }
        });

        it("design: the same audit event redelivered after a crash before its outbox row was saved as delivered keeps its delivery id (receivers de-duplicate on it)", async () => {
            const sp = await space();
            const hook = await makeHook(["page.create"]);
            const page = await svc.createPage(admin, { spaceId: sp.id, title: uid("Повтор") });
            await flush();
            expect(hitsFor(hook.path)).toHaveLength(1);
            const row = await db.one<{ id: number | string }>("SELECT id FROM audit_log WHERE action = 'page.create' AND resource_id = $1", [page.id]);
            // A crash after the receiver answered but before the outbox row was saved as delivered leaves it pending, still for this hook.
            await db.query("UPDATE webhook_outbox SET delivered = FALSE, attempts = 0, next_at = now(), pending_hooks = $2::jsonb WHERE id = $1", [
                row!.id,
                JSON.stringify([hook.id]),
            ]);
            await flush();
            const hits = hitsFor(hook.path);
            expect(hits).toHaveLength(2);
            expect(hits[1].headers["x-wikirazom-delivery"]).toBe(hits[0].headers["x-wikirazom-delivery"]);
        });
    });

    // ---- retries, isolation, cursor ------------------------------------------------

    describe("retries and isolation", () => {
        it("a permanently failing hook does not stop delivery to a healthy hook", async () => {
            const sp = await space();
            const bad = await makeHook(["page.create"]);
            const good = await makeHook(["page.create"]);
            receiver.script(bad.path, [500, 500, 500, 500, 500, 500, 500, 500]);
            const slow = newDispatcher([700, 700, 700]);
            await svc.createPage(admin, { spaceId: sp.id, title: uid("Ізоляція") });
            await slow.tick();
            await slow.idle();
            expect(hitsFor(good.path)).toHaveLength(1);
        });

        it("retries HTTP 429 like a 5xx", async () => {
            const sp = await space();
            const hook = await makeHook(["page.create"]);
            receiver.script(hook.path, [429, 200]);
            await svc.createPage(admin, { spaceId: sp.id, title: uid("Ліміт") });
            await flush();
            expect(hitsFor(hook.path)).toHaveLength(2);
        });

        it("a webhook deleted during its retry backoff gets no further attempts", async () => {
            const sp = await space();
            const hook = await makeHook(["page.create"]);
            receiver.script(hook.path, [500, 500, 500, 500]);
            const slow = newDispatcher([300, 300, 300]);
            await svc.createPage(admin, { spaceId: sp.id, title: uid("Видалення") });
            await slow.tick();
            await waitFor(() => hitsFor(hook.path).length >= 1, 2_000);
            await svc.deleteWebhook(admin, hook.id);
            await slow.idle();
            expect(hitsFor(hook.path)).toHaveLength(1);
        });

        it("design: an audit row that commits after a later id was already consumed is still delivered", async () => {
            // PGlite serializes transactions, so the commit-order race is simulated with explicit ids.
            // PostgreSQL mode can produce it: audit ts is the transaction START time, not the commit time.
            const sp = await space();
            const hook = await makeHook(["page.create"]);
            await db.query("UPDATE webhooks SET created_at = now() - interval '1 day' WHERE id = $1", [hook.id]);
            const maxRow = await db.one<{ id: number | string }>("SELECT COALESCE(MAX(id), 0) AS id FROM audit_log");
            const base = Number(maxRow!.id) + 1_000_000;
            const oldTs = new Date(Date.now() - 60_000).toISOString();
            const insert = (id: number, resourceId: string) =>
                db.query(
                    `INSERT INTO audit_log (id, ts, actor_type, actor_id, action, resource_type, resource_id, detail)
                     VALUES ($1, $2::timestamptz, 'user', $3, 'page.create', 'page', $4, $5::jsonb)`,
                    [id, oldTs, admin.id, resourceId, JSON.stringify({ spaceId: sp.id, title: uid("Пізній") })],
                );
            const later = newId();
            const earlier = newId();
            await insert(base + 2, later); // the later id commits first and is consumed
            const d = newDispatcher();
            await flush(d);
            await insert(base + 1, earlier); // the earlier id commits late
            await flush(d);
            const ids = hitsFor(hook.path).map((h) => h.json.resource?.id);
            expect(ids).toContain(later);
            expect(ids).toContain(earlier);
        });
    });

    // ---- targets -------------------------------------------------------------------

    describe("target refusal", () => {
        it("refuses every private literal form at creation (loopback, mapped, link-local, unique-local, NAT64)", async () => {
            const urls = [
                "http://0.0.0.0:9/",
                "http://[::ffff:127.0.0.1]:9/",
                "http://[::ffff:7f00:1]:9/",
                "http://169.254.169.254/latest/meta-data",
                "http://[::ffff:169.254.169.254]/",
                "http://[fd00::1]:9/",
                "http://[::]:9/",
                "http://[::127.0.0.1]:9/",
                "http://[64:ff9b::a9fe:a9fe]/",
                "http://localhost:9/",
            ];
            await withPrivateRefused(async () => {
                for (const url of urls) {
                    await expect(svc.createWebhook(admin, { url, events: ["page.create"] }), url).rejects.toMatchObject({ status: 400 });
                }
            });
        });

        it("refuses a 6to4 address that embeds loopback (2002:7f00:1::)", async () => {
            await withPrivateRefused(async () => {
                await expect(svc.createWebhook(admin, { url: "http://[2002:7f00:1::]:9/", events: ["page.create"] })).rejects.toMatchObject({ status: 400 });
            });
        });

        it("refuses an IPv4-translated address that embeds loopback (::ffff:0:127.0.0.1)", async () => {
            await withPrivateRefused(async () => {
                await expect(svc.createWebhook(admin, { url: "http://[::ffff:0:7f00:1]:9/", events: ["page.create"] })).rejects.toMatchObject({ status: 400 });
            });
        });

        it("refuses rebinding: the public answer at creation becomes loopback at connect time", async () => {
            dnsState.calls = 0;
            const before = receiver.hits.length;
            const res = await postBody(
                `http://rebind.adversarial.test:${receiver.port}/rebound`,
                { "content-type": "application/json" },
                "{}",
                { allowPrivate: false, timeoutMs: 2_000 },
            );
            expect(res.ok).toBe(false);
            expect(res.retryable).toBe(false);
            expect(receiver.hits.length).toBe(before);
            expect(dnsState.calls).toBeGreaterThanOrEqual(2);
        });

        it("does not follow a 302 redirect, even to another address (the redirect target is never contacted)", async () => {
            receiver.script("/redirect-start", [{ status: 302, location: `${receiver.base}/redirect-target` }]);
            const res = await postBody(`${receiver.base}/redirect-start`, { "content-type": "application/json" }, "{}", { allowPrivate: true, timeoutMs: 2_000 });
            expect(res.ok).toBe(false);
            expect(res.status).toBe(302);
            expect(hitsFor("/redirect-target")).toHaveLength(0);
        });

        it("refuses URLs with credentials, file:, gopher: and javascript: schemes", async () => {
            const urls = ["https://user:pw@example.com/x", "https://user@example.com/x", "file:///etc/passwd", "gopher://127.0.0.1:70/", "javascript:alert(1)"];
            await withPrivateRefused(async () => {
                for (const url of urls) {
                    await expect(svc.createWebhook(admin, { url, events: ["page.create"] }), url).rejects.toMatchObject({ status: 400 });
                }
            });
        });

        it("refuses an update that points an existing webhook at a private address", async () => {
            const hook = await makeHook(["page.create"]);
            await withPrivateRefused(async () => {
                await expect(svc.updateWebhook(admin, hook.id, { url: "http://169.254.169.254/latest" })).rejects.toMatchObject({ status: 400 });
            });
            const stored = (await svc.listWebhooks(admin)).find((w) => w.id === hook.id);
            expect(stored?.url).toBe(`${receiver.base}${hook.path}`);
        });
    });

    // ---- payloads, secrets, scoping ---------------------------------------------------

    describe("payloads and secrets", () => {
        it("delivers a 5 MB payload intact, with a matching length and a valid signature", async () => {
            const path = `/big/${uid("b")}`;
            const secret = "whsec_big_payload";
            const payload: WebhookPayload = {
                event: "page.create",
                id: newId(),
                at: new Date().toISOString(),
                actor: { type: "user", id: null, name: "x" },
                resource: { type: "page", id: null },
                spaceId: null,
                detail: { title: "я".repeat(5 * 1024 * 1024 / 2) },
            };
            const result = await sendWebhook({ url: receiver.base + path, secret }, payload, { allowPrivate: true, timeoutMs: 20_000 });
            expect(result.ok).toBe(true);
            const [hit] = hitsFor(path);
            expect(hit).toBeDefined();
            expect(Buffer.byteLength(hit.body)).toBe(Buffer.byteLength(JSON.stringify(payload)));
            expect(
                verifyWebhookSignature(
                    secret,
                    { timestamp: String(hit.headers["x-wikirazom-timestamp"]), delivery: String(hit.headers["x-wikirazom-delivery"]), signature: String(hit.headers["x-wikirazom-signature"]) },
                    hit.body,
                ),
            ).toBe(true);
        }, 30_000);

        it("a receiver that answers with a 5 MB body gets an ok result", async () => {
            const path = `/chatty/${uid("c")}`;
            receiver.script(path, [{ status: 200, bodyBytes: 5 * 1024 * 1024 }]);
            const res = await postBody(receiver.base + path, { "content-type": "application/json" }, "{}", { allowPrivate: true, timeoutMs: 5_000 });
            expect(res.ok).toBe(true);
        }, 15_000);

        it("never returns the secret outside create and rotate (list, update, test, REST responses)", async () => {
            const sp = await space();
            const path = `/secret/${uid("s")}`;
            const created = await app.inject({
                method: "POST",
                url: "/api/admin/webhooks",
                headers: { cookie: adminCookie },
                payload: { url: receiver.base + path, events: ["page.create"], spaceIds: [sp.id] },
            });
            expect(created.statusCode).toBe(201);
            const { id, secret } = created.json() as { id: string; secret: string };
            const patched = await app.inject({ method: "PATCH", url: `/api/admin/webhooks/${id}`, headers: { cookie: adminCookie }, payload: { active: false } });
            const listed = await app.inject({ method: "GET", url: "/api/admin/webhooks", headers: { cookie: adminCookie } });
            const tested = await app.inject({ method: "POST", url: `/api/admin/webhooks/${id}/test`, headers: { cookie: adminCookie } });
            const bad = await app.inject({ method: "PATCH", url: `/api/admin/webhooks/${id}`, headers: { cookie: adminCookie }, payload: { events: ["nope"] } });
            for (const r of [patched, listed, tested, bad]) {
                expect(r.body).not.toContain(secret);
            }
        });

        it("keeps the secret out of the audit log", async () => {
            const created = await svc.createWebhook(admin, { url: `${receiver.base}/audit/${uid("a")}`, events: ["page.create"] });
            const secret = created.secret as string;
            await svc.updateWebhook(admin, created.id, { rotateSecret: true });
            const rows = await db.query<{ detail: unknown }>("SELECT detail::text AS detail FROM audit_log WHERE resource_id = $1", [created.id]);
            expect(rows.length).toBeGreaterThan(0);
            for (const r of rows) expect(String(r.detail)).not.toContain(secret);
        });
    });

    describe("event scoping", () => {
        it("a space-scoped hook receives nothing for an event whose space cannot be determined (fail closed)", async () => {
            const sp = await space();
            const hook = await makeHook(["page.create"], [sp.id]);
            await db.query(
                `INSERT INTO audit_log (actor_type, actor_id, action, resource_type, resource_id, detail)
                 VALUES ('user', $1, 'page.create', 'page', $2, '{"title":"Сирота"}'::jsonb)`,
                [admin.id, newId()],
            );
            await flush();
            expect(hitsFor(hook.path)).toHaveLength(0);
        });

        it("event names are exact and case-sensitive", () => {
            expect(() => normalizeEvents(["PAGE.CREATE"])).toThrow();
            expect(() => normalizeEvents(["page.create.extra"])).toThrow();
        });

        it("a deactivated hook receives no events", async () => {
            const sp = await space();
            const hook = await makeHook(["page.create"]);
            await svc.updateWebhook(admin, hook.id, { active: false });
            await svc.createPage(admin, { spaceId: sp.id, title: uid("Вимкнено") });
            await flush();
            expect(hitsFor(hook.path)).toHaveLength(0);
        });
    });
});

// ============================================================================
// Digest, Telegram split, SMTP
// ============================================================================

interface FakeHttp {
    base: string;
    bodies: string[];
    requests: { path: string; body: Record<string, any> }[];
    close(): Promise<void>;
}

function startFakeHttp(json = false): Promise<FakeHttp> {
    const bodies: string[] = [];
    const requests: FakeHttp["requests"] = [];
    const server = createHttpServer((req, res) => {
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => (raw += c));
        req.on("end", () => {
            bodies.push(raw);
            requests.push({ path: req.url ?? "", body: safeJson(raw) });
            res.writeHead(200, { "content-type": json ? "application/json" : "text/plain" });
            res.end(json ? JSON.stringify({ ok: true, result: {} }) : "ok");
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const port = (server.address() as AddressInfo).port;
            resolve({ base: `http://127.0.0.1:${port}`, bodies, requests, close: () => new Promise<void>((r) => server.close(() => r())) });
        });
    });
}

interface FakeSmtp {
    port: number;
    state: { connections: number; rcpt: string[] };
    close(): Promise<void>;
}

/** Minimal SMTP that accepts everything and counts TCP connections and RCPT commands. */
function startFakeSmtp(): Promise<FakeSmtp> {
    const state = { connections: 0, rcpt: [] as string[] };
    const server: NetServer = createNetServer((sock) => {
        state.connections++;
        sock.setEncoding("utf8");
        sock.on("error", () => undefined);
        sock.write("220 fake.test ESMTP\r\n");
        let buf = "";
        let inData = false;
        sock.on("data", (chunk: string) => {
            buf += chunk;
            let idx = buf.indexOf("\r\n");
            while (idx !== -1) {
                const line = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                idx = buf.indexOf("\r\n");
                if (inData) {
                    if (line === ".") {
                        inData = false;
                        sock.write("250 queued\r\n");
                    }
                    continue;
                }
                const up = line.toUpperCase();
                if (up.startsWith("EHLO")) sock.write("250 fake.test\r\n");
                else if (up.startsWith("MAIL FROM")) sock.write("250 ok\r\n");
                else if (up.startsWith("RCPT TO")) {
                    state.rcpt.push(line);
                    sock.write("250 ok\r\n");
                } else if (up === "DATA") {
                    inData = true;
                    sock.write("354 go\r\n");
                } else if (up === "QUIT") {
                    sock.write("221 bye\r\n");
                    sock.end();
                } else sock.write("502 no\r\n");
            }
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const port = (server.address() as AddressInfo).port;
            resolve({ port, state, close: () => new Promise<void>((r) => server.close(() => r())) });
        });
    });
}

describe("digest, Telegram and SMTP (adversarial)", () => {
    let db: Db;
    let svc: Services;
    let admin: Actor;
    let spaceId: string;
    let seq = 0;
    const uid = (p: string): string => `${p}${++seq}${Date.now().toString(36)}`;
    const DAY = 86_400_000;

    /** Page with explicit review timing. verifiedDaysAgo: number = days ago, null = never verified. */
    async function reviewPage(title: string, interval: number, timing: { updatedDaysAgo: number; verifiedDaysAgo?: number | null }, extra?: { contentMd?: string }) {
        const p = await svc.createPage(admin, { spaceId, title, contentMd: extra?.contentMd ?? "тіло сторінки", reviewIntervalDays: interval });
        await db.query("UPDATE pages SET updated_at = now() - ($2::int * interval '1 day') WHERE id = $1", [p.id, timing.updatedDaysAgo]);
        if (timing.verifiedDaysAgo === null) await db.query("UPDATE pages SET verified_at = NULL WHERE id = $1", [p.id]);
        else if (timing.verifiedDaysAgo !== undefined) {
            await db.query("UPDATE pages SET verified_at = now() - ($2::int * interval '1 day') WHERE id = $1", [p.id, timing.verifiedDaysAgo]);
        }
        return p;
    }

    beforeAll(async () => {
        db = await openDb({ pgliteDir: "memory" });
        svc = createServices(db);
        const id = newId();
        await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
            id,
            "admin@adv-digest.test",
            "Адмін",
            await hashPassword("admin-pass-123"),
        ]);
        admin = { type: "user", id, name: "Адмін", email: "admin@adv-digest.test", isAdmin: true };
        spaceId = (await svc.createSpace(admin, { key: uid("DA"), name: "Продукт" })).id;
    }, 60_000);

    afterAll(async () => {
        await db?.close();
    });

    describe("digest content", () => {
        it("counts a page by its last verification, not by its last edit (verified recently, edited long ago: not stale)", async () => {
            const title = uid("Перевірено");
            await reviewPage(title, 30, { updatedDaysAgo: 100, verifiedDaysAgo: 1 });
            const digest = await buildDigest(db, new Date());
            expect(digest.text).not.toContain(`• ${title}:`);
        });

        it("counts a page as stale when its last verification is older than the interval, even if edited yesterday", async () => {
            const title = uid("Старе-перевірення");
            await reviewPage(title, 30, { updatedDaysAgo: 1, verifiedDaysAgo: 100 });
            const digest = await buildDigest(db, new Date());
            expect(digest.text).toContain(`• ${title}: прострочено`);
        });

        it("falls back to the last edit when a page was never verified", async () => {
            const title = uid("Без-перевірки");
            await reviewPage(title, 30, { updatedDaysAgo: 40, verifiedDaysAgo: null });
            const digest = await buildDigest(db, new Date());
            expect(digest.text).toContain(`• ${title}: прострочено`);
        });

        it("never lists drafts, archived spaces or deleted pages", async () => {
            const draft = await reviewPage(uid("Чернетка"), 1, { updatedDaysAgo: 100, verifiedDaysAgo: 100 });
            await db.query("UPDATE pages SET status = 'draft' WHERE id = $1", [draft.id]);
            const deleted = await reviewPage(uid("Видалена"), 1, { updatedDaysAgo: 100, verifiedDaysAgo: 100 });
            await db.query("UPDATE pages SET deleted_at = now() WHERE id = $1", [deleted.id]);
            const archivedSpace = await svc.createSpace(admin, { key: uid("AR"), name: uid("Архів") });
            const inArchive = await svc.createPage(admin, { spaceId: archivedSpace.id, title: uid("В-архіві"), reviewIntervalDays: 1 });
            await db.query("UPDATE pages SET verified_at = now() - interval '100 days' WHERE id = $1", [inArchive.id]);
            await db.query("UPDATE spaces SET archived_at = now() WHERE id = $1", [archivedSpace.id]);
            const digest = await buildDigest(db, new Date());
            expect(digest.text).not.toContain(`• ${draft.title}:`);
            expect(digest.text).not.toContain(`• ${deleted.title}:`);
            expect(digest.text).not.toContain(`• ${inArchive.title}:`);
        });

        it("never includes page bodies in the digest text", async () => {
            const marker = `ТІЛО-СЕКРЕТ-${uid("m")}`;
            await reviewPage(uid("З-тілом"), 1, { updatedDaysAgo: 100, verifiedDaysAgo: 100 }, { contentMd: marker });
            const digest = await buildDigest(db, new Date());
            expect(digest.text).not.toContain(marker);
        });

        it("lists open proposals oldest first", async () => {
            const a = uid("PropA");
            const b = uid("PropB");
            const c = uid("PropC");
            const pb = await svc.createProposal(admin, { kind: "create", spaceId, title: b, contentMd: "b" });
            const pa = await svc.createProposal(admin, { kind: "create", spaceId, title: a, contentMd: "a" });
            const pc = await svc.createProposal(admin, { kind: "create", spaceId, title: c, contentMd: "c" });
            await db.query("UPDATE proposals SET created_at = now() - interval '1 day' WHERE id = $1", [pb.id]);
            await db.query("UPDATE proposals SET created_at = now() - interval '5 days' WHERE id = $1", [pa.id]);
            await db.query("UPDATE proposals SET created_at = now() - interval '3 days' WHERE id = $1", [pc.id]);
            const digest = await buildDigest(db, new Date());
            const ia = digest.text.indexOf(`«${a}»`);
            const ic = digest.text.indexOf(`«${c}»`);
            const ib = digest.text.indexOf(`«${b}»`);
            expect(ia).toBeGreaterThan(-1);
            expect(ia).toBeLessThan(ic);
            expect(ic).toBeLessThan(ib);
        });
    });

    describe("Telegram split", () => {
        it("never splits a surrogate pair, even when the pair straddles the 4000-unit boundary", () => {
            const text = "a" + "😀".repeat(2_000); // pairs start at odd offsets, so the cut lands inside one
            const parts = splitForTelegram(text);
            for (const part of parts) {
                expect(part.length).toBeLessThanOrEqual(4000);
                expect(wellFormed(part)).toBe(true);
            }
            expect(parts.join("")).toBe(text);
        });

        it("keeps every line whole across parts when the digest is split", () => {
            const lines = Array.from({ length: 60 }, (_, i) => `рядок ${i} ` + "я".repeat(120));
            const parts = splitForTelegram(lines.join("\n"));
            expect(parts.length).toBeGreaterThan(1);
            for (const line of lines) expect(parts.some((p) => p.split("\n").includes(line)), line).toBe(true);
        });

        it("sends a long digest as several well-formed messages, each within the limit", async () => {
            const tg = await startFakeHttp(true);
            try {
                const longDb = await openDb({ pgliteDir: "memory" });
                try {
                    const longSvc = createServices(longDb);
                    const longId = newId();
                    await longDb.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
                        longId,
                        "long@adv-digest.test",
                        "Адмін",
                        await hashPassword("admin-pass-123"),
                    ]);
                    const longAdmin: Actor = { type: "user", id: longId, name: "Адмін", email: "long@adv-digest.test", isAdmin: true };
                    const sp = await longSvc.createSpace(longAdmin, { key: uid("LG"), name: "Довгий" });
                    for (let i = 0; i < 20; i++) {
                        const p = await longSvc.createPage(longAdmin, { spaceId: sp.id, title: `${i}-` + "Н".repeat(190), reviewIntervalDays: 1 });
                        await longDb.query("UPDATE pages SET verified_at = now() - interval '100 days' WHERE id = $1", [p.id]);
                    }
                    const digest = new Digest(longDb, { telegram: { token: "123:TEST", chatId: "42", apiBase: tg.base } });
                    const result = await digest.send(longAdmin);
                    expect(result.results[0]).toMatchObject({ channel: "telegram", ok: true });
                    expect(tg.requests.length).toBeGreaterThan(1);
                    for (const r of tg.requests) {
                        const text = String(r.body.text);
                        expect(text.length).toBeLessThanOrEqual(4000);
                        expect(wellFormed(text)).toBe(true);
                    }
                } finally {
                    await longDb.close();
                }
            } finally {
                await tg.close();
            }
        }, 60_000);
    });

    describe("SMTP header and recipient safety", () => {
        it("refuses CRLF in the subject before opening a connection", async () => {
            const smtp = await startFakeSmtp();
            try {
                await expect(
                    sendMail({ host: "127.0.0.1", port: smtp.port, secure: "none", from: "wiki@adv.test", timeoutMs: 2_000 }, { to: ["a@adv.test"], subject: "Тема\r\nBcc: evil@adv.test", text: "t" }),
                ).rejects.toThrow();
                expect(smtp.state.connections).toBe(0);
            } finally {
                await smtp.close();
            }
        });

        it("refuses CRLF in a recipient before opening a connection", async () => {
            const smtp = await startFakeSmtp();
            try {
                await expect(
                    sendMail({ host: "127.0.0.1", port: smtp.port, secure: "none", from: "wiki@adv.test", timeoutMs: 2_000 }, { to: ["a@adv.test\r\nRCPT TO:<evil@adv.test>"], subject: "s", text: "t" }),
                ).rejects.toThrow();
                expect(smtp.state.connections).toBe(0);
            } finally {
                await smtp.close();
            }
        });

        it("design: refuses a recipient string that smuggles a second address (comma list) into one envelope address", async () => {
            const smtp = await startFakeSmtp();
            try {
                await expect(
                    sendMail({ host: "127.0.0.1", port: smtp.port, secure: "none", from: "wiki@adv.test", timeoutMs: 2_000 }, { to: ["victim@adv.test, evil@adv.test"], subject: "s", text: "t" }),
                ).rejects.toThrow();
                expect(smtp.state.rcpt.some((r) => r.includes("evil@adv.test"))).toBe(false);
            } finally {
                await smtp.close();
            }
        });
    });

    describe("digest configuration from the environment", () => {
        it("refuses a DIGEST_WEBHOOK_URL that carries credentials (they would be silently dropped)", () => {
            expect(() => checkDigestEnv({ DIGEST_WEBHOOK_URL: "https://hook:secret@example.com/x" } as NodeJS.ProcessEnv)).toThrow();
        });

        it("refuses a non-http DIGEST_WEBHOOK_URL", () => {
            expect(() => checkDigestEnv({ DIGEST_WEBHOOK_URL: "gopher://example.com/x" } as NodeJS.ProcessEnv)).toThrow();
            expect(() => checkDigestEnv({ DIGEST_WEBHOOK_URL: "file:///etc/passwd" } as NodeJS.ProcessEnv)).toThrow();
        });
    });

    describe("once per week across restarts", () => {
        it("sends once for an ISO week even when the scheduler is rebuilt (restart) later the same week", async () => {
            const sink = await startFakeHttp();
            const cfg = { webhookUrl: sink.base + "/digest", allowPrivateWebhook: true, timeoutMs: 3_000 };
            try {
                const monday10 = new Date(2026, 9, 12, 10, 0);
                expect(isoDay(monday10)).toBe(1);
                const first = new DigestScheduler(db, new Digest(db, cfg), { day: 1, hour: 9 });
                expect(await first.tick(monday10)).toBe(true);
                const restarted = new DigestScheduler(db, new Digest(db, cfg), { day: 1, hour: 9 });
                expect(await restarted.tick(new Date(2026, 9, 12, 15, 0))).toBe(false);
                expect(await restarted.tick(new Date(2026, 9, 13, 10, 0))).toBe(false);
                expect(sink.bodies).toHaveLength(1);
            } finally {
                await sink.close();
            }
        });

        it("design: a manual send marks the week, so the scheduled send for that week is skipped", async () => {
            const sink = await startFakeHttp();
            const cfg = { webhookUrl: sink.base + "/digest", allowPrivateWebhook: true, timeoutMs: 3_000 };
            try {
                const clockAt = new Date(2026, 9, 12, 11, 0);
                const digest = new Digest(db, cfg, () => clockAt);
                await digest.send(admin);
                const scheduler = new DigestScheduler(db, new Digest(db, cfg, () => clockAt), { day: 1, hour: 9 });
                expect(await scheduler.tick(new Date(2026, 9, 12, 12, 0))).toBe(false);
                expect(sink.bodies).toHaveLength(1);
            } finally {
                await sink.close();
            }
        });

    });
});

// ============================================================================
// Studio bridge
// ============================================================================

describe("studio bridge (adversarial)", () => {
    let db: Db;
    let svc: Services;
    let studio: StudioBridge;
    let app: FastifyInstance;
    let base: string;
    let dir: string;
    let admin: Actor;
    let spaceA = "";
    let diagramA = "";
    const cookies: Record<string, string> = {};
    let seq = 0;
    const uid = (p: string): string => `${p}${++seq}${Date.now().toString(36)}`;

    async function human(key: string, level: Level): Promise<void> {
        const email = `${key}@adv-studio.test`;
        const u = await svc.createUser(admin, { email, name: `Людина ${key}`, password: "password-123" });
        await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "user", principalId: u.id, level });
        const res = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "password-123" }) });
        await res.arrayBuffer();
        expect(res.status).toBe(200);
        cookies[key] = (res.headers.get("set-cookie") ?? "").split(";")[0];
    }

    async function call(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown; raw?: Uint8Array } = {}) {
        const res = await fetch(base + path, {
            method: init.method ?? "GET",
            redirect: "manual",
            // A browser on the wiki origin always sends Origin with a write; the CSRF guard requires it.
            headers: { "Content-Type": "application/json", Origin: base, ...(init.headers ?? {}) },
            body: init.raw ? (init.raw as unknown as BodyInit) : init.body === undefined ? undefined : JSON.stringify(init.body),
        });
        const text = await res.text();
        return { status: res.status, text, json: safeJson(text), headers: res.headers };
    }

    /** Reads a stream until it ends or `ms` passes. Keeps a single outstanding read so no chunk is lost. */
    async function watch(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<{ ended: boolean; text: string }> {
        const dec = new TextDecoder();
        let text = "";
        let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
            if (!pending) {
                pending = reader.read();
                pending.catch(() => undefined); // an abort after the watch ends must not become an unhandled rejection
            }
            const r = await Promise.race([pending, sleep(300).then(() => null)]);
            if (r === null) continue;
            pending = null;
            if (r.done) return { ended: true, text };
            text += dec.decode(r.value);
        }
        return { ended: false, text };
    }

    const bearer = (t: string) => ({ authorization: `Bearer ${t}`, Accept: "application/json, text/event-stream" });
    const node = (text: string) => ({ type: "process", text, x: 0, y: 0, w: 220, h: 84 });

    beforeAll(async () => {
        db = await openDb({ pgliteDir: "memory" });
        svc = createServices(db);
        await allowDirectAgentWrites(db);
        dir = mkdtempSync(join(tmpdir(), "wrz-adv-studio-"));
        studio = await createStudio({ db, dataDir: dir, log: { log: () => undefined, error: console.error } });
        app = await buildApp({ db, services: svc, studio });
        await app.listen({ port: 0, host: "127.0.0.1" });
        base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
        const id = newId();
        await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
            id,
            "admin@adv-studio.test",
            "Адмін",
            await hashPassword("admin-pass-123"),
        ]);
        admin = { type: "user", id, name: "Адмін", email: "admin@adv-studio.test", isAdmin: true };
        spaceA = (await svc.createSpace(admin, { key: uid("SA"), name: "Склад" })).id;
        await human("editor", "edit");
        await human("reader", "read");
        diagramA = (await studio.createProject(spaceA, { name: "Схема A" }, admin.id)).id;
    }, 120_000);

    afterAll(async () => {
        // Після всіх перевірок закриваємо також сокети тестових SSE-клієнтів.
        const closing = app?.close();
        app?.server.closeAllConnections();
        await closing;
        await studio?.close();
        await db?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    describe("diagram names", () => {
        it("accepts a 120-character name and refuses a 121-character one", async () => {
            const ok = await call(`/api/spaces/${spaceA}/diagrams`, { method: "POST", headers: { cookie: cookies.editor }, body: { name: "я".repeat(120) } });
            expect(ok.status).toBe(201);
            const tooLong = await call(`/api/spaces/${spaceA}/diagrams`, { method: "POST", headers: { cookie: cookies.editor }, body: { name: "я".repeat(121) } });
            expect(tooLong.status).toBe(400);
        });

        it("returns an HTML-looking name as JSON data, never as a page", async () => {
            const name = `<img src=x onerror="alert(1)"><script>x</script>`;
            const created = await call(`/api/spaces/${spaceA}/diagrams`, { method: "POST", headers: { cookie: cookies.editor }, body: { name } });
            expect(created.status).toBe(201);
            expect(created.json.name).toBe(name);
            const listed = await call(`/api/spaces/${spaceA}/diagrams`, { headers: { cookie: cookies.editor } });
            expect(String(listed.headers.get("content-type"))).toContain("application/json");
        });

        it("design: refuses control characters (NUL, ESC, newline) in a single-line diagram name", async () => {
            const statuses: number[] = [];
            for (const name of ["Схема\u0000x", "Схема\u001b[31m", "Схема\nрядок 2"]) {
                const res = await call(`/api/spaces/${spaceA}/diagrams`, { method: "POST", headers: { cookie: cookies.editor }, body: { name } });
                statuses.push(res.status);
            }
            expect(statuses).toEqual([400, 400, 400]);
        });
    });

    describe("agent token allowlists", () => {
        it("an empty tools allowlist exposes no tools and refuses every tool call", async () => {
            const ag = await svc.createAgent(admin, { name: uid("Порожній") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "edit" });
            const { token } = await svc.createToken(admin, ag.id, { name: "порожній", maxLevel: "edit", tools: [] });
            const listed = await call("/studio/mcp", { method: "POST", headers: bearer(token), body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
            expect(listed.json?.result?.tools ?? []).toHaveLength(0);
            const called = await call("/studio/mcp", {
                method: "POST",
                headers: bearer(token),
                body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_diagram", arguments: { project: diagramA } } },
            });
            expect(JSON.stringify(called.json)).toMatch(/не дозволено|error/);
            expect(JSON.stringify(called.json)).not.toContain("Схема A");
        });

        it("Studio comments require studio.add_comment and do not grant block edits", async () => {
            const seed = await call(`/studio/api/db/projects/${diagramA}/nodes/${uid("cn")}`, { method: "PUT", headers: { cookie: cookies.editor }, body: node("Блок для коментаря") });
            expect(seed.status).toBeLessThan(300);
            const nodeId = seed.json?.id ?? "";
            const ag = await svc.createAgent(admin, { name: uid("Коментатор") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "comment" });
            const wiki = await svc.createToken(admin, ag.id, { name: "коментар вікі", maxLevel: "comment", tools: ["add_comment"] });
            const denied = await call(`/studio/api/db/projects/${diagramA}/comments/${uid("wiki")}`, {
                method:"PUT",headers:bearer(wiki.token),body:{node:nodeId || "cn",text:"Коментар вікі",at:Date.now()},
            });
            expect(denied.status).toBe(403);
            const { token } = await svc.createToken(admin, ag.id, { name: "коментар", maxLevel: "comment", tools: ["studio.add_comment"] });
            const commentId = uid("c");
            const comment = await call(`/studio/api/db/projects/${diagramA}/comments/${commentId}`, {
                method: "PUT",
                headers: bearer(token),
                body: { node: nodeId || "cn", text: "Уточнити", at: Date.now() },
            });
            expect(comment.status).toBeLessThan(300);
            const change = await call(`/studio/api/db/projects/${diagramA}/nodes/${uid("n")}`, { method: "PUT", headers: bearer(token), body: node("Обхід") });
            expect(change.status).toBe(403);
        });

        it("design: an empty tools allowlist also blocks direct REST writes to the diagram", async () => {
            const ag = await svc.createAgent(admin, { name: uid("БезREST") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "edit" });
            const { token } = await svc.createToken(admin, ag.id, { name: "без REST", maxLevel: "edit", tools: [] });
            const write = await call(`/studio/api/db/projects/${diagramA}/nodes/rest-${uid("n")}`, { method: "PUT", headers: bearer(token), body: node("Обхід") });
            expect(write.status).toBe(403);
        });

        it("design: a token whose allowlist names no studio write tool cannot create a diagram over REST", async () => {
            const ag = await svc.createAgent(admin, { name: uid("БезСхем") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "edit" });
            const before = await db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM studio_projects WHERE space_id = $1", [spaceA]);
            for (const tools of [[], ["create_page", "update_page"]]) {
                const { token } = await svc.createToken(admin, ag.id, { name: "без схем", maxLevel: "edit", tools });
                const res = await call(`/api/spaces/${spaceA}/diagrams`, { method: "POST", headers: bearer(token), body: { name: "Агент без права" } });
                expect(res.status, JSON.stringify(tools)).toBe(403);
            }
            const after = await db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM studio_projects WHERE space_id = $1", [spaceA]);
            expect(after?.n).toBe(before?.n);
        });

        it("a token without a tools allowlist can still create a diagram over REST", async () => {
            const ag = await svc.createAgent(admin, { name: uid("СхемиВсі") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "edit" });
            const { token } = await svc.createToken(admin, ag.id, { name: "усі інструменти", maxLevel: "edit" });
            const res = await call(`/api/spaces/${spaceA}/diagrams`, { method: "POST", headers: bearer(token), body: { name: "Агент з усіма інструментами" } });
            expect(res.status).toBe(201);
        });

        it("design: REST reads of the diagram list are not restricted by the tools allowlist", async () => {
            const ag = await svc.createAgent(admin, { name: uid("ЧитанняСхем") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "read" });
            const { token } = await svc.createToken(admin, ag.id, { name: "читання", maxLevel: "read", tools: [] });
            const res = await call(`/api/spaces/${spaceA}/diagrams`, { headers: bearer(token) });
            expect(res.status).toBe(200);
            expect(Array.isArray(res.json)).toBe(true);
            expect((res.json as { id: string }[]).map((d) => d.id)).toContain(diagramA);
        });
    });

    describe("open streams and revocation", () => {
        it("keeps an agent stream open while its token is valid", async () => {
            const ag = await svc.createAgent(admin, { name: uid("Стрім") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "read" });
            const { token } = await svc.createToken(admin, ag.id, { name: "стрім", maxLevel: "read" });
            const ctrl = new AbortController();
            try {
                const stream = await fetch(`${base}/studio/api/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal });
                expect(stream.status).toBe(200);
                const reader = stream.body!.getReader();
                await reader.read(); // hello
                const { ended } = await watch(reader, 13_000);
                expect(ended).toBe(false);
            } finally {
                ctrl.abort();
            }
        }, 40_000);

        it("closes an agent stream after its token is revoked", async () => {
            const ag = await svc.createAgent(admin, { name: uid("Відкликання") });
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "agent", principalId: ag.id, level: "read" });
            const created = await svc.createToken(admin, ag.id, { name: "відкликаний", maxLevel: "read" });
            const ctrl = new AbortController();
            try {
                const stream = await fetch(`${base}/studio/api/stream`, { headers: { authorization: `Bearer ${created.token}` }, signal: ctrl.signal });
                const reader = stream.body!.getReader();
                await reader.read();
                await svc.revokeToken(admin, created.info.id);
                const { ended } = await watch(reader, 15_000);
                expect(ended).toBe(true);
            } finally {
                ctrl.abort();
            }
        }, 40_000);

        it("closes a user's open stream when they are removed from a group that granted the space", async () => {
            const u = await svc.createUser(admin, { email: "grp@adv-studio.test", name: "Група", password: "password-123" });
            const group = await svc.createGroup(admin, { name: uid("Команда") });
            await svc.setGroupMembers(admin, group.id, [{ type: "user", id: u.id }]);
            await svc.setGrant(admin, { resourceType: "space", resourceId: spaceA, principalType: "group", principalId: group.id, level: "read" });
            const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "grp@adv-studio.test", password: "password-123" }) });
            await login.arrayBuffer();
            const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
            const ctrl = new AbortController();
            try {
                const stream = await fetch(`${base}/studio/api/stream`, { headers: { cookie }, signal: ctrl.signal });
                expect(stream.status).toBe(200);
                const reader = stream.body!.getReader();
                await reader.read();
                await svc.setGroupMembers(admin, group.id, []);
                const { ended, text } = await watch(reader, 15_000);
                expect(ended).toBe(true);
                expect(text).not.toContain("PRIVATE");
            } finally {
                ctrl.abort();
            }
        }, 40_000);
    });

    describe("studio attachments", () => {
        const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

        it("stores an attachment whose name tries to escape the project directory, without writing outside it", async () => {
            const up = await call(`/studio/api/files/${diagramA}?name=${encodeURIComponent("../../escape-adv.png")}`, {
                method: "POST",
                headers: { cookie: cookies.editor, "Content-Type": "image/png" },
                raw: PNG,
            });
            expect(up.status).toBe(201);
            expect(existsSync(join(dir, "..", "escape-adv.png"))).toBe(false);
            expect(existsSync(join(dir, "escape-adv.png"))).toBe(false);
            const names = readdirSync(join(dir, "files", diagramA));
            for (const n of names) expect(n).not.toMatch(/[./\\]/);
        });

        it("keeps a CRLF inside an attachment name from becoming a response header", async () => {
            const up = await call(`/studio/api/files/${diagramA}?name=${encodeURIComponent("a\r\nSet-Cookie: pwned=1.png")}`, {
                method: "POST",
                headers: { cookie: cookies.editor, "Content-Type": "image/png" },
                raw: PNG,
            });
            expect(up.status).toBe(201);
            const get = await fetch(`${base}/studio/api/files/${diagramA}/${up.json.id}`, { headers: { cookie: cookies.editor } });
            await get.arrayBuffer();
            expect(get.headers.get("set-cookie")).toBeNull();
            expect(String(get.headers.get("content-disposition"))).not.toMatch(/\r|\n/);
        });

        it("design: refuses an attachment node reference that is not a plain id (importFile already does)", async () => {
            const up = await call(`/studio/api/files/${diagramA}?name=ok.png&node=${encodeURIComponent("../../etc")}`, {
                method: "POST",
                headers: { cookie: cookies.editor, "Content-Type": "image/png" },
                raw: PNG,
            });
            expect(up.json.node === null || up.status === 400).toBe(true);
        });
    });
});
