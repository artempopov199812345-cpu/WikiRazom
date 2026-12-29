/**
 * Creates a backup of the configured database.
 *   npm run backup -w server -- [--out <file>]
 * Without DATABASE_URL: PGlite directory (PGLITE_DIR) to .tar.gz. Stop the server first.
 * With DATABASE_URL: pg_dump --format=custom to .dump (pg_dump from PATH or PG_BIN=<bin dir>).
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { filesDir } from "../src/files.js";
import { backup, defaultBackupPath, describeTarget, formatBytes, resolveStudioDir, resolveTarget } from "./backup-lib.js";

const USAGE = `Використання: npm run backup -w server -- [--out <файл>]
  За замовчуванням: backups/wikirazom-YYYYMMDD-HHmmss.(tar.gz|dump) відносно поточного каталогу.
  PGlite (без DATABASE_URL): зупиніть сервер перед бекапом.
  PostgreSQL: потрібні pg_dump у PATH або PG_BIN=<каталог з bin>.`;

async function main(): Promise<void> {
    const { values } = parseArgs({
        options: { out: { type: "string" }, help: { type: "boolean", short: "h" } },
        strict: true,
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    if (!process.env.DATABASE_URL && !process.env.PGLITE_DIR && existsSync("data/pg19.enabled")) {
        throw new Error("Налаштовано PostgreSQL 19. Використовуйте scripts\\windows\\backup.cmd або явно задайте ціль для відновлення.");
    }
    const target = resolveTarget();
    const out = values.out ?? defaultBackupPath(target);
    console.log(`Джерело: ${describeTarget(target)}`);
    const studioDir = resolveStudioDir();
    console.log(`Студія схем: ${studioDir}`);
    const files = filesDir();
    console.log(`Файли вікі: ${files}`);
    const result = await backup({ target, out, pgBin: process.env.PG_BIN, studioDir, filesDir: files });
    if (result.files.missing + result.files.damaged > 0) {
        console.error(`У теці ${files} бракує файлів, які є в базі: ${result.files.missing}, пошкоджено: ${result.files.damaged}. Неповний архів збережено окремо: ${result.path}. Перевірте WIKI_FILES_DIR.`);
        process.exitCode = 1;
        return;
    }
    if(target.kind==="postgres" && process.env.WIKI_VERIFY_BACKUP!=="0"){
        const {verifyRestore}=await import("./verify-restore.js");
        await verifyRestore(result.path);
    }
    console.log(`Бекап створено: ${result.path}`);
    console.log(`Розмір: ${formatBytes(result.bytes)} (${result.format}, архів ${result.archive})`);
    console.log(`Файлів вікі: ${result.files.count}`);
    if (result.studio.included) console.log(`Студія схем: включено, вкладень: ${result.studio.files}`);
    else if (process.env.DATABASE_URL) console.log("Таблиці Studio входять у дамп PostgreSQL. Окремих файлів немає.");
    else console.log("Студія схем: даних немає, у бекап не включено");
}

main().catch((err) => {
    console.error("Бекап не вдався:", err instanceof Error ? err.message : err);
    process.exit(1);
});
