/** Which files the wiki has, and their quotas. The bytes are on disk (files.ts); docs/file-storage.md explains both. */
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FileContent } from "./contract.js";
import { type Db, newId } from "./db.js";
import { fileExists, filePath, filesDir, freeBytes, isIntact, isMissing, saveFile, storedNames } from "./files.js";
import { AppError, notFound } from "./types.js";

/** A file nothing refers to stays on disk this long: a backup or a restored database a few days older still finds it. */
export const UNUSED_FILE_DAYS = 7;
/** Left free on the disk: PostgreSQL stops when it cannot write. */
const DEFAULT_RESERVE = 1024 ** 3;
/** Size of a row of attachment_blobs. One an earlier version wrote has the bytes instead of size_bytes. */
const BLOB_SIZE = "coalesce(size_bytes, octet_length(data))";

function limit(name:string, fallback=0) {
    const n=Number(process.env[name] || fallback);
    if (!Number.isSafeInteger(n) || n<0) throw Error(name);
    return n;
}
export async function storageUsage(db:Db) {
    const rows=await db.query<{id:string;name:string;bytes:string;files:string}>(`
        SELECT s.id,s.name,coalesce(sum(a.size_bytes),0)::text bytes,count(a.id)::text files
        FROM spaces s LEFT JOIN pages p ON p.space_id=s.id
        LEFT JOIN attachments a ON a.page_id=p.id AND a.deleted_at IS NULL
        GROUP BY s.id,s.name ORDER BY s.name`);
    const totals=await db.one(`SELECT coalesce(sum(${BLOB_SIZE}),0) bytes,count(*) blobs FROM attachment_blobs`);
    return { free:await freeBytes().catch(()=>null), spaces:rows.map(r=>({...r,bytes:Number(r.bytes),files:Number(r.files)})),
        bytes:Number(totals!.bytes),blobs:Number(totals!.blobs),quota:limit("WIKI_STORAGE_BYTES"),spaceQuota:limit("WIKI_SPACE_BYTES") };
}
/** Серіалізація завантажень, копіювання і очищення, включно з паралельними процесами. */
export const lockBlobs=(t:Db)=>t.query("LOCK TABLE attachment_blobs IN SHARE ROW EXCLUSIVE MODE");
async function checkSpaceQuota(t:Db,spaceId:string,added:number) {
    const cap=limit("WIKI_SPACE_BYTES");
    if(!cap)return;
    const used=await t.one(`SELECT coalesce(sum(a.size_bytes),0) bytes FROM attachments a JOIN pages p ON p.id=a.page_id
        WHERE a.deleted_at IS NULL AND p.space_id=$1`,[spaceId]);
    if(Number(used!.bytes)+added>cap) throw new AppError(413,"quota","Перевищено квоту простору");
}
export async function storeBlob(t:Db,pageId:string,hash:string,data:Buffer) {
    await lockBlobs(t);
    await checkSpaceQuota(t,(await t.one<{space_id:string}>("SELECT space_id FROM pages WHERE id=$1",[pageId]))!.space_id,data.length);
    const inserted=await t.one("INSERT INTO attachment_blobs (sha256,size_bytes) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING sha256",[hash,data.length]);
    const total=limit("WIKI_STORAGE_BYTES");
    if(inserted && total && Number((await t.one(`SELECT sum(${BLOB_SIZE}) bytes FROM attachment_blobs`))!.bytes)>total)
        throw new AppError(413,"quota","Перевищено квоту сховища");
    // Before the commit and under the lock: a row never names a file that is not there, and sweepFiles waits.
    await writeToDisk(hash,data);
}
async function writeToDisk(hash: string, data: Uint8Array): Promise<void> {
    const full = () => new AppError(507, "storage_full", "На сервері закінчується місце для файлів. Зверніться до адміністратора");
    await mkdir(filesDir(), { recursive: true });
    const reserve = limit("WIKI_STORAGE_RESERVE_BYTES", DEFAULT_RESERVE);
    if (reserve && (await freeBytes()) - data.length < reserve) throw full();
    await saveFile(hash, data).catch((error: NodeJS.ErrnoException) => {
        throw error.code === "ENOSPC" || error.code === "EDQUOT" ? full() : error;
    });
}

/** The databases that use a folder of files, each by the name of an empty file. */
const databasesDir = (dir: string): string => join(dir, "databases");

async function registerDatabase(db: Db, dir: string): Promise<void> {
    const row = await db.one<{ value: string }>(
        "INSERT INTO settings (key, value) VALUES ('files.database', $1::jsonb) ON CONFLICT (key) DO UPDATE SET key = excluded.key RETURNING value",
        [JSON.stringify(newId())],
    );
    await mkdir(databasesDir(dir), { recursive: true });
    await writeFile(join(databasesDir(dir), row!.value), "");
}

/** Checks the folder of files when the server starts, so that a wrong path or volume shows at once. */
export async function prepareFiles(db: Db): Promise<void> {
    const dir = filesDir();
    try {
        await mkdir(dir, { recursive: true });
        await access(dir, constants.W_OK);
    } catch (error) {
        throw new Error(`Тека файлів ${dir} недоступна для запису (${(error as Error).message}). Перевірте WIKI_FILES_DIR і права на неї.`);
    }
    await registerDatabase(db, dir);
    const sample = await db.query<{ sha256: string }>("SELECT sha256 FROM attachment_blobs WHERE data IS NULL ORDER BY sha256 LIMIT 5");
    const found = await Promise.all(sample.map(({ sha256 }) => fileExists(filePath(sha256, dir))));
    if (sample.length > 0 && !found.includes(true)) console.error(`[files] у теці ${dir} немає файлів, які є в базі. Перевірте WIKI_FILES_DIR і том з файлами.`);
}

/** The bytes of a file, from the disk or, while they wait to be moved there, from the database. */
export async function storedFile(db: Db, hash: string): Promise<FileContent> {
    const path = filePath(hash);
    if (await fileExists(path)) return { path };
    const blob = await db.one<{ data: Uint8Array }>("SELECT data FROM attachment_blobs WHERE sha256 = $1 AND data IS NOT NULL", [hash]);
    if (blob) return { data: Buffer.from(blob.data) };
    // It may have been moved between the two looks.
    if (await fileExists(path)) return { path };
    console.error(`[files] немає файлу ${path}`);
    throw notFound("Вкладення не знайдено");
}

/** Moves the files that earlier versions kept in the database to disk. Each leaves the database once its copy reads back whole. */
export async function moveFilesToDisk(db: Db, stop: () => boolean = () => false): Promise<number> {
    let moved = 0;
    let last = "";
    while (!stop()) {
        // One at a time: memory holds one file, and an upload waits for no more than that.
        const hash = await db.tx(async (t) => {
            await lockBlobs(t);
            const blob = await t.one<{ sha256: string; data: Uint8Array }>(
                "SELECT sha256, data FROM attachment_blobs WHERE sha256 > $1 AND data IS NOT NULL ORDER BY sha256 LIMIT 1",
                [last],
            );
            if (!blob) return undefined;
            await writeToDisk(blob.sha256, blob.data);
            if (!(await isIntact(blob.sha256))) throw new Error(`Копія файлу ${blob.sha256} на диску пошкоджена`);
            await t.query("UPDATE attachment_blobs SET data = NULL, size_bytes = octet_length(data) WHERE sha256 = $1", [blob.sha256]);
            return blob.sha256;
        });
        if (hash === undefined) break;
        last = hash;
        moved++;
    }
    return moved;
}

/** Gives the disk the space of the bytes that were moved out of the database. True when there was any. */
export async function freeMovedSpace(db: Db): Promise<boolean> {
    const left = await db.one(`SELECT 1 FROM pg_class WHERE oid = 'attachment_blobs'::regclass AND pg_relation_size(reltoastrelid) > 0
        AND NOT EXISTS (SELECT 1 FROM attachment_blobs WHERE data IS NOT NULL)`);
    if (!left) return false;
    await db.tx(async (t) => {
        // Rewrites the table, quickly without the bytes, but alone. A backup in progress holds it: then the next pass tries again.
        await t.query("SET LOCAL lock_timeout = '2s'");
        await t.query("SET LOCAL statement_timeout = 0");
        await t.query("CLUSTER attachment_blobs USING attachment_blobs_pkey");
    });
    return true;
}

/**
 * Deletes the files nothing has referred to for UNUSED_FILE_DAYS. The days count from the pass that first saw the file unused,
 * kept in unused.json: after an older database is put back, the files it does not know stay for as long again. A file attached
 * and deleted between two passes is newer than that, by its own time (saveFile).
 */
export async function sweepFiles(db: Db, opts: { now?: Date; stop?: () => boolean } = {}): Promise<number> {
    const now = opts.now ?? new Date();
    const expired = now.getTime() - UNUSED_FILE_DAYS * 24 * 60 * 60 * 1000;
    const users = await readdir(databasesDir(filesDir())).catch((error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
    });
    if (users.length > 1) {
        console.error(`[files] теку ${filesDir()} використовують кілька баз, тому невикористані файли не видаляються. Якщо база лише одна, приберіть зайві імена з ${databasesDir(filesDir())}`);
        return 0;
    }
    const list = join(filesDir(), "unused.json");
    // Without a readable list the days start again.
    const known = await readFile(list, "utf8").then((text) => JSON.parse(text) as Record<string, string>).catch(() => undefined);
    const since: Record<string, string> = {};
    let removed = 0;
    for await (const { folder, names } of storedNames()) {
        if (opts.stop?.()) return removed;
        const unused = await unusedOf(db, names);
        for (const name of unused) since[name] = known?.[name] ?? now.toISOString();
        const old = unused.filter((name) => Date.parse(since[name]) < expired);
        if (old.length === 0) continue;
        await db.tx(async (t) => {
            // An upload of the same file finishes first, and then the file is in use.
            await lockBlobs(t);
            for (const name of await unusedOf(t, old)) {
                const path = join(folder, name);
                const file = await stat(path).catch(() => undefined);
                if (!file || file.mtimeMs >= expired) continue;
                await rm(path);
                delete since[name];
                removed++;
            }
        });
    }
    if (known || Object.keys(since).length > 0) await writeFile(list, JSON.stringify(since));
    return removed;
}

async function unusedOf(db: Db, names: string[]): Promise<string[]> {
    const used = await db.query<{ sha256: string }>("SELECT sha256 FROM attachment_blobs WHERE sha256 = ANY($1::text[])", [names]);
    const kept = new Set(used.map((row) => row.sha256));
    return names.filter((name) => !kept.has(name));
}
export async function collectBlobs(t:Db,hash?:string){
    await lockBlobs(t);
    await t.query(`DELETE FROM attachment_blobs b WHERE ${hash?"b.sha256=$1 AND ":""}
        NOT EXISTS (SELECT 1 FROM attachments a WHERE a.sha256=b.sha256 AND a.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM page_templates p, jsonb_array_elements(p.files) f WHERE f->>'sha256'=b.sha256)`,hash?[hash]:[]);
}
/** A file by its content hash, apart from the page it is attached to. */
export interface StoredFile { id:string; fileName:string; mimeType:string; sizeBytes:number; sha256:string; createdAt:string }
export type PageFile = StoredFile & { pageId:string };
/** Files by the page they are attached to, or by their own ids. Under lockBlobs none of them is deleted before the transaction ends. */
export async function filesOf(t:Db,key:"page_id"|"id",ids:string[]):Promise<PageFile[]> {
    const rows=await t.query(`SELECT id,page_id,file_name,mime_type,size_bytes,sha256,created_at FROM attachments
        WHERE ${key}=ANY($1::text[]) AND deleted_at IS NULL ORDER BY created_at,id`,[ids]);
    return rows.map(r=>({id:r.id,pageId:r.page_id,fileName:r.file_name,mimeType:r.mime_type,sizeBytes:Number(r.size_bytes),sha256:r.sha256,createdAt:new Date(r.created_at).toISOString()}));
}
/** Attaches files whose bytes are stored already, once they fit the quota of the space: every page shares one copy of the bytes. */
export async function attachStored(t:Db,spaceId:string,files:readonly PageFile[],by:{type:string;id:string}) {
    if(!files.length)return;
    await checkSpaceQuota(t,spaceId,files.reduce((sum,file)=>sum+file.sizeBytes,0));
    const column=(key:keyof PageFile)=>files.map(file=>file[key]);
    await t.query(`INSERT INTO attachments (id,page_id,file_name,mime_type,size_bytes,sha256,created_at,data,uploaded_by_type,uploaded_by_id)
        SELECT f.*,''::bytea,$8,$9 FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::int[],$6::text[],$7::timestamptz[]) f`,
        [column("id"),column("pageId"),column("fileName"),column("mimeType"),column("sizeBytes"),column("sha256"),column("createdAt"),by.type,by.id]);
}
