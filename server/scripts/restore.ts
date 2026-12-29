/**
 * Restores a backup made by scripts/backup.ts into the configured database.
 *   npm run restore -w server -- --in <file> [--force]
 * Without DATABASE_URL: unpacks the .tar.gz into PGLITE_DIR. Stop the server first.
 * With DATABASE_URL: pg_restore --clean --if-exists (pg_restore from PATH or PG_BIN=<bin dir>).
 * A non-empty target is refused unless --force is given.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { filesDir } from "../src/files.js";
import { describeTarget, resolveStudioDir, resolveTarget, restore } from "./backup-lib.js";

const USAGE = `Використання: npm run restore -w server -- --in <файл> [--force]
  --in <файл>  бекап .tar.gz (PGlite) або .dump (PostgreSQL)
  --force      перезаписати непорожню базу; для PGlite спершу зупиніть сервер`;

async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            in: { type: "string" },
            force: { type: "boolean", default: false },
            help: { type: "boolean", short: "h" },
        },
        strict: true,
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    if (!values.in) {
        console.error(USAGE);
        process.exit(2);
    }
    if (!process.env.DATABASE_URL && !process.env.PGLITE_DIR && existsSync("data/pg19.enabled")) {
        throw new Error("Налаштовано PostgreSQL 19. Використовуйте scripts\\windows\\backup.cmd або явно задайте ціль для відновлення.");
    }
    const target = resolveTarget();
    console.log(`Ціль: ${describeTarget(target)}`);
    const studioDir = resolveStudioDir();
    const result = await restore({ target, in: values.in, force: values.force, pgBin: process.env.PG_BIN, studioDir, filesDir: filesDir() });
    console.log(`Відновлено (${result.format}, архів ${result.archive}) у: ${result.target}`);
    if (result.files.restored > 0) console.log(`Файли вікі відновлено у ${filesDir()}: ${result.files.restored}`);
    if (result.files.damaged > 0) {
        console.error(`Файли, пошкоджені ще до бекапу, не відновлено: ${result.files.damaged}`);
        process.exitCode = 1;
    }
    if (result.studio.restored) console.log(`Студія схем відновлена у ${studioDir}, вкладень: ${result.studio.files}`);
    else if (process.env.DATABASE_URL) console.log("Окремі файли Studio відсутні. Таблиці Studio, якщо вони були в дампі, відновлено разом із PostgreSQL.");
    else if (result.archive === "legacy") console.log("Старий формат бекапу: дані студії схем у ньому відсутні.");
    else console.log("У бекапі немає даних студії схем.");
}

main().catch((err) => {
    console.error("Відновлення не вдалося:", err instanceof Error ? err.message : err);
    process.exit(1);
});
