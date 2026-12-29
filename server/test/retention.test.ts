/**
 * Retention: audit.retentionDays and data.trashRetentionDays change what is kept. The bookkeeping purges (expired sessions,
 * delivered webhook outbox rows) run on every pass. A pass removes in batches and stops between batches on request.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth.js";
import { type Db, newId, openDb } from "../src/db.js";
import { PURGE_BATCH, purgeExpired, RetentionJob } from "../src/retention.js";
import { createServices } from "../src/services.js";
import { createSettingsStore, type SettingsStore } from "../src/settings/index.js";
import type { Actor } from "../src/types.js";

describe("retention", () => {
    let db: Db;
    let settings: SettingsStore;
    let dir: string;
    let admin: Actor;
    let spaceId: string;

    /** Rows of a table (optionally filtered), as a number. */
    const count = async (from: string, params: unknown[] = []): Promise<number> =>
        Number((await db.one<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${from}`, params))?.n);

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), "wrz-retention-"));
        db = await openDb({ pgliteDir: "memory" });
        settings = await createSettingsStore(db, { dataDir: dir, env: {} });
        const adminId = newId();
        await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
            adminId,
            "admin@retention.test",
            "Адмін",
            await hashPassword("admin-pass-123"),
        ]);
        admin = { type: "user", id: adminId, name: "Адмін", email: "admin@retention.test", isAdmin: true };
        spaceId = (await createServices(db).createSpace(admin, { key: "rt", name: "Архів" })).id;
    }, 120_000);

    afterAll(async () => {
        await db?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it("keeps what the settings keep and removes what they say is old", async () => {
        const svc = createServices(db);
        const live = await svc.createPage(admin, { spaceId, title: "Жива сторінка", contentMd: "# Жива" });
        const oldTrash = await svc.createPage(admin, { spaceId, title: "Стара в кошику", contentMd: "# Перша" });
        await svc.updatePage(admin, oldTrash.id, { baseVersion: oldTrash.version, contentMd: "# Друга" });
        await svc.deletePage(admin, oldTrash.id);
        await db.query("UPDATE pages SET deleted_at = now() - interval '40 days' WHERE id = $1", [oldTrash.id]);
        const recentTrash = await svc.createPage(admin, { spaceId, title: "Нещодавня в кошику", contentMd: "# Нова" });
        await svc.deletePage(admin, recentTrash.id);
        await db.query("UPDATE pages SET deleted_at = now() - interval '10 days' WHERE id = $1", [recentTrash.id]);
        expect(await count("revisions WHERE page_id = $1", [oldTrash.id])).toBe(2);

        // Every audit row so far is 100 days old. Expired and delivered rows are set up for the bookkeeping purges.
        await db.query("UPDATE audit_log SET ts = now() - interval '100 days'");
        const oldAudit = await count("audit_log WHERE ts < now() - interval '50 days'");
        expect(oldAudit).toBeGreaterThan(0);
        await db.query(
            `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES
             ('retention-expired', $1, now() - interval '1 day'), ('retention-live', $1, now() + interval '1 day')`,
            [admin.id],
        );
        await db.query("UPDATE webhook_outbox SET delivered = TRUE, created_at = now() - interval '30 days' WHERE id IN (SELECT id FROM webhook_outbox ORDER BY id LIMIT 2)");
        await db.query("UPDATE webhook_outbox SET delivered = TRUE WHERE id = (SELECT MAX(id) FROM webhook_outbox)");

        // Retention off (0): only the bookkeeping rows go. The old audit rows and the trashed page stay.
        await settings.update(admin, { "audit.retentionDays": 0, "data.trashRetentionDays": 0 });
        const off = await purgeExpired(db, settings);
        expect(off).toEqual({ auditRows: 0, outboxRows: 2, sessions: 1, notifications: 0, pages: 0 });
        expect(await count("audit_log WHERE ts < now() - interval '50 days'")).toBe(oldAudit);
        expect(await count("pages WHERE id = $1", [oldTrash.id])).toBe(1);
        expect(await count("revisions WHERE page_id = $1", [oldTrash.id])).toBe(2);
        expect(await count("sessions WHERE token_hash = 'retention-live'")).toBe(1);

        // Retention on (30 days): the old audit rows and the page trashed 40 days ago go, with its revisions. The page trashed
        // 10 days ago and the live page stay.
        await settings.update(admin, { "audit.retentionDays": 30, "data.trashRetentionDays": 30 });
        const on = await purgeExpired(db, settings);
        expect(on.auditRows).toBe(oldAudit);
        expect(on.pages).toBe(1);
        expect(await count("audit_log WHERE ts < now() - interval '30 days'")).toBe(0);
        expect(await count("audit_log")).toBeGreaterThan(0);
        expect(await count("pages WHERE id = $1", [oldTrash.id])).toBe(0);
        expect(await count("revisions WHERE page_id = $1", [oldTrash.id])).toBe(0);
        expect(await count("pages WHERE id = $1", [recentTrash.id])).toBe(1);
        expect(await count("pages WHERE id = $1", [live.id])).toBe(1);
    });

    it("removes more than one batch, and stops between batches when asked", async () => {
        await db.query(
            `INSERT INTO audit_log (actor_type, action, ts) SELECT 'system', 'test.bulk', now() - interval '100 days' FROM generate_series(1, ${PURGE_BATCH * 2 + 200})`,
        );
        const expected = await count("audit_log WHERE ts < now() - interval '30 days'");
        expect(expected).toBeGreaterThan(PURGE_BATCH * 2);

        // A pass asked to stop before its first batch removes nothing.
        await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('retention-stopped', $1, now() - interval '1 day')", [admin.id]);
        const stopped = await purgeExpired(db, settings, { stop: () => true });
        expect(stopped).toEqual({ auditRows: 0, outboxRows: 0, sessions: 0, notifications: 0, pages: 0 });
        expect(await count("sessions WHERE token_hash = 'retention-stopped'")).toBe(1);

        const full = await purgeExpired(db, settings);
        expect(full.auditRows).toBe(expected);
        expect(full.sessions).toBe(1);
        expect(await count("audit_log WHERE ts < now() - interval '30 days'")).toBe(0);
    }, 120_000);

    it("purges a deleted branch whole even when it is larger than a batch, so no subpage outlives its parent", async () => {
        const svc = createServices(db);
        const parent = await svc.createPage(admin, { spaceId, title: "Гілка", contentMd: "" });
        await db.query(
            `INSERT INTO pages (id, space_id, parent_id, title, position, created_by_type, created_by_id, updated_by_type, updated_by_id)
             SELECT 'branch-' || n, $1, $2, 'Підсторінка ' || n, n, 'user', $3, 'user', $3 FROM generate_series(1, ${PURGE_BATCH + 50}) n`,
            [spaceId, parent.id, admin.id],
        );
        const single = await svc.createPage(admin, { spaceId, title: "Окрема", contentMd: "" });
        await svc.deletePage(admin, parent.id);
        await svc.deletePage(admin, single.id);
        await db.query("UPDATE pages SET deleted_at = deleted_at - interval '40 days' WHERE deleted_at > now() - interval '1 hour'");

        // The pass is stopped after its first batch of pages.
        let batches = 0;
        const counted: Db = { ...db, query: db.query.bind(db), one: db.one.bind(db), tx: async (fn) => db.tx(fn).finally(() => batches++) };
        const result = await purgeExpired(counted, settings, { stop: () => batches > 0 });

        expect(result.pages).toBe(PURGE_BATCH + 51);
        expect(await count("pages WHERE id LIKE 'branch-%' OR id = $1", [parent.id])).toBe(0);
        expect(await count("pages WHERE id = $1", [single.id])).toBe(1);
        expect((await purgeExpired(db, settings)).pages).toBe(1);
    }, 60_000);

    it("runs no pass after stop, and waits for the pass in progress", async () => {
        const job = new RetentionJob(db, settings);
        job.start();
        await job.stop();
        await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('retention-after-stop', $1, now() - interval '1 day')", [admin.id]);
        await job.runOnce();
        expect(await count("sessions WHERE token_hash = 'retention-after-stop'")).toBe(1);
    });
});
