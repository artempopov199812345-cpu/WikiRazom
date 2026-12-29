/**
 * One archive for the wiki database and the diagram studio (F12). PGlite only: the PostgreSQL path shares
 * the same manifest and studio code and is covered by backup.test.ts where pg_dump is available.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { backup, restore } from "../scripts/backup-lib.js";
import { readTar, writeTar } from "../scripts/tar.js";

let tmp: string;

beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "wrz-f12-"));
});
afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
});

async function makeDb(dir: string, marker: string): Promise<void> {
    const db: Db = await openDb({ pgliteDir: dir });
    await db.query("CREATE TABLE IF NOT EXISTS marks (v TEXT)");
    await db.query("INSERT INTO marks (v) VALUES ($1)", [marker]);
    await db.close();
}

async function marks(dir: string): Promise<string[]> {
    const db = await openDb({ pgliteDir: dir });
    try {
        const rows = await db.query<{ v: string }>("SELECT v FROM marks ORDER BY v");
        return rows.map((r) => r.v);
    } finally {
        await db.close();
    }
}

/**
 * A real studio SQLite database in WAL mode. The returned connection stays open, as it does while the studio
 * runs: the row lives in the WAL and has not been checkpointed into the main file yet.
 */
async function makeStudio(dir: string, label: string): Promise<{ close(): void }> {
    mkdirSync(join(dir, "files", "p1"), { recursive: true });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(dir, "studio.db"));
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE docs (id TEXT PRIMARY KEY, body TEXT)");
    db.prepare("INSERT INTO docs VALUES (?, ?)").run("node-1", label);
    writeFileSync(join(dir, "files", "p1", "scheme.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    writeFileSync(join(dir, "webhooks.json"), JSON.stringify([{ url: "https://example.test/h" }]));
    return db;
}

async function studioRows(dir: string): Promise<string[]> {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(dir, "studio.db"));
    try {
        return (db.prepare("SELECT body FROM docs ORDER BY id").all() as { body: string }[]).map((r) => r.body);
    } finally {
        db.close();
    }
}

describe("one archive for the wiki and the studio (F12)", () => {
    it("restores the database and the studio together, byte for byte", async () => {
        const src = join(tmp, "src-pglite");
        const studioSrc = join(tmp, "src-studio");
        await makeDb(src, "wiki-marker");
        const writer = await makeStudio(studioSrc, "diagram-row");
        // The studio is still running (writer open, row in the WAL) while the backup is taken.
        expect(existsSync(join(studioSrc, "studio.db-wal"))).toBe(true);
        const file = join(tmp, "bundle.tar.gz");
        const made = await backup({ target: { kind: "pglite", dir: src }, out: file, studioDir: studioSrc });
        writer.close();
        expect(made.archive).toBe("wikirazom-v3");
        expect(made.studio).toEqual({ included: true, files: 1 });

        const entries = readTar(gunzipSync(readFileSync(file)));
        const manifest = JSON.parse(entries.get("manifest.json")!.toString());
        const path = "studio/files/p1/scheme.png";
        expect(manifest.studioSha256[path]).toBe(createHash("sha256").update(entries.get(path)!).digest("hex"));

        const jsonDir = join(tmp, "legacy-json");
        mkdirSync(jsonDir);
        writeFileSync(join(jsonDir, "db.json"), "{}");
        await expect(backup({ target: { kind: "pglite", dir: src }, out: join(tmp, "legacy.tar.gz"), studioDir: jsonDir })).rejects.toThrow(/JSON-сховище/);

        const dst = join(tmp, "dst-pglite");
        const studioDst = join(tmp, "dst-studio");
        const result = await restore({ target: { kind: "pglite", dir: dst }, in: file, studioDir: studioDst });
        expect(result.archive).toBe("wikirazom-v3");
        expect(result.studio).toEqual({ restored: true, files: 1 });

        expect(await marks(dst)).toEqual(["wiki-marker"]);
        expect(await studioRows(studioDst)).toEqual(["diagram-row"]);
        expect(readFileSync(join(studioDst, "files", "p1", "scheme.png"))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
        expect(readFileSync(join(studioDst, "webhooks.json"), "utf8")).toContain("example.test");
    }, 180_000);

    it("refuses an occupied studio directory before touching the database", async () => {
        const src = join(tmp, "src2-pglite");
        const studioSrc = join(tmp, "src2-studio");
        await makeDb(src, "m2");
        (await makeStudio(studioSrc, "row2")).close();
        const file = join(tmp, "bundle2.tar.gz");
        await backup({ target: { kind: "pglite", dir: src }, out: file, studioDir: studioSrc });

        const dst = join(tmp, "dst2-pglite");
        const occupied = join(tmp, "occupied-studio");
        mkdirSync(occupied, { recursive: true });
        writeFileSync(join(occupied, "studio.db"), "keep me");
        await expect(restore({ target: { kind: "pglite", dir: dst }, in: file, studioDir: occupied })).rejects.toThrow(/уже містить дані/);
        expect(existsSync(dst)).toBe(false); // the wiki database was not written either
        expect(readFileSync(join(occupied, "studio.db"), "utf8")).toBe("keep me");
    }, 180_000);

    it("refuses a studio entry that tries to leave the studio directory, before any write", async () => {
        const manifest = { format: "wikirazom-backup", version: 2, database: { kind: "pglite", format: "pglite-tar.gz" }, studio: { included: true, files: 0 } };
        const archive = gzipSync(
            writeTar([
                { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
                { name: "db/pglite.tar.gz", data: Buffer.from("not used before the check") },
                { name: "studio/../../escape.txt", data: Buffer.from("boom") },
            ]),
        );
        const file = join(tmp, "evil.tar.gz");
        writeFileSync(file, archive);
        const dst = join(tmp, "dst3-pglite");
        await expect(restore({ target: { kind: "pglite", dir: dst }, in: file, studioDir: join(tmp, "dst3-studio") })).rejects.toThrow(/Небезпечний шлях/);
        expect(existsSync(dst)).toBe(false);
        expect(existsSync(join(tmp, "escape.txt"))).toBe(false);
    });

    it("reports a wiki-only archive honestly and restores the database", async () => {
        const src = join(tmp, "src4-pglite");
        await makeDb(src, "m4");
        const file = join(tmp, "wiki-only.tar.gz");
        const made = await backup({ target: { kind: "pglite", dir: src }, out: file });
        expect(made.studio.included).toBe(false);
        const dst = join(tmp, "dst4-pglite");
        const result = await restore({ target: { kind: "pglite", dir: dst }, in: file });
        expect(result.studio.restored).toBe(false);
        expect(await marks(dst)).toEqual(["m4"]);
    }, 180_000);

    it("refuses an archive with studio data when no studio directory is configured", async () => {
        const src = join(tmp, "src5-pglite");
        const studioSrc = join(tmp, "src5-studio");
        await makeDb(src, "m5");
        (await makeStudio(studioSrc, "row5")).close();
        const file = join(tmp, "bundle5.tar.gz");
        await backup({ target: { kind: "pglite", dir: src }, out: file, studioDir: studioSrc });
        await expect(restore({ target: { kind: "pglite", dir: join(tmp, "dst5") }, in: file, studioDir: null })).rejects.toThrow(/STUDIO_DATA_DIR/);
    }, 180_000);

    it("includes settings.json and excludes auth.json, backups/, tmp and .bak files from the studio dir (F15)", async () => {
        const src = join(tmp, "src7-pglite");
        const studioSrc = join(tmp, "src7-studio");
        await makeDb(src, "m7");
        (await makeStudio(studioSrc, "row7")).close();
        writeFileSync(join(studioSrc, "settings.json"), JSON.stringify({ digest: { enabled: true, day: 2, hour: 8 } }));
        writeFileSync(join(studioSrc, "settings.json.bak"), "{}");
        writeFileSync(join(studioSrc, "auth.json"), JSON.stringify({ users: [{ email: "x@example.test" }] }));
        writeFileSync(join(studioSrc, "auth.json.bak"), "{}");
        mkdirSync(join(studioSrc, "backups"), { recursive: true });
        writeFileSync(join(studioSrc, "backups", "old.json.gz"), "old");
        writeFileSync(join(studioSrc, "files", "p1", "half.png.tmp"), "partial");
        const file = join(tmp, "bundle7.tar.gz");
        const made = await backup({ target: { kind: "pglite", dir: src }, out: file, studioDir: studioSrc });
        expect(made.studio).toEqual({ included: true, files: 1 });

        const names = [...readTar(gunzipSync(readFileSync(file))).keys()].sort();
        expect(names).toEqual(expect.arrayContaining(["studio/settings.json", "studio/studio.db", "studio/webhooks.json", "studio/files/p1/scheme.png"]));
        expect(names.filter((n) => /auth|backups|\.tmp|\.bak/.test(n))).toEqual([]);

        const dst = join(tmp, "dst7-pglite");
        const studioDst = join(tmp, "dst7-studio");
        await restore({ target: { kind: "pglite", dir: dst }, in: file, studioDir: studioDst });
        expect(JSON.parse(readFileSync(join(studioDst, "settings.json"), "utf8")).digest.day).toBe(2);
        expect(existsSync(join(studioDst, "auth.json"))).toBe(false);
        expect(existsSync(join(studioDst, "backups"))).toBe(false);
    }, 180_000);

    it("refuses an occupied studio dir when only settings.json is already there, before touching the database", async () => {
        const src = join(tmp, "src8-pglite");
        const studioSrc = join(tmp, "src8-studio");
        await makeDb(src, "m8");
        (await makeStudio(studioSrc, "row8")).close();
        writeFileSync(join(studioSrc, "settings.json"), "{}");
        const file = join(tmp, "bundle8.tar.gz");
        await backup({ target: { kind: "pglite", dir: src }, out: file, studioDir: studioSrc });
        const dst = join(tmp, "dst8-pglite");
        const occupied = join(tmp, "occupied8-studio");
        mkdirSync(occupied, { recursive: true });
        writeFileSync(join(occupied, "settings.json"), '{"digest":{"enabled":true}}');
        await expect(restore({ target: { kind: "pglite", dir: dst }, in: file, studioDir: occupied })).rejects.toThrow(/уже містить дані/);
        expect(existsSync(dst)).toBe(false);
        expect(readFileSync(join(occupied, "settings.json"), "utf8")).toContain("enabled");
    }, 180_000);

    it("refuses a studio dir that is a regular file, and says so before the database is written", async () => {
        const src = join(tmp, "src9-pglite");
        await makeDb(src, "m9");
        const file = join(tmp, "bundle9.tar.gz");
        const studioSrc = join(tmp, "src9-studio");
        (await makeStudio(studioSrc, "row9")).close();
        await backup({ target: { kind: "pglite", dir: src }, out: file, studioDir: studioSrc });
        const notDir = join(tmp, "not-a-dir-studio");
        writeFileSync(notDir, "file");
        const dst = join(tmp, "dst9-pglite");
        await expect(restore({ target: { kind: "pglite", dir: dst }, in: file, studioDir: notDir })).rejects.toThrow(/є звичайним файлом/);
        expect(existsSync(dst)).toBe(false);
        expect(readFileSync(notDir, "utf8")).toBe("file");
    }, 180_000);

    it("still restores an archive written before format v2 (bare PGlite tar.gz)", async () => {
        const src = join(tmp, "src6-pglite");
        await makeDb(src, "legacy-6");
        const { PGlite } = await import("@electric-sql/pglite");
        const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
        const pg = new PGlite(src, { extensions: { pg_trgm } });
        await pg.waitReady;
        const blob = await pg.dumpDataDir("gzip");
        await pg.close();
        const legacy = join(tmp, "legacy.tar.gz");
        writeFileSync(legacy, Buffer.from(await blob.arrayBuffer()));
        const dst = join(tmp, "dst6-pglite");
        const result = await restore({ target: { kind: "pglite", dir: dst }, in: legacy });
        expect(result.archive).toBe("legacy");
        expect(await marks(dst)).toEqual(["legacy-6"]);
    }, 180_000);
});
