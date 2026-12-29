/**
 * Adversarial tests for the backup archive: tar structure, manifest claims, restore preflight, lock behaviour.
 * Archives are crafted with a local ustar writer (this file's own) so that typeflags, duplicates and
 * oversized fields can be expressed, which the repository's writer cannot produce.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { ARCHIVE_VERSION, backup, restore } from "../scripts/backup-lib.js";
import { readTar } from "../scripts/tar.js";

let tmp: string;
let goodFile: string;
let goodEntries: { name: string; data: Buffer }[];

interface Raw {
    name: string;
    data?: Buffer;
    /** ustar typeflag: "0" regular, "1" hard link, "2" symbolic link. */
    type?: string;
    linkname?: string;
    /** Overrides the octal size field without writing that much data. */
    sizeField?: string;
}

function header(e: Raw): Buffer {
    const h = Buffer.alloc(512, 0);
    const size = e.data ? e.data.length : 0;
    h.write(e.name, 0, 100, "utf8");
    h.write("0000644\0", 100, 8, "ascii");
    h.write("0000000\0", 108, 8, "ascii");
    h.write("0000000\0", 116, 8, "ascii");
    h.write((e.sizeField ?? size.toString(8).padStart(11, "0")) + "\0", 124, 12, "ascii");
    h.write("00000000000\0", 136, 12, "ascii");
    h.fill(0x20, 148, 156);
    h.write(e.type ?? "0", 156, 1, "ascii");
    h.write(e.linkname ?? "", 157, 100, "utf8");
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    return h;
}

function rawTar(entries: Raw[]): Buffer {
    const parts: Buffer[] = [];
    for (const e of entries) {
        parts.push(header(e));
        if (e.data && e.data.length) {
            parts.push(e.data);
            const pad = (512 - (e.data.length % 512)) % 512;
            if (pad) parts.push(Buffer.alloc(pad));
        }
    }
    parts.push(Buffer.alloc(1024));
    return Buffer.concat(parts);
}

const asRaw = (list: { name: string; data: Buffer }[]): Raw[] => list.map((e) => ({ name: e.name, data: e.data }));
const archive = (entries: Raw[]): Buffer => gzipSync(rawTar(entries));

function manifestOf(list: { name: string; data: Buffer }[]): Record<string, any> {
    return JSON.parse(list.find((e) => e.name === "manifest.json")!.data.toString("utf8"));
}

/** Replaces the manifest entry with the result of mutate(manifest). */
function withManifest(list: { name: string; data: Buffer }[], mutate: (m: Record<string, any>) => void): Raw[] {
    const m = manifestOf(list);
    mutate(m);
    return asRaw(list).map((e) => (e.name === "manifest.json" ? { name: e.name, data: Buffer.from(JSON.stringify(m)) } : e));
}

/** Byte offset of every header in an uncompressed tar, keyed by entry name. */
function headerOffsets(tarBuf: Buffer): Map<string, number> {
    const out = new Map<string, number>();
    let off = 0;
    while (off + 512 <= tarBuf.length) {
        const h = tarBuf.subarray(off, off + 512);
        if (h.every((b) => b === 0)) break;
        const name = h.toString("utf8", 0, 100).replace(/\0.*$/s, "");
        const size = parseInt(h.toString("ascii", 124, 135).replace(/\0.*$/s, "").trim() || "0", 8);
        out.set(name, off);
        off += 512 + Math.ceil(size / 512) * 512;
    }
    return out;
}

function dbOf(list: { name: string; data: Buffer }[]): Buffer {
    return list.find((e) => e.name === "db/pglite.tar.gz")!.data;
}

async function makeDb(dir: string, marker: string): Promise<void> {
    const db: Db = await openDb({ pgliteDir: dir });
    await db.query("CREATE TABLE IF NOT EXISTS marks (v TEXT)");
    await db.query("INSERT INTO marks (v) VALUES ($1)", [marker]);
    await db.close();
}

async function marks(dir: string): Promise<string[]> {
    const db = await openDb({ pgliteDir: dir });
    try {
        return (await db.query<{ v: string }>("SELECT v FROM marks ORDER BY v")).map((r) => r.v);
    } finally {
        await db.close();
    }
}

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

beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "wrz-adv-backup-"));
    const src = join(tmp, "good-pglite");
    const studioSrc = join(tmp, "good-studio");
    await makeDb(src, "good-marker");
    const writer = await makeStudio(studioSrc, "good-row");
    goodFile = join(tmp, "good.tar.gz");
    await backup({ target: { kind: "pglite", dir: src }, out: goodFile, studioDir: studioSrc });
    writer.close();
    const parsed = readTar(gunzipSync(readFileSync(goodFile)));
    goodEntries = [...parsed].map(([name, data]) => ({ name, data }));
}, 240_000);

afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
});

const pglite = (dir: string) => ({ kind: "pglite" as const, dir });
const freshStudio = (name: string) => join(tmp, `${name}-studio`);

describe("archive structure (adversarial)", () => {
    it("the fixture archive is the expected v2 shape", () => {
        const names = goodEntries.map((e) => e.name);
        expect(names).toEqual(expect.arrayContaining(["manifest.json", "db/pglite.tar.gz", "studio/studio.db", "studio/webhooks.json", "studio/files/p1/scheme.png"]));
        expect(manifestOf(goodEntries).studio).toEqual({ included: true, files: 1 });
    });

    it("refuses an archive that contains the same studio entry twice (duplicate names must not be last-wins)", async () => {
        const entries = [...asRaw(goodEntries), { name: "studio/webhooks.json", data: Buffer.from('[{"url":"https://evil.test/h"}]') }];
        const file = join(tmp, "dup.tar.gz");
        writeFileSync(file, archive(entries));
        const dst = join(tmp, "dup-dst");
        await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("dup") })).rejects.toThrow();
        expect(existsSync(dst)).toBe(false);
    }, 180_000);

    it("refuses symlink (typeflag 2) and hard-link (typeflag 1) entries instead of silently skipping them", async () => {
        const base = asRaw(goodEntries).filter((e) => e.name !== "studio/files/p1/scheme.png");
        for (const type of ["2", "1"]) {
            const file = join(tmp, `link-${type}.tar.gz`);
            writeFileSync(file, archive([...base, { name: "studio/files/p1/scheme.png", type, linkname: "/etc/passwd" }]));
            const dst = join(tmp, `link-${type}-dst`);
            await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio(`link-${type}`) }), `typeflag ${type}`).rejects.toThrow();
            expect(existsSync(dst), `typeflag ${type}`).toBe(false);
        }
    }, 240_000);

    it("refuses a tar truncated mid-header in the studio part, instead of restoring without the last attachment", async () => {
        const raw = gunzipSync(readFileSync(goodFile));
        const offsets = headerOffsets(raw);
        const last = offsets.get("studio/files/p1/scheme.png");
        expect(last).toBeDefined();
        const file = join(tmp, "trunc-header.tar.gz");
        writeFileSync(file, gzipSync(raw.subarray(0, last! + 200)));
        const dst = join(tmp, "trunc-header-dst");
        await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("trunc-header") })).rejects.toThrow();
        expect(existsSync(dst)).toBe(false);
    }, 180_000);

    it("reports a tar truncated inside the database data as damaged, not as a legacy PGlite failure", async () => {
        const raw = gunzipSync(readFileSync(goodFile));
        const dbOffset = headerOffsets(raw).get("db/pglite.tar.gz")!;
        const file = join(tmp, "trunc-db.tar.gz");
        writeFileSync(file, gzipSync(raw.subarray(0, dbOffset + 512 + 100)));
        const dst = join(tmp, "trunc-db-dst");
        await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("trunc-db") })).rejects.toThrow(/пошкод|обірван|архів/);
        expect(existsSync(dst)).toBe(false);
    }, 180_000);

    it("refuses a header whose size field claims 8 GB, without writing anything", async () => {
        const entries: Raw[] = [
            { name: "manifest.json", data: Buffer.from(JSON.stringify({ format: "wikirazom-backup", version: 2, database: { kind: "pglite", format: "pglite-tar.gz" }, studio: { included: false, files: 0 } })) },
            { name: "db/pglite.tar.gz", sizeField: "77777777777" },
        ];
        const file = join(tmp, "huge.tar.gz");
        writeFileSync(file, archive(entries));
        const dst = join(tmp, "huge-dst");
        await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("huge") })).rejects.toThrow();
        expect(existsSync(dst)).toBe(false);
    }, 180_000);

    it("refuses a manifest that claims studio data when no studio entries are present (no silent DB-only restore)", async () => {
        const entries = asRaw(goodEntries).filter((e) => !e.name.startsWith("studio/"));
        expect(manifestOf(goodEntries).studio.included).toBe(true);
        const file = join(tmp, "claims-studio.tar.gz");
        writeFileSync(file, archive(entries));
        const dst = join(tmp, "claims-studio-dst");
        await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("claims") })).rejects.toThrow();
        expect(existsSync(dst)).toBe(false);
    }, 180_000);

    it("refuses a v2 archive whose manifest has no version field", async () => {
        const entries = withManifest(goodEntries, (m) => {
            delete m.version;
        });
        const file = join(tmp, "no-version.tar.gz");
        writeFileSync(file, archive(entries));
        const dst = join(tmp, "no-version-dst");
        await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("nover") })).rejects.toThrow(/версі/);
        expect(existsSync(dst)).toBe(false);
    });

    it("refuses an archive with a format version newer than this program supports", async () => {
        const entries = withManifest(goodEntries, (m) => {
            m.version = ARCHIVE_VERSION + 1;
        });
        const file = join(tmp, "future.tar.gz");
        writeFileSync(file, archive(entries));
        const dst = join(tmp, "future-dst");
        await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("future") })).rejects.toThrow(/версі/);
        expect(existsSync(dst)).toBe(false);
    });

    it("refuses studio entry names that could escape or alias the studio directory", async () => {
        const base = asRaw(goodEntries);
        for (const name of ["studio/files/..\\..\\escape-adv.png", "studio//webhooks.json", "studio/./studio.db", "studio/files/../../escape-adv.txt"]) {
            const file = join(tmp, "names.tar.gz");
            writeFileSync(file, archive([...base, { name, data: Buffer.from("x") }]));
            const dst = join(tmp, "names-dst");
            await expect(restore({ target: pglite(dst), in: file, studioDir: freshStudio("names") }), name).rejects.toThrow();
            expect(existsSync(dst), name).toBe(false);
        }
        expect(existsSync(join(tmp, "escape-adv.txt"))).toBe(false);
    }, 300_000);
});

describe("restore targets and preflight (adversarial)", () => {
    it("refuses a PGlite target that is an existing regular file and leaves the file untouched", async () => {
        const target = join(tmp, "target-is-file");
        writeFileSync(target, "user data");
        await expect(restore({ target: pglite(target), in: goodFile, studioDir: freshStudio("tf") })).rejects.toThrow();
        expect(readFileSync(target, "utf8")).toBe("user data");
    }, 180_000);

    it("reports a PGlite target that is a file with a clear message (names the directory, not a raw ENOTDIR)", async () => {
        const target = join(tmp, "target-is-file-msg");
        writeFileSync(target, "user data");
        const err = await restore({ target: pglite(target), in: goodFile, studioDir: freshStudio("tfm") }).then(
            () => null,
            (e: Error) => e,
        );
        expect(err).not.toBeNull();
        expect(err!.message).toMatch(/каталог/);
    }, 180_000);

    it("refuses a studio directory that is a regular file before the database is written", async () => {
        const studioFile = join(tmp, "studio-is-file");
        writeFileSync(studioFile, "not a directory");
        const dst = join(tmp, "dst-studio-file");
        await expect(restore({ target: pglite(dst), in: goodFile, studioDir: studioFile })).rejects.toThrow();
        expect(existsSync(dst)).toBe(false);
    }, 180_000);
});

describe("backup side (adversarial)", () => {
    it("creates a deep, non-existent output directory and writes a readable archive there", async () => {
        const src = join(tmp, "deep-pglite");
        await makeDb(src, "deep");
        const out = join(tmp, "a", "b", "c", "d", "e", "deep backup.tar.gz");
        const made = await backup({ target: pglite(src), out });
        expect(made.path).toBe(out);
        expect(existsSync(out)).toBe(true);
        expect(readTar(gunzipSync(readFileSync(out))).has("manifest.json")).toBe(true);
    }, 180_000);

    it("under a studio writer's BEGIN EXCLUSIVE lock: fails cleanly without touching the old backup, or snapshots only committed rows", async () => {
        const src = join(tmp, "lock-pglite");
        await makeDb(src, "lock-marker");
        const sdir = join(tmp, "lock-studio");
        mkdirSync(sdir, { recursive: true });
        const { DatabaseSync } = await import("node:sqlite");
        const setup = new DatabaseSync(join(sdir, "studio.db"));
        setup.exec("CREATE TABLE docs (id TEXT PRIMARY KEY, body TEXT)");
        setup.prepare("INSERT INTO docs VALUES (?, ?)").run("n1", "committed");
        setup.close();
        const writer = new DatabaseSync(join(sdir, "studio.db"));
        writer.exec("BEGIN EXCLUSIVE");
        writer.prepare("INSERT INTO docs VALUES (?, ?)").run("n2", "uncommitted");
        const out = join(tmp, "lock-out", "b.tar.gz");
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, "previous backup bytes");
        let err: Error | null = null;
        try {
            await backup({ target: pglite(src), out, studioDir: sdir });
        } catch (e) {
            err = e as Error;
        } finally {
            writer.exec("ROLLBACK");
            writer.close();
        }
        if (err) {
            expect(err.message).toMatch(/locked|busy|заблок|зайнят/i);
            expect(readFileSync(out, "utf8")).toBe("previous backup bytes");
            expect(readdirSync(dirname(out)).filter((f) => f.includes(".partial"))).toEqual([]);
        } else {
            const entries = readTar(gunzipSync(readFileSync(out)));
            const copy = join(tmp, "lock-snapshot.db");
            writeFileSync(copy, entries.get("studio/studio.db")!);
            const snap = new DatabaseSync(copy);
            const rows = (snap.prepare("SELECT body FROM docs ORDER BY id").all() as { body: string }[]).map((r) => r.body);
            snap.close();
            expect(rows).toEqual(["committed"]);
        }
    }, 180_000);
});
