/**
 * PGlite restore swaps the live directory with renames (see backup-lib.ts, restorePgliteData). When the rename that moves
 * the staged copy into place fails (on Windows an antivirus or indexer can hold a handle and make rename fail with EPERM or
 * EBUSY), the old database must come back and the staged copy must survive. The renames and removals are made to fail
 * through a pass-through wrapper around node:fs, switched on per test.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { backup, restore, type Target } from "../scripts/backup-lib.js";

const faults = vi.hoisted(() => ({
    rename: null as ((from: string, to: string) => boolean) | null,
    rm: null as ((path: string) => boolean) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    const renameSync = (from: string, to: string): void => {
        if (faults.rename?.(String(from), String(to))) {
            throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
        }
        actual.renameSync(from, to);
    };
    const rmSync = (path: string, options?: Parameters<typeof actual.rmSync>[1]): void => {
        if (faults.rm?.(String(path))) {
            throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), { code: "EBUSY" });
        }
        actual.rmSync(path, options);
    };
    return { ...actual, renameSync, rmSync };
});

const SENTINEL = "старі дані";
const SENTINEL_FILE = "sentinel.txt";
const pglite = (dir: string): Target => ({ kind: "pglite", dir });

/** A live database at dir with a marker file, the way the server would leave it. */
async function oldDatabase(dir: string): Promise<void> {
    mkdirSync(dirname(dir), { recursive: true });
    const db = await openDb({ pgliteDir: dir });
    await db.close();
    writeFileSync(join(dir, SENTINEL_FILE), SENTINEL);
}

/** Fails the move of the staged copy into the live path, the case the restore has to survive. */
const failFinalRename = (dir: string) => (from: string, to: string) => to === dir && from.includes(".restoring-");

describe("PGlite restore swap", () => {
    let root: string;
    let archive: string;

    beforeAll(async () => {
        root = mkdtempSync(join(tmpdir(), "wrz-swap-"));
        const src = join(root, "src", "pglite");
        mkdirSync(dirname(src), { recursive: true });
        const db = await openDb({ pgliteDir: src });
        await db.close();
        archive = join(root, "src.tar.gz");
        await backup({ target: pglite(src), out: archive });
    }, 180_000);

    afterEach(() => {
        faults.rename = null;
        faults.rm = null;
    });

    afterAll(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it("a failed final rename puts the old database back and keeps the staged copy", async () => {
        const dst = join(root, "rename-fails", "pglite");
        await oldDatabase(dst);
        faults.rename = failFinalRename(dst);

        const err = await restore({ target: pglite(dst), in: archive, force: true }).then(
            () => {
                throw new Error("restore unexpectedly succeeded");
            },
            (e: unknown) => e as Error,
        );
        const staged = `${dst}.restoring-${process.pid}`;
        expect(err.message).toMatch(/повернуто на місце/);
        expect(err.message).toContain(staged);
        expect(readFileSync(join(dst, SENTINEL_FILE), "utf8")).toBe(SENTINEL);
        expect(existsSync(`${dst}.previous`)).toBe(false);
        expect(existsSync(join(staged, "PG_VERSION"))).toBe(true);
    }, 180_000);

    it("a failed final rename with no old database writes nothing at the target and keeps the staged copy", async () => {
        const dst = join(root, "fresh", "pglite");
        faults.rename = failFinalRename(dst);

        await expect(restore({ target: pglite(dst), in: archive })).rejects.toThrow(/Відновлені дані лишилися в/);
        expect(existsSync(dst)).toBe(false);
        expect(existsSync(`${dst}.previous`)).toBe(false);
        expect(existsSync(join(`${dst}.restoring-${process.pid}`, "PG_VERSION"))).toBe(true);
    }, 180_000);

    it("a failed rollback names the parked copy, and the next restore refuses until it is handled", async () => {
        const dst = join(root, "rollback-fails", "pglite");
        const previous = `${dst}.previous`;
        await oldDatabase(dst);
        faults.rename = (from, to) => failFinalRename(dst)(from, to) || from === previous;

        const err = await restore({ target: pglite(dst), in: archive, force: true }).then(
            () => {
                throw new Error("restore unexpectedly succeeded");
            },
            (e: unknown) => e as Error,
        );
        expect(err.message).toContain(previous);
        expect(err.message).toMatch(/вручну/);
        expect(readFileSync(join(previous, SENTINEL_FILE), "utf8")).toBe(SENTINEL);
        expect(existsSync(dst)).toBe(false);

        faults.rename = null;
        await expect(restore({ target: pglite(dst), in: archive, force: true })).rejects.toThrow(/Залишився каталог/);
        expect(existsSync(dst)).toBe(false);
        rmSync(previous, { recursive: true, force: true });
        await restore({ target: pglite(dst), in: archive, force: true });
        expect(existsSync(join(dst, "PG_VERSION"))).toBe(true);
    }, 180_000);

    it("a successful swap replaces the old database and leaves no parked or staged copy", async () => {
        const dst = join(root, "swap-ok", "pglite");
        await oldDatabase(dst);

        await restore({ target: pglite(dst), in: archive, force: true });
        expect(existsSync(join(dst, SENTINEL_FILE))).toBe(false);
        expect(existsSync(join(dst, "PG_VERSION"))).toBe(true);
        expect(readdirSync(dirname(dst))).toEqual(["pglite"]);
    }, 180_000);

    it("a leftover parked copy from an interrupted swap blocks the restore, with or without --force, before anything is written", async () => {
        const dst = join(root, "leftover", "pglite");
        await oldDatabase(dst);
        mkdirSync(`${dst}.previous`, { recursive: true });
        writeFileSync(join(`${dst}.previous`, "left.txt"), "залишок");

        await expect(restore({ target: pglite(dst), in: archive, force: true })).rejects.toThrow(/Залишився каталог .*previous/);
        await expect(restore({ target: pglite(dst), in: archive })).rejects.toThrow(/Залишився каталог/);
        expect(readFileSync(join(dst, SENTINEL_FILE), "utf8")).toBe(SENTINEL);
        expect(existsSync(`${dst}.restoring-${process.pid}`)).toBe(false);
    }, 180_000);

    it("a failed cleanup of the parked copy does not fail the restore, and the next restore refuses until it is removed", async () => {
        const dst = join(root, "cleanup-fails", "pglite");
        const previous = `${dst}.previous`;
        await oldDatabase(dst);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            faults.rm = (path) => path === previous;

            const result = await restore({ target: pglite(dst), in: archive, force: true });
            expect(result.archive).toBe("wikirazom-v3");
            expect(warn).toHaveBeenCalledWith(expect.stringContaining(previous));
            expect(existsSync(join(dst, SENTINEL_FILE))).toBe(false);
            expect(existsSync(join(dst, "PG_VERSION"))).toBe(true);
            expect(existsSync(previous)).toBe(true);

            faults.rm = null;
            await expect(restore({ target: pglite(dst), in: archive, force: true })).rejects.toThrow(/Залишився каталог/);
            rmSync(previous, { recursive: true, force: true });
            await restore({ target: pglite(dst), in: archive, force: true });
            expect(existsSync(previous)).toBe(false);
        } finally {
            warn.mockRestore();
        }
    }, 180_000);
});
