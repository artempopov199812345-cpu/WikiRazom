/**
 * Login guard regression tests: bounded tracking under a flood of distinct emails, locks that a flood cannot clear,
 * expiry, the address length limit, and the Secure flag rule. A failing test here is a finding; do not weaken it.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { attemptKey, cookieSecureFlag, LoginGuard } from "../src/routes/auth.js";

const WINDOW_MS = 15 * 60_000;

/** A clock the test moves by hand, so expiry is exact and no real time passes. */
function manualClock(start = 1_700_000_000_000) {
    let now = start;
    return {
        now: () => now,
        advance: (ms: number) => {
            now += ms;
        },
    };
}

/** Tracked emails in map order (oldest first). Read through the private field, because the order is the invariant. */
function trackedOrder(guard: LoginGuard): string[] {
    return [...(guard as unknown as { failures: Map<string, number[]> }).failures.keys()];
}

function failMany(guard: LoginGuard, email: string, times: number): void {
    for (let i = 0; i < times; i++) guard.recordFailure(email);
}

describe("LoginGuard: lock and window", () => {
    it("locks an email after 10 failures inside the window and releases it when the window passes", () => {
        const clock = manualClock();
        const guard = new LoginGuard(100, clock.now);
        for (let i = 0; i < 10; i++) expect(guard.recordFailure("a@guard.test")).toBe(true);
        expect(guard.isBlocked("a@guard.test")).toBe(true);
        clock.advance(WINDOW_MS + 1);
        expect(guard.isBlocked("a@guard.test")).toBe(false);
    });

    it("a successful login clears the count, so the next failures start again from zero", () => {
        const clock = manualClock();
        const guard = new LoginGuard(100, clock.now);
        failMany(guard, "b@guard.test", 9);
        guard.reset("b@guard.test");
        failMany(guard, "b@guard.test", 9);
        expect(guard.isBlocked("b@guard.test")).toBe(false);
    });
});

describe("LoginGuard: bounded map", () => {
    it("keeps the map at its cap under a flood of distinct emails", () => {
        const clock = manualClock();
        const guard = new LoginGuard(100, clock.now);
        for (let i = 0; i < 10_000; i++) {
            expect(guard.recordFailure(`flood${i}@guard.test`)).toBe(true);
        }
        expect(guard.trackedKeys).toBeLessThanOrEqual(100);
    });

    it("a flood of other addresses cannot clear an active lock, even when the locked email is the oldest", () => {
        const clock = manualClock();
        const guard = new LoginGuard(100, clock.now);
        failMany(guard, "victim@guard.test", 10);
        for (let i = 0; i < 1_000; i++) guard.recordFailure(`other${i}@guard.test`);
        expect(guard.isBlocked("victim@guard.test")).toBe(true);
    });

    it("refuses a new email instead of dropping locks when every inspected entry is locked", () => {
        const clock = manualClock();
        const guard = new LoginGuard(3, clock.now);
        for (const email of ["a@guard.test", "b@guard.test", "c@guard.test"]) failMany(guard, email, 10);
        expect(guard.recordFailure("d@guard.test")).toBe(false);
        expect(guard.trackedKeys).toBe(3);
        for (const email of ["a@guard.test", "b@guard.test", "c@guard.test"]) {
            expect(guard.isBlocked(email)).toBe(true);
        }
    });

    it("evicts the email that failed least recently, because each failure moves an email to the back", () => {
        const clock = manualClock();
        const guard = new LoginGuard(2, clock.now);
        guard.recordFailure("a@guard.test");
        clock.advance(1_000);
        guard.recordFailure("b@guard.test");
        clock.advance(1_000);
        guard.recordFailure("a@guard.test");
        clock.advance(1_000);
        guard.recordFailure("c@guard.test");
        expect(trackedOrder(guard)).toEqual(["a@guard.test", "c@guard.test"]);
    });

    it("drops expired emails from the front as the clock moves on", () => {
        const clock = manualClock();
        const guard = new LoginGuard(100, clock.now);
        for (let i = 0; i < 50; i++) guard.recordFailure(`old${i}@guard.test`);
        clock.advance(WINDOW_MS + 1);
        guard.recordFailure("new@guard.test");
        expect(guard.trackedKeys).toBe(1);
        expect(trackedOrder(guard)).toEqual(["new@guard.test"]);
    });
});

describe("attemptKey", () => {
    it("counts an IPv6 address by its /64 and an IPv4 one written as IPv6 by itself", () => {
        expect(attemptKey("a@b.test", "2001:db8:1:2::5")).toBe(attemptKey("a@b.test", "2001:0db8:0001:0002:ffff:1:2:3"));
        expect(attemptKey("a@b.test", "2001:db8:1:2::5")).not.toBe(attemptKey("a@b.test", "2001:db8:1:3::5"));
        expect(attemptKey("a@b.test", "::ffff:203.0.113.7")).toBe(attemptKey("a@b.test", "203.0.113.7"));
        expect(attemptKey("a@b.test", "::ffff:203.0.113.7")).not.toBe(attemptKey("a@b.test", "::ffff:203.0.113.8"));
        expect(attemptKey("a@b.test", "::1")).not.toBe(attemptKey("b@b.test", "::1"));
    });
});

describe("cookieSecureFlag", () => {
    it.each([
        ["always", "http", true],
        ["always", "https", true],
        ["never", "http", false],
        ["never", "https", false],
        ["auto", "https", true],
        ["auto", "http", false],
    ])("mode %s on a %s request gives Secure %s", (mode, protocol, expected) => {
        expect(cookieSecureFlag(mode, protocol)).toBe(expected);
    });
});

// ---- HTTP: address length --------------------------------------------------------------

let db: Db;
let app: FastifyInstance;

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    app = await buildApp({ db });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
});

describe("login address length", () => {
    it("refuses an address longer than 254 characters with 400, before any attempt is tracked", async () => {
        const res = await app.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email: `${"a".repeat(300)}@guard.test`, password: "password-123" },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("bad_request");
    });

    it("still treats an address of exactly 254 characters as an ordinary unknown account (401)", async () => {
        const email = `${"a".repeat(254 - "@guard.test".length)}@guard.test`;
        expect(email).toHaveLength(254);
        const res = await app.inject({
            method: "POST",
            url: "/api/auth/login",
            payload: { email, password: "password-123" },
        });
        expect(res.statusCode).toBe(401);
    });
});
