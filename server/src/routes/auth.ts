import { registerIdentity } from "./identity.js";
import { initializeTeam, needsSetup, setupOptions } from "../setup.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { WRONG_CREDENTIALS, createSession, destroySession, forgetUser, hashPassword, markTourSeen, tourSeen, upgradePasswordHash, verifyPassword } from "../auth.js";
import type { Db } from "../db.js";
import type { SettingsStore } from "../settings/index.js";
import { AppError, forbidden, unauthorized } from "../types.js";
import { actorOf, parseWith, type RouteCtx, SESSION_COOKIE } from "./shared.js";

/** Lock policy of the guard: failures per email inside a sliding window of windowMs. The defaults match the registry. */
export interface LoginLimits {
    maxFailures: number;
    windowMs: number;
}
const DEFAULT_LIMITS: LoginLimits = { maxFailures: 10, windowMs: 15 * 60_000 };
/**
 * Upper bound on the emails the guard holds. Keys come from the client, so the map needs a fixed size. Pushing a
 * victim's entry out of a full map takes this many other attempts, each one a password check, so a flood cannot
 * cheaply reset a count.
 */
const MAX_TRACKED_EMAILS = 50_000;
/** Longest address accepted at login (RFC 5321 path). Longer input is refused before anything is tracked. */
const MAX_EMAIL_LENGTH = 254;
/** Eviction inspects at most this many of the oldest entries, so one call does bounded work. */
const EVICT_SCAN_LIMIT = 32;

/**
 * In-memory brake on password guessing: failed logins are counted per email in a sliding window.
 *
 * Work per call stays small whatever the number of tracked emails: no call scans the whole map. The map is kept in
 * order of each email's latest failure (an email is re-inserted on each failure), so expiry stops at the first live
 * entry, and eviction inspects at most EVICT_SCAN_LIMIT entries. When the map is full, the oldest email that is not
 * locked is evicted, so a flood of other addresses cannot clear a lock. When the inspected entries are all locked, the
 * new email is refused rather than left uncounted.
 */
export class LoginGuard {
    private readonly failures = new Map<string, number[]>();

    constructor(
        private readonly maxTracked: number = MAX_TRACKED_EMAILS,
        private readonly clock: () => number = Date.now,
        /** Read on every call, so a change of security.loginMaxFailures or security.loginLockMinutes applies at once. */
        private readonly limits: () => LoginLimits = () => DEFAULT_LIMITS,
    ) {}

    /** Emails currently held, live or not yet expired. */
    get trackedEmails(): number {
        return this.failures.size;
    }

    /** Failure times of one email that are still inside the window. An email with none left is dropped. */
    private recent(email: string, cutoff: number): number[] {
        const list = (this.failures.get(email) ?? []).filter((t) => t > cutoff);
        if (list.length) this.failures.set(email, list);
        else this.failures.delete(email);
        return list;
    }

    /** Removes expired emails from the front of the map. Stops at the first one still inside the window. */
    private expire(cutoff: number): void {
        for (const [email, times] of this.failures) {
            if ((times[times.length - 1] ?? 0) > cutoff) break;
            this.failures.delete(email);
        }
    }

    /** Frees one slot by dropping the oldest email that is not locked. False when every inspected entry is locked. */
    private evictOne(cutoff: number, maxFailures: number): boolean {
        let inspected = 0;
        for (const [email, times] of this.failures) {
            if (inspected++ === EVICT_SCAN_LIMIT) break;
            if (times.filter((t) => t > cutoff).length < maxFailures) {
                this.failures.delete(email);
                return true;
            }
        }
        return false;
    }

    isBlocked(email: string): boolean {
        const { maxFailures, windowMs } = this.limits();
        return this.recent(email, this.clock() - windowMs).length >= maxFailures;
    }

    /**
     * Counts one failed attempt (the caller reserves it before the password is checked). Returns false, and counts
     * nothing, when the email is new and no slot can be freed.
     */
    recordFailure(email: string): boolean {
        const { maxFailures, windowMs } = this.limits();
        const now = this.clock();
        const cutoff = now - windowMs;
        this.expire(cutoff);
        const list = this.recent(email, cutoff);
        if (list.length === 0 && this.failures.size >= this.maxTracked && !this.evictOne(cutoff, maxFailures)) return false;
        // Delete and set again, so the map stays in order of the latest failure.
        this.failures.delete(email);
        list.push(now);
        this.failures.set(email, list);
        return true;
    }

    reset(email: string): void {
        this.failures.delete(email);
    }
}

/** Whether the session cookie carries Secure. "always" and "never" are fixed; "auto" follows the scheme of the request. */
export function cookieSecureFlag(mode: string, protocol: string): boolean {
    if (mode === "always") return true;
    if (mode === "never") return false;
    return protocol === "https";
}

/**
 * Cookie attributes shared by set and clear. Secure follows the admin setting security.cookieSecure, which the
 * COOKIE_SECURE=1 variable sets to "always" unless the database holds a value.
 */
function sessionCookieAttrs(req: FastifyRequest, settings: SettingsStore) {
    return {
        httpOnly: true,
        sameSite: "lax" as const,
        path: "/",
        secure: cookieSecureFlag(settings.get("security.cookieSecure"), req.protocol),
    };
}

/** "15 хвилин", "1 хвилину", "3 хвилини": the Ukrainian plural of a minute count. */
function minutesText(minutes: number): string {
    const ones = minutes % 10;
    const tens = minutes % 100;
    if (ones === 1 && tens !== 11) return `${minutes} хвилину`;
    if (ones >= 2 && ones <= 4 && (tens < 12 || tens > 14)) return `${minutes} хвилини`;
    return `${minutes} хвилин`;
}

/** A locked, or untrackable, attempt: 429 with the lock window as Retry-After. */
function refuseLocked(reply: FastifyReply, windowMs: number): never {
    reply.header("Retry-After", String(windowMs / 1000));
    throw new AppError(429, "rate_limited", `Забагато невдалих спроб входу. Спробуйте через ${minutesText(Math.round(windowMs / 60_000))}`);
}

interface LoginRow {
    id: string;
    name: string;
    email: string;
    password_hash: string;
    is_admin: boolean;
    disabled: boolean;
    tour_seen: boolean;
}

const loginBody = z.object({ email: z.string().max(MAX_EMAIL_LENGTH), password: z.string() });
const passwordBody = z.object({ currentPassword: z.string(), newPassword: z.string() });
/** The web client sends only "seen: true": the tour is over for this person. */
const tourBody = z.object({ seen: z.literal(true) });

// Used for unknown emails so that a login attempt costs the same time whether or not the account exists.
let missingUserHash: Promise<string> | undefined;
const placeholderHash = (): Promise<string> => (missingUserHash ??= hashPassword("placeholder-password"));

async function findLoginUser(db: Db, email: string): Promise<LoginRow | undefined> {
    return db.one<LoginRow>(
        "SELECT id, name, email, password_hash, is_admin, disabled, tour_seen_at IS NOT NULL AS tour_seen FROM users WHERE email = $1",
        [email],
    );
}

export function registerAuthRoutes(app: FastifyInstance, ctx: RouteCtx, settings: SettingsStore, localSetup = false): void {
    const { db, services } = ctx;
    registerIdentity(app, db, req => ({...sessionCookieAttrs(req,settings),maxAge:settings.get("security.sessionDays")*86400}));
    // The lock follows security.loginMaxFailures and security.loginLockMinutes, read on every attempt.
    const lockWindowMs = (): number => settings.get("security.loginLockMinutes") * 60_000;
    const guard = new LoginGuard(MAX_TRACKED_EMAILS, Date.now, () => ({
        maxFailures: settings.get("security.loginMaxFailures"),
        windowMs: lockWindowMs(),
    }));

    // Майстер працює лише на окремо увімкненій локальній інсталяції до появи першої команди.
    const local = (req: FastifyRequest) => localSetup && process.env.WIKI_REQUIRE_MFA!=="1" && req.raw.socket.remoteAddress === "127.0.0.1"
        && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? "")
        && !req.headers.forwarded && !req.headers["x-forwarded-for"];
    app.get("/api/auth/setup", { config: { public: true } }, async (req, reply) => {
        reply.header("Cache-Control", "no-store");
        return { available: local(req) && await needsSetup(db) };
    });
    if (localSetup) {
        app.post("/api/auth/setup", { config: { public: true }, bodyLimit: 8192 }, async (req) => {
            if (!local(req) || req.headers.origin !== "http://" + req.headers.host || !(await needsSetup(db))) {
                throw forbidden("Початкове налаштування недоступне. Увійдіть до своєї команди.");
            }
            const input = parseWith(z.object({ email: z.string().max(254), name: z.string().max(160), password: z.string().max(512), options: setupOptions.optional() }).strict(), req.body);
            return initializeTeam(db, input);
        });
    }

    /** The user an email and password belong to, or undefined. Every wrong password counts towards the lock of the email. */
    const checkCredentials = async (reply: FastifyReply, email: string, password: string): Promise<LoginRow | undefined> => {
        if (process.env.WIKI_REQUIRE_MFA === "1") throw forbidden("Потрібен двофакторний вхід через Keycloak");
        if (guard.isBlocked(email)) refuseLocked(reply, lockWindowMs());
        // Reserve this attempt synchronously, before any await: a burst of parallel requests then sees the budget
        // being used up. A right password clears the record below.
        if (!guard.recordFailure(email)) refuseLocked(reply, lockWindowMs());
        const user = await findLoginUser(db, email);
        const passwordOk = await verifyPassword(password, user?.password_hash ?? (await placeholderHash()));
        if (!user || !passwordOk) return undefined;
        if (user.disabled) throw forbidden("Обліковий запис вимкнено");
        guard.reset(email);
        return user;
    };

    app.post("/api/auth/login", { config: { public: true } }, async (req, reply) => {
        const body = parseWith(loginBody, req.body);
        const user = await checkCredentials(reply, body.email.trim().normalize("NFKC").toLowerCase(), body.password);
        if (!user) throw unauthorized(WRONG_CREDENTIALS);
        const token = await createSession(db, user.id, false, await upgradePasswordHash(db, user.id, body.password, user.password_hash));
        await settings.ready;
        // Same length as the session row created above (security.sessionDays).
        const maxAge = settings.get("security.sessionDays") * 24 * 60 * 60;
        reply.setCookie(SESSION_COOKIE, token, { ...sessionCookieAttrs(req, settings), maxAge });
        return { id: user.id, name: user.name, email: user.email, isAdmin: user.is_admin, tourSeen: user.tour_seen };
    });

    app.post("/api/auth/password", async (req, reply) => {
        const actor = actorOf(req);
        if (actor.type !== "user") throw forbidden("Потрібен обліковий запис людини");
        const body = parseWith(passwordBody, req.body);
        const user = await checkCredentials(reply, actor.email, body.currentPassword);
        // Not a 401: the web client takes that as the end of the session.
        if (!user) throw forbidden("Невірний поточний пароль");
        await services.changePassword(actor, { password: body.newPassword, verifiedHash: user.password_hash, keepSession: req.cookies[SESSION_COOKIE] });
        return reply.code(204).send();
    });

    app.post("/api/auth/logout-all", async (req, reply) => {
        const actor = actorOf(req);
        if (actor.type !== "user") throw forbidden("Потрібен обліковий запис людини");
        await db.query("DELETE FROM sessions WHERE user_id = $1", [actor.id]);
        forgetUser(db, actor.id);
        await settings.ready;
        reply.clearCookie(SESSION_COOKIE, sessionCookieAttrs(req, settings));
        return reply.code(204).send();
    });

    app.post("/api/auth/logout", async (req, reply) => {
        const token = req.cookies[SESSION_COOKIE];
        if (token) await destroySession(db, token);
        await settings.ready;
        reply.clearCookie(SESSION_COOKIE, sessionCookieAttrs(req, settings));
        return reply.code(204).send();
    });

    app.get("/api/auth/me", async (req) => {
        const actor = actorOf(req);
        // Agents have no first-login tour, so the tour field is left out for them.
        if (actor.type === "agent") return { id: actor.id, name: actor.name, type: "agent" };
        return { id: actor.id, name: actor.name, email: actor.email, isAdmin: actor.isAdmin, tourSeen: await tourSeen(db, actor.id) };
    });

    // Ends the first-login tour for the signed-in person only. The CSRF check applies as to every write.
    app.post("/api/auth/tour", async (req, reply) => {
        const actor = actorOf(req);
        if (actor.type !== "user") throw forbidden("Екскурсія доступна лише людям");
        parseWith(tourBody, req.body);
        await markTourSeen(db, actor.id);
        return reply.code(204).send();
    });
}
