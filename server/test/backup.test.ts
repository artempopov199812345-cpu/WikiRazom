/**
 * Backup/restore round trips. PGlite always runs. The PostgreSQL part uses the embedded-postgres binaries
 * (initdb, pg_ctl) like postgres.concurrency.test.ts. The dump round trip additionally needs pg_dump and
 * pg_restore, which the embedded bundle does not ship: without them that case is skipped and says so.
 * Skip the whole PostgreSQL part with SKIP_PG=1.
 */
import { createServer } from "node:net";
import { gunzipSync } from "node:zlib";
import { readTar } from "../scripts/tar.js";
import { flushSearchIndex } from "../src/search/indexer.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { createServices } from "../src/services.js";
import type { Actor } from "../src/types.js";
import { backup, findPgBin, restore } from "../scripts/backup-lib.js";
import { initdbArgs } from "../scripts/pg-initdb.js";

const skipPg = process.env.SKIP_PG === "1";
const exeName = (name: string): string => (process.platform === "win32" ? `${name}.exe` : name);

const ADMIN_EMAIL = "admin@backup.test";

/** Every public table as sorted JSON rows: identical data gives an identical snapshot. */
async function snapshot(db: Db): Promise<Record<string, string[]>> {
    const tables = await db.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
    );
    const out: Record<string, string[]> = {};
    for (const { table_name } of tables) {
        const rows = await db.query<{ r: string }>(`SELECT row_to_json(t)::text AS r FROM "${table_name}" t`);
        out[table_name] = rows.map((row) => row.r).sort();
    }
    return out;
}

/** Users, a space, a page with two revisions, a child page and a second user. */
async function seed(db: Db): Promise<{ svc: Services; admin: Actor; pageId: string }> {
    const adminId = newId();
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [
        adminId,
        ADMIN_EMAIL,
        "Адмін",
        await hashPassword("admin-pass-123"),
    ]);
    const admin: Actor = { type: "user", id: adminId, name: "Адмін", email: ADMIN_EMAIL, isAdmin: true };
    const svc = createServices(db);
    await svc.createUser(admin, { email: "ivan@backup.test", name: "Іван", password: "password-123" });
    const space = await svc.createSpace(admin, { key: "bkp", name: "Бекап" });
    const page = await svc.createPage(admin, { spaceId: space.id, title: "Сторінка", contentMd: "# Перша\n\nТекст." });
    await svc.updatePage(admin, page.id, { baseVersion: page.version, contentMd: "# Друга\n\nЗмінений текст." });
    await svc.createPage(admin, { spaceId: space.id, parentId: page.id, title: "Дочірня", contentMd: "# Дочірня" });
    return { svc, admin, pageId: page.id };
}

async function expectRestoredData(db: Db, pageId: string): Promise<void> {
    const svc = createServices(db);
    const admin: Actor = { type: "user", id: (await db.one<{ id: string }>(`SELECT id FROM users WHERE email = '${ADMIN_EMAIL}'`))!.id, name: "Адмін", email: ADMIN_EMAIL, isAdmin: true };
    const revisions = await db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM revisions WHERE page_id = $1", [pageId]);
    expect(Number(revisions?.n)).toBe(2);
    const page = await svc.getPage(admin, pageId);
    expect(page.contentMd).toContain("Змінений текст.");
    expect(page.version).toBe(2);
    expect(await svc.listRevisions(admin, pageId)).toHaveLength(2);
}

describe("backup/restore: PGlite", () => {
    let tmp: string;

    beforeAll(() => {
        tmp = mkdtempSync(join(tmpdir(), "wrz-bkp-pglite-"));
    }, 60_000);

    afterAll(() => {
        rmSync(tmp, { recursive: true, force: true });
    });

    it("round-trips the whole database, revisions included", async () => {
        const src = join(tmp, "src");
        const db = await openDb({ pgliteDir: src });
        const { pageId } = await seed(db);
        await flushSearchIndex(); // indexing runs after the write commits: the snapshot must see the finished index
        const before = await snapshot(db);
        await db.close();

        const file = join(tmp, "pglite.tar.gz");
        const made = await backup({ target: { kind: "pglite", dir: src }, out: file });
        expect(made.format).toBe("pglite-tar.gz");
        expect(made.bytes).toBeGreaterThan(0);
        expect(readFileSync(file).subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));

        const dst = join(tmp, "dst");
        await restore({ target: { kind: "pglite", dir: dst }, in: file });
        const restored = await openDb({ pgliteDir: dst });
        try {
            expect(await snapshot(restored)).toEqual(before);
            await expectRestoredData(restored, pageId);
        } finally {
            await restored.close();
        }

        // A non-empty target is refused without --force, and --force replaces it.
        await expect(restore({ target: { kind: "pglite", dir: dst }, in: file })).rejects.toThrow(/не порожній/);
        await restore({ target: { kind: "pglite", dir: dst }, in: file, force: true });
        const again = await openDb({ pgliteDir: dst });
        try {
            expect(await snapshot(again)).toEqual(before);
        } finally {
            await again.close();
        }
    }, 180_000);

    it("refuses to back up a directory without a database", async () => {
        await expect(
            backup({ target: { kind: "pglite", dir: join(tmp, "missing") }, out: join(tmp, "x.tar.gz") }),
        ).rejects.toThrow(/немає бази PGlite/);
    });

    it("refuses an input that is not a PGlite archive", async () => {
        const bogus = join(tmp, "bogus.dump");
        writeFileSync(bogus, "PGDMP-but-not-gzip");
        await expect(restore({ target: { kind: "pglite", dir: join(tmp, "x") }, in: bogus })).rejects.toThrow(/PostgreSQL/);
    });
});

describe.skipIf(skipPg)("backup/restore: PostgreSQL", () => {
    let pgCtl: (() => void) | undefined;
    let dir: string;
    let port = 0;
    let embeddedBin: string | undefined;
    let pgDumpDir: string | undefined;
    let hasPgDump = false;
    let adminUrl = "";

    const dbUrl = (name: string): string => `postgres://wrz:wrz@127.0.0.1:${port}/${name}`;

    async function createDatabase(name: string): Promise<void> {
        const { default: pgLib } = await import("pg");
        const c = new pgLib.Client({ connectionString: adminUrl });
        await c.connect();
        try {
            await c.query(`CREATE DATABASE ${name}`);
        } finally {
            await c.end();
        }
    }

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), "wrz-bkp-pg-"));
        try {
            embeddedBin = join(
                dirname(createRequire(import.meta.url).resolve(`@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`)),
                "..",
                "native",
                "bin",
            );
        } catch {
            embeddedBin = undefined;
        }
        if (!embeddedBin || !existsSync(join(embeddedBin, exeName("initdb")))) {
            throw new Error("Не знайдено бінарників embedded-postgres; запустіть з SKIP_PG=1, якщо PostgreSQL не потрібен.");
        }
        // pg_dump/pg_restore are not in the embedded bundle; use them from PG_BIN or PATH when present.
        if (existsSync(join(embeddedBin, exeName("pg_dump")))) pgDumpDir = embeddedBin;
        try {
            findPgBin("pg_dump", pgDumpDir ?? process.env.PG_BIN);
            findPgBin("pg_restore", pgDumpDir ?? process.env.PG_BIN);
            hasPgDump = true;
        } catch {
            hasPgDump = false;
        }
        if (!hasPgDump) console.warn("[backup.test] pg_dump/pg_restore не знайдено: дамп-цикл PostgreSQL пропущено.");


        const pwFile = join(dir, "pw.txt");
        writeFileSync(pwFile, "wrz");
        const bin = embeddedBin;
        execFileSync(join(bin, exeName("initdb")), initdbArgs(join(dir, "data"), "wrz", pwFile), { stdio: "ignore" });
        // Запитуємо доступний порт IPv4 одразу перед запуском, бо довільний номер може вже використовуватися.
        const probe = createServer();
        await new Promise<void>((resolve, reject) => {
            probe.once("error", reject);
            probe.listen(0, "127.0.0.1", () => {
                const address = probe.address();
                if (address && typeof address !== "string") port = address.port;
                probe.close(() => resolve());
            });
        });
        // pg_ctl drops administrator privileges on Windows, which the postgres binary itself refuses to run with.
        pgCtl = () => execFileSync(join(bin, exeName("pg_ctl")), ["-D", join(dir, "data"), "-m", "fast", "stop"], { stdio: "ignore" });
        execFileSync(join(bin, exeName("pg_ctl")), ["-D", join(dir, "data"), "-o", `-h 127.0.0.1 -p ${port}`, "-l", join(dir, "log.txt"), "-w", "start"], { stdio: "ignore" });
        adminUrl = `postgres://wrz:wrz@127.0.0.1:${port}/postgres`;
    }, 180_000);

    afterAll(() => {
        pgCtl?.();
        rmSync(dir, { recursive: true, force: true });
    }, 60_000);

    it("Studio перечитує збережену схему після втрати окремого тестового з’єднання", async () => {
        const { createStudio } = await import("../src/studio.js");
        const { vi } = await import("vitest");
        await createDatabase("wrz_bkp_studio");
        const url = dbUrl("wrz_bkp_studio");
        const db = await openDb({ url });
        const dataDir = join(dir, "recovery-studio");
        try {
            await db.query("INSERT INTO spaces(id,key,name) VALUES ('test','test','Тест')");
            const studio = await createStudio({ db, dataDir, postgresUrl: url });
            try {
                const project = await studio.createProject("test", { name: "До збою" }, null);
                const ownSession = " FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'wikirazom-studio'";
                const previous = await db.one("SELECT pid" + ownSession);
                expect(previous?.pid).toBeTruthy();
                // Цей кластер створений beforeAll на вільному порту, тут лише тестові дані.
                expect(await db.one("SELECT pg_terminate_backend(pid) AS ended" + ownSession + " AND pid=$1", [previous!.pid]))
                    .toEqual({ ended: true });
                await vi.waitFor(async () => {
                    const current = await db.one("SELECT pid" + ownSession);
                    expect(current?.pid).toBeTruthy();
                    expect(current?.pid).not.toBe(previous!.pid);
                    expect(await studio.ready()).toBe(true);
                }, { timeout: 20000, interval: 200 });
                expect((await studio.projectInfo(project.id))?.name).toBe("До збою");
                await studio.createProject("test", { name: "Після збою" }, null);
                expect(await db.one("SELECT count(*)::int AS n FROM studio_projects")).toEqual({ n: 2 });
            } finally { await studio.close(); }
        } finally { await db.close(); }
    }, 60000);

    it("refuses to restore over a non-empty database without --force", async () => {
        await createDatabase("wrz_bkp_full");
        const url = dbUrl("wrz_bkp_full");
        const db = await openDb({ url });
        await db.close();
        // The header is enough: the emptiness check runs before pg_restore is needed.
        const fake = join(dir, "fake.dump");
        writeFileSync(fake, Buffer.concat([Buffer.from("PGDMP"), Buffer.alloc(64)]));
        await expect(restore({ target: { kind: "postgres", url }, in: fake })).rejects.toThrow(/не порожня/);
    }, 120_000);

    // Прапорець визначає beforeAll, тож перевіряємо його після запуску цього хука.
    it("round-trips through pg_dump and pg_restore, revisions included", async (ctx) => {
        if (!hasPgDump) return ctx.skip("Для цього тесту потрібні pg_dump і pg_restore");
        await createDatabase("wrz_bkp_src");
        await createDatabase("wrz_bkp_dst");
        const srcUrl = dbUrl("wrz_bkp_src");
        const dstUrl = dbUrl("wrz_bkp_dst");

        const src = await openDb({ url: srcUrl });
        const { pageId } = await seed(src);
        await flushSearchIndex();
        const before = await snapshot(src);
        await src.close();

        const file = join(dir, "pg.dump");
        const made = await backup({ target: { kind: "postgres", url: srcUrl }, out: file, pgBin: pgDumpDir });
        expect(made.format).toBe("pg-custom");
        expect(made.archive).toBe("wikirazom-v3");
        const entries = readTar(gunzipSync(readFileSync(file)));
        expect(entries.get("db/wikirazom.dump")?.subarray(0, 5).toString("latin1")).toBe("PGDMP");

        await restore({ target: { kind: "postgres", url: dstUrl }, in: file, pgBin: pgDumpDir });
        const dst = await openDb({ url: dstUrl });
        try {
            expect(await snapshot(dst)).toEqual(before);
            await expectRestoredData(dst, pageId);
        } finally {
            await dst.close();
        }

        // Залежне представлення блокує DROP. Попередні зміни транзакції та заміна Studio мають відкотитися.
        const studio = join(dir, "new-studio"), current = join(dir, "previous-studio");
        mkdirSync(studio); mkdirSync(current);
        writeFileSync(join(studio, "settings.json"), '{"state":"new"}');
        writeFileSync(join(current, "settings.json"), '{"state":"keep"}');
        const bundle = join(dir, "rollback.dump");
        await backup({ target: { kind: "postgres", url: srcUrl }, out: bundle, studioDir: studio, pgBin: pgDumpDir });
        const check = await openDb({ url: dstUrl });
        try {
            await check.query("CREATE VIEW keep_users AS SELECT id FROM users");
            await expect(restore({target:{kind:"postgres",url:dstUrl},in:bundle,pgBin:pgDumpDir,studioDir:current,force:true})).rejects.toThrow(/pg_restore/);
            expect(readFileSync(join(current, "settings.json"),"utf8")).toBe('{"state":"keep"}');
            await check.query("DROP VIEW keep_users");
            expect(await snapshot(check)).toEqual(before);
        } finally { await check.close(); }

        // Restoring over the non-empty source with --force brings it back to the same state.
        await restore({ target: { kind: "postgres", url: srcUrl }, in: file, force: true, pgBin: pgDumpDir });
        const srcAgain = await openDb({ url: srcUrl });
        try {
            expect(await snapshot(srcAgain)).toEqual(before);
        } finally {
            await srcAgain.close();
        }
    }, 240_000);
});

describe("review fixes: a failed backup never destroys the existing copy (F11)", () => {
    it("keeps the previous backup byte-for-byte when the new run fails", async () => {
        const { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const { backup } = await import("../scripts/backup-lib.js");
        const dir = mkdtempSync(join(tmpdir(), "wrz-bk-"));
        const out = join(dir, "good.tar.gz");
        const original = Buffer.from("НЕЗМІННА КОПІЯ");
        writeFileSync(out, original);
        await expect(backup({ target: { kind: "pglite", dir: join(dir, "missing") }, out })).rejects.toThrow();
        expect(existsSync(out)).toBe(true);
        expect(readFileSync(out).equals(original)).toBe(true);
        expect(readdirSync(dir).filter((f) => f.endsWith(".partial"))).toEqual([]);
    });
});
