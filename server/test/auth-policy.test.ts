/**
 * Workspace security policy is enforced, not only stored: the security.* switches and content.agentsMustPropose.
 * Each it() asserts what the admin form promises. A failing test here is a finding; do not weaken it.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentFromToken, createSession, hashPassword, sha256, userFromSession } from "../src/auth.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { registerMcp } from "../src/mcp.js";
import { settingsFor } from "../src/settings/store.js";
import { createServices } from "../src/services.js";
import type { Actor, Level } from "../src/types.js";

const DAY_MS = 86_400_000;
const PASSWORD = "password-123";

let db: Db;
let svc: Services;
let admin: Actor;
let app: FastifyInstance;
let mcp: FastifyInstance;
let mcpUrl: string;
const clients: Client[] = [];
let seq = 0;

/** Unique, alphanumeric suffix so keys, names and emails never collide. */
const uid = (prefix: string): string => `${prefix}${++seq}${Date.now().toString(36)}`;

/** Every setting these tests change. Each one returns to its registry default after each test. */
const POLICY_KEYS = [
    "security.agentsEnabled",
    "security.mcpEnabled",
    "security.agentTokenMaxDays",
    "security.passwordMinLength",
    "security.passwordRequireMixed",
    "security.allowedEmailDomains",
    "security.loginMaxFailures",
    "security.loginLockMinutes",
    "security.sessionDays",
    "security.sessionIdleHours",
    "security.cookieSecure",
    "content.agentsMustPropose",
];

async function setPolicy(values: Record<string, unknown>): Promise<void> {
    await settingsFor(db).update(admin, values);
}

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    const id = newId();
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
        id,
        "admin-policy@test.local",
        "Адмін",
        await hashPassword(PASSWORD),
    ]);
    admin = { type: "user", id, name: "Адмін", email: "admin-policy@test.local", isAdmin: true };
    app = await buildApp({ db });
    mcp = Fastify({ logger: false });
    await registerMcp(mcp, { db, services: svc });
    mcpUrl = await mcp.listen({ port: 0, host: "127.0.0.1" });
}, 120_000);

afterEach(async () => {
    await settingsFor(db).update(admin, Object.fromEntries(POLICY_KEYS.map((key) => [key, null])));
});

afterAll(async () => {
    for (const c of clients) await c.close().catch(() => undefined);
    await mcp?.close();
    await app?.close();
    await db?.close();
});

// ---- fixtures ----------------------------------------------------------------

interface AgentToken {
    agentId: string;
    token: string;
    expiresAt: string | null;
}

async function makeAgent(maxLevel: Level): Promise<AgentToken> {
    const ag = await svc.createAgent(admin, { name: uid("agent") });
    const { token, info } = await svc.createToken(admin, ag.id, {
        name: "main",
        maxLevel,
        spaceIds: null,
        pageIds: null,
        tools: null,
    });
    return { agentId: ag.id, token, expiresAt: info.expiresAt };
}

async function makeUser(prefix = "u", domain = "policy.test"): Promise<{ id: string; email: string }> {
    const u = await svc.createUser(admin, { email: `${uid(prefix)}@${domain}`, name: uid("Людина"), password: PASSWORD });
    return { id: u.id, email: u.email };
}

async function login(email: string, password = PASSWORD) {
    return app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
}

const setCookieOf = (res: { headers: Record<string, unknown> }): string => {
    const raw = res.headers["set-cookie"];
    return String(Array.isArray(raw) ? raw[0] : (raw ?? ""));
};

/** Raw initialize request to the MCP endpoint with the given bearer token. Returns the HTTP status. */
async function initializeStatus(token: string): Promise<number> {
    const res = await fetch(`${mcpUrl}/mcp`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "policy", version: "1" } },
        }),
    });
    return res.status;
}

// ---- security.agentsEnabled and security.mcpEnabled ----------------------------

describe("security.agentsEnabled refuses every agent token", () => {
    it("a token that authenticated a moment ago is refused as soon as agents are switched off", async () => {
        const ag = await makeAgent("read");
        expect(await agentFromToken(db, ag.token)).not.toBeNull();
        await setPolicy({ "security.agentsEnabled": false });
        expect(await agentFromToken(db, ag.token)).toBeNull();
        await setPolicy({ "security.agentsEnabled": true });
        expect(await agentFromToken(db, ag.token)).not.toBeNull();
    });

    it("the REST API refuses the same token with 401 while agents are off", async () => {
        const ag = await makeAgent("read");
        const headers = { authorization: `Bearer ${ag.token}` };
        expect((await app.inject({ method: "GET", url: "/api/auth/me", headers })).statusCode).toBe(200);
        await setPolicy({ "security.agentsEnabled": false });
        expect((await app.inject({ method: "GET", url: "/api/auth/me", headers })).statusCode).toBe(401);
    });

    it("the human session is not affected by the agent switch", async () => {
        const u = await makeUser();
        const res = await login(u.email);
        const cookie = /wrz_session=[^;]+/.exec(setCookieOf(res))?.[0] ?? "";
        expect(cookie).not.toBe("");
        await setPolicy({ "security.agentsEnabled": false });
        expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } })).statusCode).toBe(200);
    });
});

describe("security.mcpEnabled switches the MCP interface off", () => {
    it("answers 403 to an agent while off, and serves it again when switched back on", async () => {
        const ag = await makeAgent("read");
        expect(await initializeStatus(ag.token)).toBe(200);
        await setPolicy({ "security.mcpEnabled": false });
        expect(await initializeStatus(ag.token)).toBe(403);
        await setPolicy({ "security.mcpEnabled": true });
        expect(await initializeStatus(ag.token)).toBe(200);
    });
});

// ---- content.agentsMustPropose -----------------------------------------------

describe("content.agentsMustPropose: an agent with edit is held to proposals", () => {
    it("under the default policy an edit token resolves to the propose ceiling", async () => {
        const ag = await makeAgent("edit");
        const actor = await agentFromToken(db, ag.token);
        expect(actor?.type === "agent" && actor.token?.maxLevel).toBe("propose");
    });

    it("with the policy off, the same token keeps edit", async () => {
        await setPolicy({ "content.agentsMustPropose": false });
        const ag = await makeAgent("edit");
        const actor = await agentFromToken(db, ag.token);
        expect(actor?.type === "agent" && actor.token?.maxLevel).toBe("edit");
    });

    it("a direct write is refused, the agent's proposal is kept, and the agent cannot approve it", async () => {
        const ag = await makeAgent("edit");
        const sp = await svc.createSpace(admin, { key: uid("AP"), name: uid("Простір") });
        const pg = await svc.createPage(admin, { spaceId: sp.id, parentId: null, title: "Сторінка", contentMd: "Початковий текст" });
        await svc.setGrant(admin, { resourceType: "space", resourceId: sp.id, principalType: "agent", principalId: ag.agentId, level: "edit" });
        const actor = (await agentFromToken(db, ag.token)) as Actor;

        await expect(svc.updatePage(actor, pg.id, { baseVersion: pg.version, contentMd: "Напряму" })).rejects.toMatchObject({ status: 403 });
        const proposal = await svc.createProposal(actor, {
            kind: "edit",
            pageId: pg.id,
            baseVersion: pg.version,
            contentMd: "Пропозиція",
            rationale: "перевірка",
        });
        expect(proposal.id).toBeTruthy();
        await expect(svc.acceptProposal(actor, proposal.id, {})).rejects.toMatchObject({ status: 403 });
        expect((await svc.getPage(admin, pg.id)).version).toBe(pg.version);
    });

    it("with the policy off, the same edit token writes the page directly", async () => {
        await setPolicy({ "content.agentsMustPropose": false });
        const ag = await makeAgent("edit");
        const sp = await svc.createSpace(admin, { key: uid("AQ"), name: uid("Простір") });
        const pg = await svc.createPage(admin, { spaceId: sp.id, parentId: null, title: "Сторінка", contentMd: "Текст" });
        await svc.setGrant(admin, { resourceType: "space", resourceId: sp.id, principalType: "agent", principalId: ag.agentId, level: "edit" });
        const actor = (await agentFromToken(db, ag.token)) as Actor;
        const updated = await svc.updatePage(actor, pg.id, { baseVersion: pg.version, contentMd: "Напряму" });
        expect(updated.version).toBe(pg.version + 1);
    });

    it("the MCP tool list of an edit token offers the proposal tools and not the direct-write ones", async () => {
        const ag = await makeAgent("edit");
        const client = new Client({ name: "policy-test", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL("/mcp", mcpUrl), {
            requestInit: { headers: { Authorization: `Bearer ${ag.token}` } },
        });
        await client.connect(transport);
        clients.push(client);
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("propose_edit");
        expect(names).not.toContain("update_page");
        expect(names).not.toContain("create_page");
    });
});

// ---- security.agentTokenMaxDays ----------------------------------------------

describe("security.agentTokenMaxDays caps the term of an agent token", () => {
    it("a token created without a date ends at the workspace maximum", async () => {
        await setPolicy({ "security.agentTokenMaxDays": 30 });
        const ag = await makeAgent("read");
        expect(ag.expiresAt).not.toBeNull();
        expect(Math.abs(Date.parse(ag.expiresAt as string) - (Date.now() + 30 * DAY_MS))).toBeLessThan(60_000);
    });

    it("a date past the maximum is refused, and a date inside it is kept", async () => {
        await setPolicy({ "security.agentTokenMaxDays": 30 });
        const ag = await svc.createAgent(admin, { name: uid("agent") });
        await expect(
            svc.createToken(admin, ag.id, {
                name: "далеко",
                maxLevel: "read",
                expiresAt: new Date(Date.now() + 31 * DAY_MS).toISOString(),
            }),
        ).rejects.toMatchObject({ status: 400 });
        const { info } = await svc.createToken(admin, ag.id, {
            name: "у строку",
            maxLevel: "read",
            expiresAt: new Date(Date.now() + 10 * DAY_MS).toISOString(),
        });
        expect(info.expiresAt).not.toBeNull();
    });

    it("the refusal names the maximum in the right Ukrainian form", async () => {
        await setPolicy({ "security.agentTokenMaxDays": 21 });
        const ag = await svc.createAgent(admin, { name: uid("agent") });
        await expect(
            svc.createToken(admin, ag.id, {
                name: "далеко",
                maxLevel: "read",
                expiresAt: new Date(Date.now() + 22 * DAY_MS).toISOString(),
            }),
        ).rejects.toThrow("не може перевищувати 21 день");
    });
});

// ---- passwords and domains -----------------------------------------------------

describe("security.passwordMinLength and security.passwordRequireMixed", () => {
    it("the default minimum is 10 characters for a new account", async () => {
        const email = `${uid("p")}@policy.test`;
        await expect(svc.createUser(admin, { email, name: "Коротка", password: "abcdefghi" })).rejects.toMatchObject({ status: 400 });
        await expect(svc.createUser(admin, { email, name: "Досить", password: "abcdefghij" })).resolves.toMatchObject({ email });
    });

    it("applies to new accounts and to changed passwords", async () => {
        const u = await makeUser("pw");
        await setPolicy({ "security.passwordMinLength": 12 });
        await expect(svc.createUser(admin, { email: `${uid("pw")}@policy.test`, name: "Коротка", password: "abcdefghijk" })).rejects.toMatchObject({
            status: 400,
        });
        await expect(svc.updateUser(admin, u.id, { password: "abcdefghijk" })).rejects.toMatchObject({ status: 400 });
        await expect(svc.updateUser(admin, u.id, { password: "abcdefghijkl" })).resolves.toMatchObject({ id: u.id });
    });

    it("the refusal names the minimum in the right Ukrainian form", async () => {
        const u = await makeUser("pw");
        await setPolicy({ "security.passwordMinLength": 22 });
        await expect(svc.updateUser(admin, u.id, { password: "abcdefghijk" })).rejects.toThrow("щонайменше 22 символи");
    });

    it("requireMixed needs both letters and digits", async () => {
        await setPolicy({ "security.passwordRequireMixed": true });
        const email = `${uid("mix")}@policy.test`;
        await expect(svc.createUser(admin, { email, name: "Літери", password: "abcdefghijkl" })).rejects.toMatchObject({ status: 400 });
        await expect(svc.createUser(admin, { email, name: "Мікс", password: "abcdefghij12" })).resolves.toMatchObject({ email });
    });
});

describe("security.allowedEmailDomains applies to new accounts", () => {
    it("refuses a new account outside the list and accepts one inside it, whatever the case", async () => {
        await setPolicy({ "security.allowedEmailDomains": ["WikiRazom.TEST"] });
        await expect(svc.createUser(admin, { email: `${uid("x")}@other.test`, name: "Чужа", password: PASSWORD })).rejects.toMatchObject({
            status: 400,
        });
        const inside = await svc.createUser(admin, { email: `${uid("y")}@WIKIRAZOM.test`, name: "Своя", password: PASSWORD });
        expect(inside.email.endsWith("@wikirazom.test")).toBe(true);
    });

    it("an empty list accepts any domain", async () => {
        await setPolicy({ "security.allowedEmailDomains": [] });
        await expect(svc.createUser(admin, { email: `${uid("z")}@anywhere.example`, name: "Будь-яка", password: PASSWORD })).resolves.toBeDefined();
    });
});

// ---- login lock and sessions -------------------------------------------------

describe("login lock follows security.loginMaxFailures and security.loginLockMinutes", () => {
    it("locks an email after the configured number of failures", async () => {
        const u = await makeUser("lock");
        await setPolicy({ "security.loginMaxFailures": 3 });
        for (let i = 0; i < 3; i++) expect((await login(u.email, "wrong-pass-1")).statusCode).toBe(401);
        expect((await login(u.email, PASSWORD)).statusCode).toBe(429);
    });

    it("Retry-After and the message follow security.loginLockMinutes", async () => {
        const u = await makeUser("lockmin");
        await setPolicy({ "security.loginMaxFailures": 3, "security.loginLockMinutes": 2 });
        for (let i = 0; i < 3; i++) await login(u.email, "wrong-pass-1");
        const locked = await login(u.email, PASSWORD);
        expect(locked.statusCode).toBe(429);
        expect(locked.headers["retry-after"]).toBe("120");
        expect(locked.json().error.message).toContain("2 хвилини");
    });
});

describe("session length follows security.sessionDays and security.sessionIdleHours", () => {
    it("a new session lasts security.sessionDays: cookie Max-Age and the stored expiry agree", async () => {
        await setPolicy({ "security.sessionDays": 7 });
        const u = await makeUser("days");
        const res = await login(u.email);
        expect(res.statusCode).toBe(200);
        expect(setCookieOf(res)).toMatch(/Max-Age=604800/);
        const token = /wrz_session=([^;]+)/.exec(setCookieOf(res))?.[1] ?? "";
        const row = await db.one<{ days: number }>(
            "SELECT (EXTRACT(EPOCH FROM (expires_at - now())) / 86400)::float8 AS days FROM sessions WHERE token_hash = $1",
            [sha256(token)],
        );
        expect(row?.days).toBeGreaterThan(6.9);
        expect(row?.days).toBeLessThanOrEqual(7);
    });

    it("a session idle for longer than security.sessionIdleHours stops working", async () => {
        await setPolicy({ "security.sessionIdleHours": 1 });
        const u = await makeUser("idle");
        const token = await createSession(db, u.id);
        await db.query("UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE token_hash = $1", [sha256(token)]);
        expect(await userFromSession(db, token)).toBeNull();
        const http = await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: `wrz_session=${token}` } });
        expect(http.statusCode).toBe(401);
    });

    it("an active session stays valid, and its activity is recorded", async () => {
        await setPolicy({ "security.sessionIdleHours": 1 });
        const u = await makeUser("active");
        const token = await createSession(db, u.id);
        await db.query("UPDATE sessions SET last_seen_at = now() - interval '10 minutes' WHERE token_hash = $1", [sha256(token)]);
        expect(await userFromSession(db, token)).not.toBeNull();
        const row = await db.one<{ age: number }>(
            "SELECT (EXTRACT(EPOCH FROM (now() - last_seen_at)))::float8 AS age FROM sessions WHERE token_hash = $1",
            [sha256(token)],
        );
        expect(row?.age).toBeLessThan(60);
    });

    it("a request the page sends by itself is not activity, and does not hide the next one that is", async () => {
        await setPolicy({ "security.sessionIdleHours": 1 });
        const u = await makeUser("away");
        const token = await createSession(db, u.id);
        await db.query("UPDATE sessions SET last_seen_at = now() - interval '10 minutes' WHERE token_hash = $1", [sha256(token)]);
        const minutesIdle = async (url: string): Promise<number> => {
            expect((await app.inject({ method: "GET", url, headers: { cookie: `wrz_session=${token}` } })).statusCode).toBe(200);
            const row = await db.one<{ idle: number }>("SELECT (EXTRACT(EPOCH FROM (now() - last_seen_at)) / 60)::float8 AS idle FROM sessions WHERE token_hash = $1", [sha256(token)]);
            return Math.round(row!.idle);
        };
        expect(await minutesIdle("/api/notifications/count")).toBe(10);
        expect(await minutesIdle("/api/auth/me")).toBe(0);
    });

    it("a limit of 0 turns the idle check off", async () => {
        await setPolicy({ "security.sessionIdleHours": 0 });
        const u = await makeUser("noidle");
        const token = await createSession(db, u.id);
        await db.query("UPDATE sessions SET last_seen_at = now() - interval '200 hours' WHERE token_hash = $1", [sha256(token)]);
        expect(await userFromSession(db, token)).not.toBeNull();
    });
});

describe("security.cookieSecure decides the Secure flag", () => {
    it("'never' overrides COOKIE_SECURE=1 once an administrator has stored a value", async () => {
        const saved = process.env.COOKIE_SECURE;
        process.env.COOKIE_SECURE = "1";
        try {
            await setPolicy({ "security.cookieSecure": "never" });
            const u = await makeUser("never");
            expect(setCookieOf(await login(u.email))).not.toMatch(/Secure/);
        } finally {
            if (saved === undefined) delete process.env.COOKIE_SECURE;
            else process.env.COOKIE_SECURE = saved;
        }
    });

    it("'always' adds Secure even over plain HTTP", async () => {
        await setPolicy({ "security.cookieSecure": "always" });
        const u = await makeUser("always");
        expect(setCookieOf(await login(u.email))).toMatch(/;\s*Secure/);
    });
});
