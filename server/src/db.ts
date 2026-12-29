import { backfillLinks } from "./page-links.js";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { normalizeLegacyIdentities } from "./identity.js";
import { stopSearchIndexer } from "./search/indexer.js";
import { backfillSearchIndex } from "./search/store.js";

export interface Db {
    query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
    one<T = any>(sql: string, params?: unknown[]): Promise<T | undefined>;
    tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
    close(): Promise<void>;
    /** True on a transaction handle. Shared caches (permissions.ts) are bypassed there: uncommitted writes must not leak. */
    readonly inTx?: boolean;
    readonly pooled?: boolean;
}

const schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url));

export const newId = (): string => randomUUID();

/** Session-level advisory lock held while the schema is applied, so parallel starts never run DDL at the same time. */
const MIGRATION_LOCK_ID = 727_001_001;

/**
 * Opens the database. DATABASE_URL=postgres://... uses a real PostgreSQL server;
 * otherwise an embedded PGlite (data dir from PGLITE_DIR, or in-memory when "memory").
 */
export async function openDb(opts: { url?: string; pgliteDir?: string } = {}): Promise<Db> {
    // An explicit pgliteDir (e.g. "memory" in tests) wins over DATABASE_URL from the environment.
    const url = opts.url ?? (opts.pgliteDir ? undefined : process.env.DATABASE_URL);
    const db = url ? await openPostgres(url) : await openPglite(opts.pgliteDir ?? process.env.PGLITE_DIR ?? "./data/pglite");
    try {
        if (url) await withMigrationLock(url, () => migrate(db));
        else await migrate(db);
    } catch (e) {
        await db.close();
        throw e;
    }
    const close = db.close.bind(db);
    db.close = async () => {
        await stopSearchIndexer(db);
        await close();
    };
    return db;
}

async function migrate(db: Db) {
    const sql = readFileSync(schemaPath, "utf8");
    for (const stmt of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) {
        await db.query(stmt);
    }
    // Search stems for pages written before they existed: batched, and a no-op once every page has them.
    if (await db.one("SELECT 1 FROM attachments WHERE octet_length(data)>0 LIMIT 1")) {
        await db.tx(async t => {
            await t.query("LOCK TABLE attachments IN SHARE ROW EXCLUSIVE MODE");
            await t.query(`INSERT INTO attachment_blobs (sha256,data) SELECT DISTINCT ON (sha256) sha256,data FROM attachments WHERE octet_length(data)>0
                ON CONFLICT (sha256) DO UPDATE SET data=excluded.data WHERE attachment_blobs.data IS NULL`);
            if (await t.one("SELECT 1 FROM attachments a LEFT JOIN attachment_blobs b USING(sha256) WHERE octet_length(a.data)>0 AND (a.data IS DISTINCT FROM b.data OR a.size_bytes<>octet_length(b.data)) LIMIT 1"))
                throw Error("Помилка перевірки вкладень");
            await t.query("UPDATE attachments SET data=''::bytea WHERE octet_length(data)>0");
        });
    }
    await backfillLinks(db);
    await backfillSearchIndex(db);
    await normalizeLegacyIdentities(db);
    await db.query(
        `INSERT INTO groups (id, name, description, is_everyone)
         VALUES ('everyone', 'Всі', 'Усі люди в системі (агенти сюди не входять)', TRUE)
         ON CONFLICT (id) DO NOTHING`,
    );
}

/**
 * Runs `fn` while holding a session-level advisory lock on its own connection. The lock is released in `finally`; if the
 * process dies, PostgreSQL releases it together with the connection.
 */
async function withMigrationLock<T>(url: string, fn: () => Promise<T>): Promise<T> {
    const { default: pg } = await import("pg");
    const locker = new pg.Client({ connectionString: url });
    await locker.connect();
    try {
        await locker.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
        try {
            return await fn();
        } finally {
            await locker.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]);
        }
    } finally {
        await locker.end();
    }
}

async function openPglite(dir: string): Promise<Db> {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    if (dir !== "memory") mkdirSync(dir, { recursive: true });
    const pg = dir === "memory" ? new PGlite({ extensions: { pg_trgm } }) : new PGlite(dir, { extensions: { pg_trgm } });
    await pg.waitReady;
    // PGlite is single-connection: serialize work so transactions never interleave.
    let chain: Promise<unknown> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
        const run = chain.then(fn, fn);
        chain = run.catch(() => undefined);
        return run;
    };
    const direct = (q: { query: (s: string, p?: any[]) => Promise<{ rows: any[] }> }): Db => ({
        query: async (s, p) => (await q.query(s, p as any[])).rows,
        one: async (s, p) => (await q.query(s, p as any[])).rows[0],
        tx: (fn) => fn(direct(q)),
        close: async () => undefined,
        inTx: true,
    });
    const root: Db = {
        query: (s, p) => serial(async () => (await pg.query(s, p as any[])).rows as any[]),
        one: (s, p) => serial(async () => (await pg.query(s, p as any[])).rows[0] as any),
        tx: (fn) => serial(() => pg.transaction((t) => fn(direct(t as any)))),
        // CHECKPOINT writes dirty pages to the data files before the close, so the next start replays little WAL. A failed
        // checkpoint is logged, not fatal: the WAL still holds the data, and recovery replays it on the next start.
        close: () =>
            serial(async () => {
                try {
                    await pg.query("CHECKPOINT");
                } catch (err) {
                    console.error("[db] CHECKPOINT перед закриттям не вдався:", err instanceof Error ? err.message : err);
                }
                await pg.close();
            }),
    };
    return root;
}

/** Pool settings from the environment. Exported for tests; defaults suit ~200 employees and 40 agents on one server. */
export interface PoolSettings {
    max: number;
    idleTimeoutMillis: number;
    connectionTimeoutMillis: number;
    statementTimeoutMs: number;
    applicationName: string;
}

export function poolSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): PoolSettings {
    const int = (raw: string | undefined, fallback: number): number => {
        if (raw === undefined || raw.trim() === "") return fallback;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) throw new Error(`Некоректне значення змінної середовища: ${raw}`);
        return n;
    };
    const max = int(env.PG_POOL_MAX, 30);
    if (max < 1) throw new Error("PG_POOL_MAX має бути не меншим за 1");
    return {
        max,
        idleTimeoutMillis: int(env.PG_IDLE_TIMEOUT_MS, 30_000),
        // A request that cannot get a connection in time fails with 503 (see http.ts) instead of hanging.
        connectionTimeoutMillis: 5_000,
        statementTimeoutMs: int(env.PG_STATEMENT_TIMEOUT_MS, 15_000),
        applicationName: "wikirazom",
    };
}

/** Live pool counters for /api/admin/metrics. Undefined when the database is the embedded PGlite. */
export interface DbPoolStats {
    max: number;
    total: number;
    idle: number;
    waiting: number;
}

let livePool: { totalCount: number; idleCount: number; waitingCount: number; options: { max?: number } } | undefined;

export function dbPoolStats(): DbPoolStats | undefined {
    if (!livePool) return undefined;
    return {
        max: livePool.options.max ?? 10,
        total: livePool.totalCount,
        idle: livePool.idleCount,
        waiting: livePool.waitingCount,
    };
}

type PoolTiming = (name: string, ms: number) => void;
let timing: PoolTiming | undefined;
export function observePool(observer?: PoolTiming) { timing = observer; }

async function openPostgres(url: string): Promise<Db> {
    const { default: pg } = await import("pg");
    const settings = poolSettingsFromEnv();
    const timestamps = new Map<string,number>();
    const pool = new pg.Pool({
        connectionString: url,
        // Повторні мітки часу дерева сторінок. Повертаємо незалежні Date,
        // нестандартні значення PostgreSQL обробляє штатний парсер.
        types: {
            getTypeParser(oid: number, format?: "text" | "binary") {
                const parse = pg.types.getTypeParser(oid, format);
                if (oid !== 1184 || format === "binary") return parse;
                return (raw: string) => {
                    const known = timestamps.get(raw);
                    if (known !== undefined) return new Date(known);
                    const value = parse(raw);
                    if (value instanceof Date) {
                        if (timestamps.size >= 16384) timestamps.clear();
                        timestamps.set(raw, value.getTime());
                    }
                    return value;
                };
            },
        },
        max: settings.max,
        idleTimeoutMillis: settings.idleTimeoutMillis,
        connectionTimeoutMillis: settings.connectionTimeoutMillis,
        // Set on every connection by the driver's startup message, so no query can run past it.
        statement_timeout: settings.statementTimeoutMs,
        application_name: settings.applicationName,
    });
    // An idle client that fails (server restart, network) emits here. Without a listener the process would crash.
    pool.on("error", (err) => console.error("[db] помилка неактивного з'єднання:", err.message));
    livePool = pool as unknown as typeof livePool;
    // Лише для прямих з’єднань із PostgreSQL. Імена прив’язані до SQL,
    // а значення параметрів передаємо окремо при кожному виконанні.
    const names = process.env.PG_PREPARED_READS === "1" ? new Map<string, string>() : undefined;
    function readQuery(text: string, values?: unknown[]) {
        if (names && values?.length && text.length <= 4096 && text.startsWith("SELECT ") &&
            !text.includes("ANY(") && !text.includes("FOR UPDATE")) {
            let name = names.get(text);
            if (!name && names.size < 128) {
                name = "wrz_read_" + names.size;
                names.set(text, name);
            }
            if (name) return { name, text, values };
        }
        return { text, values };
    }
    const wrap = (c: { query: (s: string, p?: unknown[]) => Promise<{ rows: any[] }> }, inTx = false): Db => ({
        query: async (s, p) => (await c.query(s, p)).rows,
        one: async (s, p) => (await c.query(s, p)).rows[0],
        tx: (fn) => fn(wrap(c, true)),
        close: async () => undefined,
        inTx,
    });
    return {
        pooled: true,
        ...wrap({
            async query(s, p) {
                const record = timing;
                const query = readQuery(s, p);
                if (!record) return pool.query(query);
                const start = performance.now();
                const client = await pool.connect();
                const acquired = performance.now();
                try {
                    return await client.query(query);
                } finally {
                    client.release();
                    record("query.wait", acquired - start);
                    record("query.hold", performance.now() - acquired);
                }
            },
        }),
        tx: async (fn) => {
            const record = timing;
            const start = record ? performance.now() : 0;
            const client = await pool.connect();
            const acquired = record ? performance.now() : 0;
            try {
                await client.query("BEGIN");
                const out = await fn(wrap(client, true));
                await client.query("COMMIT");
                return out;
            } catch (e) {
                await client.query("ROLLBACK");
                throw e;
            } finally {
                client.release();
                record?.("tx.wait", acquired - start);
                record?.("tx.hold", performance.now() - acquired);
            }
        },
        close: () => pool.end(),
    };
}
