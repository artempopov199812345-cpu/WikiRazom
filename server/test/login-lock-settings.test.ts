/**
 * The login lock follows the workspace settings security.loginMaxFailures and security.loginLockMinutes, and a change
 * made in the admin settings applies to the very next attempt (no restart).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createServices } from "../src/services.js";
import { createSettingsStore, type SettingsStore } from "../src/settings/index.js";

const ADMIN_EMAIL = "admin@lock.test";
const ADMIN_PASSWORD = "admin-password-123";
const USER_PASSWORD = "user-password-123";

let dataDir: string;
let db: Db;
let store: SettingsStore;
let app: FastifyInstance;
let adminCookie = "";
let seq = 0;

async function addUser(email: string, password: string, isAdmin: boolean): Promise<void> {
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)", [
        newId(),
        email,
        isAdmin ? "Адмін" : "Користувач",
        await hashPassword(password),
        isAdmin,
    ]);
}

function login(email: string, password: string, remoteAddress = "127.0.0.1") {
    return app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password }, remoteAddress });
}

function patchSettings(values: Record<string, unknown>) {
    return app.inject({ method: "PATCH", url: "/api/admin/settings", headers: { cookie: adminCookie }, payload: { values } });
}

/** A fresh user per test, so failures recorded by one test never lock another. */
async function freshUser(): Promise<string> {
    const email = `user${++seq}@lock.test`;
    await addUser(email, USER_PASSWORD, false);
    return email;
}

beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "wrz-login-lock-"));
    db = await openDb({ pgliteDir: "memory" });
    await addUser(ADMIN_EMAIL, ADMIN_PASSWORD, true);
    store = await createSettingsStore(db, { dataDir, env: {} });
    app = await buildApp({ db, services: createServices(db), settings: store });
    const res = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(res.statusCode).toBe(200);
    const raw = res.headers["set-cookie"];
    const header = Array.isArray(raw) ? raw[0] : (raw ?? "");
    adminCookie = /wrz_session=[^;]+/.exec(header)?.[0] ?? "";
    expect(adminCookie).not.toBe("");
}, 60_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe("login lock follows the security settings", () => {
    it("locks after security.loginMaxFailures wrong passwords, with Retry-After from security.loginLockMinutes", async () => {
        expect((await patchSettings({ "security.loginMaxFailures": 3, "security.loginLockMinutes": 2 })).statusCode).toBe(200);
        const email = await freshUser();

        for (let n = 0; n < 3; n++) expect((await login(email, "wrong-password")).statusCode).toBe(401);

        // The fourth attempt is refused even with the right password: the lock holds for the configured window.
        const locked = await login(email, USER_PASSWORD);
        expect(locked.statusCode).toBe(429);
        expect(locked.headers["retry-after"]).toBe("120");
        expect(locked.json().error.message).toContain("2 хвилини");
    });

    it("locks the attempts from one address only: the owner signs in from another one meanwhile", async () => {
        expect((await patchSettings({ "security.loginMaxFailures": 3, "security.loginLockMinutes": 15 })).statusCode).toBe(200);
        const email = await freshUser();
        for (let n = 0; n < 3; n++) expect((await login(email, "wrong-password", "203.0.113.7")).statusCode).toBe(401);
        expect((await login(email, USER_PASSWORD, "203.0.113.7")).statusCode).toBe(429);
        expect((await login(email, USER_PASSWORD, "198.51.100.2")).statusCode).toBe(200);
        // A right password clears only its own address.
        expect((await login(email, USER_PASSWORD, "203.0.113.7")).statusCode).toBe(429);
    });

    it("locks the account itself when guesses come from many addresses, at ten times the limit", async () => {
        expect((await patchSettings({ "security.loginMaxFailures": 3, "security.loginLockMinutes": 15 })).statusCode).toBe(200);
        const email = await freshUser();
        for (let n = 0; n < 29; n++) expect((await login(email, "wrong-password", `203.0.113.${n}`)).statusCode).toBe(401);
        expect((await login(email, USER_PASSWORD, "198.51.100.9")).statusCode).toBe(200);
        for (let n = 0; n < 30; n++) expect((await login(email, "wrong-password", `203.0.113.${n + 100}`)).statusCode).toBe(401);
        expect((await login(email, USER_PASSWORD, "198.51.100.10")).statusCode).toBe(429);
    });

    it("applies a raised limit to the very next attempt, without a restart", async () => {
        expect((await patchSettings({ "security.loginMaxFailures": 3, "security.loginLockMinutes": 15 })).statusCode).toBe(200);
        const email = await freshUser();
        for (let n = 0; n < 3; n++) expect((await login(email, "wrong-password")).statusCode).toBe(401);
        expect((await login(email, USER_PASSWORD)).statusCode).toBe(429);

        // Raising the limit unlocks the account at once: three failures are now under the threshold.
        expect((await patchSettings({ "security.loginMaxFailures": 5 })).statusCode).toBe(200);
        expect((await login(email, USER_PASSWORD)).statusCode).toBe(200);
    });

    it("uses the registry defaults when nothing is configured", async () => {
        // null resets a field to its environment/default value (10 attempts, 15 minutes).
        expect((await patchSettings({ "security.loginMaxFailures": null, "security.loginLockMinutes": null })).statusCode).toBe(200);
        const email = await freshUser();
        for (let n = 0; n < 9; n++) expect((await login(email, "wrong-password")).statusCode).toBe(401);
        // Nine failures stay under the default of ten.
        expect((await login(email, USER_PASSWORD)).statusCode).toBe(200);

        const other = await freshUser();
        for (let n = 0; n < 10; n++) expect((await login(other, "wrong-password")).statusCode).toBe(401);
        const locked = await login(other, USER_PASSWORD);
        expect(locked.statusCode).toBe(429);
        expect(locked.headers["retry-after"]).toBe("900");
        expect(locked.json().error.message).toContain("15 хвилин");
    });
});
