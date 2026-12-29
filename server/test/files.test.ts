/** Attached files on disk: written once and whole, streamed, moved out of the database, swept and backed up. */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backup, restore } from "../scripts/backup-lib.js";
import { readTar, writeTar } from "../scripts/tar.js";
import { createSession, hashPassword } from "../src/auth.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { filePath, isIntact, saveFile } from "../src/files.js";
import { buildApp } from "../src/http.js";
import { SESSION_COOKIE } from "../src/routes/shared.js";
import { createServices } from "../src/services.js";
import { settingsFor } from "../src/settings/store.js";
import { RetentionJob } from "../src/retention.js";
import { freeMovedSpace, moveFilesToDisk, prepareFiles, storageUsage, sweepFiles } from "../src/storage.js";
import type { Actor } from "../src/types.js";

const DAY = 24 * 60 * 60 * 1000;
const root = mkdtempSync(join(tmpdir(), "wrz-files-"));
const inherited = process.env.WIKI_FILES_DIR;
const hashOf = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

let run = 0;
let home: string;
let db: Db;
let svc: Services;
let admin: Actor;
let pageId: string;

async function open(dir = "memory"): Promise<void> {
    db = await openDb({ pgliteDir: dir });
    svc = createServices(db);
}

beforeEach(async () => {
    home = join(root, String(++run));
    process.env.WIKI_FILES_DIR = join(home, "files");
    await open();
    await addPage();
});

afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.WIKI_STORAGE_RESERVE_BYTES;
    await db.close();
});

afterAll(() => {
    process.env.WIKI_FILES_DIR = inherited;
    rmSync(root, { recursive: true, force: true });
});

async function addPage(): Promise<void> {
    const id = newId();
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, 'admin@files.test', 'Адмін', $2, TRUE)", [id, await hashPassword("admin-pass-123")]);
    admin = { type: "user", id, name: "Адмін", email: "admin@files.test", isAdmin: true };
    const space = await svc.createSpace(admin, { key: "files", name: "Файли" });
    pageId = (await svc.createPage(admin, { spaceId: space.id, parentId: null, title: "Сторінка", contentMd: "Текст" })).id;
}

const upload = (text: string) => svc.uploadAttachment(admin, pageId, { fileName: "f.txt", mimeType: "text/plain", data: Buffer.from(text) });
const read = async (id: string): Promise<string> => Buffer.from((await svc.getAttachment(admin, id)).data).toString();

/** A file the way versions before the folder kept it: the bytes in the database only. */
async function uploadToDatabase(text: string): Promise<{ id: string; hash: string }> {
    const { id } = await upload(text);
    const hash = hashOf(Buffer.from(text));
    await db.query("UPDATE attachment_blobs SET data = $2 WHERE sha256 = $1", [hash, Buffer.from(text)]);
    rmSync(filePath(hash));
    return { id, hash };
}

describe("a stored file", () => {
    it("is on disk once under its checksum, with no bytes in the database", async () => {
        const [a, b] = [await upload("Однаковий вміст"), await upload("Однаковий вміст")];
        const hash = hashOf(Buffer.from("Однаковий вміст"));
        expect(readFileSync(filePath(hash), "utf8")).toBe("Однаковий вміст");
        expect(readdirSync(dirname(filePath(hash)))).toEqual([hash]);
        expect(await db.query("SELECT sha256, data, size_bytes FROM attachment_blobs")).toEqual([{ sha256: hash, data: null, size_bytes: 29 }]);
        expect([await read(a.id), await read(b.id)]).toEqual(["Однаковий вміст", "Однаковий вміст"]);
        expect(await storageUsage(db)).toMatchObject({ bytes: 29, blobs: 1, free: expect.any(Number) });
    });

    it("replaces a damaged copy when the same file is attached again", async () => {
        const { id } = await upload("Цілий файл");
        const hash = hashOf(Buffer.from("Цілий файл"));
        writeFileSync(filePath(hash), "Битий файл");
        expect(await isIntact(hash)).toBe(false);
        await upload("Цілий файл");
        expect(await read(id)).toBe("Цілий файл");
    });

    it("is refused while the disk still has room for the database", async () => {
        process.env.WIKI_STORAGE_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
        await expect(upload("Не влізе")).rejects.toMatchObject({ status: 507, code: "storage_full" });
        expect(await svc.listAttachments(admin, pageId)).toEqual([]);
        expect(await db.query("SELECT 1 FROM attachment_blobs")).toEqual([]);
        process.env.WIKI_STORAGE_RESERVE_BYTES = "0";
        await upload("Не влізе");
    });

    it("answers as missing, and says so in the log, when it is gone from the disk", async () => {
        const { id } = await upload("Зникне");
        rmSync(filePath(hashOf(Buffer.from("Зникне"))));
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        await expect(svc.getAttachment(admin, id)).rejects.toMatchObject({ status: 404 });
        expect(log).toHaveBeenCalledWith(expect.stringContaining("немає файлу"));
    });
});

describe("a download", () => {
    let app: FastifyInstance;
    const get = async (id: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
        app.inject({ method, url: `/api/attachments/${id}`, headers: { cookie: `${SESSION_COOKIE}=${await createSession(db, admin.id)}`, ...headers } });

    beforeEach(async () => {
        app = await buildApp({ db, services: svc });
    });
    afterEach(() => app.close());

    it("gives the whole file, a part of it, or nothing when the browser has it", async () => {
        const { id } = await upload("0123456789");
        const whole = await get(id);
        expect([whole.statusCode, whole.body, whole.headers["accept-ranges"], whole.headers["content-length"]]).toEqual([200, "0123456789", "bytes", "10"]);
        expect(whole.headers["content-type"]).toBe("text/plain; charset=utf-8");
        const part = await get(id, { range: "bytes=2-5" });
        expect([part.statusCode, part.body, part.headers["content-range"]]).toEqual([206, "2345", "bytes 2-5/10"]);
        expect((await get(id, { range: "bytes=-3" })).body).toBe("789");
        const known = await get(id, { "if-none-match": String(whole.headers.etag) });
        expect([known.statusCode, known.body]).toEqual([304, ""]);
        const head = await get(id, {}, "HEAD");
        expect([head.statusCode, head.body, head.headers["content-length"]]).toEqual([200, "", "10"]);
    });

    it("refuses a part beyond the end, and asks for access before anything else", async () => {
        const { id } = await upload("0123456789");
        const beyond = await get(id, { range: "bytes=50-60" });
        expect([beyond.statusCode, beyond.headers["content-range"], beyond.json().error]).toEqual([416, "bytes */10", expect.anything()]);
        expect(beyond.headers["cache-control"]).not.toBe("private, max-age=3600");
        expect((await app.inject({ url: `/api/attachments/${id}`, headers: { range: "bytes=0-1" } })).statusCode).toBe(401);
    });
});

describe("files kept in the database by earlier versions", () => {
    it("open before they are moved without a write to the disk, and are moved whole", async () => {
        const first = await uploadToDatabase("Перший");
        const second = await uploadToDatabase("Другий");
        expect(await read(first.id)).toBe("Перший");
        expect(existsSync(filePath(first.hash))).toBe(false);
        const app = await buildApp({ db, services: svc });
        const answer = await app.inject({ url: `/api/attachments/${first.id}`, headers: { cookie: `${SESSION_COOKIE}=${await createSession(db, admin.id)}` } });
        await app.close();
        expect([answer.statusCode, answer.body, answer.headers["content-type"]]).toEqual([200, "Перший", "text/plain; charset=utf-8"]);
        expect(await moveFilesToDisk(db)).toBe(2);
        expect(await db.query("SELECT 1 FROM attachment_blobs WHERE data IS NOT NULL")).toEqual([]);
        expect(await isIntact(second.hash)).toBe(true);
        expect([await read(first.id), await read(second.id)]).toEqual(["Перший", "Другий"]);
        expect(await moveFilesToDisk(db)).toBe(0);
    });

    it("stay in the database when the disk has no room", async () => {
        const { hash } = await uploadToDatabase("Лишиться");
        process.env.WIKI_STORAGE_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
        await expect(moveFilesToDisk(db)).rejects.toMatchObject({ status: 507 });
        expect(await db.one("SELECT data IS NOT NULL AS kept FROM attachment_blobs WHERE sha256 = $1", [hash])).toEqual({ kept: true });
    });

    it("count towards the size before the move and keep it after", async () => {
        await db.close();
        const dir = join(home, "pglite");
        await open(dir);
        const data = Buffer.from("Старий рядок");
        await db.query("DROP TABLE attachment_blobs");
        await db.query("CREATE TABLE attachment_blobs (sha256 TEXT PRIMARY KEY, data BYTEA NOT NULL, CHECK (sha256=encode(sha256(data),'hex')))");
        await db.query("INSERT INTO attachment_blobs VALUES ($1, $2)", [hashOf(data), data]);
        await db.close();
        await open(dir);
        expect((await storageUsage(db)).bytes).toBe(data.length);
        // The server of the earlier version still runs while the table is brought up to date.
        const late = Buffer.from("Пізній файл");
        await db.query("INSERT INTO attachment_blobs VALUES ($1, $2) ON CONFLICT DO NOTHING", [hashOf(late), late]);
        expect(await moveFilesToDisk(db)).toBe(2);
        expect(await db.query("SELECT size_bytes FROM attachment_blobs ORDER BY size_bytes")).toEqual([late, data].map((file) => ({ size_bytes: file.length })).sort((a, b) => a.size_bytes - b.size_bytes));
        expect(readFileSync(filePath(hashOf(data)))).toEqual(data);
    });

    it("come back from the oldest table, also when only the name of the file is known", async () => {
        await db.close();
        const dir = join(home, "pglite");
        await open(dir);
        await addPage();
        const ids = [(await upload("Дуже старий")).id, (await upload("Дуже старий")).id];
        const data = Buffer.from("Дуже старий");
        await db.query("UPDATE attachments SET data = $1", [data]);
        rmSync(filePath(hashOf(data)));
        await db.close();
        await open(dir);
        expect(await db.query("SELECT 1 FROM attachments WHERE octet_length(data) > 0")).toEqual([]);
        expect(await Promise.all(ids.map(read))).toEqual(["Дуже старий", "Дуже старий"]);
        expect(await moveFilesToDisk(db)).toBe(1);
        expect(await isIntact(hashOf(data))).toBe(true);
    });

    it("leave no empty space behind once all are moved", async () => {
        const text = randomBytes(300_000).toString("base64");
        await uploadToDatabase(text);
        const size = async () => Number((await db.one("SELECT pg_total_relation_size('attachment_blobs') AS bytes"))!.bytes);
        const before = await size();
        expect(before).toBeGreaterThan(300_000);
        expect(await freeMovedSpace(db)).toBe(false);
        await moveFilesToDisk(db);
        expect(await freeMovedSpace(db)).toBe(true);
        expect(await size()).toBeLessThan(before / 4);
        expect(await freeMovedSpace(db)).toBe(false);
    });

    it("do not hold up the cleanup that makes room for them", async () => {
        await prepareFiles(db);
        await uploadToDatabase("Не переноситься");
        await svc.deleteAttachment(admin, (await upload("Зайвий")).id);
        const gone = filePath(hashOf(Buffer.from("Зайвий")));
        const old = new Date(Date.now() - 9 * DAY);
        await sweepFiles(db, { now: old });
        utimesSync(gone, old, old);
        process.env.WIKI_STORAGE_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        await new RetentionJob(db, settingsFor(db)).runOnce();
        expect(log).toHaveBeenCalledWith(expect.stringContaining("[retention]"), expect.stringContaining("закінчується місце"));
        expect(existsSync(gone)).toBe(false);
    });
});

describe("an unused file", () => {
    const after = (days: number) => ({ now: new Date(Date.now() + days * DAY) });
    const onDisk = (text: string) => existsSync(filePath(hashOf(Buffer.from(text))));

    it("goes a week after it was first seen unused; a used one never does", async () => {
        const gone = await upload("Непотрібний");
        await upload("Потрібний");
        await svc.deleteAttachment(admin, gone.id);
        const leftover = `${filePath(hashOf(Buffer.from("Потрібний")))}.1.tmp`;
        writeFileSync(leftover, "обірваний запис");
        expect(await sweepFiles(db)).toBe(0);
        expect(await sweepFiles(db, after(6))).toBe(0);
        expect(onDisk("Непотрібний")).toBe(true);
        expect(await sweepFiles(db, after(8))).toBe(2);
        expect([onDisk("Непотрібний"), onDisk("Потрібний"), existsSync(leftover)]).toEqual([false, true, false]);
    });

    it("counts its days again once it was used in between", async () => {
        await svc.deleteAttachment(admin, (await upload("Туди й назад")).id);
        await sweepFiles(db);
        const back = await upload("Туди й назад");
        await sweepFiles(db, after(3));
        await svc.deleteAttachment(admin, back.id);
        await sweepFiles(db, after(8));
        expect(onDisk("Туди й назад")).toBe(true);
    });

    it("counts its days from the last time it was attached, also between two passes", async () => {
        const now = Date.now();
        await svc.deleteAttachment(admin, (await upload("На хвилину")).id);
        await sweepFiles(db, { now: new Date(now - 8 * DAY) });
        utimesSync(filePath(hashOf(Buffer.from("На хвилину"))), new Date(now - 9 * DAY), new Date(now - 9 * DAY));
        await svc.deleteAttachment(admin, (await upload("На хвилину")).id);
        expect(await sweepFiles(db)).toBe(0);
        expect(onDisk("На хвилину")).toBe(true);
        expect(await sweepFiles(db, after(8))).toBe(1);
    });

    it("stays while two databases use the folder, and goes once one is left", async () => {
        await prepareFiles(db);
        const databases = join(process.env.WIKI_FILES_DIR!, "databases");
        const own = readdirSync(databases);
        await prepareFiles(db);
        expect(readdirSync(databases)).toEqual(own);
        await svc.deleteAttachment(admin, (await upload("Нічий")).id);
        await sweepFiles(db);
        const other = await openDb({ pgliteDir: "memory" });
        try {
            await prepareFiles(other);
        } finally {
            await other.close();
        }
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        expect(await sweepFiles(db, after(9))).toBe(0);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("кілька баз"));
        expect(onDisk("Нічий")).toBe(true);
        for (const name of readdirSync(databases)) if (!own.includes(name)) rmSync(join(databases, name));
        expect(await sweepFiles(db, after(9))).toBe(1);
    });
});

describe("the start", () => {
    it("makes the folder, and stops when it cannot be written to", async () => {
        const dir = process.env.WIKI_FILES_DIR!;
        await prepareFiles(db);
        expect(existsSync(dir)).toBe(true);
        writeFileSync(join(home, "taken"), "");
        process.env.WIKI_FILES_DIR = join(home, "taken", "files");
        await expect(prepareFiles(db)).rejects.toThrow(/WIKI_FILES_DIR/);
    });

    it.skipIf(process.getuid?.() === 0)("names a folder that is read-only", async () => {
        const dir = join(home, "readonly");
        mkdirSync(dir, { recursive: true });
        chmodSync(dir, 0o500);
        process.env.WIKI_FILES_DIR = dir;
        await expect(prepareFiles(db)).rejects.toThrow(dir);
    });

    it("warns about a folder without the files of the database", async () => {
        await upload("Десь є");
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        await prepareFiles(db);
        expect(log).not.toHaveBeenCalled();
        process.env.WIKI_FILES_DIR = join(home, "wrong");
        await prepareFiles(db);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("WIKI_FILES_DIR"));
    });
});

describe("a backup", { timeout: 60_000 }, () => {
    /** A wiki in a folder of its own, with one attached file, closed. */
    async function wikiOnDisk(): Promise<{ target: { kind: "pglite"; dir: string }; id: string; hash: string }> {
        await db.close();
        const dir = join(home, "source", "pglite");
        mkdirSync(dir, { recursive: true });
        await open(dir);
        await addPage();
        const { id } = await upload("Файл у бекапі");
        await db.close();
        return { target: { kind: "pglite", dir }, id, hash: hashOf(Buffer.from("Файл у бекапі")) };
    }
    const filesDir = () => join(home, "files");

    it("brings the files back next to those already there", async () => {
        const { target, id, hash } = await wikiOnDisk();
        writeFileSync(`${filePath(hash)}.1.tmp`, "обірваний запис");
        const out = join(home, "wiki.tar.gz");
        expect((await backup({ target, out, filesDir: filesDir() })).files).toEqual({ count: 1, damaged: 0, missing: 0 });
        const restored = join(home, "restored");
        const own = Buffer.from("Файл, який уже був");
        await saveFile(hashOf(own), own, restored);
        const dir = join(home, "target", "pglite");
        expect(await restore({ target: { kind: "pglite", dir }, in: out, filesDir: restored })).toMatchObject({ archive: "wikirazom-v3", files: { restored: 1, damaged: 0 } });
        process.env.WIKI_FILES_DIR = restored;
        await open(dir);
        expect(await read(id)).toBe("Файл у бекапі");
        expect(await isIntact(hashOf(own))).toBe(true);
    });

    it("keeps an earlier archive when it could not find the files", async () => {
        const { target } = await wikiOnDisk();
        const out = join(home, "a.tar.gz");
        await backup({ target, out, filesDir: filesDir() });
        const whole = readFileSync(out);
        expect(await backup({ target, out, filesDir: join(home, "wrong") })).toMatchObject({ path: `${out}.incomplete`, files: { count: 0, damaged: 0, missing: 1 } });
        expect(readFileSync(out)).toEqual(whole);
        await open();
    });

    it("does not lose the wiki over a damaged file, and leaves out the unused ones", async () => {
        await prepareFiles(db);
        const { target, hash } = await wikiOnDisk();
        const unused = Buffer.from("Нічий файл");
        await saveFile(hashOf(unused), unused);
        writeFileSync(filePath(hash), "Битий файл у бекапі");
        const made = await backup({ target, out: join(home, "b.tar.gz"), filesDir: filesDir() });
        expect(made).toMatchObject({ path: join(home, "b.tar.gz.incomplete"), files: { count: 1, damaged: 1, missing: 0 } });
        const dir = join(home, "target", "pglite");
        const restored = join(home, "restored");
        expect((await restore({ target: { kind: "pglite", dir }, in: made.path, filesDir: restored })).files).toEqual({ restored: 0, damaged: 1 });
        expect(existsSync(filePath(hash, restored))).toBe(false);
        await open(dir);
        expect(await db.one("SELECT title FROM pages")).toEqual({ title: "Сторінка" });
    });

    it("is refused whole when a file in it is unknown or lost", async () => {
        const { target, hash } = await wikiOnDisk();
        const out = join(home, "wiki.tar.gz");
        await backup({ target, out, filesDir: filesDir() });
        const entries = [...readTar(gunzipSync(readFileSync(out)))].map(([name, data]) => ({ name, data }));
        const name = `files/${hash.slice(0, 2)}/${hash}`;
        const refused = async (changed: { name: string; data: Buffer }[], message: RegExp) => {
            const file = join(home, "changed.tar.gz");
            writeFileSync(file, gzipSync(writeTar(changed)));
            const dir = join(home, "refused", "pglite");
            await expect(restore({ target: { kind: "pglite", dir }, in: file, filesDir: join(home, "refused", "files") })).rejects.toThrow(message);
            expect(existsSync(join(home, "refused"))).toBe(false);
        };
        await refused(entries.map((entry) => (entry.name === name ? { ...entry, name: `files/../${hash}` } : entry)), /Невідомий файл/);
        await refused(entries.filter((entry) => entry.name !== name), /файлів вікі 1, а в архіві 0/);
        await expect(restore({ target: { kind: "pglite", dir: join(home, "x", "pglite") }, in: out })).rejects.toThrow(/WIKI_FILES_DIR/);
        expect(basename(filePath(hash))).toBe(hash);
        await open();
    });
});
