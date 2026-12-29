import { startSemantic } from "./semantic.js";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.js";
import { createSettingsStore } from "./settings/index.js";
import { buildApp } from "./http.js";
import { checkDigestEnv, Digest, digestConfig, digestSchedule, DigestScheduler } from "./digest.js";
import { setMarkdownPool, warmMarkdownConverter } from "./markdown.js";
import { setTextPool } from "./text-ops.js";
import { createStudio } from "./studio.js";
import { flushSearchIndex } from "./search/indexer.js";
import { WebhookDispatcher } from "./webhooks.js";
import { NotificationMailer } from "./notification-mail.js";
import { markdownPoolFromEnv } from "./workers/markdown-pool.js";
import { textPoolFromEnv } from "./workers/text-pool.js";
import { RetentionJob } from "./retention.js";
import { prepareFiles } from "./storage.js";
import {
    claimPidFile,
    dataDirFromEnv,
    removeStaleShutdownRequest,
    removePidFile,
    type ServerPidInfo,
    usesPgliteFiles,
    watchShutdownTrigger,
} from "./stop-channel.js";

/** Drain budget for in-flight requests on SIGINT/SIGTERM or a stop request. Anything still running after it is cut off. */
const SHUTDOWN_DRAIN_MS = 10_000;

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        setTimeout(resolve, ms).unref();
    });

// Settings such as ANTHROPIC_API_KEY may live in server/.env (git-ignored). Variables already set in the
// environment win, and a missing file is normal.
try {
    process.loadEnvFile(new URL("../.env", import.meta.url));
} catch {
    // No server/.env: the process environment alone decides.
}

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1";
// This file lives in server/src, so the SPA build is two levels up in web/dist.
const WEB_DIST = fileURLToPath(new URL("../../web/dist", import.meta.url));

/** PGlite does not create its data directory; make sure it exists on a fresh checkout. */
function ensurePgliteDir(): void {
    const dir = process.env.PGLITE_DIR ?? "./data/pglite";
    if (!process.env.DATABASE_URL && dir !== "memory") mkdirSync(dir, { recursive: true });
}

/** Data directory whose server.pid this process took (PGlite mode). Released if the start fails after that. */
let claimedPidDir: string | undefined;

async function main(): Promise<void> {
    ensurePgliteDir();
    const dataDir = dataDirFromEnv(process.env);
    const pidInfo: ServerPidInfo = { pid: process.pid, port: PORT, startedAt: new Date().toISOString() };
    // Спільний каталог Studio та канал штатної зупинки потребують одного власника і для PostgreSQL.
    claimPidFile(dataDir, pidInfo);
    claimedPidDir = dataDir;
    // Windows has no usable signals for stopping from another process, so `npm run stop` leaves a request file (stop-channel.ts).
    // A request left by an earlier run is stale and must not stop this server. This runs after the claim above, which refuses
    // while another live server exists, so a live server's request is never removed here. A request made during this start is
    // kept: the watcher below acts on it once the server is up.
    if (removeStaleShutdownRequest(dataDir)) console.log("Видалено застарілий запит на зупинку");
    const db = await openDb();
    await prepareFiles(db);
    const closeSemantic = startSemantic(db);
    // The store comes before the studio: the studio takes its public address from general.publicUrl (database, then the
    // PUBLIC_URL variable). The studio reads that address once, so a change in the admin page applies after a restart.
    const settings = await createSettingsStore(db);
    const studioDir = process.env.STUDIO_DATA_DIR ?? "./data/studio";
    const publicUrl = settings.get("general.publicUrl") || `http://localhost:${PORT}`;
    const studio = process.env.STUDIO === "off" ? undefined : await createStudio({ db, postgresUrl: process.env.DATABASE_URL || undefined, dataDir: studioDir, publicUrl });
    checkDigestEnv(process.env);
    const digest = new Digest(db, () => digestConfig(settings));
    const scheduler = new DigestScheduler(db, digest, () => digestSchedule(settings));
    const dispatcher = new WebhookDispatcher(db);
    const mailer = new NotificationMailer(db, settings);
    // Retention settings (audit.retentionDays, data.trashRetentionDays) are enforced here: one pass at start, then daily.
    const retention = new RetentionJob(db, settings);
    // Markdown normalization runs on worker threads so that one large page cannot stall every other request.
    const markdownPool = markdownPoolFromEnv();
    setMarkdownPool(markdownPool);
    if (!markdownPool) await warmMarkdownConverter();
    // Line diffs and three-way merges of large texts run on their own workers (text-ops.ts decides which calls).
    const textPool = textPoolFromEnv();
    setTextPool(textPool);
    const localPg = process.env.WIKIRAZOM_LOCAL_SETUP === "postgres-local"
        && /^postgresql:\/\/wikirazom@127[.]0[.]0[.]1:55419\/(wikirazom|wiki_qa)$/.test(process.env.DATABASE_URL ?? "");
    const localSetup = HOST === "127.0.0.1" && process.env.NODE_ENV !== "production"
        && (localPg || (usesPgliteFiles() && process.env.WIKIRAZOM_LOCAL_SETUP === "1"));
    // WEB_SHELL_URL: the web container serves the site files and this server answers pages with its index.html.
    const webShellUrl = process.env.WEB_SHELL_URL || undefined;
    const app = await buildApp({ localSetup, db, webDist: WEB_DIST, webShellUrl, logger: true, studio, digest, settings });
    dispatcher.start();
    scheduler.start();
    mailer.start();
    retention.start();
    const channels = digest.channels();
    console.log(
        `Дайджест: ${channels.length ? channels.join(", ") : "вимкнено або канали не налаштовано"}, ${settings.get("digest.weekday")}, ${settings.get("digest.time")}`,
    );

    let stopping = false;
    const shutdown = async (reason: string): Promise<void> => {
        if (stopping) return;
        stopping = true;
        app.log.info(`Отримано ${reason}, зупиняю сервер`);
        stopWatching();
        // Hard stop after the drain budget: a stuck connection must not keep the process alive.
        const hardStop = setTimeout(() => {
            app.log.warn("зупинка перевищила 10 с, завершую процес");
            process.exit(1);
        }, SHUTDOWN_DRAIN_MS + 5_000);
        hardStop.unref();
        try {
            closeSemantic();
            dispatcher.stop();
            scheduler.stop();
            mailer.stop();
            // Open studio change streams and agent long polls (up to 25 s each) are requests too: they end now, so the drain
            // below does not sit out its full budget waiting for them.
            studio?.endStreams();
            // app.close() stops accepting connections and waits for in-flight requests; the drain is capped below.
            const drained = await Promise.race([
                Promise.all([app.close(), dispatcher.idle(), mailer.idle()]).then(() => true),
                sleep(SHUTDOWN_DRAIN_MS).then(() => false),
            ]);
            if (!drained) app.log.warn("не всі запити, листи та доставки webhook завершились за 10 с");
            await markdownPool?.close();
            await textPool?.close();
            // A purge pass stops after its current batch, so the database closes with no write left running.
            await retention.stop();
            await studio?.close();
            // Pages written just before the stop are searchable only after their index batch runs: finish it first.
            await flushSearchIndex();
            await db.close();
            // Removed only after the database is closed: `npm run stop` reports success once this file is gone.
            removePidFile(dataDir);
            process.exit(0);
        } catch (err) {
            app.log.error({ err }, "помилка під час зупинки");
            process.exit(1);
        }
    };
    const stopWatching = watchShutdownTrigger(dataDir, () => void shutdown("запит на зупинку"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    await app.listen({ port: PORT, host: HOST });
    console.log(`WikiRazom працює: http://${HOST === "127.0.0.1" ? HOST : "localhost"}:${PORT}`);
}

main().catch((err) => {
    console.error("Не вдалося запустити сервер:", err);
    // A start that failed after taking server.pid gives the entry back. A refused start (another server holds it) does not.
    if (claimedPidDir) removePidFile(claimedPidDir);
    process.exit(1);
});
