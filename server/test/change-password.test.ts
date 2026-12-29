/** POST /api/auth/password: people change their own password, and only with the current one. */
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSession, hashPassword } from "../src/auth.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createServices } from "../src/services.js";
import { settingsFor } from "../src/settings/store.js";
import type { Actor } from "../src/types.js";

const OLD = "password-123";
const NEW = "new-password-456";

let db: Db;
let svc: Services;
let app: FastifyInstance;
let admin: Actor;
let seq = 0;

interface Person {
    id: string;
    email: string;
}

async function makeUser(): Promise<Person> {
    const { id, email } = await svc.createUser(admin, { email: `self-${++seq}@test.local`, name: `Людина ${seq}`, password: OLD });
    return { id, email };
}

const login = (email: string, password: string) => app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });

async function signIn(email: string, password = OLD): Promise<string> {
    const cookie = /wrz_session=[^;]+/.exec(String((await login(email, password)).headers["set-cookie"]))?.[0];
    if (!cookie) throw new Error(`no session for ${email}`);
    return cookie;
}

const me = async (cookie: string) => (await app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie } })).statusCode;
const change = (headers: Record<string, string>, currentPassword: string, newPassword: string) =>
    app.inject({ method: "POST", url: "/api/auth/password", headers, payload: { currentPassword, newPassword } });

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    const id = newId();
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [id, "admin-self@test.local", "Адмін", await hashPassword(OLD)]);
    admin = { type: "user", id, name: "Адмін", email: "admin-self@test.local", isAdmin: true };
    app = await buildApp({ db });
}, 120_000);

afterEach(async () => {
    delete process.env.WIKI_REQUIRE_MFA;
    await settingsFor(db).update(admin, { "security.loginMaxFailures": null });
});

afterAll(async () => {
    await app?.close();
    await db?.close();
});

describe("changing one's own password", () => {
    it("replaces the password, keeps this session, ends the others and logs the change without the password", async () => {
        const user = await makeUser();
        const [here, elsewhere] = [await signIn(user.email), await signIn(user.email)];

        expect((await change({ cookie: here }, OLD, NEW)).statusCode).toBe(204);

        expect([await me(here), await me(elsewhere)]).toEqual([200, 401]);
        expect((await login(user.email, OLD)).statusCode).toBe(401);
        expect((await login(user.email, NEW)).statusCode).toBe(200);
        const log = await db.one<{ actor_id: string; detail: unknown }>("SELECT actor_id, detail FROM audit_log WHERE action = 'user.update' AND resource_id = $1", [user.id]);
        expect(log).toEqual({ actor_id: user.id, detail: { changed: ["password"] } });
    });

    it("refuses a wrong current password without ending the session, and counts it towards the login lock", async () => {
        await settingsFor(db).update(admin, { "security.loginMaxFailures": 3 });
        const user = await makeUser();
        const cookie = await signIn(user.email);

        for (let i = 0; i < 3; i++) expect((await change({ cookie }, "wrong-password", NEW)).statusCode).toBe(403);

        expect((await change({ cookie }, OLD, NEW)).statusCode).toBe(429);
        expect((await login(user.email, OLD)).statusCode).toBe(429);
        expect(await me(cookie)).toBe(200);
    });

    it("applies the workspace password rules, which do not count as failed attempts", async () => {
        await settingsFor(db).update(admin, { "security.loginMaxFailures": 3 });
        const user = await makeUser();
        const cookie = await signIn(user.email);

        for (let i = 0; i < 4; i++) expect((await change({ cookie }, OLD, "short")).statusCode).toBe(400);
        expect((await login(user.email, OLD)).statusCode).toBe(200);
    });

    it("does not overwrite a password an admin has set meanwhile", async () => {
        const user = await makeUser();
        const row = await db.one<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [user.id]);
        await svc.updateUser(admin, user.id, { password: "set-by-admin-1" });

        const self: Actor = { type: "user", id: user.id, name: "Людина", email: user.email, isAdmin: false };
        await expect(svc.changePassword(self, { password: NEW, verifiedHash: row!.password_hash })).rejects.toMatchObject({ status: 409 });
        expect((await login(user.email, "set-by-admin-1")).statusCode).toBe(200);
    });

    it("gives no session to a sign-in that was checking the old password when it changed", async () => {
        const user = await makeUser();
        const one = db.one.bind(db);
        const spy = vi.spyOn(db, "one").mockImplementation((async (sql: string, params?: unknown[]) => {
            const row = await one(sql, params);
            // The sign-in holds the old hash now; the password changes before it goes on.
            if (sql.includes("FROM users WHERE email")) {
                spy.mockRestore();
                await svc.updateUser(admin, user.id, { password: NEW });
            }
            return row;
        }) as Db["one"]);

        expect((await login(user.email, OLD)).statusCode).toBe(401);
        expect(await db.query("SELECT 1 FROM sessions WHERE user_id = $1", [user.id])).toEqual([]);
    });

    it("is for people only, and off where sign-in goes through the identity provider", async () => {
        const agent = await svc.createAgent(admin, { name: "Агент" });
        const { token } = await svc.createToken(admin, agent.id, { name: "main", maxLevel: "read", spaceIds: null, pageIds: null, tools: null });
        expect((await change({ authorization: `Bearer ${token}` }, OLD, NEW)).statusCode).toBe(403);
        expect((await app.inject({ method: "POST", url: "/api/auth/password", payload: { currentPassword: OLD, newPassword: NEW } })).statusCode).toBe(401);

        const user = await makeUser();
        const cookie = `wrz_session=${await createSession(db, user.id, true)}`;
        process.env.WIKI_REQUIRE_MFA = "1";
        expect(await me(cookie)).toBe(200);
        expect((await change({ cookie }, OLD, NEW)).statusCode).toBe(403);
    });
});
