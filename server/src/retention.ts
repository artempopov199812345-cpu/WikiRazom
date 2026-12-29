import { collectBlobs, freeMovedSpace, moveFilesToDisk, sweepFiles } from "./storage.js";
/**
 * Retention: removes what the retention settings and the server's own bookkeeping no longer need. One pass runs when the
 * server starts and then once a day (RetentionJob). Rows go in batches of PURGE_BATCH, so that other requests are not kept
 * waiting behind a large purge.
 *
 *   audit.retentionDays        audit_log rows older than N days (0 = keep forever, the default)
 *   data.trashRetentionDays    soft-deleted pages older than N days, with their revisions, comments, attachments and grants
 *                              (0 = never). A page that still has a live child is kept until the child is gone.
 * Always:
 *   webhook_outbox             delivered rows older than DELIVERED_OUTBOX_DAYS. Each is a copy of an audit row for delivery.
 *   sessions                   rows whose expires_at has passed.
 *   notifications              those read more than READ_NOTICE_DAYS ago.
 *   files on disk              those nothing has referred to for UNUSED_FILE_DAYS (storage.ts).
 */
import type { Db } from "./db.js";
import { lockSpaceTree } from "./services.js";
import type { SettingsStore } from "./settings/index.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows removed per statement. Pages deleted together are not split, so a batch of pages may be larger. */
export const PURGE_BATCH = 500;
/** Delivered outbox rows are kept this long. The audit row is the record of the event. */
export const DELIVERED_OUTBOX_DAYS = 7;
/** A notification stays this long after it was read. */
export const READ_NOTICE_DAYS = 90;
/** Interval between passes while the server runs. */
export const RETENTION_INTERVAL_MS = DAY_MS;

export interface RetentionResult {
    auditRows: number;
    outboxRows: number;
    sessions: number;
    notifications: number;
    pages: number;
}

type Settings = Pick<SettingsStore, "get">;

/**
 * One purge pass. Each retention setting is read when the pass starts, so a change applies from the next pass. `stop` is
 * checked between batches: a shutdown waits for one batch at most.
 */
export async function purgeExpired(db: Db, settings: Settings, opts: { now?: Date; stop?: () => boolean } = {}): Promise<RetentionResult> {
    const now = opts.now ?? new Date();
    const stop = opts.stop ?? (() => false);
    const daysAgo = (days: number): string => new Date(now.getTime() - days * DAY_MS).toISOString();
    const result: RetentionResult = { auditRows: 0, outboxRows: 0, sessions: 0, notifications: 0, pages: 0 };

    const sessionCutoff = now.toISOString();
    result.sessions = await inBatches(stop, (limit) =>
        db.query(
            "DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at < $1::timestamptz ORDER BY token_hash LIMIT $2) RETURNING token_hash",
            [sessionCutoff, limit],
        ),
    );

    const outboxCutoff = daysAgo(DELIVERED_OUTBOX_DAYS);
    result.outboxRows = await inBatches(stop, (limit) =>
        db.query(
            "DELETE FROM webhook_outbox WHERE id IN (SELECT id FROM webhook_outbox WHERE delivered AND created_at < $1::timestamptz ORDER BY id LIMIT $2) RETURNING id",
            [outboxCutoff, limit],
        ),
    );

    const noticeCutoff = daysAgo(READ_NOTICE_DAYS);
    result.notifications = await inBatches(stop, (limit) =>
        db.query("DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE read_at < $1::timestamptz LIMIT $2) RETURNING id", [noticeCutoff, limit]),
    );

    const auditDays = settings.get("audit.retentionDays");
    if (auditDays > 0) {
        const cutoff = daysAgo(auditDays);
        result.auditRows = await inBatches(stop, (limit) =>
            db.query("DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE ts < $1::timestamptz ORDER BY id LIMIT $2) RETURNING id", [cutoff, limit]),
        );
    }

    const trashDays = settings.get("data.trashRetentionDays");
    if (trashDays > 0) {
        const cutoff = daysAgo(trashDays);
        const spaces = await db.query<{ id: string }>("SELECT DISTINCT space_id AS id FROM pages WHERE deleted_at < $1::timestamptz", [cutoff]);
        for (const space of spaces) {
            result.pages += await inBatches(stop, (limit) =>
                db.tx(async (t) => {
                    // A page cannot come back from the trash while its deletion is being purged.
                    await lockSpaceTree(t, space.id);
                    // Pages deleted together share deleted_at and go together: a subpage that outlived its parent could be
                    // restored to the root, past the restrictions of the parent.
                    const victims = await t.query<{ id: string }>(
                        `SELECT p.id FROM pages p
                         WHERE p.space_id = $1 AND p.deleted_at < $2::timestamptz
                           AND NOT EXISTS (SELECT 1 FROM pages c WHERE c.parent_id = p.id AND c.deleted_at IS NULL)
                         ORDER BY p.deleted_at FETCH FIRST $3 ROWS WITH TIES`,
                        [space.id, cutoff, limit],
                    );
                    if (victims.length === 0) return [];
                    const ids = victims.map((v) => v.id);
                    // Grants name their page by id, with no foreign key. They go first, so the access cache still finds the space.
                    await t.query("DELETE FROM grants WHERE resource_type = 'page' AND resource_id = ANY($1::text[])", [ids]);
                    // Revisions, comments, attachments, proposals and favourites cascade from the page row.
                    await t.query("DELETE FROM pages WHERE id = ANY($1::text[])", [ids]);
                    await collectBlobs(t);
                    return ids;
                }),
            );
        }
    }
    return result;
}

/** Runs `step` until a batch comes back short or `stop` says so. Returns the number of rows removed. */
async function inBatches(stop: () => boolean, step: (limit: number) => Promise<unknown[]>): Promise<number> {
    let removed = 0;
    while (!stop()) {
        const n = (await step(PURGE_BATCH)).length;
        removed += n;
        if (n < PURGE_BATCH) break;
    }
    return removed;
}

/**
 * Runs purgeExpired when the server starts and then daily. Passes do not overlap. A failed pass is logged and the next one
 * tries again.
 */
export class RetentionJob {
    private timer: ReturnType<typeof setInterval> | undefined;
    private pass: Promise<void> | undefined;
    private stopping = false;

    constructor(
        private readonly db: Db,
        private readonly settings: Settings,
    ) {}

    start(): void {
        void this.runOnce();
        this.timer = setInterval(() => void this.runOnce(), RETENTION_INTERVAL_MS);
        this.timer.unref();
    }

    /** One pass now. If a pass is already running, that one is returned instead of starting a second. */
    runOnce(): Promise<void> {
        if (this.stopping) return Promise.resolve();
        if (!this.pass) {
            this.pass = this.purge().finally(() => {
                this.pass = undefined;
            });
        }
        return this.pass;
    }

    private async purge(): Promise<void> {
        const stop = () => this.stopping;
        await this.step(async () => {
            const r = await purgeExpired(this.db, this.settings, { stop });
            if (r.auditRows + r.outboxRows + r.sessions + r.notifications + r.pages > 0) {
                console.log(
                    `Очищення за строками зберігання: журнал дій ${r.auditRows}, події вебхуків ${r.outboxRows}, сесії ${r.sessions}, прочитані сповіщення ${r.notifications}, видалені сторінки ${r.pages}`,
                );
            }
        });
        // Before the move: on a full disk it makes the room the move needs.
        await this.step(async () => {
            const swept = await sweepFiles(this.db, { stop });
            if (swept > 0) console.log(`Видалено файлів, які вже ніде не використовуються: ${swept}`);
        });
        await this.step(async () => {
            const moved = await moveFilesToDisk(this.db, stop);
            if (moved > 0) console.log(`Перенесено файлів з бази на диск: ${moved}`);
        });
        await this.step(async () => {
            if (await freeMovedSpace(this.db)) console.log("Місце перенесених файлів у базі звільнено");
        });
    }

    /** One part of a pass. Its failure is logged and does not hold up the others. */
    private async step(run: () => Promise<void>): Promise<void> {
        if (this.stopping) return;
        try {
            await run();
        } catch (err) {
            console.error("[retention] очищення не вдалося:", err instanceof Error ? err.message : err);
        }
    }

    /** Stops the timer and waits for the pass in progress, which ends after its current batch. */
    async stop(): Promise<void> {
        this.stopping = true;
        if (this.timer) clearInterval(this.timer);
        await this.pass;
    }
}
