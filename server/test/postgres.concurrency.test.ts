/**
 * Concurrency on a real PostgreSQL server (PGlite serializes everything, so it cannot catch races).
 * Uses the PostgreSQL binaries shipped by embedded-postgres: no Docker needed. Skip with SKIP_PG=1.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession, hashPassword } from "../src/auth.js";
import { sha256Hex } from "../src/attachments.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { isIntact } from "../src/files.js";
import { purgeExpired } from "../src/retention.js";
import { createServices } from "../src/services.js";
import { createSettingsStore } from "../src/settings/index.js";
import { lockBlobs, moveFilesToDisk, storeBlob, sweepFiles } from "../src/storage.js";
import type { Actor } from "../src/types.js";
import { initdbArgs } from "../scripts/pg-initdb.js";

const skip = process.env.SKIP_PG === "1";


describe.skipIf(skip)("PostgreSQL concurrency", () => {
    let pgCtl: (() => void) | undefined;
    let port = 0;
    let dir: string;
    let db: Db;
    let svc: Services;
    let admin: Actor;

    /** A separate human with propose rights on the space: the author of a proposal that an admin reviews. */
    async function proposerFor(spaceId: string, key: string): Promise<Actor> {
        const u = await svc.createUser(admin, { email: `${key}@pg.local`, name: `Автор ${key}`, password: "password-123" });
        await svc.setGrant(admin, { resourceType: "space", resourceId: spaceId, principalType: "user", principalId: u.id, level: "propose" });
        return { type: "user", id: u.id, name: u.name, email: u.email, isAdmin: false };
    }


    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), "wrz-pg-"));
        port = 55000 + Math.floor(Math.random() * 5000);
        const bin = join(dirname(createRequire(import.meta.url).resolve(`@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`)), "..", "native", "bin");
        const exe = (name: string) => join(bin, process.platform === "win32" ? `${name}.exe` : name);
        const pwFile = join(dir, "pw.txt");
        writeFileSync(pwFile, "wrz");
        execFileSync(exe("initdb"), initdbArgs(join(dir, "data"), "wrz", pwFile), { stdio: "ignore" });
        // pg_ctl drops administrator privileges on Windows, which the postgres binary itself refuses to run with.
        pgCtl = () => execFileSync(exe("pg_ctl"), ["-D", join(dir, "data"), "-m", "fast", "stop"], { stdio: "ignore" });
        execFileSync(exe("pg_ctl"), ["-D", join(dir, "data"), "-o", `-p ${port}`, "-l", join(dir, "log.txt"), "-w", "start"], { stdio: "ignore" });
        const { default: pgLib } = await import("pg");
        const c = new pgLib.Client({ connectionString: `postgres://wrz:wrz@127.0.0.1:${port}/postgres` });
        await c.connect();
        await c.query("CREATE DATABASE wrz");
        await c.end();
        db = await openDb({ url: `postgres://wrz:wrz@127.0.0.1:${port}/wrz` });
        process.env.WRZ_TEST_PG_URL = `postgres://wrz:wrz@127.0.0.1:${port}/wrz`;
        svc = createServices(db);
        const id = newId();
        await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
            id,
            "admin@pg.local",
            "Адмін",
            await hashPassword("admin-pass-123"),
        ]);
        admin = { type: "user", id, name: "Адмін", email: "admin@pg.local", isAdmin: true };
    }, 180_000);

    afterAll(async () => {
        await db?.close();
        pgCtl?.();
        rmSync(dir, { recursive: true, force: true });
    }, 60_000);

    it("copies a page under a parent that is receiving a file without a deadlock", async () => {
        const space = await svc.createSpace(admin, { key: "COPYLOCK", name: "Копіювання" });
        const parent = await svc.createPage(admin, { spaceId: space.id, title: "Батьківська" });
        const original = await svc.createPage(admin, { spaceId: space.id, title: "Оригінал" });
        await svc.uploadAttachment(admin, original.id, { fileName: "a.txt", mimeType: "text/plain", data: Buffer.from("Файл") });
        let copying: Promise<unknown> | undefined;
        // The locks of an upload to the parent, in its order, with the copy started in between.
        await db.tx(async (t) => {
            await lockBlobs(t);
            copying = svc.copyPage(admin, original.id, { spaceId: space.id, parentId: parent.id });
            copying.catch(() => {});
            await delay(300);
            await t.query("UPDATE pages SET search_indexed_at = NULL WHERE id = $1", [parent.id]);
        });
        const copy = (await copying) as { id: string };
        expect(await svc.listAttachments(admin, copy.id)).toHaveLength(1);
    });

    it("lets exactly one of N parallel saves on the same base version win", async () => {
        const sp = await svc.createSpace(admin, { key: "race1", name: "Гонка" });
        const page = await svc.createPage(admin, { spaceId: sp.id, title: "Спірна", contentMd: "v1" });
        const results = await Promise.allSettled(
            Array.from({ length: 8 }, (_, n) => svc.updatePage(admin, page.id, { baseVersion: page.version, contentMd: `правка ${n}` })),
        );
        const ok = results.filter((r) => r.status === "fulfilled");
        const conflicts = results.filter((r) => r.status === "rejected" && (r.reason as any).status === 409);
        expect(ok).toHaveLength(1);
        expect(conflicts).toHaveLength(7);
        const after = await svc.getPage(admin, page.id);
        expect(after.version).toBe(2);
        expect(await svc.listRevisions(admin, page.id)).toHaveLength(2);
    });

    it("accepts a proposal once even when accepted in parallel with force", async () => {
        const sp = await svc.createSpace(admin, { key: "race2", name: "Гонка 2" });
        const page = await svc.createPage(admin, { spaceId: sp.id, title: "Пропозиція", contentMd: "v1" });
        // The author is a separate human: a reviewer may not accept their own proposal (self-approval is refused).
        const proposer = await proposerFor(sp.id, "race2");
        const p = await svc.createProposal(proposer, { kind: "edit", pageId: page.id, baseVersion: 1, contentMd: "v2" });
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => svc.acceptProposal(admin, p.id, { force: true })));
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const after = await svc.getPage(admin, page.id);
        expect(after.version).toBe(2);
        expect(after.contentMd).toBe("v2");
    });

    it("does not purge a page that is being restored from the trash at that moment", async () => {
        const sp = await svc.createSpace(admin, { key: "race-trash", name: "Кошик" });
        const page = await svc.createPage(admin, { spaceId: sp.id, title: "Повернута", contentMd: "текст" });
        await svc.deletePage(admin, page.id);
        await db.query("UPDATE pages SET deleted_at = now() - interval '40 days' WHERE id = $1", [page.id]);
        const settings = await createSettingsStore(db, { dataDir: dir, env: {} });

        // The row lock stops the restore halfway, and the purge starts meanwhile.
        const { restore, purge } = await db.tx(async (t) => {
            await t.query("SELECT id FROM pages WHERE id = $1 FOR UPDATE", [page.id]);
            const restore = svc.undeletePage(admin, page.id);
            await delay(200);
            const purge = purgeExpired(db, settings);
            await delay(200);
            return { restore, purge };
        });

        await restore;
        expect((await purge).pages).toBe(0);
        expect((await svc.getPage(admin, page.id)).contentMd).toBe("текст");
    });

    it("gives no session to a sign-in whose password is changed while it is under way", async () => {
        const user = await svc.createUser(admin, { email: "signin@pg.local", name: "Вхід", password: "password-123" });
        const hash = async () => (await db.one<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [user.id]))!.password_hash;
        const checked = await hash();
        const sessions = async () => (await db.query("SELECT 1 FROM sessions WHERE user_id = $1", [user.id])).length;

        // The password is checked already; the new one is written but not committed when the session is asked for.
        const { signIn } = await db.tx(async (t) => {
            await t.query("UPDATE users SET password_hash = $2 WHERE id = $1", [user.id, await hashPassword("password-456")]);
            await t.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
            const signIn = createSession(db, user.id, false, checked).catch((error: unknown) => error);
            await delay(200);
            return { signIn };
        });

        expect(await signIn).toMatchObject({ status: 401 });
        expect(await sessions()).toBe(0);
        await createSession(db, user.id, false, await hash());
        expect(await sessions()).toBe(1);
    });

    it("loses no reply to a comment its author deletes at the same time", async () => {
        const other = { type: "user", id: newId(), name: "Інший", email: "reply-race@test.local", isAdmin: false } satisfies Actor;
        await db.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'x')", [other.id, other.email, other.name]);
        const author = { ...other, id: newId(), email: "author-race@test.local" };
        await db.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'x')", [author.id, author.email, author.name]);
        const space = await svc.createSpace(admin, { key: "REPLYRACE", name: "Відповіді" });
        await svc.setGrant(admin, { resourceType: "space", resourceId: space.id, principalType: "group", principalId: "everyone", level: "comment" });
        const page = await svc.createPage(admin, { spaceId: space.id, title: "Гонка", contentMd: "" });
        for (let round = 0; round < 15; round++) {
            const first = await svc.addComment(author, page.id, "Питання");
            const own = await svc.addComment(author, page.id, "Доповнення", null, first.id);
            const [deleted, ...replied] = await Promise.allSettled([svc.deleteComment(author, first.id), svc.addComment(other, page.id, "Так", null, first.id), svc.addComment(other, page.id, "Ні", null, own.id)]);
            const left = (await svc.listComments(admin, page.id)).filter((c) => c.id === first.id || c.parentId === first.id);
            const outcomes = [deleted, ...replied].map((r) => (r.status === "fulfilled" ? "ok" : (r.reason as { status?: number }).status));
            if (deleted.status === "fulfilled") expect([outcomes, left.length]).toEqual([["ok", 404, 404], 0]);
            else {
                expect(outcomes[0]).toBe(409);
                expect(left).toHaveLength(2 + replied.filter((r) => r.status === "fulfilled").length);
            }
        }
    });

    it("refuses to move a page under its own descendant, also when two moves race (F6)", async () => {
        const sp = await svc.createSpace(admin, { key: "race6", name: "Дерево" });
        const a = await svc.createPage(admin, { spaceId: sp.id, title: "A", contentMd: "a" });
        const b = await svc.createPage(admin, { spaceId: sp.id, title: "B", contentMd: "b" });
        const c = await svc.createPage(admin, { spaceId: sp.id, title: "C", contentMd: "c" });
        await svc.movePage(admin, b.id, { parentId: a.id });
        await svc.movePage(admin, c.id, { parentId: b.id });
        // A under C would close the loop A -> C -> B -> A: must be refused regardless of concurrency.
        await expect(svc.movePage(admin, a.id, { parentId: c.id })).rejects.toMatchObject({ status: 400 });
        const results = await Promise.allSettled([
            svc.movePage(admin, a.id, { parentId: c.id }),
            svc.movePage(admin, c.id, { parentId: a.id }),
        ]);
        expect(results.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
        const rows = await db.query<{ id: string; parent_id: string | null }>("SELECT id, parent_id FROM pages WHERE id = ANY($1)", [[a.id, b.id, c.id]]);
        const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
        for (const start of [a.id, b.id, c.id]) {
            let cur: string | null | undefined = start;
            let steps = 0;
            while (cur && steps++ < 10) cur = parentOf.get(cur) ?? null;
            expect(steps).toBeLessThan(10);
        }
    });

    it("creates exactly one page from a create-proposal accepted in parallel", async () => {
        const sp = await svc.createSpace(admin, { key: "race3", name: "Гонка 3" });
        const proposer = await proposerFor(sp.id, "race3");
        const p = await svc.createProposal(proposer, { kind: "create", spaceId: sp.id, title: "Нова", contentMd: "текст" });
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => svc.acceptProposal(admin, p.id)));
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const tree = await svc.getTree(admin, sp.id);
        expect(tree.filter((n) => n.title === "Нова")).toHaveLength(1);
    });

    it("does not delete an unused file that is being attached again", async () => {
        const folder = process.env.WIKI_FILES_DIR;
        process.env.WIKI_FILES_DIR = join(dir, "files-again");
        try {
            const sp = await svc.createSpace(admin, { key: "again", name: "Знову" });
            const page = await svc.createPage(admin, { spaceId: sp.id, title: "Файл", contentMd: "текст" });
            const data = Buffer.from("Той самий файл");
            const hash = sha256Hex(data);
            const old = await svc.uploadAttachment(admin, page.id, { fileName: "f.txt", mimeType: "text/plain", data });
            await svc.deleteAttachment(admin, old.id);
            await sweepFiles(db);
            let sweep: Promise<number> | undefined;
            await db.tx(async (t) => {
                await storeBlob(t, page.id, hash, data);
                sweep = sweepFiles(db, { now: new Date(Date.now() + 8 * 86_400_000) });
                await delay(500);
            });
            expect(await sweep).toBe(0);
            expect(await isIntact(hash)).toBe(true);
            await db.query("DELETE FROM attachment_blobs WHERE sha256 = $1", [hash]);
        } finally {
            process.env.WIKI_FILES_DIR = folder;
        }
    });

    it("keeps every attached file on disk while equal ones are attached, deleted, moved and swept at once", async () => {
        const folder = process.env.WIKI_FILES_DIR;
        process.env.WIKI_FILES_DIR = join(dir, "files");
        try {
            const sp = await svc.createSpace(admin, { key: "files", name: "Файли" });
            const page = await svc.createPage(admin, { spaceId: sp.id, title: "Файли", contentMd: "текст" });
            const upload = (n: number) => svc.uploadAttachment(admin, page.id, { fileName: "f.txt", mimeType: "text/plain", data: Buffer.from(`Вміст ${n % 3}`) });
            for (let round = 0; round < 8; round++) {
                const old = await Promise.all([0, 1, 2].map(upload));
                // Listed as unused long ago: the next sweep may delete whatever is unused at that moment.
                await Promise.all(old.map((file) => svc.deleteAttachment(admin, file.id)));
                await sweepFiles(db);
                await db.query("UPDATE attachment_blobs SET data = convert_to('Вміст 0', 'UTF8') WHERE sha256 = encode(sha256(convert_to('Вміст 0', 'UTF8')), 'hex')");
                await Promise.all([sweepFiles(db, { now: new Date(Date.now() + 8 * 86_400_000) }), moveFilesToDisk(db), ...[0, 1, 2, 3, 4, 5].map(upload)]);
                const live = await svc.listAttachments(admin, page.id);
                expect(live).toHaveLength(6);
                for (const file of live) expect(Buffer.from((await svc.getAttachment(admin, file.id)).data).toString()).toMatch(/^Вміст [012]$/);
                await Promise.all(live.map((file) => svc.deleteAttachment(admin, file.id)));
            }
        } finally {
            process.env.WIKI_FILES_DIR = folder;
        }
    });
});
