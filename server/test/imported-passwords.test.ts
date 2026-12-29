/**
 * Accounts imported with the password hash another system made (Atlassian's {PKCS5S2}): their owners sign in with the
 * old password, the hash becomes this server's own at the first sign-in, and the API never takes a hash.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword, isPasswordHash, verifyPassword } from "../src/auth.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createServices } from "../src/services.js";
import type { Actor } from "../src/types.js";

/** "Пароль-123" with the salt 00 01 … 0f, as Confluence stores it. */
const PASSWORD = "Пароль-123";
const HASH = "{PKCS5S2}AAECAwQFBgcICQoLDA0OD6iDYt+pvWQhDLbuoTKZGShfWGfO7MzvLuCKnxT+lbmT";

let db: Db;
let app: FastifyInstance;
let svc: Services;
let admin: Actor;
let adminCookie: string;

const login = (email: string, password: string) => app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
const storedHash = async (email: string) => (await db.one<{ password_hash: string }>("SELECT password_hash FROM users WHERE email = $1", [email]))!.password_hash;

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    const id = newId();
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [id, "admin@imported.test", "Адмін", await hashPassword("admin-pass-123")]);
    admin = { type: "user", id, name: "Адмін", email: "admin@imported.test", isAdmin: true };
    app = await buildApp({ db });
    adminCookie = String((await login("admin@imported.test", "admin-pass-123")).headers["set-cookie"]).split(";")[0];
}, 60_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
});

describe("imported password hashes", () => {
    it("checks an Atlassian hash and refuses a wrong password or a damaged hash", async () => {
        expect(isPasswordHash(HASH)).toBe(true);
        expect(await verifyPassword(PASSWORD, HASH)).toBe(true);
        expect(await verifyPassword("пароль-123", HASH)).toBe(false);
        expect(isPasswordHash("{PKCS5S2}AAEC")).toBe(false);
        expect(await verifyPassword(PASSWORD, "{PKCS5S2}AAEC")).toBe(false);
        expect(isPasswordHash("{SSHA}abc")).toBe(false);
    });

    it("signs in with the old password and replaces the hash with scrypt at that sign-in only", async () => {
        await svc.createUser(admin, { email: "old@imported.test", name: "Стара людина", passwordHash: HASH });
        expect((await login("old@imported.test", "wrong-password-1")).statusCode).toBe(401);
        expect(await storedHash("old@imported.test")).toBe(HASH);

        expect((await login("old@imported.test", PASSWORD)).statusCode).toBe(200);
        const upgraded = await storedHash("old@imported.test");
        expect(upgraded).toMatch(/^scrypt\$/);
        expect((await login("old@imported.test", PASSWORD)).statusCode).toBe(200);
        expect(await storedHash("old@imported.test")).toBe(upgraded);
    });

    it("lets both of two first sign-ins at the same moment in, though one hash replaces the other", async () => {
        await svc.createUser(admin, { email: "twice@imported.test", name: "Два пристрої", passwordHash: HASH });
        const both = await Promise.all([login("twice@imported.test", PASSWORD), login("twice@imported.test", PASSWORD)]);
        expect(both.map((answer) => answer.statusCode)).toEqual([200, 200]);
    });

    it("keeps a disabled imported account out, its hash unchanged", async () => {
        const user = await svc.createUser(admin, { email: "off@imported.test", name: "Вимкнена", passwordHash: HASH });
        await svc.updateUser(admin, user.id, { disabled: true });
        expect((await login("off@imported.test", PASSWORD)).statusCode).toBe(403);
        expect(await storedHash("off@imported.test")).toBe(HASH);
    });

    it("refuses a hash of a kind it cannot check, and takes none through the API", async () => {
        await expect(svc.createUser(admin, { email: "ssha@imported.test", name: "Хеш", passwordHash: "{SSHA}abc" })).rejects.toThrow("Невідомий формат хешу пароля");
        const res = await app.inject({
            method: "POST",
            url: "/api/admin/users",
            headers: { cookie: adminCookie, "content-type": "application/json" },
            payload: JSON.stringify({ email: "api@imported.test", name: "Через API", passwordHash: HASH }),
        });
        expect(res.statusCode).toBe(400);
        expect(await db.one("SELECT 1 FROM users WHERE email = 'api@imported.test'")).toBeFalsy();
    });
});
