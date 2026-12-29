import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

/**
 * Three projects. Correctness assertions (statuses, query counts, payload sizes, row counts) run in "unit" and
 * "unit-isolated", which is what `npm test` runs. Wall-clock, event-loop and heap budgets live only in test/perf-*.test.ts
 * and run in "perf", one file at a time, so other tests cannot load the machine while a budget is measured.
 * `npm run test:all` runs them all, in sequence.
 *
 * "unit" runs its files without isolation: a worker keeps the modules it has loaded (BlockNote, PGlite) for the next
 * file instead of loading them again, which saves most of the run's time. A file that replaces a module with vi.mock
 * needs a fresh module registry, or another file may already have loaded the real module; those files are found by
 * their text and run in "unit-isolated".
 */
if (!process.env.WIKI_FILES_DIR) {
    // Files attached in tests go to a folder of this run; the workers inherit the variable.
    const files = mkdtempSync(join(tmpdir(), "wrz-test-files-"));
    process.env.WIKI_FILES_DIR = files;
    process.on("exit", () => rmSync(files, { recursive: true, force: true }));
}

const PERF = "test/perf-*.test.ts";
const mocksModules = /\bvi\.(?:mock|doMock|unmock)\(/;
const isolated = readdirSync(new URL("./test", import.meta.url))
    .filter((name) => name.endsWith(".test.ts") && !name.startsWith("perf-"))
    .filter((name) => mocksModules.test(readFileSync(new URL(`./test/${name}`, import.meta.url), "utf8")))
    .map((name) => `test/${name}`);

export default defineConfig({
    test: {
        projects: [
            {
                test: {
                    name: "unit",
                    include: ["test/**/*.test.ts"],
                    exclude: [...configDefaults.exclude, PERF, ...isolated],
                    isolate: false,
                },
            },
            {
                test: {
                    name: "unit-isolated",
                    include: isolated,
                    exclude: [...configDefaults.exclude],
                },
            },
            {
                test: {
                    name: "perf",
                    include: [PERF],
                    exclude: [...configDefaults.exclude],
                    fileParallelism: false,
                    sequence: { concurrent: false },
                    testTimeout: 300_000,
                    hookTimeout: 300_000,
                },
            },
        ],
    },
});
