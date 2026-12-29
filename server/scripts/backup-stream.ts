import { createHash, type Hash } from "node:crypto";
import { closeSync, createReadStream, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { parseTarHeader } from "./tar.js";

/** Attached files in an archive: files/<ab>/<sha256>. */
export const FILES = "files/";

/** Entries of an archive that are checked one by one. */
export const hasChecksum = (name: string): boolean => name.startsWith("studio/files/") || name.startsWith(FILES);

export type StagedEntry = { path: string; size: number; sha256?: string };

export function prefix(path: string): Buffer {
    const fd = openSync(path, "r");
    try {
        const bytes = Buffer.alloc(5);
        readSync(fd, bytes);
        return bytes;
    } finally {
        closeSync(fd);
    }
}

/**
 * Кожному файлу даємо номер у приватному тимчасовому каталозі. Ім'я з архіву
 * лишається ключем мапи. Без каталогу перевіряємо тільки структуру tar.
 * Не виділяємо пам'ять за розміром з заголовка і дочитуємо gzip до кінця для CRC.
 */
export async function unpack(input: string, dir?: string): Promise<Map<string, StagedEntry>> {
    const out = new Map<string, StagedEntry>();
    const header = Buffer.alloc(512);
    let filled = 0, remaining = 0, padding = 0;
    let ended = false;
    let fd: number | undefined;
    let hash: Hash | undefined;
    let current: StagedEntry | undefined;

    function finish() {
        if (fd !== undefined) {
            closeSync(fd);
            fd = undefined;
        }
        if (hash && current) current.sha256 = hash.digest("hex");
        hash = undefined;
        current = undefined;
    }

    try {
        await pipeline(createReadStream(input), createGunzip({ chunkSize: 128 * 1024 }), async (source) => {
            for await (const chunk of source) {
                let offset = 0;
                while (offset < chunk.length && !ended) {
                    if (remaining) {
                        const n = Math.min(chunk.length - offset, remaining);
                        const part = chunk.subarray(offset, offset + n);
                        if (fd !== undefined) {
                            let done = 0;
                            while (done < n) {
                                const written = writeSync(fd, part, done, n - done);
                                if (!written) throw new Error("Не вдалося записати файл архіву");
                                done += written;
                            }
                        }
                        hash?.update(part);
                        offset += n;
                        remaining -= n;
                        if (!remaining) finish();
                    } else if (padding) {
                        const n = Math.min(padding, chunk.length - offset);
                        offset += n;
                        padding -= n;
                    } else {
                        const n = Math.min(512 - filled, chunk.length - offset);
                        chunk.copy(header, filled, offset, offset + n);
                        offset += n;
                        filled += n;
                        if (filled < 512) continue;
                        filled = 0;
                        if (header.every((b) => b === 0)) {
                            ended = true;
                            break;
                        }
                        const { name, size, directory } = parseTarHeader(header);
                        remaining = size;
                        padding = (512 - size % 512) % 512;
                        if (directory) continue;
                        if (out.has(name)) throw new Error(`Повторний запис у архіві: ${name}`);
                        current = { path: dir ? join(dir, String(out.size)) : "", size };
                        out.set(name, current);
                        if (dir) {
                            fd = openSync(current.path, "wx", 0o600);
                            if (hasChecksum(name)) hash = createHash("sha256");
                        }
                        if (!size) finish();
                    }
                }
            }
        });
        if (!ended) throw new Error("Архів обірвано: відсутній кінець архіву");
        return out;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}
