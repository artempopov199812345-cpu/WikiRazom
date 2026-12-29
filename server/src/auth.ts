import { createHash, pbkdf2 as pbkdf2Cb, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "./db.js";
import { newId } from "./db.js";
import { settingsFor } from "./settings/store.js";
import { type Actor, badRequest, isLevel, type Level, type TokenScope, unauthorized } from "./types.js";

/** One answer for an unknown email and a wrong password, so that a sign-in does not show which accounts exist. */
export const WRONG_CREDENTIALS = "Невірна пошта або пароль";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const pbkdf2 = promisify(pbkdf2Cb);

/**
 * Atlassian's {PKCS5S2} (Confluence, Jira, Crowd): PBKDF2-HMAC-SHA1, 10 000 rounds, a 16-byte salt and a 32-byte key,
 * base64 together. Accepted for accounts imported with their old password, and replaced by scrypt at their first sign-in.
 */
const PKCS5S2 = "{PKCS5S2}";
function pkcs5s2(stored: string): { salt: Buffer; key: Buffer } | undefined {
    if (!stored.startsWith(PKCS5S2)) return undefined;
    const raw = Buffer.from(stored.slice(PKCS5S2.length), "base64");
    return raw.length === 48 ? { salt: raw.subarray(0, 16), key: raw.subarray(16) } : undefined;
}

/** Whether `stored` is a password hash this server can check: its own, or one imported from Atlassian. */
export const isPasswordHash = (stored: string): boolean => pkcs5s2(stored) !== undefined || /^scrypt\$[^$]+\$[^$]+$/.test(stored);

export async function hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await scrypt(password, salt, 64);
    return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

/**
 * A random password nobody is shown or told, unless a tool prints it once: at least 24 characters and the workspace's
 * minimum, with letters and digits, so it passes the workspace's password rules.
 */
export function randomPassword(db: Db): string {
    const length = Math.max(24, settingsFor(db).get("security.passwordMinLength"));
    for (;;) {
        const value = randomBytes(length).toString("base64url").slice(0, length);
        if (/\d/.test(value) && /[a-z]/i.test(value)) return value;
    }
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
    const imported = pkcs5s2(stored);
    if (imported) {
        // As long as a scrypt check, so the time of a refusal does not tell which accounts still hold an imported hash.
        const [key] = await Promise.all([pbkdf2(password, imported.salt, 10_000, 32, "sha1"), scrypt(password, imported.salt, 64)]);
        return timingSafeEqual(key, imported.key);
    }
    const [kind, saltB64, keyB64] = stored.split("$");
    if (kind !== "scrypt" || !saltB64 || !keyB64) return false;
    const expected = Buffer.from(keyB64, "base64");
    const key = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length);
    return timingSafeEqual(key, expected);
}

/**
 * After a sign-in proved the password: an imported hash is replaced by this server's own, unless it changed meanwhile.
 * Returns the hash the password now belongs to.
 */
export async function upgradePasswordHash(db: Db, userId: string, password: string, stored: string): Promise<string> {
    if (!pkcs5s2(stored)) return stored;
    const upgraded = await hashPassword(password);
    if (await db.one("UPDATE users SET password_hash = $3 WHERE id = $1 AND password_hash = $2 RETURNING id", [userId, stored, upgraded])) return upgraded;
    // Another sign-in with this password may have upgraded it first; after a change of password nothing matches.
    const current = await db.one<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [userId]);
    return current && (await verifyPassword(password, current.password_hash)) ? current.password_hash : stored;
}

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * Session and agent-token lookups are kept in this process for AUTH_RECHECK_MS, so the common request makes no query
 * for authentication. Revocations made by this process (logout, disabling or changing a user, disabling an agent,
 * revoking a token) drop the affected entries at once. Another instance may serve a revoked session for at most
 * AUTH_RECHECK_MS: that bound is the price of not checking on every request.
 */
export const AUTH_RECHECK_MS = 5_000;

/** Entries that can no longer serve a hit are swept at most this often, on the write path (there is no timer). */
export const AUTH_SWEEP_MS = 60_000;

const DAY_MS = 86_400_000;

interface AuthEntry {
    actor: Actor;
    /** Last moment this entry may serve a hit: AUTH_RECHECK_MS from its lookup, or the token's own expiry. */
    until: number;
    /** Index keys this entry is filed under, so a revocation finds it without scanning the whole map. */
    keys: string[];
}

/** Index keys of an actor: a user, or an agent and the token it authenticated with. */
function keysOf(actor: Actor): string[] {
    if (actor.type === "user") return [`u:${actor.id}`];
    return actor.token ? [`a:${actor.id}`, `t:${actor.token.id}`] : [`a:${actor.id}`];
}

/**
 * Cache of authentication lookups, keyed by the hash of the presented credential. Each entry is also filed under its
 * owner keys, so revoking a user, an agent or a token removes exactly those entries. Expired entries are dropped by a
 * sweep on the write path, and a database miss removes the entry for the credential at once.
 */
class AuthCache {
    private readonly entries = new Map<string, AuthEntry>();
    private readonly index = new Map<string, Set<string>>();
    private nextSweep = 0;

    get size(): number {
        return this.entries.size;
    }

    get(hash: string): AuthEntry | undefined {
        return this.entries.get(hash);
    }

    set(hash: string, actor: Actor, until: number): void {
        this.delete(hash);
        const keys = keysOf(actor);
        this.entries.set(hash, { actor, until, keys });
        for (const key of keys) {
            let filed = this.index.get(key);
            if (!filed) this.index.set(key, (filed = new Set()));
            filed.add(hash);
        }
        const now = Date.now();
        if (now >= this.nextSweep) this.sweep(now);
    }

    delete(hash: string): void {
        const entry = this.entries.get(hash);
        if (!entry) return;
        this.entries.delete(hash);
        for (const key of entry.keys) {
            const filed = this.index.get(key);
            if (!filed) continue;
            filed.delete(hash);
            if (filed.size === 0) this.index.delete(key);
        }
    }

    /** Drops every entry filed under this owner key. */
    forget(key: string): void {
        for (const hash of [...(this.index.get(key) ?? [])]) this.delete(hash);
    }

    /** Drops every entry whose `until` has passed: it can no longer serve a hit. */
    sweep(now: number = Date.now()): void {
        for (const [hash, entry] of this.entries) if (entry.until <= now) this.delete(hash);
        this.nextSweep = now + AUTH_SWEEP_MS;
    }
}

interface AuthCaches {
    sessions: AuthCache;
    tokens: AuthCache;
}

const authCaches = new WeakMap<Db, AuthCaches>();

const cachesOf = (db: Db): AuthCaches => {
    let caches = authCaches.get(db);
    if (!caches) authCaches.set(db, (caches = { sessions: new AuthCache(), tokens: new AuthCache() }));
    return caches;
};

/** Drops the cached sessions of one user (logout everywhere, disable, role or password change). */
export function forgetUser(db: Db, userId: string): void {
    cachesOf(db).sessions.forget(`u:${userId}`);
}

/** Drops the cached tokens of one agent (disable or rename). */
export function forgetAgent(db: Db, agentId: string): void {
    cachesOf(db).tokens.forget(`a:${agentId}`);
}

/** Drops one cached token (revocation). */
export function forgetToken(db: Db, tokenId: string): void {
    cachesOf(db).tokens.forget(`t:${tokenId}`);
}

/** Sweeps both caches of this database now. Entries past their `until` are removed. */
export function sweepAuthCaches(db: Db, now: number = Date.now()): void {
    const caches = cachesOf(db);
    caches.sessions.sweep(now);
    caches.tokens.sweep(now);
}

/** Entries currently held by each cache of this database. */
export function authCacheSizes(db: Db): { sessions: number; tokens: number } {
    const caches = cachesOf(db);
    return { sessions: caches.sessions.size, tokens: caches.tokens.size };
}

/** Lifetime of a new session in days (security.sessionDays). */
export const sessionDaysOf = (db: Db): number => settingsFor(db).get("security.sessionDays");

/** Idle limit of a session in hours (security.sessionIdleHours); 0 turns the limit off. */
export const sessionIdleHoursOf = (db: Db): number => settingsFor(db).get("security.sessionIdleHours");

/**
 * A new session. `passwordHash` is the hash a password sign-in was checked against: it must still be the user's. The row
 * lock makes a change of password, or switching the account off, either come first and refuse the session here, or wait
 * and end it with the others.
 */
export async function createSession(db: Db, userId: string, mfa=false, passwordHash: string | null = null): Promise<string> {
    const token = (mfa?"mfa.":"")+randomBytes(32).toString("base64url");
    const created = await db.one(
        `INSERT INTO sessions (token_hash, user_id, expires_at, last_seen_at)
         SELECT $1, id, now() + $3::int * interval '1 day', now() FROM users
         WHERE id = $2 AND NOT disabled AND ($4::text IS NULL OR password_hash = $4) FOR SHARE
         RETURNING user_id`,
        [sha256(token), userId, sessionDaysOf(db), passwordHash],
    );
    if (!created) throw unauthorized(WRONG_CREDENTIALS);
    return token;
}

/** Whether the person has finished or skipped the first-login tour. */
export async function tourSeen(db: Db, userId: string): Promise<boolean> {
    const row = await db.one<{ seen: boolean }>("SELECT tour_seen_at IS NOT NULL AS seen FROM users WHERE id = $1", [userId]);
    return row?.seen === true;
}

/** Marks the tour as seen. The first time is kept, so a repeated call changes nothing. */
export async function markTourSeen(db: Db, userId: string): Promise<void> {
    await db.query("UPDATE users SET tour_seen_at = COALESCE(tour_seen_at, now()) WHERE id = $1", [userId]);
}

export async function destroySession(db: Db, token: string): Promise<void> {
    const hash = sha256(token);
    cachesOf(db).sessions.delete(hash);
    await db.query("DELETE FROM sessions WHERE token_hash = $1", [hash]);
}

/** Records activity for the idle limit. Written at most once a minute, and only while the limit is on. */
async function touchSession(db: Db, hash: string): Promise<void> {
    await db.query(
        "UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1 AND last_seen_at < now() - interval '1 minute'",
        [hash],
    );
}

/**
 * Resolves a session cookie to its user, or null when it is unknown, expired, idle beyond security.sessionIdleHours,
 * or the user is disabled. `active` is false for a request the page sends by itself: it does not extend the idle limit.
 */
export async function userFromSession(db: Db, token: string | undefined, active = true): Promise<Actor | null> {
    if (!token || (process.env.WIKI_REQUIRE_MFA==="1" && !token.startsWith("mfa."))) return null;
    const hash = sha256(token);
    const cache = db.inTx ? undefined : cachesOf(db).sessions;
    const hit = cache?.get(hash);
    if (hit && hit.until > Date.now()) return hit.actor;
    const idleHours = sessionIdleHoursOf(db);
    const row = await db.one<{ id: string; name: string; email: string; is_admin: boolean; expires_ms: number }>(
        `SELECT u.id, u.name, u.email, u.is_admin, (EXTRACT(EPOCH FROM s.expires_at) * 1000)::float8 AS expires_ms
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled
           AND ($2::int = 0 OR s.last_seen_at > now() - $2::int * interval '1 hour')`,
        [hash, idleHours],
    );
    if (!row) {
        cache?.delete(hash);
        return null;
    }
    const actor: Actor = { type: "user", id: row.id, name: row.name, email: row.email, isAdmin: row.is_admin };
    // Not cached either: the person's own request right after it must still be recorded.
    if (!active) return actor;
    if (idleHours > 0) await touchSession(db, hash);
    cache?.set(hash, actor, Math.min(Date.now() + AUTH_RECHECK_MS, Number(row.expires_ms)));
    return actor;
}

export const TOKEN_PREFIX = "wrz_";

export interface NewTokenInput {
    agentId: string;
    name: string;
    spaceIds: string[] | null;
    pageIds: string[] | null;
    maxLevel: string;
    tools: string[] | null;
    expiresAt: string | null; // ISO date
    createdBy: string;
}

/** Creates an agent token. The plaintext is returned once and never stored. */
export async function createAgentToken(db: Db, input: NewTokenInput): Promise<{ id: string; token: string }> {
    if (!isLevel(input.maxLevel) || input.maxLevel === "admin" || input.maxLevel === "none") {
        throw badRequest("maxLevel має бути одним із: read, comment, propose, edit");
    }
    const id = newId();
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
    await db.query(
        `INSERT INTO agent_tokens (id, agent_id, name, token_hash, prefix, space_ids, page_ids, max_level, tools, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
            id,
            input.agentId,
            input.name,
            sha256(token),
            token.slice(0, 10),
            input.spaceIds === null ? null : JSON.stringify(input.spaceIds),
            input.pageIds === null ? null : JSON.stringify(input.pageIds),
            input.maxLevel,
            input.tools === null ? null : JSON.stringify(input.tools),
            input.expiresAt,
            input.createdBy,
        ],
    );
    return { id, token };
}

const asList = (v: unknown): string[] | null => {
    if (v === null || v === undefined) return null;
    const arr = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(arr) ? arr.map(String) : null;
};

/** Whether agent tokens are accepted at all (security.agentsEnabled). Off refuses every token, cached or not. */
export const agentsEnabled = (db: Db): boolean => settingsFor(db).get("security.agentsEnabled");

/**
 * The ceiling a token really gets. With content.agentsMustPropose on, an edit ceiling is lowered to propose, so an
 * agent's change waits for a person to approve it as a proposal.
 */
export function effectiveTokenLevel(db: Db, level: Level): Level {
    return level === "edit" && settingsFor(db).get("content.agentsMustPropose") ? "propose" : level;
}

/**
 * An agent actor with its ceiling under the workspace policy (see effectiveTokenLevel). Applied on every resolution,
 * cached or not, so a change of the setting takes effect at once. Other actors pass through unchanged.
 */
export function agentPolicy(db: Db, actor: Actor): Actor {
    if (actor.type !== "agent" || !actor.token) return actor;
    const maxLevel = effectiveTokenLevel(db, actor.token.maxLevel);
    return maxLevel === actor.token.maxLevel ? actor : { ...actor, token: { ...actor.token, maxLevel } };
}

/** Resolves a bearer token to an agent actor, or null if invalid, expired, revoked, its agent is disabled, or agents are off. */
export async function agentFromToken(db: Db, raw: string | undefined): Promise<Actor | null> {
    if (!raw || !raw.startsWith(TOKEN_PREFIX)) return null;
    if (!agentsEnabled(db)) return null;
    const hash = sha256(raw);
    const cache = db.inTx ? undefined : cachesOf(db).tokens;
    const hit = cache?.get(hash);
    if (hit && hit.until > Date.now()) return agentPolicy(db, hit.actor);
    const row = await db.one<any>(
        `SELECT t.*, a.name AS agent_name, (EXTRACT(EPOCH FROM t.expires_at) * 1000)::float8 AS expires_ms FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
         WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND NOT a.disabled
           AND (t.expires_at IS NULL OR t.expires_at > now())`,
        [hash],
    );
    if (!row || !isLevel(row.max_level)) {
        cache?.delete(hash);
        return null;
    }
    // Throttle the write: record usage at most once per minute per token (hits from the cache skip it).
    await db.query(
        "UPDATE agent_tokens SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')",
        [row.id],
    );
    const token: TokenScope = {
        id: row.id,
        spaceIds: asList(row.space_ids),
        pageIds: asList(row.page_ids),
        maxLevel: row.max_level,
        tools: asList(row.tools),
    };
    const actor: Actor = { type: "agent", id: row.agent_id, name: row.agent_name, token };
    if (cache) {
        const expiry = row.expires_ms === null || row.expires_ms === undefined ? Infinity : Number(row.expires_ms);
        cache.set(hash, actor, Math.min(Date.now() + AUTH_RECHECK_MS, expiry));
    }
    return agentPolicy(db, actor);
}
