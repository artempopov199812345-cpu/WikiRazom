/**
 * Backup and restore for both database modes, plus the attached files and the diagram studio's data, in one archive.
 * The CLIs live in backup.ts and restore.ts; the test suite (test/backup.test.ts) imports this module directly.
 *
 * Archive format v3 (wikirazom-backup): gzip of a ustar tar with these entries:
 *   manifest.json                 format, version, time, database kind, studio contents
 *   db/pglite.tar.gz              PGlite dumpDataDir() (PGlite mode), or
 *   db/wikirazom.dump             pg_dump --format=custom (PostgreSQL mode)
 *   files/<ab>/<sha256>           attached files, those the dumped database names
 *   studio/studio.db              consistent snapshot of the studio database (VACUUM INTO)
 *   studio/webhooks.json          studio webhook settings, when present
 *   studio/settings.json          studio digest settings (schedule, channels), when present
 *   studio/files/...              studio attachments: every regular file under files/ (names ending in .tmp skipped)
 * Studio files are read from the studio data dir only under these names. Deliberately NOT included:
 * auth.json (studio accounts are managed by the wiki now) and its .bak / .corrupt-* copies, backups/
 * (the studio's own copies), any *.tmp file, audit.ndjson, the legacy db.json / journal.ndjson, and
 * studio.db-wal / studio.db-shm (their committed content is already inside the studio.db snapshot).
 * Older archives are still accepted by restore: v2, whose database holds the files, a bare PGlite gzip tar and a bare
 * pg_dump file. Restored files are added to the folder of files before the database, and nothing in it is replaced.
 *
 * Restore order and guarantees:
 *   1. Read and verify the whole archive: gzip, tar (checksums, no truncation, no duplicate names, no links or
 *      devices), manifest, database section, and every studio entry name. Only the temporary directory is written.
 *   2. Preflight both targets: PGlite directory or PostgreSQL emptiness; studio directory is a directory (or can be
 *      created inside a writable parent), is writable, and is empty or --force is given.
 *   3. Write the studio files to a staging directory next to the studio directory. A failure here leaves the
 *      database untouched.
 *   4. Підмінити файли Studio, зберігши попередні для відкату.
 *   5. Відновити PGlite через перейменування або PostgreSQL однією транзакцією.
 *   6. За помилки повернути файли Studio. Збій живлення під час заміни двох сховищ
 *      вимагає ручної перевірки обох каталогів. Відновлювати лише при зупиненій вікі.
 * PGlite operations refuse while server.pid in the parent directory names a live process (see assertNoRunningServer).
 * Studio snapshot: taken with SQLite's VACUUM INTO, so it is consistent even while the server is running.
 * PostgreSQL: pg_dump / pg_restore must be available (PATH or PG_BIN).
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, copyFileSync, openAsBlob } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { createGzip } from "node:zlib";
import { verifyStudioFile } from "./backup-studio.js";
import { FILES, hasChecksum, unpack, prefix, type StagedEntry } from "./backup-stream.js";
import { type TarEntry, tarHeader } from "./tar.js";
import { fileExists, filePath, isFileName, saveFile } from "../src/files.js";
import { PID_FILE, isHolderAlive, readPidFile } from "../src/stop-channel.js";

export type Target = { kind: "pglite"; dir: string } | { kind: "postgres"; url: string };
export type DbFormat = "pglite-tar.gz" | "pg-custom";

export const ARCHIVE_FORMAT = "wikirazom-backup";
export const ARCHIVE_VERSION = 3;
const MANIFEST = "manifest.json";
const MANIFEST_MAX_BYTES = 64 * 1024 ** 2;
const PG_DUMP_MAGIC = "PGDMP";
/** Studio files restored by name, directly inside the studio directory (attachments live under files/). */
const STUDIO_FILES = ["studio.db", "webhooks.json", "settings.json"];
/** Everything the studio's own files can leave behind that restore replaces, in addition to STUDIO_FILES. */
const STUDIO_REPLACED = ["studio.db", "studio.db-wal", "studio.db-shm", "webhooks.json", "settings.json", "files"];

export interface BackupResult {
    path: string;
    bytes: number;
    /** Database part of the archive. */
    format: DbFormat;
    archive: `wikirazom-v${number}`;
    /** Attached files in the archive, how many of them are damaged, and how many the database names that are not on disk. */
    files: { count: number; damaged: number; missing: number };
    studio: { included: boolean; files: number };
}

export interface RestoreResult {
    target: string;
    format: DbFormat;
    archive: `wikirazom-v${number}` | "legacy";
    /** Damaged ones were damaged before the backup and are left out. */
    files: { restored: number; damaged: number };
    studio: { restored: boolean; files: number };
}

/** Same resolution as openDb(): DATABASE_URL wins, otherwise the PGlite directory. */
export function resolveTarget(env: NodeJS.ProcessEnv = process.env): Target {
    if (env.DATABASE_URL) return { kind: "postgres", url: env.DATABASE_URL };
    const dir = env.PGLITE_DIR || "./data/pglite";
    if (dir === "memory") throw new Error("PGLITE_DIR=memory не можна бекапити: дані лише в пам’яті.");
    return { kind: "pglite", dir };
}

/** Where the diagram studio keeps its data (same default as the server). */
export function resolveStudioDir(env: NodeJS.ProcessEnv = process.env): string {
    return env.STUDIO_DATA_DIR || "./data/studio";
}

/** backups/wikirazom-YYYYMMDD-HHmmss.(tar.gz|dump), relative to the current directory. */
export function defaultBackupPath(target: Target, now: Date = new Date()): string {
    const p = (n: number): string => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
    return join("backups", `wikirazom-${stamp}.${target.kind === "pglite" ? "tar.gz" : "dump"}`);
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / 1024 / 1024).toFixed(2)} МБ`;
}

export function describeTarget(target: Target): string {
    return target.kind === "pglite" ? `PGlite, каталог ${resolve(target.dir)}` : "PostgreSQL (DATABASE_URL)";
}

/** Finds a PostgreSQL client tool. With dir (or PG_BIN) only that directory is checked; otherwise PATH. */
export function findPgBin(name: string, dir: string | undefined = process.env.PG_BIN): string {
    const exe = process.platform === "win32" ? `${name}.exe` : name;
    const dirs = dir ? [dir] : (process.env.PATH ?? "").split(delimiter).filter(Boolean);
    for (const d of dirs) {
        const candidate = join(d, exe);
        if (existsSync(candidate)) return candidate;
    }
    throw new Error(
        dir
            ? `Не знайдено ${exe} у каталозі ${dir} (PG_BIN).`
            : `Не знайдено ${exe}. Встановіть клієнтські утиліти PostgreSQL, додайте їх до PATH або вкажіть PG_BIN=<каталог з bin>.`,
    );
}

function errText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** The archive is damaged: nothing was restored and nothing was written. */
function damaged(detail: string): Error {
    return new Error(`Архів пошкоджено (${detail}). Нічого не відновлено.`);
}

/* ---------- backup ---------- */

type BackupPart = TarEntry | { name: string; path: string };

// Потокова передача дампа і вкладень без одночасного утримання tar та gzip в оперативній пам’яті.
async function* archiveParts(entries: BackupPart[], manifest: object, damagedFiles: string[]) {
    const studioSha256: Record<string, string> = {};
    for (const entry of entries) {
        const size = "data" in entry ? entry.data.length : statSync(entry.path).size;
        yield tarHeader(entry.name, size);
        const hash = hasChecksum(entry.name) ? createHash("sha256") : undefined;
        if ("data" in entry) {
            hash?.update(entry.data);
            yield entry.data;
        } else {
            let written = 0;
            for await (const chunk of createReadStream(entry.path)) {
                written += chunk.length;
                hash?.update(chunk);
                yield chunk;
            }
            if (written !== size) throw new Error("Файл змінився під час копіювання: " + entry.name);
        }
        const sha256 = hash?.digest("hex");
        if (entry.name.startsWith(FILES)) {
            if (sha256 !== basename(entry.name)) damagedFiles.push(entry.name);
        } else if (sha256) studioSha256[entry.name] = sha256;
        if (size % 512) yield Buffer.alloc(512 - size % 512);
    }
    // Маніфест пишемо останнім, щоб рахувати SHA-256 без повторного читання вкладень.
    const data = Buffer.from(JSON.stringify({ ...manifest, studioSha256 }));
    if (data.length > MANIFEST_MAX_BYTES) throw new Error("Завеликий manifest.json");
    yield tarHeader(MANIFEST, data.length);
    yield data;
    if (data.length % 512) yield Buffer.alloc(512 - data.length % 512);
    yield Buffer.alloc(1024);
}

export async function backup(opts: { target: Target; out: string; pgBin?: string; studioDir?: string | null; filesDir?: string | null }): Promise<BackupResult> {
    const out = resolve(opts.out);
    mkdirSync(dirname(out), { recursive: true });
    // The new archive is written beside the final path and renamed only after success, so a failed run
    // never touches an existing backup at `out` (it may be the only good copy).
    const tmp = `${out}.${process.pid}.${Date.now()}.partial`;
    const dumpFile = `${tmp}.dump`;
    try {
        const entries: BackupPart[] = [];
        let dbFormat: DbFormat;
        let named: string[];
        if (opts.target.kind === "pglite") {
            const dir = resolve(opts.target.dir);
            if (existsSync(dir) && !statSync(dir).isDirectory()) {
                throw new Error(`Каталог PGlite ${dir} є звичайним файлом, а не каталогом. Перевірте PGLITE_DIR.`);
            }
            if (!existsSync(join(dir, "PG_VERSION"))) throw new Error(`У каталозі ${dir} немає бази PGlite. Перевірте PGLITE_DIR.`);
            assertNoRunningServer(dir);
            const dump = await dumpPglite(dir);
            entries.push({ name: "db/pglite.tar.gz", data: Buffer.from(await dump.blob.arrayBuffer()) });
            named = dump.files;
            dbFormat = "pglite-tar.gz";
        } else {
            const bin = findPgBin("pg_dump", opts.pgBin);
            const { url } = opts.target;
            named = await withPostgres(url, async (query) => {
                // The dump and the list of files are of the same moment, whatever people do in the wiki meanwhile.
                await query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
                const snapshot = (await query("SELECT pg_export_snapshot() AS id")).rows[0].id;
                await run(bin, ["--format=custom", "--no-owner", "--no-acl", `--snapshot=${snapshot}`, "--file", dumpFile, "--dbname", url]);
                return filesOnDisk(query);
            });
            entries.push({ name: "db/wikirazom.dump", path: dumpFile });
            dbFormat = "pg-custom";
        }

        const files = opts.filesDir ? await collectFiles(resolve(opts.filesDir), named) : [];
        entries.push(...files);
        const studio = opts.studioDir ? await collectStudio(resolve(opts.studioDir)) : { entries: [], files: 0 };
        entries.push(...studio.entries);
        const manifest = {
            format: ARCHIVE_FORMAT,
            version: ARCHIVE_VERSION,
            createdAt: new Date().toISOString(),
            database: { kind: opts.target.kind === "pglite" ? "pglite" : "postgres", format: dbFormat },
            files: files.length,
            studio: { included: studio.entries.length > 0, files: studio.files },
        };

        const damagedFiles: string[] = [];
        await pipeline(archiveParts(entries, manifest, damagedFiles), createGzip({ level: 6 }), createWriteStream(tmp, { flags: "wx" }));
        const missing = named.length - files.length;
        // An archive without some of the files is kept, but not in place of an earlier one that may have them.
        const path = missing + damagedFiles.length > 0 ? `${out}.incomplete` : out;
        renameSync(tmp, path);
        return {
            path,
            bytes: statSync(path).size,
            format: dbFormat,
            archive: `wikirazom-v${ARCHIVE_VERSION}`,
            files: { count: files.length, damaged: damagedFiles.length, missing },
            studio: { included: manifest.studio.included, files: studio.files },
        };
    } catch (err) {
        if (existsSync(tmp)) unlinkSync(tmp);
        throw err;
    } finally {
        rmSync(dumpFile, { force: true });
    }
}

/** Those of the named files that are on disk, by the name each has in the archive. */
async function collectFiles(dir: string, named: string[]): Promise<{ name: string; path: string }[]> {
    const files: { name: string; path: string }[] = [];
    for (const hash of named) {
        const path = filePath(hash, dir);
        if (await fileExists(path)) files.push({ name: fileEntry(hash), path });
    }
    return files;
}

type Query = (sql: string) => Promise<{ rows: any[] }>;

/** The files a database expects on disk. Databases of earlier versions hold the bytes themselves, or have no such table. */
async function filesOnDisk(query: Query): Promise<string[]> {
    if (!(await query("SELECT to_regclass('attachment_blobs') AS name")).rows[0].name) return [];
    return (await query("SELECT sha256 FROM attachment_blobs WHERE data IS NULL")).rows.map((row) => row.sha256);
}

function isRegularFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** Studio part of a backup: see the list in the file header. */
async function collectStudio(dir: string): Promise<{ entries: BackupPart[]; files: number }> {
    const entries: BackupPart[] = [];
    let files = 0;
    if (existsSync(join(dir, "db.json")) || existsSync(join(dir, "journal.ndjson"))) {
        throw new Error("Studio містить JSON-сховище. Архів v2 підтримує лише SQLite. Спершу перевірте перенесення схем у SQLite.");
    }
    const db = join(dir, "studio.db");
    if (existsSync(db)) entries.push({ name: "studio/studio.db", data: await snapshotSqlite(db) });
    for (const name of ["webhooks.json", "settings.json"]) {
        const path = join(dir, name);
        if (isRegularFile(path)) entries.push({ name: `studio/${name}`, data: readFileSync(path) });
    }
    const attachments = join(dir, "files");
    if (existsSync(attachments)) {
        for (const rel of walkFiles(attachments)) {
            entries.push({ name: "studio/files/" + rel.split(sep).join("/"), path: join(attachments, rel) });
            files++;
        }
    }
    return { entries, files };
}

/** Recursive list of regular files under dir, relative to it. Temporary (*.tmp) files are skipped. */
function walkFiles(dir: string, prefix = ""): string[] {
    const out: string[] = [];
    for (const d of readdirSync(join(dir, prefix), { withFileTypes: true })) {
        const rel = join(prefix, d.name);
        if (d.isDirectory()) out.push(...walkFiles(dir, rel));
        else if (d.isFile() && !d.name.endsWith(".tmp")) out.push(rel);
    }
    return out;
}

/** VACUUM INTO writes a fully consistent copy, including changes still in the WAL. Source is not modified. */
async function snapshotSqlite(file: string): Promise<Buffer> {
    // node:sqlite is still marked experimental on current Node; its warning is noise for this use.
    const originalEmit = process.emitWarning;
    process.emitWarning = (() => undefined) as typeof process.emitWarning;
    let sqlite: typeof import("node:sqlite");
    try {
        sqlite = await import("node:sqlite");
    } finally {
        process.emitWarning = originalEmit;
    }
    const tmpFile = join(tmpdir(), `wrz-studio-${process.pid}-${Date.now()}.db`);
    const db = new sqlite.DatabaseSync(file);
    try {
        db.exec(`VACUUM INTO '${tmpFile.split(sep).join("/").replace(/'/g, "''")}'`);
    } finally {
        db.close();
    }
    try {
        return readFileSync(tmpFile);
    } finally {
        rmSync(tmpFile, { force: true });
    }
}

/* ---------- restore ---------- */

interface RestoreOpts {
    target: Target;
    in: string;
    force?: boolean;
    pgBin?: string;
    studioDir?: string | null;
    filesDir?: string | null;
}

export async function restore(opts: RestoreOpts): Promise<RestoreResult> {
    const input = resolve(opts.in);
    if (!existsSync(input)) throw new Error(`Файл бекапу не знайдено: ${input}`);
    const head = prefix(input);
    if (head.toString("latin1") === PG_DUMP_MAGIC) return restoreLegacyPostgres(opts, input);
    if (head[0] !== 0x1f || head[1] !== 0x8b) throw new Error("Невідомий формат бекапу: очікується .tar.gz або pg_dump --format=custom (.dump).");

    const temp = mkdtempSync(join(tmpdir(), "wrz-restore-"));
    try {
        const entries = await checkedUnpack(input, temp);
        if (entries.has(MANIFEST)) return await restoreArchive(entries, opts);
        if (entries.has("db/wikirazom.dump") || entries.has("db/pglite.tar.gz")) throw damaged("відсутній manifest.json");
        return await restoreLegacyPglite(opts, input);
    } finally {
        try {
            rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
        } catch {
            console.warn(`Не вдалося прибрати тимчасові файли відновлення ${temp}.`);
        }
    }
}

async function checkedUnpack(input: string, dir?: string) {
    try {
        return await unpack(input, dir);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOSPC") throw new Error("Недостатньо місця для розпакування архіву");
        throw damaged(errText(err));
    }
}

async function restoreArchive(entries: Map<string, StagedEntry>, opts: RestoreOpts): Promise<RestoreResult> {
    const meta = entries.get(MANIFEST)!;
    if (meta.size > MANIFEST_MAX_BYTES) throw damaged("Завеликий manifest.json");
    const manifest = parseManifest(readFileSync(meta.path));
    const kind = manifest.database.kind;
    if (kind !== opts.target.kind) {
        throw new Error(
            `Бекап зроблено для ${kind === "pglite" ? "PGlite" : "PostgreSQL"}, а налаштовано інше сховище: відновлення між різними базами не підтримується.`,
        );
    }
    const studio = studioPlan(entries, manifest);
    const files = filesPlan(entries, manifest);
    const intact = files.filter((file) => file.intact);
    const dbEntry = kind === "pglite" ? "db/pglite.tar.gz" : "db/wikirazom.dump";
    const dbData = entries.get(dbEntry);
    if (!dbData) throw damaged(`у бекапі немає ${dbEntry}`);
    if (kind === "pglite") {
        await checkedUnpack(dbData.path);
    } else if (prefix(dbData.path).toString("latin1") !== PG_DUMP_MAGIC) {
        throw damaged(`${dbEntry} не є дампом pg_dump`);
    }

    if (studio && !opts.studioDir) {
        throw new Error("Бекап містить дані студії схем, але каталог студії не задано (STUDIO_DATA_DIR).");
    }
    if (files.length > 0 && !opts.filesDir) throw new Error("Бекап містить файли вікі, але теку для них не задано (WIKI_FILES_DIR).");

    // Preflight: every target is checked before the first byte is written.
    if (opts.target.kind === "pglite") {
        assertPgliteFree(resolve(opts.target.dir), opts.force);
    } else if (!(await pgIsEmpty(opts.target.url)) && !opts.force) {
        throw new Error("База PostgreSQL не порожня. Щоб перезаписати її, додайте --force (pg_restore --clean --if-exists; об'єкти, яких немає в бекапі, лишаються).");
    }
    const studioDir = studio ? resolve(opts.studioDir!) : null;
    if (studio && studioDir) assertStudioFree(studioDir, opts.force);
    const filesDir = files.length > 0 ? resolve(opts.filesDir!) : null;
    if (filesDir) {
        assertDirUsable(filesDir, "Тека файлів");
        // Before the database, so that it never names a file that is not there. Should it fail, these are unused files at most.
        for (const { hash, path } of intact) await saveFile(hash, readFileSync(path), filesDir);
    }

    // The studio is prepared first: if that fails, the database has not been touched.
    const staging = studio && studioDir ? await stageStudio(studioDir, studio.files) : null;
    if (staging && kind === "pglite" && existsSync(join(staging, "studio.db"))) {
        try {
            await verifySqliteFiles(staging);
        } catch (err) {
            cleanupStudio(staging);
            throw err;
        }
    }
    const rollback = staging && studioDir ? installStudio(studioDir, staging) : undefined;
    try {
        if (opts.target.kind === "pglite") {
            await restorePgliteData(resolve(opts.target.dir), dbData.path);
        } else {
            await restorePostgresDump(opts.target.url, dbData.path, opts.pgBin);
        }
    } catch (err) {
        rollback?.();
        if (staging) cleanupStudio(staging);
        throw err;
    }
    if (staging) cleanupStudio(staging);
    return {
        target: describeTarget(opts.target),
        format: manifest.database.format,
        archive: `wikirazom-v${manifest.version}`,
        files: { restored: intact.length, damaged: files.length - intact.length },
        studio: { restored: studio !== null, files: studio?.attachments ?? 0 },
    };
}

async function verifySqliteFiles(dir: string) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(dir, "studio.db"), { readOnly: true });
    try {
        // Попередні схеми без колонки col не містять колекцій вкладень.
        if (!db.prepare("PRAGMA table_info(docs)").all().some((r) => r.name === "col")) return;
        for (const row of db.prepare("SELECT col,id,data FROM docs WHERE col LIKE 'projects/%/files'").iterate()) {
            verifyStudioFile(dir, String(row.col), String(row.id), JSON.parse(String(row.data)).size);
        }
    } finally {
        db.close();
    }
}

function parseManifest(data: Buffer): {
    version: number;
    /** Absent before v3: the database held the files. */
    files?: number;
    studioSha256?: Record<string, string>;
    database: { kind: "pglite" | "postgres"; format: DbFormat };
    studio: { included: boolean; files: number };
} {
    let m: any;
    try {
        m = JSON.parse(data.toString("utf8"));
    } catch {
        throw new Error("Пошкоджений manifest.json у бекапі.");
    }
    if (m?.format !== ARCHIVE_FORMAT || typeof m.version !== "number" || m.version > ARCHIVE_VERSION) {
        throw new Error(`Непідтримувана версія бекапу (${m?.format ?? "?"} v${m?.version ?? "?"}). Оновіть WikiRazom.`);
    }
    if (m.database?.kind !== "pglite" && m.database?.kind !== "postgres") throw new Error("У бекапі не вказано тип бази.");
    if (typeof m.studio?.included !== "boolean" || typeof m.studio?.files !== "number") {
        throw new Error("Пошкоджений manifest.json у бекапі: немає опису студії схем.");
    }
    return m;
}

const fileEntry = (hash: string): string => `${FILES}${hash.slice(0, 2)}/${hash}`;

/**
 * The attached files of an archive, checked against the manifest. The archive itself is whole by now, so a file that does not
 * match its name, which is its checksum, was damaged on the disk it came from: no reason to lose the rest.
 */
function filesPlan(entries: Map<string, StagedEntry>, manifest: ReturnType<typeof parseManifest>): { hash: string; path: string; intact: boolean }[] {
    const files = [...entries].filter(([name]) => name.startsWith(FILES)).map(([name, { path, sha256 }]) => {
        const hash = name.slice(name.lastIndexOf("/") + 1);
        if (!isFileName(hash) || name !== fileEntry(hash)) throw new Error(`Невідомий файл у бекапі: ${name}. Нічого не відновлено.`);
        return { hash, path, intact: sha256 === hash };
    });
    if (files.length !== (manifest.files ?? 0)) {
        throw new Error(`Архів несумісний: маніфест називає файлів вікі ${manifest.files ?? 0}, а в архіві ${files.length}. Нічого не відновлено.`);
    }
    return files;
}

/**
 * Studio entries of an archive, checked against the manifest. Returns null when the archive has no studio data.
 * The manifest and the entries must agree: a manifest that claims studio data without any entries is refused
 * (restoring only the database would be a silent partial restore).
 */
function studioPlan(
    entries: Map<string, StagedEntry>,
    manifest: ReturnType<typeof parseManifest>,
): { files: { rel: string; path: string }[]; attachments: number } | null {
    const studioEntries = [...entries].filter(([name]) => name.startsWith("studio/"));
    if (manifest.studio.included && studioEntries.length === 0) {
        throw new Error("Архів несумісний: маніфест каже, що дані студії схем включено, але записів studio/ в архіві немає. Нічого не відновлено.");
    }
    if (!manifest.studio.included && studioEntries.length > 0) {
        throw new Error("Архів несумісний: в архіві є записи студії схем, а маніфест каже, що їх немає. Нічого не відновлено.");
    }
    if (!manifest.studio.included) return null;
    const files = studioEntries.map(([name, data]) => {
        const rel = studioRelPath(name);
        const known = STUDIO_FILES.includes(rel) || (rel.startsWith("files/") && rel.length > "files/".length);
        if (!known) throw new Error(`Невідомий запис студії у бекапі: ${name}. Нічого не відновлено.`);
        if (rel.startsWith("files/") && manifest.studioSha256 !== undefined && manifest.studioSha256?.[name] !== data.sha256) {
            throw damaged(`контрольна сума вкладення Studio не збігається: ${rel}`);
        }
        return { rel, path: data.path };
    });
    const attachments = files.filter((f) => f.rel.startsWith("files/")).length;
    if (attachments !== manifest.studio.files) {
        throw new Error(`Архів несумісний: маніфест називає вкладень студії ${manifest.studio.files}, а в архіві ${attachments}. Нічого не відновлено.`);
    }
    return { files, attachments };
}

/**
 * Filesystem checks on a target directory that may not exist yet. It must be a directory (or be creatable
 * inside an existing directory) and writable. Runs in the preflight, before anything is written.
 */
function assertDirUsable(dir: string, label: string): void {
    let probe = dir;
    while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
    let st;
    try {
        st = statSync(probe);
    } catch (err) {
        throw new Error(`${label} ${dir} недоступний (${errText(err)}). Нічого не змінено.`);
    }
    if (!st.isDirectory()) {
        throw new Error(
            probe === dir
                ? `${label} ${dir} є звичайним файлом, а не каталогом. Вкажіть інший шлях; файл не змінено.`
                : `${label} ${dir} неможливо створити: ${probe} є файлом, а не каталогом. Нічого не змінено.`,
        );
    }
    try {
        accessSync(probe, constants.W_OK);
    } catch {
        throw new Error(`${label} ${dir} неможливо використати: немає права запису до ${probe}. Нічого не змінено.`);
    }
}

/**
 * PGlite does not stop a second process from opening a directory that a live server holds, and that can corrupt it
 * (a second open followed by an unclean stop left the directory unopenable in the verifier's experiment). The server writes
 * server.pid into the parent of its PGlite directory at startup and removes it after a clean shutdown (index.ts,
 * stop-channel.ts). A live process named there blocks. A pid file whose process is gone is left by a crash and does
 * not block. A pid file that cannot be read blocks, because the server may be writing it. Both backup and restore
 * call this before they write or open the directory.
 */
function assertNoRunningServer(dir: string): void {
    const dataDir = dirname(resolve(dir));
    let info: ReturnType<typeof readPidFile>;
    try {
        info = readPidFile(dataDir);
    } catch (err) {
        throw new Error(
            `Не вдалося перевірити, чи працює сервер (${errText(err)}). Якщо сервер не запущено, видаліть ${join(dataDir, PID_FILE)}. Нічого не змінено.`,
        );
    }
    if (info && isHolderAlive(info)) {
        throw new Error(
            `Сервер WikiRazom працює (pid ${info.pid}, ${join(dataDir, PID_FILE)}). Спершу зупиніть його (npm run stop) і повторіть: ` +
                "PGlite не можна бекапити або відновлювати, поки сервер використовує каталог. Нічого не змінено.",
        );
    }
}

/** Where the live PGlite directory is parked while a restore swaps the new one in. */
function pglitePreviousDir(dir: string): string {
    return `${dir}.previous`;
}

function assertPgliteFree(dir: string, force?: boolean): void {
    assertDirUsable(dir, "Каталог PGlite");
    assertNoRunningServer(dir);
    // Left by an interrupted swap (the old data may be only there) or by a failed cleanup. Refused until someone checks it.
    if (existsSync(pglitePreviousDir(dir))) {
        throw new Error(
            `Залишився каталог ${pglitePreviousDir(dir)} від попереднього відновлення. Перевірте його, перенесіть або видаліть вручну і повторіть. Нічого не змінено.`,
        );
    }
    const hasData = existsSync(dir) && readdirSync(dir).length > 0;
    if (hasData && !force) throw new Error(`Каталог ${dir} не порожній. Щоб перезаписати його, додайте --force (і спершу зупиніть сервер).`);
}

function assertStudioFree(dir: string, force?: boolean): void {
    assertDirUsable(dir, "Каталог студії");
    const occupied = [...STUDIO_FILES, "files"].some((name) => existsSync(join(dir, name)));
    if (occupied && !force) {
        throw new Error(`Каталог студії ${dir} уже містить дані. Щоб перезаписати їх, додайте --force (і спершу зупиніть сервер).`);
    }
}

/**
 * Writes the PGlite data from the archive. Loads into a sibling staging directory first, so a broken archive never touches
 * the live database. The live directory is then parked as <dir>.previous (renamed, not deleted), the staged copy is renamed
 * into place, and only after that is the parked copy removed. If the move into place fails, the parked copy is moved back
 * and the staged copy is kept, because the error names it.
 */
async function restorePgliteData(dir: string, path: string): Promise<void> {
    const staging = `${dir}.restoring-${process.pid}`;
    const previous = pglitePreviousDir(dir);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(dirname(dir), { recursive: true }); // before the load: PGlite creates its staging directory only inside an existing parent
    let parked = false;
    try {
        await loadPglite(staging, await openAsBlob(path));
        // Checked again right before the swap: a server may have started since the preflight.
        assertNoRunningServer(dir);
        if (existsSync(dir)) { // an empty directory, or --force was given
            try {
                renameSync(dir, previous);
            } catch (err) {
                throw new Error(`Не вдалося відкласти поточну базу ${dir} (${errText(err)}). Нічого не змінено.`);
            }
            parked = true;
        }
    } catch (err) {
        // Nothing was moved into place, so the staged copy is only a temporary.
        rmSync(staging, { recursive: true, force: true });
        throw err;
    }
    try {
        renameSync(staging, dir);
    } catch (err) {
        // The staged copy is kept: it holds the restored data, and the error names it.
        if (!parked) {
            throw new Error(`Не вдалося встановити відновлену базу у ${dir} (${errText(err)}). Відновлені дані лишилися в ${staging}.`);
        }
        try {
            renameSync(previous, dir);
        } catch (backErr) {
            throw new Error(
                `Не вдалося встановити відновлену базу у ${dir} (${errText(err)}), і стару базу не вдалося повернути з ${previous} (${errText(backErr)}). ` +
                    `Перенесіть ${previous} назад у ${dir} вручну. Відновлені дані лишилися в ${staging}.`,
            );
        }
        throw new Error(
            `Не вдалося встановити відновлену базу у ${dir} (${errText(err)}). Стару базу повернуто на місце, вона не змінена. Відновлені дані лишилися в ${staging}.`,
        );
    }
    if (parked) {
        // The new database is in place already. A failed cleanup must not fail the restore: the studio part follows it.
        // The leftover blocks the next restore (assertPgliteFree) until it is removed.
        try {
            rmSync(previous, { recursive: true, force: true });
        } catch (err) {
            console.warn(
                `Відновлено, але старий каталог ${previous} не вдалося видалити (${errText(err)}). Видаліть його вручну: наступне відновлення відмовиться, поки він існує.`,
            );
        }
    }
}

async function restorePostgresDump(url: string, file: string, pgBin?: string): Promise<void> {
    const bin = findPgBin("pg_restore", pgBin);
    await run(bin, ["--single-transaction", "--clean", "--if-exists", "--no-owner", "--no-acl", "--exit-on-error", "--dbname", url, file]);
}

/** Relative path inside the studio directory for an archive entry; rejects anything that could leave it. */
function studioRelPath(name: string): string {
    const rel = name.slice("studio/".length);
    const parts = rel.split("/");
    if (!name.startsWith("studio/") || !rel || parts.some((p) => p === "" || p === "." || p === "..") || isAbsolute(rel) || rel.includes("\\")) {
        throw new Error(`Небезпечний шлях у бекапі: ${name}`);
    }
    return rel;
}

/** Writes the studio files into a staging directory next to the studio directory. Nothing in the studio dir changes. */
async function stageStudio(dir: string, files: { rel: string; path: string }[]): Promise<string> {
    mkdirSync(dirname(dir), { recursive: true });
    const staging = mkdtempSync(`${dir}.restoring-`);
    try {
        for (const { rel, path } of files) {
            const dest = join(staging, ...rel.split("/"));
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(path, dest, constants.COPYFILE_EXCL);
        }
        return staging;
    } catch (err) {
        rmSync(staging, { recursive: true, force: true });
        throw err;
    }
}

function cleanupStudio(staging: string): void {
    try { rmSync(staging, { recursive: true, force: true }); }
    catch { console.warn(`Після відновлення залишився каталог ${staging}. Перевірте його вручну.`); }
}

/** Старі файли зберігаємо до успішного завершення транзакції відновлення. */
function installStudio(dir: string, staging: string): () => void {
    const previous = join(staging, "previous");
    const saved: string[] = [];
    const installed: string[] = [];
    const rollback = () => {
        try {
            for (const name of installed) renameSync(join(dir, name), join(staging, name));
            for (const name of saved) renameSync(join(previous, name), join(dir, name));
        } catch (err) {
            throw new Error(`Не вдалося повернути файли Studio. Збережіть обидва каталоги ${dir} та ${staging}. ${errText(err)}`);
        }
    };
    try {
        mkdirSync(dir, { recursive: true });
        mkdirSync(previous);
        for (const name of STUDIO_REPLACED) {
            if (!existsSync(join(dir, name))) continue;
            renameSync(join(dir, name), join(previous, name));
            saved.push(name);
        }
        for (const name of [...STUDIO_FILES, "files"]) {
            if (!existsSync(join(staging, name))) continue;
            renameSync(join(staging, name), join(dir, name));
            installed.push(name);
        }
        return rollback;
    } catch (err) {
        rollback();
        throw err;
    }
}

/* ---------- legacy archives (before format v2) ---------- */

async function restoreLegacyPglite(opts: { target: Target; force?: boolean }, input: string): Promise<RestoreResult> {
    if (opts.target.kind !== "pglite") {
        throw new Error("Це бекап PGlite (старий формат), а налаштовано PostgreSQL: відновлення між різними базами не підтримується.");
    }
    const dir = resolve(opts.target.dir);
    assertPgliteFree(dir, opts.force);
    await restorePgliteData(dir, input);
    return { target: dir, format: "pglite-tar.gz", archive: "legacy", files: { restored: 0, damaged: 0 }, studio: { restored: false, files: 0 } };
}

async function restoreLegacyPostgres(opts: { target: Target; force?: boolean; pgBin?: string }, input: string): Promise<RestoreResult> {
    if (opts.target.kind !== "postgres") {
        throw new Error("Це бекап PostgreSQL (старий формат), а налаштовано PGlite: відновлення між різними базами не підтримується.");
    }
    if (!(await pgIsEmpty(opts.target.url)) && !opts.force) {
        throw new Error("База PostgreSQL не порожня. Щоб перезаписати її, додайте --force (pg_restore --clean --if-exists; об'єкти, яких немає в бекапі, лишаються).");
    }
    await restorePostgresDump(opts.target.url, input, opts.pgBin);
    return { target: "PostgreSQL (DATABASE_URL)", format: "pg-custom", archive: "legacy", files: { restored: 0, damaged: 0 }, studio: { restored: false, files: 0 } };
}

/* ---------- shared helpers ---------- */

async function dumpPglite(dir: string): Promise<{ blob: Blob | File; files: string[] }> {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    const pg = new PGlite(dir, { extensions: { pg_trgm } });
    try {
        await pg.waitReady;
        await pg.exec("CHECKPOINT");
        const files = await filesOnDisk((sql) => pg.query<any>(sql));
        return { blob: await pg.dumpDataDir("gzip"), files };
    } finally {
        await pg.close();
    }
}

async function loadPglite(dir: string, blob: Blob): Promise<void> {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    // PGlite refuses to load over an existing database (PG_VERSION present); the staging dir is always new.
    const pg = new PGlite(dir, { loadDataDir: blob, extensions: { pg_trgm } });
    try {
        await pg.waitReady;
    } finally {
        await pg.close();
    }
}

async function withPostgres<T>(url: string, run: (query: Query) => Promise<T>): Promise<T> {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        return await run((sql) => client.query(sql));
    } finally {
        await client.end();
    }
}

const pgIsEmpty = (url: string): Promise<boolean> =>
    withPostgres(url, async (query) => {
        const { rows } = await query("SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')");
        return Number(rows[0]?.n ?? 0) === 0;
    });

/** Runs a PostgreSQL tool without a shell. stderr is kept for the error message; the URL is never printed. */
function run(cmd: string, args: string[]): Promise<void> {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) resolvePromise();
            else reject(new Error(`${basename(cmd)} завершився з кодом ${code}: ${stderr.trim()}`));
        });
    });
}
