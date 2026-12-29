/**
 * Outgoing webhooks.
 *
 * Events are audit_log rows, copied into `webhook_outbox` by a trigger in the same transaction as the audit insert
 * (see schema.sql). An outbox row therefore exists exactly when its audit row committed. The dispatcher polls undelivered
 * outbox rows ordered by id, so commit order does not matter: a lower id that commits late is still picked up.
 * Each row fans out once to the matching active webhooks (stored in pending_hooks), then every target is attempted until
 * it succeeds or fails for good. Attempt counts and next_at are saved after every attempt, so a restart resumes the work.
 *
 * Delivery is at least once. If the process dies after a receiver answered 2xx but before the row was saved as done,
 * the event is sent again with the same X-WikiRazom-Delivery id. Receivers must de-duplicate on that id.
 *
 * Each delivery is one POST with headers X-WikiRazom-Event, X-WikiRazom-Delivery, X-WikiRazom-Timestamp and
 * X-WikiRazom-Signature = "sha256=" + HMAC-SHA256(secret, `${timestamp}.${delivery}.${body}`). The delivery id is derived from
 * the outbox id and the webhook id, so every retry and replay of one delivery carries the same id.
 * The payload never carries page content, tokens or passwords.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type Db, newId } from "./db.js";
import { settingsFor } from "./settings/store.js";
import { assertTargetUrl, isTargetRefused, type PostResult, postBody } from "./outbound.js";
import { badRequest } from "./types.js";

type DbDate = Date | string;

/** Audit actions that can be subscribed to. The names match the audit_log `action` values exactly. */
export const WEBHOOK_EVENTS = [
    "page.create",
    "page.update",
    "page.delete",
    "page.undelete",
    "page.verify",
    "proposal.create",
    "proposal.accept",
    "proposal.reject",
    "comment.add",
    "page.acknowledge",
    "attachment.upload",
    "diagram.create",
] as const;

const CATEGORIES = [...new Set(WEBHOOK_EVENTS.map((e) => e.split(".")[0]))];
export const WEBHOOK_TEST_EVENT = "webhook.test";
export const REQUEST_TIMEOUT_MS = 10_000;
export const RETRY_DELAYS_MS = [1_000, 5_000, 25_000];

/** Only these audit detail keys leave the server. Anything else (bodies, tokens, free text) is dropped. */
const DETAIL_KEYS = new Set([
    "title",
    "kind",
    "spaceId",
    "pageId",
    "parentId",
    "fromParentId",
    "toParentId",
    "fromVersion",
    "version",
    "removed",
    "restored",
    "changed",
    "resultPageId",
    "forced",
    "fileName",
    "mimeType",
    "sizeBytes",
]);

export interface WebhookRow {
    id: string;
    url: string;
    secret: string;
    events: unknown;
    space_ids: unknown;
    active: boolean;
    created_at: DbDate;
    last_status: number | null;
    last_error: string | null;
    last_at: DbDate | null;
}

export interface WebhookPayload {
    event: string;
    id: string;
    at: string;
    actor: { type: "user" | "agent" | "system"; id: string | null; name: string };
    resource: { type: string | null; id: string | null };
    spaceId: string | null;
    detail: Record<string, unknown>;
}

export interface WebhookTestResult {
    ok: boolean;
    status: number | null;
    error: string | null;
}

// ---------------------------------------------------------------------------
// Rules: events, URLs, secrets, signatures
// ---------------------------------------------------------------------------

/** WEBHOOK_ALLOW_PRIVATE is read on every call, so a change applies without restarting. */
export const allowPrivateTargets = (): boolean => process.env.WEBHOOK_ALLOW_PRIVATE === "1";

/** Exact event names and category wildcards ("page.*"). Returns the de-duplicated list. */
export function normalizeEvents(input: unknown): string[] {
    if (!Array.isArray(input) || input.length === 0) throw badRequest("Оберіть принаймні одну подію");
    const out = new Set<string>();
    for (const item of input) {
        if (typeof item !== "string") throw badRequest("Події мають бути рядками");
        const name = item.trim();
        const exact = (WEBHOOK_EVENTS as readonly string[]).includes(name);
        const category = name.endsWith(".*") && CATEGORIES.includes(name.slice(0, -2));
        if (!exact && !category) throw badRequest(`Невідома подія: ${name}`);
        out.add(name);
    }
    return [...out];
}

export function eventMatches(subscriptions: string[], event: string): boolean {
    return subscriptions.some((sub) => sub === event || (sub.endsWith(".*") && event.startsWith(sub.slice(0, -1))));
}

export function parseWebhookUrl(raw: unknown): URL {
    let url: URL;
    try {
        url = new URL(typeof raw === "string" ? raw.trim() : "");
    } catch {
        throw badRequest("Некоректна адреса вебхука");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw badRequest("Вебхук має бути http(s)://");
    if (url.username || url.password) throw badRequest("Адреса вебхука не повинна містити логін і пароль");
    return url;
}

/** Refuses private targets and names that do not resolve, so a typo fails at creation, not in the background. */
export async function checkWebhookTarget(url: URL): Promise<void> {
    try {
        await assertTargetUrl(url, allowPrivateTargets());
    } catch (err) {
        if (isTargetRefused(err)) throw badRequest((err as Error).message);
        throw badRequest("Не вдалося розв'язати адресу вебхука");
    }
}

export function newWebhookSecret(): string {
    return `whsec_${randomBytes(24).toString("base64url")}`;
}

export function signWebhook(secret: string, timestamp: number, delivery: string, body: string): string {
    return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${delivery}.${body}`).digest("hex")}`;
}

/**
 * Stable delivery id for one (outbox event, webhook) pair. Every retry and replay of that delivery reuses it, so a
 * receiver can de-duplicate on X-WikiRazom-Delivery. Shaped like a UUID for receivers that validate the format.
 */
export function deliveryIdFor(outboxId: number | string, hookId: string): string {
    const hex = createHash("sha256").update(`webhook-delivery:${outboxId}:${hookId}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Receiver-side check: signature match and timestamp freshness (default 5 minutes).
 * Receivers should also remember recent X-WikiRazom-Delivery values to reject replays inside that window.
 */
export function verifyWebhookSignature(
    secret: string,
    headers: { timestamp: string; delivery: string; signature: string },
    body: string,
    maxAgeSeconds = 300,
    nowMs = Date.now(),
): boolean {
    const ts = Number(headers.timestamp);
    if (!Number.isInteger(ts) || Math.abs(nowMs / 1000 - ts) > maxAgeSeconds) return false;
    const expected = Buffer.from(signWebhook(secret, ts, headers.delivery, body));
    const given = Buffer.from(headers.signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

const asStringList = (v: unknown): string[] => {
    const arr = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(arr) ? arr.map(String) : [];
};

const asObject = (v: unknown): Record<string, unknown> => {
    const obj = typeof v === "string" ? JSON.parse(v) : v;
    return obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>) : {};
};

const toMs = (v: DbDate): number => (v instanceof Date ? v.getTime() : new Date(v).getTime());

/** Keeps allowlisted keys with scalar values (or string arrays, for "changed"). */
export function publicDetail(detail: unknown): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(asObject(detail))) {
        if (!DETAIL_KEYS.has(key)) continue;
        const scalar = value === null || ["string", "number", "boolean"].includes(typeof value);
        const strings = Array.isArray(value) && value.every((x) => typeof x === "string");
        if (scalar || strings) out[key] = value;
    }
    return out;
}

/** An audit row as copied into webhook_outbox.event by the trigger. */
interface AuditEvent {
    id: number | string;
    ts: DbDate;
    actor_type: string;
    actor_id: string | null;
    action: string;
    resource_type: string | null;
    resource_id: string | null;
    detail: unknown;
}

/** Space of the event: from the detail when recorded there, otherwise from the page, comment, or proposal it touched. */
async function spaceIdOf(db: Db, row: AuditEvent): Promise<string | null> {
    const detail = asObject(row.detail);
    if (typeof detail.spaceId === "string") return detail.spaceId;
    if (row.resource_type === "proposal" && row.resource_id) {
        const p = await db.one<{ space_id: string }>("SELECT space_id FROM proposals WHERE id = $1", [row.resource_id]);
        return p?.space_id ?? null;
    }
    const pageId = row.resource_type === "page" ? row.resource_id : typeof detail.pageId === "string" ? detail.pageId : null;
    if (!pageId) return null;
    const page = await db.one<{ space_id: string }>("SELECT space_id FROM pages WHERE id = $1", [pageId]);
    return page?.space_id ?? null;
}

async function nameOf(db: Db, type: string, id: string | null): Promise<string> {
    if (!id) return "—";
    const table = type === "agent" ? "agents" : "users";
    const row = await db.one<{ name: string }>(`SELECT name FROM ${table} WHERE id = $1`, [id]);
    return row?.name ?? "—";
}

async function buildEventPayload(db: Db, row: AuditEvent, spaceId: string | null): Promise<Omit<WebhookPayload, "id">> {
    const actorType = row.actor_type === "agent" ? "agent" : "user";
    return {
        event: row.action,
        at: new Date(toMs(row.ts)).toISOString(),
        actor: { type: actorType, id: row.actor_id, name: await nameOf(db, actorType, row.actor_id) },
        resource: { type: row.resource_type, id: row.resource_id },
        spaceId,
        detail: publicDetail(row.detail),
    };
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export async function sendWebhook(
    hook: Pick<WebhookRow, "url" | "secret">,
    payload: WebhookPayload,
    opts: { allowPrivate?: boolean; timeoutMs?: number } = {},
): Promise<PostResult> {
    const body = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);
    return postBody(
        hook.url,
        {
            "content-type": "application/json",
            "user-agent": "wikirazom-webhook/1",
            "x-wikirazom-event": payload.event,
            "x-wikirazom-delivery": payload.id,
            "x-wikirazom-timestamp": String(timestamp),
            "x-wikirazom-signature": signWebhook(hook.secret, timestamp, payload.id, body),
        },
        body,
        { allowPrivate: opts.allowPrivate ?? allowPrivateTargets(), timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS },
    );
}

async function recordResult(db: Db, hookId: string, result: { status: number | null; error: string | null }): Promise<void> {
    await db.query("UPDATE webhooks SET last_status = $2, last_error = $3, last_at = now() WHERE id = $1", [hookId, result.status, result.error]);
}

/** One signed test delivery (no retries) that updates the webhook's last_* fields. */
// Спільний ліміт мережевих запитів, включно з тестовими доставками.
const queued: Array<() => void> = [];
let slots = 16;
async function deliverStored(db: Db, hook: WebhookRow, payload: WebhookPayload, timeoutMs?: number): Promise<PostResult> {
    if (slots) slots--;
    else await new Promise<void>(resolve => queued.push(resolve));
    try {
        let secret: string;
        try {
            secret = settingsFor(db).openWebhook(hook.id, hook.secret);
        } catch {
            return { ok: false, retryable: true, status: null, error: "Ключ підпису webhook недоступний" };
        }
        return await sendWebhook({ url: hook.url, secret }, payload, { timeoutMs });
    } finally {
        const next = queued.shift();
        if (next) next();
        else slots++;
    }
}

export async function deliverTest(db: Db, hook: WebhookRow, actor: { id: string; name: string }): Promise<WebhookTestResult> {
    const payload: WebhookPayload = {
        event: WEBHOOK_TEST_EVENT,
        id: newId(),
        at: new Date().toISOString(),
        actor: { type: "user", id: actor.id, name: actor.name },
        resource: { type: "webhook", id: hook.id },
        spaceId: null,
        detail: { test: true },
    };
    const result = await deliverStored(db, hook, payload);
    await recordResult(db, hook.id, result);
    return { ok: result.ok, status: result.status, error: result.error };
}

interface OutboxRow {
    id: string;
    event: unknown;
    pending_hooks: unknown;
    attempts: number;
}

export interface WebhookDispatcherOptions {
    /** Poll interval. Default 2000 ms. */
    intervalMs?: number;
    /**
     * @deprecated Has no effect. An outbox row commits together with its audit row, so no settle delay is needed.
     * Accepted so existing callers keep compiling.
     */
    settleMs?: number;
    /** Pauses before each retry (3 retries by default: 1 s, 5 s, 25 s). */
    retryDelaysMs?: number[];
    timeoutMs?: number;
    /** Most outbox events started per poll. Default 200. */
    batchSize?: number;
    onError?: (err: unknown) => void;
}

/**
 * Delivers the webhook_outbox queue. Runs in one process; two servers on the same database would deliver each event twice.
 */
export class WebhookDispatcher {
    private readonly intervalMs: number;
    private readonly retryDelaysMs: number[];
    private readonly timeoutMs: number;
    private readonly batchSize: number;
    private readonly onError: (err: unknown) => void;
    private timer: NodeJS.Timeout | null = null;
    private polling: Promise<number> | null = null;
    private stopping = false;
    private readonly waits = new Set<() => void>();
    /** Outbox ids this process is working on, including the pauses between retries. Polls skip them. */
    private readonly claimed = new Set<string>();
    private readonly inflight = new Set<Promise<void>>();

    constructor(
        private readonly db: Db,
        opts: WebhookDispatcherOptions = {},
    ) {
        this.intervalMs = opts.intervalMs ?? 2_000;
        this.retryDelaysMs = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
        this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
        this.batchSize = opts.batchSize ?? 200;
        this.onError = opts.onError ?? ((err) => console.error("[webhooks]", err));
    }

    start(): void {
        if (this.timer) return;
        this.stopping = false;
        this.timer = setInterval(() => void this.tick().catch(this.onError), this.intervalMs);
        this.timer.unref();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.stopping = true;
        // Наступну спробу вже заплановано в outbox. Не тримаємо сервер під час паузи.
        for (const resume of this.waits) resume();
    }

    private pause(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const resume = () => {
                clearTimeout(timer);
                this.waits.delete(resume);
                resolve();
            };
            const timer = setTimeout(resume, ms);
            this.waits.add(resume);
        });
    }

    /** One poll: starts work on due, undelivered outbox rows, oldest id first. Returns how many events were started. Overlapping calls return 0. */
    async tick(): Promise<number> {
        if (this.stopping || this.polling) return 0;
        this.polling = this.poll();
        try {
            return await this.polling;
        } finally {
            this.polling = null;
        }
    }

    /** Resolves when every started event (including its retries) has finished. */
    async idle(): Promise<void> {
        if (this.polling) await Promise.allSettled([this.polling]);
        while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
    }

    private async poll(): Promise<number> {
        // Claimed ids are skipped in JS. The limit grows by their count, so long retries cannot starve the queue.
        const rows = await this.db.query<{ id: string }>(
            "SELECT id FROM webhook_outbox WHERE delivered = FALSE AND next_at <= now() ORDER BY id LIMIT $1",
            [this.batchSize + this.claimed.size],
        );
        let started = 0;
        for (const { id } of rows) {
            if (this.stopping || this.claimed.size >= this.batchSize) break;
            const key = String(id);
            if (this.claimed.has(key)) continue;
            this.claimed.add(key);
            this.schedule(key);
            started++;
        }
        return started;
    }

    private schedule(id: string): void {
        const job = this.runEvent(id).catch(this.onError);
        this.inflight.add(job);
        void job.then(() => {
            this.inflight.delete(job);
            this.claimed.delete(id);
        });
    }

    /**
     * Delivers one outbox event. The first run fans it out and stores the targets. Each attempt then goes to the webhooks
     * still pending, and its result is saved before the next pause. A row that is saved as delivered never runs again.
     */
    private async runEvent(id: string): Promise<void> {
        const row = await this.db.one<OutboxRow>("SELECT id, event, pending_hooks, attempts FROM webhook_outbox WHERE id = $1 AND delivered = FALSE", [id]);
        if (!row) return;
        const event = asObject(row.event) as unknown as AuditEvent;
        const fannedOut = row.pending_hooks !== null && row.pending_hooks !== undefined;
        const spaceId = await spaceIdOf(this.db, event);
        let pending = fannedOut ? asStringList(row.pending_hooks) : await this.fanOut(event, spaceId);
        if (pending.length === 0) return this.finish(id, null);
        if (!fannedOut) await this.save(id, pending, row.attempts, 0, null);

        const base = await buildEventPayload(this.db, event, spaceId);
        const waits = [0, ...this.retryDelaysMs];
        let attempt = row.attempts;
        let lastError: string | null = null;
        while (attempt < waits.length) {
            if (this.stopping) return;
            // Для поновленої події poll уже дочекався next_at.
            if (attempt > row.attempts && waits[attempt]) await this.pause(waits[attempt]);
            if (this.stopping) return;
            const hooks = (await this.db.query<WebhookRow>("SELECT * FROM webhooks WHERE active = TRUE")).filter((h) => pending.includes(h.id));
            pending = hooks.map((h) => h.id); // deleted or deactivated webhooks drop out and get no further attempts
            if (pending.length === 0) break;

            const outcomes = await Promise.all(
                hooks.map(async (hook) => {
                    const result = await deliverStored(this.db, hook, { ...base, id: deliveryIdFor(id, hook.id) }, this.timeoutMs);
                    await recordResult(this.db, hook.id, result);
                    return { hookId: hook.id, result };
                }),
            );
            pending = outcomes.filter((o) => !o.result.ok && o.result.retryable).map((o) => o.hookId);
            lastError = outcomes.find((o) => pending.includes(o.hookId))?.result.error ?? null;
            attempt++;
            if (pending.length === 0 || attempt >= waits.length) break;
            await this.save(id, pending, attempt, waits[attempt], lastError);
        }
        await this.finish(id, pending.length > 0 ? lastError : null);
    }

    /** Active webhooks that should receive this event: subscribed, created before it, and covering its space. */
    private async fanOut(event: AuditEvent, spaceId: string | null): Promise<string[]> {
        const hooks = await this.db.query<WebhookRow>("SELECT * FROM webhooks WHERE active = TRUE ORDER BY created_at, id");
        return hooks
            .filter((h) => toMs(event.ts) >= toMs(h.created_at) && eventMatches(asStringList(h.events), event.action))
            .filter((h) => h.space_ids === null || h.space_ids === undefined || (spaceId !== null && asStringList(h.space_ids).includes(spaceId)))
            .map((h) => h.id);
    }

    /** Saves the targets still pending, the attempt count, and when the next attempt is due (in nextInMs). */
    private async save(id: string, pending: string[], attempts: number, nextInMs: number, lastError: string | null): Promise<void> {
        await this.db.query(
            `UPDATE webhook_outbox
             SET pending_hooks = $2::jsonb, attempts = $3, next_at = now() + ($4::float8 * interval '1 millisecond'), last_error = $5
             WHERE id = $1`,
            [id, JSON.stringify(pending), attempts, nextInMs, lastError],
        );
    }

    /** Marks the event done: delivered to every target, or retries exhausted (then lastError says why). */
    private async finish(id: string, lastError: string | null): Promise<void> {
        await this.db.query("UPDATE webhook_outbox SET delivered = TRUE, pending_hooks = '[]'::jsonb, last_error = $2 WHERE id = $1", [id, lastError]);
    }
}
