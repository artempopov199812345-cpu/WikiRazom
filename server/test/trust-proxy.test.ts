/**
 * The client's address and scheme behind a trusted proxy: believed from the proxies named in TRUST_PROXY only, so a
 * failed login locks the attempts of its own address and a forged X-Forwarded-For changes nothing.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp, trustedProxies } from "../src/http.js";

const PROXY = "10.9.0.1";
const EMAIL = "person@proxy.test";
const PASSWORD = "user-password-123";

let db: Db;
let app: FastifyInstance;

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, false)", [newId(), EMAIL, "Людина", await hashPassword(PASSWORD)]);
    app = await buildApp({ db, trustProxy: `${PROXY},192.0.2.0/24` });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
});

/** A login through the given peer, with what it says about the client. */
const login = (remoteAddress: string, password: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: "/api/auth/login", payload: { email: EMAIL, password }, remoteAddress, headers });

const fail = async (times: number, remoteAddress: string, forwarded: (n: number) => string) => {
    for (let n = 0; n < times; n++) expect((await login(remoteAddress, "wrong-password", { "x-forwarded-for": forwarded(n) })).statusCode).toBe(401);
};

describe("trustedProxies", () => {
    it("takes addresses and subnets, and this machine for 1 or true, as Studio does", () => {
        expect(trustedProxies(undefined)).toBe(false);
        expect(trustedProxies(" 0 , false ")).toBe(false);
        const trust = trustedProxies("172.16.0.0/12, 10.0.0.5,fc00::/7,true");
        if (!trust) throw new Error("expected a trust check");
        expect(["172.20.1.2", "10.0.0.5", "::ffff:10.0.0.5", "fd00::1", "127.0.0.1", "::1"].map((address) => trust(address, 0))).toEqual([true, true, true, true, true, true]);
        expect(["10.0.0.6", "192.168.1.1", "2001:db8::1"].map((address) => trust(address, 0))).toEqual([false, false, false]);
    });

    it("believes the peer only, never an address the forwarded list goes on with", () => {
        const trust = trustedProxies("10.0.0.0/8");
        if (!trust) throw new Error("expected a trust check");
        expect([trust("10.0.0.1", 0), trust("10.0.0.2", 1)]).toEqual([true, false]);
    });

    it("refuses a name or a typo at start, as Studio does", () => {
        expect(() => trustedProxies("uniquelocal")).toThrow("TRUST_PROXY: «uniquelocal»");
        expect(() => trustedProxies("10.0.0.300")).toThrow("не IP-адреса");
    });
});

describe("login behind a trusted proxy", () => {
    it("locks the address the proxy names, not the account", async () => {
        await fail(10, PROXY, () => "203.0.113.9");
        expect((await login(PROXY, PASSWORD, { "x-forwarded-for": "203.0.113.9" })).statusCode).toBe(429);
        expect((await login(PROXY, PASSWORD, { "x-forwarded-for": "198.51.100.3" })).statusCode).toBe(200);
    });

    it("counts a client that names other addresses itself by its own one", async () => {
        await fail(10, "198.51.100.40", (n) => `203.0.113.${n + 100}`);
        expect((await login("198.51.100.40", PASSWORD, { "x-forwarded-for": "203.0.113.250" })).statusCode).toBe(429);
    });

    it("takes the address the proxy added last, not one the client put before it", async () => {
        await fail(10, PROXY, (n) => `203.0.113.${n + 20}, 198.51.100.77`);
        expect((await login(PROXY, PASSWORD, { "x-forwarded-for": "203.0.113.99, 198.51.100.77" })).statusCode).toBe(429);
    });

    it("believes no more than the peer, even when the client names an address the list trusts", async () => {
        await fail(10, PROXY, (n) => `198.51.100.${n + 50}, 192.0.2.9`);
        expect((await login(PROXY, PASSWORD, { "x-forwarded-for": "198.51.100.99, 192.0.2.9" })).statusCode).toBe(429);
    });

    it("marks the session cookie Secure for HTTPS that a trusted proxy reports, and only then", async () => {
        const cookie = async (remoteAddress: string) => String((await login(remoteAddress, PASSWORD, { "x-forwarded-proto": "https" })).headers["set-cookie"]);
        expect(await cookie(PROXY)).toContain("Secure");
        expect(await cookie("198.51.100.41")).not.toContain("Secure");
    });
});
