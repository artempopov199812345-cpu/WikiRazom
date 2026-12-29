/**
 * Confluence import into this wiki's database (docs/import-confluence.md, "Running it"):
 *   CONFLUENCE_USER=… CONFLUENCE_PASSWORD=… npm run import:confluence -w server -- \
 *     --url https://confluence.example.com --as admin@example.com --space DOCS [--dry-run --out ./preview]
 * Credentials come only from the environment: CONFLUENCE_USER with CONFLUENCE_PASSWORD (Basic; a Cloud API token goes in
 * CONFLUENCE_PASSWORD) or CONFLUENCE_TOKEN (Bearer, a Data Center personal access token). They are never printed.
 * With PGlite the server must be stopped, as for setup and backup: one process per data directory.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { type ConfluenceAuth, ConfluenceClient } from "../src/import/confluence/client.js";
import { ConfluenceArchive } from "../src/import/confluence/archive.js";
import { ConfluenceDirectory } from "../src/import/confluence/directory.js";
import { importConfluence, type ImportSelection, type ImportSummary, type PagePreview, type PageReport } from "../src/import/confluence/run.js";
import type { UserPolicy } from "../src/import/confluence/principals.js";
import { adminActor, withToolDb } from "../src/tool-db.js";

const USAGE = `Використання: npm run import:confluence -w server -- --url <адреса Confluence> --as <email адміністратора>
  --space KEY ...         імпортувати простори повністю
  --pages FILE            лише сторінки з файлу (id по одному в рядку) та їхні предки
  --cql "..."             сторінки, які повертає CQL-запит, та їхні предки
  --target KEY=key ...    ключ простору у вікі (типово ключ Confluence без недозволених символів)
  --dry-run               прочитати й перетворити, нічого не записувати
  --out DIR               з --dry-run: перетворені сторінки як файли Markdown
  --report FILE           звіт JSON Lines, рядок на сторінку
  --source-note           на початку сторінки примітка з посиланням на оригінал
  --recreate-deleted      створити знову сторінки, видалені у вікі після попереднього імпорту
  --reconvert             перетворити знову сторінки, не змінені ні в Confluence, ні у вікі (після покращення перетворення)
  --retry-refused         спробувати знову файли, які вікі відхилила раніше (наприклад, після дозволу типу)
  --permissions           перенести права просторів і обмеження сторінок
  --users existing|create з --permissions: людей без облікового запису лише показати у звіті (типово) або створити
  --user-map FILE         CSV «користувач Confluence,email» для Confluence, що не показує пошту
  --directory FILE        вивантаження людей, груп, прав і підписок з бази Confluence Server/DC (запит у docs/import-confluence.md):
                          кожен отримує обліковий запис зі своїм паролем; права просторів беруться звідти.
                          Без --space, --pages і --cql переносить лише людей і групи
  --time-zone ZONE        зона сервера Confluence (IANA, наприклад Europe/Kyiv) для часу підписів з --directory; типово UTC
  --page-export FILE      сторінки, вивантажені з бази Confluence Server/DC (запит у docs/import-confluence.md): так
                          переносяться ті, яких REST API не віддає обліковому запису імпорту (закриті обмеженнями)
  --attachments DIR       з --page-export: тека attachments у домашній теці Confluence, звідки читаються їхні файли
  --concurrency N         одночасних запитів до Confluence (типово 4)
Доступ: CONFLUENCE_USER і CONFLUENCE_PASSWORD (або API-токен Cloud) чи CONFLUENCE_TOKEN (персональний токен Data Center).`;

class UsageError extends Error {}

const parse = () =>
    parseArgs({
    options: {
        url: { type: "string" },
        as: { type: "string" },
        space: { type: "string", multiple: true },
        pages: { type: "string" },
        cql: { type: "string" },
        target: { type: "string", multiple: true },
        "dry-run": { type: "boolean" },
        out: { type: "string" },
        report: { type: "string" },
        "source-note": { type: "boolean" },
        "recreate-deleted": { type: "boolean" },
        "retry-refused": { type: "boolean" },
        reconvert: { type: "boolean" },
        permissions: { type: "boolean" },
        users: { type: "string" },
        "user-map": { type: "string" },
        directory: { type: "string" },
        "page-export": { type: "string" },
        "time-zone": { type: "string" },
        attachments: { type: "string" },
        concurrency: { type: "string" },
        help: { type: "boolean", short: "h" },
    },
}).values;

type Args = ReturnType<typeof parse>;

function selection(args: Args): ImportSelection {
    const pageIds = args.pages ? readFileSync(args.pages, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
    const select = { spaces: args.space ?? [], pageIds, cql: args.cql };
    if (!select.spaces.length && !pageIds.length && !select.cql && !args.directory) throw new UsageError("Вкажіть що імпортувати: --space, --pages, --cql або --directory");
    return select;
}

function targets(args: Args): Record<string, string> {
    return Object.fromEntries(
        (args.target ?? []).map((pair) => {
            const [from, to] = pair.split("=");
            if (!from || !to) throw new UsageError(`--target очікує KEY=key, отримано «${pair}»`);
            return [from, to];
        }),
    );
}

function users(args: Args): UserPolicy {
    const value = args.users ?? "existing";
    if (value !== "existing" && value !== "create") throw new UsageError(`--users очікує existing або create, отримано «${value}»`);
    return value;
}

/** Lines "user,email"; a header or a line without an address is skipped. */
function userMap(file: string | undefined): Map<string, string> {
    if (!file) return new Map();
    const pairs = readFileSync(file, "utf8").split(/\r?\n/).map((line) => line.split(",").map((cell) => cell.trim()));
    return new Map(pairs.filter(([user, email]) => user && email?.includes("@")).map(([user, email]): [string, string] => [user, email]));
}

function timeZone(zone: string | undefined): string | undefined {
    if (zone === undefined) return undefined;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
    } catch {
        throw new UsageError(`--time-zone: невідома зона «${zone}»`);
    }
    return zone;
}

function auth(env: NodeJS.ProcessEnv): ConfluenceAuth | undefined {
    if (env.CONFLUENCE_TOKEN) return { kind: "bearer", token: env.CONFLUENCE_TOKEN };
    if (env.CONFLUENCE_USER) return { kind: "basic", user: env.CONFLUENCE_USER, password: env.CONFLUENCE_PASSWORD ?? "" };
    return undefined;
}

/** A title as a file or folder name on any system: never "." or "..", never a reserved Windows device name. */
function fileName(title: string): string {
    const name = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim().slice(0, 100);
    if (!name || /^\.+$/.test(name)) return "_";
    return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name) ? `_${name}` : name;
}

function writePreview(out: string, preview: PagePreview): void {
    const file = join(out, fileName(preview.space), ...preview.path.map(fileName)) + ".md";
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, preview.markdown);
}

function progress(report: PageReport): void {
    const files = report.attachments.refused.length ? `, файлів не прийнято: ${report.attachments.refused.length}` : "";
    const warnings = report.warnings.length ? `, попереджень: ${report.warnings.length}` : "";
    console.error(`${report.action.padEnd(17)} ${report.space}: ${report.title}${report.moved ? " (переміщено)" : ""}${files}${warnings}${report.error ? ` — ${report.error}` : ""}`);
}

function printSummary(summary: ImportSummary): void {
    const counts = (record: Record<string, number>) => Object.entries(record).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ") || "немає";
    console.log(`Сторінки: ${counts(summary.pages)}`);
    console.log(`Попередження: ${counts(summary.warnings)}`);
    console.log(`Файли не прийнято: ${counts(summary.refusedFiles)}`);
    if (summary.accounts) console.log(`Облікові записи: ${counts(summary.accounts)}`);
    console.log(`Коментарі: ${summary.comments}${summary.favourites === undefined ? "" : `, обране: ${summary.favourites}`}${summary.watches === undefined ? "" : `, підписки: ${summary.watches}`}${summary.acknowledgements === undefined ? "" : `, ознайомлення: ${summary.acknowledgements}`}`);
    if (summary.unknownUsers.length) console.log(`Невідомі користувачі: ${summary.unknownUsers.join(", ")}`);
}

async function main(): Promise<void> {
    let args: Args;
    try {
        args = parse();
    } catch (error) {
        throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    if (args.help) return void console.log(USAGE);
    const envFile = new URL("../.env", import.meta.url);
    if (existsSync(envFile)) process.loadEnvFile(envFile);
    if (!args.url || !args.as) throw new UsageError("Потрібні --url і --as");
    const as = args.as;
    if (args.out && !args["dry-run"]) throw new UsageError("--out працює лише з --dry-run");
    if ((args.users || args["user-map"]) && !args.permissions) throw new UsageError("--users і --user-map працюють лише з --permissions");
    const select = selection(args);
    const access = {
        permissions: args.permissions,
        users: users(args),
        userMap: userMap(args["user-map"]),
        directory: args.directory ? await ConfluenceDirectory.read(args.directory) : undefined,
        timeZone: timeZone(args["time-zone"]),
    };
    if (!args["page-export"] !== !args.attachments) throw new UsageError("--page-export і --attachments задаються разом");
    const rest = new ConfluenceClient({ baseUrl: args.url, auth: auth(process.env), concurrency: args.concurrency ? Number(args.concurrency) : undefined });
    const client = args["page-export"] ? (await ConfluenceArchive.read(args["page-export"], args.attachments!)).over(rest) : rest;

    // Opened before the data directory is taken: a bad path fails here, with nothing to release.
    const report = args.report ? openSync(args.report, "w") : undefined;
    try {
        await withToolDb(async (db) => {
            const summary = await importConfluence({
                client,
                db,
                actor: await adminActor(db, as),
                select,
                targets: targets(args),
                dryRun: args["dry-run"],
                sourceNote: args["source-note"],
                recreateDeleted: args["recreate-deleted"],
                retryRefused: args["retry-refused"],
                reconvert: args.reconvert,
                ...access,
                onPage: (page) => {
                    progress(page);
                    if (report !== undefined) writeSync(report, `${JSON.stringify(page)}\n`);
                },
                onPreview: args.out ? (preview) => writePreview(args.out!, preview) : undefined,
            });
            printSummary(summary);
            if (summary.pages.failed) process.exitCode = 1;
        });
    } finally {
        if (report !== undefined) closeSync(report);
    }
}

// Only ever run as a script: no import guard, which a symlinked path or a drive-letter case would defeat.
main().catch((error: unknown) => {
    console.error(error instanceof UsageError ? `${error.message}\n\n${USAGE}` : `Імпорт не вдався: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
});
