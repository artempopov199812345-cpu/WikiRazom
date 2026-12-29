/**
 * Bytes of attached files on disk: <folder>/<first two hex digits>/<SHA-256>. The database says which files there are and
 * whose they are (storage.ts). A stored file never changes, so equal ones take the space of one, and a backup of the
 * folder has only new files to copy.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, open, readdir, rename, rm, statfs, utimes } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { dataDirFromEnv } from "./stop-channel.js";

/** WIKI_FILES_DIR, or "files" in the data directory. */
export const filesDir = (env: NodeJS.ProcessEnv = process.env): string => resolve(env.WIKI_FILES_DIR?.trim() || join(dataDirFromEnv(env), "files"));

export const isFileName = (name: string): boolean => /^[0-9a-f]{64}$/.test(name);

export const filePath = (hash: string, dir = filesDir()): string => join(dir, hash.slice(0, 2), hash);

export const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

export const fileExists = (path: string): Promise<boolean> =>
    access(path).then(
        () => true,
        () => false,
    );

/** True when the file is there and its content is what its name says. */
export async function isIntact(hash: string, dir = filesDir()): Promise<boolean> {
    const digest = createHash("sha256");
    try {
        await pipeline(createReadStream(filePath(hash, dir)), digest);
    } catch (error) {
        if (isMissing(error)) return false;
        throw error;
    }
    return digest.digest("hex") === hash;
}

/**
 * Writes a file so that it is either whole under its name or not there, also after a power cut. A damaged one is replaced;
 * a whole one only gets the current time, which says when the file was last attached.
 */
export async function saveFile(hash: string, data: Uint8Array, dir = filesDir()): Promise<void> {
    const path = filePath(hash, dir);
    if (await isIntact(hash, dir)) return utimes(path, new Date(), new Date());
    const temporary = `${path}.${randomUUID()}.tmp`;
    if (await mkdir(dirname(path), { recursive: true })) await flushFolder(dir);
    try {
        const file = await open(temporary, "wx");
        try {
            await file.writeFile(data);
            await file.sync();
        } finally {
            await file.close();
        }
        await rename(temporary, path);
    } catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
    await flushFolder(dirname(path));
}

/** Makes a new name in a folder survive a power cut. Windows does not open folders and writes names through by itself. */
async function flushFolder(path: string): Promise<void> {
    if (process.platform === "win32") return;
    const folder = await open(path, "r");
    try {
        await folder.sync();
    } finally {
        await folder.close();
    }
}

/** Names in each subfolder: files, and leftovers of writes that were cut off. */
export async function* storedNames(dir = filesDir()): AsyncGenerator<{ folder: string; names: string[] }> {
    const folders = await readdir(dir).catch((error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
    });
    for (const name of folders.filter((folder) => /^[0-9a-f]{2}$/.test(folder)).sort()) yield { folder: join(dir, name), names: await readdir(join(dir, name)) };
}

export async function freeBytes(dir = filesDir()): Promise<number> {
    const { bavail, bsize } = await statfs(dir);
    return bavail * bsize;
}
