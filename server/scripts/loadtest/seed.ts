/**
 * Load-test dataset and the embedded PostgreSQL that holds it.
 *
 * Bulk content (pages, revisions, comments, proposals, attachments, 50k audit rows) goes in with multi-row SQL, because
 * going through the service layer would take minutes. Everything with a rule attached (groups, spaces, grants, agents,
 * tokens) goes through createServices, so the data is what the application itself would write. Users are inserted with
 * one scrypt hash computed once and shared: hashing 250 passwords would add about a minute and tests nothing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { hashPassword } from "../../src/auth.js";
import type { Services } from "../../src/contract.js";
import { type Db, newId } from "../../src/db.js";
import { createServices } from "../../src/services.js";
import type { Actor, Level } from "../../src/types.js";
import { initdbArgs } from "../pg-initdb.js";

export const LOADTEST_PASSWORD = "loadtest-pass-123";

export interface SeedOptions {
    users: number;
    groups: number;
    spaces: number;
    pages: number;
    agents: number;
    comments: number;
    proposals: number;
    attachments: number;
    auditRows: number;
}

export const SEED_DEFAULTS: SeedOptions = {
    users: 500,
    groups: 10,
    spaces: 20,
    pages: 3000,
    agents: 40,
    comments: 2000,
    proposals: 300,
    attachments: 150,
    auditRows: 50_000,
};

/** Accounts a run needs. Written to out/accounts.json by --seed-only; plaintext test credentials, git-ignored. */
export interface Fixture {
    format: 1;
    generatedAt: string;
    counts: Record<string, number>;
    users: { id: string; email: string; name: string; password: string; isAdmin: boolean }[];
    agents: { id: string; name: string; token: string; maxLevel: Level }[];
    spaces: { id: string; key: string; name: string }[];
}

export const readFixture = (file: string): Fixture => {
    const fx = JSON.parse(readFileSync(file, "utf8")) as Fixture;
    if (fx.format !== 1) throw new Error(`Непідтримуваний формат accounts.json: ${fx.format}`);
    return fx;
};

// ---- embedded PostgreSQL ------------------------------------------------------------------------------------------

export interface PgInstance {
    port: number;
    stop(): void;
}

/** Path to a binary shipped by @embedded-postgres (same lookup as test/postgres.concurrency.test.ts). */
export function pgBinary(name: string): string {
    if (process.env.WIKI_LOAD_PG_BIN) return join(process.env.WIKI_LOAD_PG_BIN, process.platform === "win32" ? name + ".exe" : name);
    const pkg = `@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
    const bin = join(dirname(createRequire(import.meta.url).resolve(pkg)), "..", "native", "bin");
    return join(bin, process.platform === "win32" ? `${name}.exe` : name);
}

/** A free TCP port on 127.0.0.1 (listen on 0, read it back, close). Small race window, acceptable for a local harness. */
export function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
    });
}

/**
 * Starts (and with init=true, first creates) a PostgreSQL cluster in dataDir. pg_stat_statements is preloaded so the
 * report can show real per-statement timings. pg_ctl is used rather than postgres.exe directly: on Windows pg_ctl drops
 * administrator privileges, which the postgres binary requires. Run the harness from a non-elevated shell.
 * Superuser "wrz" / password "wrz", as in the concurrency test.
 */
export async function startEmbeddedPostgres(dataDir: string, scratchDir: string, init: boolean, statistics = true): Promise<PgInstance> {
    const port = await freePort();
    if (init) {
        const pwFile = join(scratchDir, "pg-pw.txt");
        writeFileSync(pwFile, "wrz");
        execFileSync(pgBinary("initdb"), initdbArgs(dataDir, "wrz", pwFile), { stdio: "ignore" });
        rmSync(pwFile, { force: true });
    }
    execFileSync(
        pgBinary("pg_ctl"),
        ["-D", dataDir, "-o", `-h 127.0.0.1 -p ${port} -c unix_socket_directories=${statistics ? " -c shared_preload_libraries=pg_stat_statements" : ""}`, "-l", join(scratchDir, "postgres-log.txt"), "-w", "start"],
        { stdio: "ignore" },
    );
    return {
        port,
        stop: () => execFileSync(pgBinary("pg_ctl"), ["-D", dataDir, "-m", "fast", "stop"], { stdio: "ignore" }),
    };
}

// ---- deterministic-enough random helpers ---------------------------------------------------------------------------

import { randomStream } from "./random.js";
const random = randomStream(0);
const rnd = (n: number): number => Math.floor(random() * n);
const pick = <T>(a: readonly T[]): T => a[rnd(a.length)]!;
const DAY = 86_400_000;
const isoAgo = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

// ---- Ukrainian content -----------------------------------------------------------------------------------------------

const FIRST = ["Олена", "Андрій", "Марія", "Богдан", "Катерина", "Сергій", "Наталія", "Олександр", "Ірина", "Дмитро", "Оксана", "Василь", "Юлія", "Максим", "Тетяна", "Артем", "Вікторія", "Роман", "Софія", "Петро", "Анна", "Іван", "Людмила", "Остап", "Христина"];
const LAST = ["Коваленко", "Шевченко", "Бондаренко", "Ткаченко", "Мельник", "Кравченко", "Олійник", "Поліщук", "Гончаренко", "Савченко", "Лисенко", "Марченко", "Павленко", "Руденко", "Федоренко", "Бойко", "Гриценко", "Яковенко", "Остапенко", "Дяченко"];
const GROUP_NAMES = ["Інженерія", "Продукт", "Операції", "HR", "Фінанси", "Юридичний", "Продажі", "Маркетинг", "Підтримка", "Дані", "Безпека", "Якість"];
const SPACE_DEFS = [
    ["ENG", "Інженерія"], ["PRD", "Продукт"], ["OPS", "Операції"], ["HR", "Люди та HR"], ["FIN", "Фінанси"],
    ["LEG", "Юридичний"], ["SAL", "Продажі"], ["MKT", "Маркетинг"], ["SUP", "Підтримка клієнтів"], ["DAT", "Дані та аналітика"],
    ["SEC", "Безпека"], ["QA", "Якість"], ["DES", "Дизайн"], ["CS", "Customer Success"], ["PM", "Проєктний офіс"],
    ["IT", "ІТ-інфраструктура"], ["ONB", "Онбординг"], ["POL", "Політики"], ["BIZ", "Бізнес-аналітика"], ["RND", "R&D"],
] as const;
/** Spaces with restricted read: everyone is denied, only the owning group sees them. Indexes into SPACE_DEFS. */
const RESTRICTED = new Set([3, 4, 5]);

const TOPICS = [
    "відпустки", "лікарняні", "відрядження", "VPN", "паролі", "онбординг", "реліз", "бекапи", "інциденти", "договори",
    "звіти", "заявки", "доступи", "пайплайн", "код-рев'ю", "міграції", "метрики", "SLA", "клієнти", "підтримка",
    "бюджет", "закупівлі", "навчання", "оцінка ефективності", "дедлайни", "спринти", "архітектура", "логування",
    "моніторинг", "безпека", "персональні дані", "ноутбуки", "обладнання", "пошта", "календар", "зустрічі",
    "презентації", "шаблони", "глосарій", "черги повідомлень", "кеш", "тестові стенди",
];
const TITLE_PREFIX = ["Процес:", "Посібник:", "Чекліст:", "Політика:", "Регламент:", "Як працювати з", "Налаштування:", "Питання та відповіді:", "Огляд:", "Шаблон:"];
const HEADINGS = ["Загальні положення", "Кроки", "Типові помилки", "Контакти", "Історія змін", "Пов'язані сторінки", "Вимоги", "Перевірка результату"];
const SENTENCES = [
    "Цей розділ описує, як працювати з {t} у повсякденних задачах команди.",
    "Перед початком роботи з {t} переконайтеся, що маєте актуальний доступ.",
    "Якщо виникли питання щодо {t}, зверніться до власника сторінки або в канал підтримки.",
    "Усі зміни, пов'язані з {t}, проходять через пропозицію та перегляд.",
    "Нижче наведено покроковий порядок дій для {t} та типові помилки.",
    "Відповідальний за {t} оновлює цей документ щонайменше раз на квартал.",
    "Рішення щодо {t} погоджується з керівником напряму і записується в журнал.",
    "Для {t} використовуйте лише затверджені шаблони з відповідного простору.",
    "Дані про {t} зберігаються всередині компанії і не передаються третім сторонам.",
    "Пов'язані процеси: {t2} та регулярний огляд стану {t}.",
    "Метрики для {t} збираються щотижня, порогові значення наведено в таблиці.",
    "Ця інструкція доповнює політику щодо {t2} і не змінює загальних правил.",
];
const BULLETS = ["Перевірити поточний статус {t} перед змінами", "Повідомити відповідальну особу про відхилення", "Зафіксувати результат у тікеті", "Переглянути журнал аудиту", "Узгодити зміни з {t2}", "Перевірити, що доступи відповідають ролі"];
const STEPS = ["Відкрийте розділ «{t}» у своєму просторі", "Заповніть форму та вкажіть дату", "Надішліть запит на погодження", "Дочекайтеся рішення і перевірте статус", "Занотуйте результат у спільному журналі"];
const CODE = ["```bash\n# перевірка: {t}\nkubectl get pods -n {t2} --watch\n```", "```sql\nSELECT count(*) FROM audit_log WHERE resource_id = 'x' AND ts > now() - interval '7 days';\n```", "```ts\nconst limit = 50; // ліміт для {t}\n```"];

const fill = (tpl: string, t1: string, t2: string): string => tpl.replaceAll("{t}", t1).replaceAll("{t2}", t2);

/** Markdown of roughly targetChars characters: headings, paragraphs, lists, numbered steps, code and quotes. */
export function makeContent(title: string, targetChars: number): string {
    const t1 = pick(TOPICS);
    const t2 = pick(TOPICS);
    const out: string[] = [`# ${title}`, ""];
    let size = 0;
    while (size < targetChars) {
        out.push(`## ${pick(HEADINGS)}`, "");
        for (let p = 0, n = 1 + rnd(3); p < n; p++) out.push(fill(pick(SENTENCES), t1, t2), "");
        switch (rnd(4)) {
            case 0:
                for (let i = 0, n = 3 + rnd(4); i < n; i++) out.push(`- ${fill(pick(BULLETS), t1, t2)}`);
                break;
            case 1:
                for (let i = 0, n = 2 + rnd(4); i < n; i++) out.push(`${i + 1}. ${fill(pick(STEPS), t1, t2)}`);
                break;
            case 2:
                out.push(fill(pick(CODE), t1, t2));
                break;
            default:
                out.push(`> Примітка: ${fill(pick(SENTENCES), t1, t2)}`);
        }
        out.push("");
        size = out.reduce((n, line) => n + line.length + 1, 0);
    }
    return out.join("\n");
}

/** Search terms: short, Ukrainian, with inflected forms (the full-text config does not stem, so some miss on purpose). */
export const SEARCH_QUERIES = [
    "відпустка", "відпустки", "відпустку", "лікарняний", "відрядження", "VPN", "паролі", "онбординг", "новий співробітник",
    "реліз", "релізу", "бекапи", "бекап", "інцидент", "інциденти", "договір", "звіти звіт", "заявка", "доступ до",
    "код-рев'ю", "міграції бази", "SLA клієнтів", "метрики моніторинг", "персональні дані", "ноутбук налаштування",
    "календар зустрічі", "шаблон презентації", "глосарій термінів", "черги повідомлень", "тестові стенди", "кеш",
];

/** Small valid PNG (32x32 RGB, gradient), built with zlib only. */
export function makePng(seed: number): Buffer {
    const size = 32;
    const raw = Buffer.alloc((size * 3 + 1) * size);
    for (let y = 0; y < size; y++) {
        const row = y * (size * 3 + 1);
        raw[row] = 0; // filter: none
        for (let x = 0; x < size; x++) {
            raw[row + 1 + x * 3] = (x * 8 + seed) & 0xff;
            raw[row + 2 + x * 3] = (y * 8) & 0xff;
            raw[row + 3 + x * 3] = (seed * 37) & 0xff;
        }
    }
    const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(body) >>> 0);
        return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", deflateSync(raw)),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

// ---- seeding ---------------------------------------------------------------------------------------------------------

interface PagePlan {
    id: string;
    spaceIdx: number;
    spaceId: string;
    parentId: string | null;
    depth: number;
    title: string;
    content: string;
    position: number;
    status: "draft" | "published";
    ownerId: string | null;
    reviewDays: number | null;
    verifiedAt: string | null;
    verifiedBy: string | null;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
    version: number;
    revisions: { version: number; title: string; content: string; message: string; createdAt: string }[];
}

/**
 * Seeds the database and returns the accounts a load run needs. Idempotence is not attempted: call it on an empty
 * database (startEmbeddedPostgres with init=true creates a fresh cluster).
 */
export async function seedDatabase(db: Db, opts: SeedOptions, log: (msg: string) => void): Promise<Fixture> {
    const svc: Services = createServices(db);
    const t0 = Date.now();
    const step = (name: string) => log(`  • ${name} (${((Date.now() - t0) / 1000).toFixed(1)} с)`);

    // ---- users: one hash, bulk insert
    const hash = await hashPassword(LOADTEST_PASSWORD);
    const userIds = Array.from({ length: opts.users }, () => newId());
    const userEmails = userIds.map((_, i) => `user${String(i + 1).padStart(3, "0")}@loadtest.local`);
    const userNames = userIds.map((_, i) => `${FIRST[i % FIRST.length]} ${LAST[(i * 7) % LAST.length]}`);
    const isAdmin = userIds.map((_, i) => i < 3);
    await db.query(
        `INSERT INTO users (id, email, name, password_hash, is_admin)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[])`,
        [userIds, userEmails, userNames, userIds.map(() => hash), isAdmin],
    );
    const admin: Actor = { type: "user", id: userIds[0]!, name: userNames[0]!, email: userEmails[0]!, isAdmin: true };
    step(`${opts.users} користувачів`);

    // ---- groups: every user in two of them
    const groupIds: string[] = [];
    for (const name of GROUP_NAMES.slice(0, opts.groups)) groupIds.push((await svc.createGroup(admin, { name, description: `Група «${name}»` })).id);
    const members: Map<number, { type: "user"; id: string }[]> = new Map(groupIds.map((_, g) => [g, []]));
    userIds.forEach((uid, i) => {
        const g1 = i % groupIds.length;
        const g2 = (g1 + 1 + (i % (groupIds.length - 1))) % groupIds.length;
        members.get(g1)!.push({ type: "user", id: uid });
        members.get(g2)!.push({ type: "user", id: uid });
    });
    for (const [g, list] of members) await svc.setGroupMembers(admin, groupIds[g]!, list);
    step(`${groupIds.length} груп`);

    // ---- spaces and their grants
    const spaces: { id: string; key: string; name: string }[] = [];
    for (const [i, [key, name]] of SPACE_DEFS.slice(0, opts.spaces).entries()) {
        const s = await svc.createSpace(admin, { key, name, description: `Простір «${name}»` });
        spaces.push({ id: s.id, key, name });
        const owner = groupIds[i % groupIds.length]!;
        const restricted = RESTRICTED.has(i);
        await svc.setGrant(admin, { resourceType: "space", resourceId: s.id, principalType: "group", principalId: "everyone", level: restricted ? "none" : "read" });
        await svc.setGrant(admin, { resourceType: "space", resourceId: s.id, principalType: "group", principalId: owner, level: "edit" });
        if (!restricted) {
            await svc.setGrant(admin, { resourceType: "space", resourceId: s.id, principalType: "group", principalId: groupIds[(i + 3) % groupIds.length]!, level: "comment" });
            await svc.setGrant(admin, { resourceType: "space", resourceId: s.id, principalType: "group", principalId: groupIds[(i + 5) % groupIds.length]!, level: "propose" });
        }
    }
    step(`${spaces.length} просторів з грантами`);

    // ---- agents with tokens. 25 may propose, 15 may only comment (narrower tools list).
    const agents: Fixture["agents"] = [];
    const agentIds: string[] = [];
    for (let a = 0; a < opts.agents; a++) {
        const name = `agent-${String(a + 1).padStart(2, "0")}`;
        const agent = await svc.createAgent(admin, { name, description: "Агент навантаження" });
        agentIds.push(agent.id);
        const maxLevel: Level = a < Math.round((opts.agents * 25) / 40) ? "propose" : "comment";
        const mine = [0, 1, 2].map((k) => spaces[(a * 3 + k) % spaces.length]!);
        const grantLevel: Level = maxLevel === "propose" ? "propose" : "comment";
        for (const sp of mine) await svc.setGrant(admin, { resourceType: "space", resourceId: sp.id, principalType: "agent", principalId: agent.id, level: grantLevel });
        const tools = maxLevel === "comment" ? ["whoami", "list_spaces", "get_page_tree", "search", "read_page", "list_proposals", "add_comment"] : null;
        const { token } = await svc.createToken(admin, agent.id, { name: "loadtest", spaceIds: mine.map((s) => s.id), pageIds: null, maxLevel, tools, expiresAt: null });
        agents.push({ id: agent.id, name, token, maxLevel });
    }
    step(`${agents.length} агентів з токенами`);

    // ---- pages: random recursive trees, depth capped at 6, bulk insert
    const perSpace = Math.ceil(opts.pages / spaces.length);
    const pages: PagePlan[] = [];
    for (let s = 0; s < spaces.length; s++) {
        const nodes: PagePlan[] = [];
        const siblings = new Map<string, number>();
        for (let k = 0; k < perSpace && pages.length < opts.pages; k++) {
            const candidates = nodes.filter((n) => n.depth < 6);
            const parent = k < 8 || candidates.length === 0 || rnd(100) < 15 ? null : pick(candidates);
            const depth = parent ? parent.depth + 1 : 1;
            const title = `${pick(TITLE_PREFIX)} ${pick(TOPICS)}`;
            const createdAgo = 5 + rnd(400);
            const updatedAgo = rnd(Math.max(1, createdAgo - 1));
            const reviewDays = rnd(100) < 35 ? pick([30, 60, 90, 180, 365]) : null;
            const verifiedAgo = rnd(540);
            const parentKey = parent?.id ?? "root";
            const position = siblings.get(parentKey) ?? 0;
            siblings.set(parentKey, position + 1);
            const targetChars = 2_000 + rnd(18_000);
            const content = makeContent(title, targetChars);
            const version = rnd(4) === 0 ? 2 : 1;
            const id = newId();
            const createdAt = isoAgo(createdAgo);
            const node: PagePlan = {
                id,
                spaceIdx: s,
                spaceId: spaces[s]!.id,
                parentId: parent?.id ?? null,
                depth,
                title,
                content,
                position,
                status: rnd(100) < 95 ? "published" : "draft",
                ownerId: rnd(100) < 40 ? pick(userIds) : null,
                reviewDays,
                verifiedAt: reviewDays ? isoAgo(verifiedAgo) : null,
                verifiedBy: reviewDays ? pick(userIds) : null,
                createdBy: pick(userIds),
                createdAt,
                updatedAt: isoAgo(updatedAgo),
                version,
                revisions: [],
            };
            node.revisions =
                version === 2
                    ? [
                          { version: 1, title, content: content.slice(0, Math.floor(content.length * 0.6)), message: "Створено", createdAt },
                          { version: 2, title, content, message: "Уточнено розділ", createdAt: node.updatedAt },
                      ]
                    : [{ version: 1, title, content, message: "Створено", createdAt }];
            nodes.push(node);
            pages.push(node);
        }
    }
    const pageIds = pages.map((p) => p.id);
    const BATCH = 100;
    for (let i = 0; i < pages.length; i += BATCH) {
        const b = pages.slice(i, i + BATCH);
        await db.query(
            `INSERT INTO pages (id, space_id, parent_id, title, content_md, version, position, status, owner_id, tags,
                                review_interval_days, verified_at, verified_by, created_by_type, created_by_id,
                                updated_by_type, updated_by_id, created_at, updated_at)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[], $8::text[],
                                  $9::text[], $10::jsonb[], $11::int[], $12::timestamptz[], $13::text[], $14::text[], $15::text[],
                                  $16::text[], $17::text[], $18::timestamptz[], $19::timestamptz[])`,
            [
                b.map((p) => p.id),
                b.map((p) => p.spaceId),
                b.map((p) => p.parentId),
                b.map((p) => p.title),
                b.map((p) => p.content),
                b.map((p) => p.version),
                b.map((p) => p.position),
                b.map((p) => p.status),
                b.map((p) => p.ownerId),
                b.map(() => "[]"),
                b.map((p) => p.reviewDays),
                b.map((p) => p.verifiedAt),
                b.map((p) => p.verifiedBy),
                b.map(() => "user"),
                b.map((p) => p.createdBy),
                b.map(() => "user"),
                b.map((p) => p.createdBy),
                b.map((p) => p.createdAt),
                b.map((p) => p.updatedAt),
            ],
        );
    }
    step(`${pages.length} сторінок`);

    const revs = pages.flatMap((p) => p.revisions.map((r) => ({ pageId: p.id, ...r, actor: p.createdBy })));
    for (let i = 0; i < revs.length; i += BATCH * 2) {
        const b = revs.slice(i, i + BATCH * 2);
        await db.query(
            `INSERT INTO revisions (id, page_id, version, title, content_md, message, actor_type, actor_id, created_at)
             SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::timestamptz[])`,
            [
                b.map(() => newId()),
                b.map((r) => r.pageId),
                b.map((r) => r.version),
                b.map((r) => r.title),
                b.map((r) => r.content),
                b.map((r) => r.message),
                b.map(() => "user"),
                b.map((r) => r.actor),
                b.map((r) => r.createdAt),
            ],
        );
    }
    step(`${revs.length} ревізій`);

    // Page-level restrictions: explicit denies and comment-only grants on top-level and second-level pages.
    const shallow = pages.filter((p) => p.depth <= 2);
    for (let i = 0; i < 30 && shallow.length; i++) {
        const p = pick(shallow);
        await svc.setGrant(admin, { resourceType: "page", resourceId: p.id, principalType: "group", principalId: pick(groupIds), level: "none" });
    }
    for (let i = 0; i < 20 && shallow.length; i++) {
        const p = pick(shallow);
        await svc.setGrant(admin, { resourceType: "page", resourceId: p.id, principalType: "group", principalId: pick(groupIds), level: "comment" });
    }
    step("гранти на сторінки (30 заборон, 20 коментарів)");

    // ---- comments
    const commentRows = Array.from({ length: opts.comments }, () => {
        const agent = rnd(100) < 10;
        return {
            id: newId(),
            pageId: pick(pageIds),
            body: fill(pick(SENTENCES), pick(TOPICS), pick(TOPICS)),
            authorType: agent ? "agent" : "user",
            authorId: agent ? pick(agentIds) : pick(userIds),
            resolved: rnd(100) < 20,
            createdAt: isoAgo(rnd(60)),
        };
    });
    for (let i = 0; i < commentRows.length; i += BATCH * 4) {
        const b = commentRows.slice(i, i + BATCH * 4);
        await db.query(
            `INSERT INTO comments (id, page_id, body, author_type, author_id, resolved, created_at)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::timestamptz[])`,
            [b.map((c) => c.id), b.map((c) => c.pageId), b.map((c) => c.body), b.map((c) => c.authorType), b.map((c) => c.authorId), b.map((c) => c.resolved), b.map((c) => c.createdAt)],
        );
    }
    step(`${commentRows.length} коментарів`);

    // ---- proposals: mostly edits (full new content), some new pages. About 20% of edits are based on an older version.
    const propRows: Record<string, unknown>[] = [];
    for (let i = 0; i < opts.proposals; i++) {
        const author = rnd(100) < 30 ? { type: "agent", id: pick(agentIds) } : { type: "user", id: pick(userIds) };
        const createdAt = isoAgo(rnd(30));
        if (i % 7 === 6) {
            const sp = pick(pages);
            propRows.push({
                id: newId(), kind: "create", spaceId: sp.spaceId, pageId: null, parentId: sp.id, baseVersion: null,
                title: `Нова сторінка: ${pick(TOPICS)}`, contentMd: makeContent("Нова сторінка", 1_500 + rnd(6_000)),
                rationale: "Бракує опису процесу для нової команди.", authorType: author.type, authorId: author.id, createdAt,
            });
        } else {
            const p = pick(pages);
            const base = p.version > 1 && rnd(100) < 20 ? p.version - 1 : p.version;
            propRows.push({
                id: newId(), kind: "edit", spaceId: p.spaceId, pageId: p.id, parentId: null, baseVersion: base,
                title: p.title, contentMd: `${p.content}\n\nДоповнено: актуалізовано кроки для ${pick(TOPICS)}.`,
                rationale: "Оновлено відповідно до поточних правил команди.", authorType: author.type, authorId: author.id, createdAt,
            });
        }
    }
    for (let i = 0; i < propRows.length; i += 20) {
        const b = propRows.slice(i, i + 20);
        const col = (k: string) => b.map((r) => r[k] as string | null);
        await db.query(
            `INSERT INTO proposals (id, kind, space_id, page_id, parent_id, base_version, title, content_md, rationale, status, author_type, author_id, created_at)
             SELECT id, kind, space_id, page_id, parent_id, base_version, title, content_md, rationale, 'open', author_type, author_id, created_at
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::timestamptz[])
               AS t(id, kind, space_id, page_id, parent_id, base_version, title, content_md, rationale, author_type, author_id, created_at)`,
            [
                col("id"), col("kind"), col("spaceId"), col("pageId"), col("parentId"), b.map((r) => r.baseVersion as number | null),
                col("title"), col("contentMd"), col("rationale"), col("authorType"), col("authorId"), col("createdAt"),
            ],
        );
    }
    step(`${propRows.length} відкритих пропозицій`);

    // ---- attachments: small PNGs stored in the table, as the application does
    for (let i = 0; i < opts.attachments; i++) {
        const p = pick(pages);
        const data = makePng(i);
        await db.query("INSERT INTO attachment_blobs (sha256,data,size_bytes) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",[createHash("sha256").update(data).digest("hex"),data,data.length]);
        await db.query(
            `INSERT INTO attachments (id, page_id, file_name, mime_type, size_bytes, sha256, data, uploaded_by_type, uploaded_by_id, created_at)
             VALUES ($1, $2, $3, 'image/png', $4, $5, $6, 'user', $7, $8)`,
            [newId(), p.id, `схема-${String(i + 1).padStart(3, "0")}.png`, data.length, createHash("sha256").update(data).digest("hex"), Buffer.alloc(0), pick(userIds), isoAgo(rnd(90))],
        );
    }
    step(`${opts.attachments} вкладень`);

    // ---- audit log: bulk rows. The webhook outbox trigger is switched off for this insert (no webhooks run here).
    await db.query("ALTER TABLE audit_log DISABLE TRIGGER audit_log_webhook_outbox");
    await db.query(
        `INSERT INTO audit_log (ts, actor_type, actor_id, action, resource_type, resource_id, detail)
         SELECT now() - (random() * interval '90 days'),
                'user',
                ($1::text[])[1 + floor(random() * cardinality($1::text[]))::int],
                (ARRAY['page.update','page.create','comment.add','proposal.create','attachment.upload','page.verify','grant.set'])[1 + floor(random() * 7)::int],
                'page',
                ($2::text[])[1 + floor(random() * cardinality($2::text[]))::int],
                jsonb_build_object('n', g)
         FROM generate_series(1, $3::int) AS g`,
        [userIds, pageIds, opts.auditRows],
    );
    await db.query("ALTER TABLE audit_log ENABLE TRIGGER audit_log_webhook_outbox");
    step(`${opts.auditRows} рядків журналу`);

    await db.query("ANALYZE");
    step("ANALYZE");

    return {
        format: 1,
        generatedAt: new Date().toISOString(),
        counts: {
            users: userIds.length, groups: groupIds.length, spaces: spaces.length, pages: pages.length,
            revisions: revs.length, agents: agents.length, comments: commentRows.length, proposals: propRows.length,
            attachments: opts.attachments, auditRows: opts.auditRows,
        },
        users: userIds.map((id, i) => ({ id, email: userEmails[i]!, name: userNames[i]!, password: LOADTEST_PASSWORD, isAdmin: isAdmin[i]! })),
        agents,
        spaces,
    };
}

export const fixturePath = (dir: string): string => join(dir, "accounts.json");
export const pgDataExists = (dir: string): boolean => existsSync(join(dir, "PG_VERSION"));
export function ensureDir(dir: string): void {
    mkdirSync(dir, { recursive: true });
}
