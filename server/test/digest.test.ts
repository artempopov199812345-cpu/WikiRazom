import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agentFromToken, hashPassword } from "../src/auth.js";
import { buildDigest, checkDigestEnv, Digest, digestConfig, digestSchedule, DigestScheduler, isoDay, isoWeekKey, splitForTelegram } from "../src/digest.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createServices } from "../src/services.js";
import type { Services } from "../src/contract.js";
import type { Actor } from "../src/types.js";
import { buildMessage, encodeHeader, sendMail } from "../src/smtp.js";
import { getSetting } from "../src/settings.js";
import { createSettingsStore, type SettingsStore } from "../src/settings/index.js";
import { decodeSubject, parseMail, type SmtpFake, startSmtp } from "./helpers/smtp-fake.js";

interface Fake {
    base: string;
    close(): Promise<void>;
}

interface TelegramFake extends Fake {
    requests: { path: string; body: Record<string, unknown> }[];
}

let db: Db;
let svc: Services;
let app: FastifyInstance;
let admin: Actor;
let adminCookie: string;
let spaceId: string;
let spaceName: string;
let spaceKey: string;
let stalePageTitle: string;
let soonPageTitle: string;
let agentName: string;
let agentToken: string;
let seq = 0;

const ADMIN_EMAIL = "admin@digest.test";
const ADMIN_PASSWORD = "admin-pass-123";
const uid = (prefix: string): string => `${prefix}${++seq}${Date.now().toString(36)}`;
const DAY = 86_400_000;

async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return (server.address() as AddressInfo).port;
}

const close = (server: Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

function startTelegram(fail?: string): Promise<TelegramFake> {
    const requests: TelegramFake["requests"] = [];
    const server = createServer((req, res) => {
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => (raw += c));
        req.on("end", () => {
            requests.push({ path: req.url ?? "", body: JSON.parse(raw || "{}") });
            if (fail) {
                res.writeHead(401, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, description: fail }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: {} }));
        });
    });
    return listen(server).then((port) => ({ base: `http://127.0.0.1:${port}`, requests, close: () => close(server) }));
}

function startWebhook(status = 200): Promise<Fake & { hits: string[] }> {
    const hits: string[] = [];
    const server = createServer((req, res) => {
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => (raw += c));
        req.on("end", () => {
            hits.push(raw);
            res.writeHead(status);
            res.end("ok");
        });
    });
    return listen(server).then((port) => ({ base: `http://127.0.0.1:${port}`, hits, close: () => close(server) }));
}

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    const id = newId();
    await db.query(
        "INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)",
        [id, ADMIN_EMAIL, "Адмін", await hashPassword(ADMIN_PASSWORD)],
    );
    admin = { type: "user", id, name: "Адмін", email: ADMIN_EMAIL, isAdmin: true };

    const owner = await svc.createUser(admin, { email: `${uid("o")}@digest.test`, name: "Олена", password: "password-123" });
    spaceKey = uid("DG");
    spaceName = `Продукт ${uid("N")}`;
    const sp = await svc.createSpace(admin, { key: spaceKey, name: spaceName });
    spaceId = sp.id;

    // Stale: interval 1 day, last verified 10 days ago, owner set.
    stalePageTitle = uid("Онбординг");
    const stale = await svc.createPage(admin, { spaceId, title: stalePageTitle, contentMd: "текст", reviewIntervalDays: 1 });
    // Due in 5 days: interval 10 days, verified 5 days ago.
    soonPageTitle = uid("Тарифи");
    const soon = await svc.createPage(admin, { spaceId, title: soonPageTitle, contentMd: "тарифи", reviewIntervalDays: 10 });
    // Not listed: interval 30 days, verified now.
    await svc.createPage(admin, { spaceId, title: uid("Далеко"), reviewIntervalDays: 30 });
    await db.query("UPDATE pages SET verified_at = now() - interval '10 days' WHERE id = $1", [stale.id]);
    await db.query("UPDATE pages SET verified_at = now() - interval '5 days' WHERE id = $1", [soon.id]);
    await db.query("UPDATE pages SET owner_id = $2 WHERE id = $1", [stale.id, owner.id]);

    // Open proposals: an agent first (oldest), then a human.
    const ag = await svc.createAgent(admin, { name: uid("Claude") });
    agentName = ag.name;
    const tok = await svc.createToken(admin, ag.id, { name: "main", maxLevel: "propose", spaceIds: null, pageIds: null });
    agentToken = tok.token;
    await svc.setGrant(admin, { resourceType: "space", resourceId: spaceId, principalType: "agent", principalId: ag.id, level: "propose" });
    const agentActor = await agentFromToken(db, agentToken);
    if (!agentActor) throw new Error("agent token did not resolve");
    await svc.createProposal(agentActor, { kind: "edit", pageId: soon.id, baseVersion: soon.version, title: soon.title, contentMd: "нові тарифи", rationale: "оновлено" });
    await svc.createProposal(admin, { kind: "create", spaceId, title: "Нова сторінка", contentMd: "нова" });

    await svc.addComment(admin, stale.id, "питання");

    app = await buildApp({ db, digest: new Digest(db) });
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
    const raw = res.headers["set-cookie"];
    const match = /wrz_session=([^;]+)/.exec(Array.isArray(raw) ? raw[0] : (raw ?? ""));
    if (!match) throw new Error("login failed");
    adminCookie = `wrz_session=${match[1]}`;
}, 60_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
});

// ---- configuration -----------------------------------------------------------------

describe("digest configuration", () => {
    let own: Db;
    let store: SettingsStore | undefined;
    beforeAll(async () => {
        own = await openDb({ pgliteDir: "memory" });
    });
    afterEach(async () => {
        store?.close();
        await own.query("DELETE FROM settings");
    });
    afterAll(() => own?.close());
    const settingsOf = async (env: NodeJS.ProcessEnv): Promise<SettingsStore> => (store = await createSettingsStore(own, { env: { SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString("base64"), ...env } }));
    const fromEnv = async (env: NodeJS.ProcessEnv) => {
        const settings = await settingsOf(env);
        return { config: digestConfig(settings), schedule: digestSchedule(settings) };
    };

    it("has no channels and defaults to Monday 09:00", async () => {
        const { config, schedule } = await fromEnv({});
        expect([config.telegram, config.email, config.webhookUrl]).toEqual([undefined, undefined, undefined]);
        expect(schedule).toEqual({ day: 1, hour: 9, minute: 0 });
    });

    it("reads Telegram, SMTP and webhook channels from the environment", async () => {
        const { config, schedule } = await fromEnv({
            TELEGRAM_BOT_TOKEN: "1:T",
            TELEGRAM_CHAT_ID: "-100",
            SMTP_HOST: "smtp.test",
            SMTP_PORT: "465",
            SMTP_USER: "u@test",
            SMTP_PASS: "p",
            DIGEST_TO: "a@test, b@test,a@test",
            DIGEST_WEBHOOK_URL: "https://hooks.test/x",
            DIGEST_DAY: "5",
            DIGEST_HOUR: "18",
        });
        expect(config.telegram).toEqual({ token: "1:T", chatId: "-100" });
        expect(config.email?.to).toEqual(["a@test", "b@test"]);
        expect(config.email?.smtp).toMatchObject({ host: "smtp.test", port: 465, secure: "tls", user: "u@test", pass: "p", from: "u@test" });
        expect(config.webhookUrl).toBe("https://hooks.test/x");
        expect(schedule).toEqual({ day: 5, hour: 18, minute: 0 });
    });

    it("picks the encryption by the port, and leaves a port nobody has set to the encryption", async () => {
        const smtpOf = async (env: NodeJS.ProcessEnv) => {
            const { config } = await fromEnv({ SMTP_HOST: "h", DIGEST_TO: "a@t", SMTP_FROM: "w@t", ...env });
            store?.close();
            return [config.email?.smtp.port, config.email?.smtp.secure];
        };
        expect(await smtpOf({ SMTP_PORT: "587" })).toEqual([587, "starttls"]);
        expect(await smtpOf({ SMTP_PORT: "465", SMTP_SECURE: "starttls" })).toEqual([465, "starttls"]);
        expect(await smtpOf({ SMTP_SECURE: "tls" })).toEqual([undefined, "tls"]);
    });

    it("takes from the environment whatever it used to: any writing of a number or an address, a long list, a password as it is", async () => {
        const many = Array.from({ length: 60 }, (_, i) => `p${i}@t.example`);
        const env = { SMTP_HOST: "h", SMTP_FROM: "w@t", SMTP_USER: "u", SMTP_PASS: " pa55 ", DIGEST_TO: many.join(","), DIGEST_WEBHOOK_URL: "HTTPS://Hooks.example.com/X", DIGEST_HOUR: "018" };
        expect(() => checkDigestEnv(env)).not.toThrow();
        const { config, schedule } = await fromEnv(env);
        expect([config.email?.to, config.email?.smtp.pass, config.webhookUrl, schedule.hour]).toEqual([many, " pa55 ", "https://hooks.example.com/X", 18]);
    });

    it("refuses half-filled or invalid variables at the start instead of skipping them", () => {
        const mail = { SMTP_HOST: "h", DIGEST_TO: "a@t", SMTP_FROM: "w@t" };
        expect(() => checkDigestEnv({ ...mail, SMTP_PORT: "465", TELEGRAM_BOT_TOKEN: "1:T", TELEGRAM_CHAT_ID: "2", DIGEST_WEBHOOK_URL: "https://x.test" })).not.toThrow();
        expect(() => checkDigestEnv({ TELEGRAM_BOT_TOKEN: "1:T" })).toThrow(/TELEGRAM_CHAT_ID/);
        expect(() => checkDigestEnv({ DIGEST_TO: "a@t" })).toThrow(/SMTP_HOST/);
        expect(() => checkDigestEnv({ DIGEST_TO: "a@t", SMTP_HOST: "h" })).toThrow(/SMTP_FROM/);
        expect(() => checkDigestEnv({ ...mail, DIGEST_TO: "a@t, not an address" })).toThrow(/DIGEST_TO/);
        expect(() => checkDigestEnv({ ...mail, SMTP_PORT: "0" })).toThrow(/SMTP_PORT/);
        expect(() => checkDigestEnv({ ...mail, SMTP_SECURE: "ssl" })).toThrow(/SMTP_SECURE/);
        expect(() => checkDigestEnv({ SMTP_PORT: "0", SMTP_SECURE: "ssl" })).not.toThrow(); // nothing is mailed
        expect(() => checkDigestEnv({ DIGEST_DAY: "8" })).toThrow(/DIGEST_DAY/);
        expect(() => checkDigestEnv({ DIGEST_HOUR: "24" })).toThrow(/DIGEST_HOUR/);
        expect(() => checkDigestEnv({ DIGEST_WEBHOOK_URL: "ftp://x" })).toThrow(/DIGEST_WEBHOOK_URL/);
    });

    it("follows the administrator's settings without a restart, and leaves out what is half filled in or turned off", async () => {
        const settings = await settingsOf({ TELEGRAM_CHAT_ID: "-100" });
        const set = (values: Record<string, unknown>) => settings.update(admin, values);
        const smtp = await startSmtp();
        try {
            const digest = new Digest(own, () => digestConfig(settings));
            const scheduler = new DigestScheduler(own, digest, () => digestSchedule(settings));
            const at = (hour: number, minute: number) => new Date(2031, 0, 7, hour, minute); // Tuesday
            await set({ "digest.smtpTo": ["team@digest.test"], "digest.weekday": "tuesday", "digest.time": "10:30" });
            expect(digest.channels()).toEqual([]);
            await set({ "digest.smtpHost": "127.0.0.1", "digest.smtpPort": smtp.port, "digest.smtpTls": "none", "digest.smtpFrom": "wiki@digest.test" });
            expect(digest.channels()).toEqual(["email"]);
            await set({ "digest.enabled": false });
            expect([digest.channels(), await scheduler.tick(at(10, 30))]).toEqual([[], false]);
            await set({ "digest.enabled": true });
            expect([await scheduler.tick(at(10, 29)), await scheduler.tick(at(10, 30))]).toEqual([false, true]);
            expect(smtp.messages.map((raw) => parseMail(raw).headers.To)).toEqual(["team@digest.test"]);
        } finally {
            await smtp.close();
        }
    });
});

describe("week and weekday", () => {
    it("computes ISO week keys and weekdays", () => {
        expect(isoWeekKey(new Date(2026, 9, 13))).toBe("2026-W42");
        expect(isoWeekKey(new Date(2024, 11, 30))).toBe("2025-W01");
        expect(isoWeekKey(new Date(2026, 0, 1))).toBe("2026-W01");
        expect(isoDay(new Date(2026, 9, 12))).toBe(1);
        expect(isoDay(new Date(2026, 9, 18))).toBe(7);
    });
});

// ---- content -----------------------------------------------------------------------

describe("digest content", () => {
    it("lists stale and soon-due pages by space with owners, and open proposals oldest first with agent marks", async () => {
        const content = await buildDigest(db, new Date());
        const text = content.text;
        expect(content.title).toMatch(/^WikiRazom: тижневий дайджест \(\d{2}\.\d{2}\.\d{4}\)$/);
        expect(text).toContain(`Простір «${spaceName}» (${spaceKey})`);
        expect(text).toContain(`${stalePageTitle}: прострочено на`);
        // createPage makes the creating user the owner, so the soon-due page belongs to the admin.
        expect(text).toMatch(new RegExp(`${soonPageTitle}: до \\d{2}\\.\\d{2}\\.\\d{4}, власник: Адмін`));
        expect(text).toContain("власник: Олена");
        expect(content.counts).toMatchObject({ stale: 1, dueSoon: 1, openProposals: 2, comments: 1 });

        const agentLine = text.indexOf(`🤖 ${agentName}:`);
        const humanLine = text.indexOf("Адмін: нова сторінка «Нова сторінка»");
        expect(agentLine).toBeGreaterThan(-1);
        expect(humanLine).toBeGreaterThan(agentLine);
        expect(text).toContain("Відкриті пропозиції: 2 (найстаріші першими)");
        expect(text).toContain("Зміни за тиждень:");
        expect(text).toContain("Нові коментарі: 1");
    });

    it("serves the preview to admins only, through REST and the service", async () => {
        const res = await app.inject({ method: "GET", url: "/api/admin/digest/preview", headers: { cookie: adminCookie } });
        expect(res.statusCode).toBe(200);
        expect(res.json().text).toContain(stalePageTitle);
        expect(res.json().channels).toEqual([]);

        const digest = new Digest(db);
        const human: Actor = { type: "user", id: newId(), name: "Людина", email: "x@digest.test", isAdmin: false };
        const agent: Actor = { type: "agent", id: newId(), name: "Агент", token: null };
        await expect(digest.preview(human)).rejects.toMatchObject({ status: 403 });
        await expect(digest.preview(agent)).rejects.toMatchObject({ status: 403 });
        const anon = await app.inject({ method: "GET", url: "/api/admin/digest/preview" });
        expect(anon.statusCode).toBe(401);
    });

    it("refuses a send when no channel is configured", async () => {
        await expect(new Digest(db).send(admin)).rejects.toMatchObject({ status: 400 });
        const res = await app.inject({ method: "POST", url: "/api/admin/digest/send", headers: { cookie: adminCookie } });
        expect(res.statusCode).toBe(400);
    });
});

// ---- channels ----------------------------------------------------------------------

describe("splitForTelegram", () => {
    it("returns short text as is and splits long text at line breaks without losing any", () => {
        expect(splitForTelegram("короткий")).toEqual(["короткий"]);
        const lines = Array.from({ length: 300 }, (_, i) => `рядок ${i} ${"ї".repeat(20)}`);
        const text = lines.join("\n");
        expect(text.length).toBeGreaterThan(4000);
        const parts = splitForTelegram(text);
        expect(parts.length).toBeGreaterThan(1);
        for (const p of parts) expect(p.length).toBeLessThanOrEqual(4000);
        expect(parts.join("\n")).toBe(text);
    });

    it("cuts a very long line without splitting a surrogate pair", () => {
        const text = `${"a".repeat(3999)}🤖${"b".repeat(500)}`;
        const parts = splitForTelegram(text);
        for (const p of parts) {
            expect(p.length).toBeLessThanOrEqual(4000);
            // No lone surrogate: every high surrogate is followed by a low one, and no low one is left alone.
            expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(p)).toBe(false);
        }
        expect(parts.join("")).toBe(text);
    });
});

describe("SMTP client", () => {
    it("builds a UTF-8 message with an encoded subject and base64 body", () => {
        const raw = buildMessage("Wiki <w@test.local>", ["a@test.local"], { subject: "Дайджест", text: "Привіт" });
        expect(raw).toContain("Content-Transfer-Encoding: base64");
        expect(decodeSubject(encodeHeader("Дайджест"))).toBe("Дайджест");
        expect(parseMail(raw).text).toBe("Привіт");
    });

    it("folds a long header into encoded words that mail programs read, and encodes the sender's name", () => {
        const title = `${"Дуже довга назва сторінки 🤖 ".repeat(40)}кінець`;
        const raw = buildMessage("Вікі команди <w@test.local>", ["a@test.local"], { subject: title, text: "x" });
        const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
        for (const word of head.match(/=\?[^\s]+\?=/g)!) expect(word.length).toBeLessThanOrEqual(75);
        for (const line of head.split("\r\n")) expect(line.length).toBeLessThanOrEqual(100);
        const { headers } = parseMail(raw);
        expect(decodeSubject(headers.Subject)).toBe(title);
        expect(headers.From).toMatch(/^=\?UTF-8.* <w@test\.local>$/);
        expect(decodeSubject(headers.From)).toBe("Вікі команди <w@test.local>");
        expect(encodeHeader("Plain title")).toBe("Plain title");
        expect(decodeSubject(encodeHeader("a".repeat(2000)).replace(/\r\n /g, " "))).toBe("a".repeat(2000));
    });

    it("refuses header injection before connecting", async () => {
        await expect(sendMail({ host: "127.0.0.1", port: 1, secure: "none", from: "w@test.local" }, { to: ["a@test\r\nBcc: x@y"], subject: "s", text: "t" })).rejects.toThrow(/переноси/);
        await expect(sendMail({ host: "127.0.0.1", port: 1, secure: "none", from: "w@test.local" }, { to: [], subject: "s", text: "t" })).rejects.toThrow(/отримувачів/);
    });

    it("sends each recipient as its own RCPT TO and refuses a comma-joined address before connecting", async () => {
        const smtp = await startSmtp();
        try {
            await sendMail({ host: "127.0.0.1", port: smtp.port, secure: "none", from: "w@test.local" }, { to: ["a@test.local", "b@test.local"], subject: "s", text: "t" });
            expect(smtp.commands.filter((c) => c.startsWith("RCPT TO:"))).toEqual(["RCPT TO:<a@test.local>", "RCPT TO:<b@test.local>"]);
        } finally {
            await smtp.close();
        }
        await expect(sendMail({ host: "127.0.0.1", port: 1, secure: "none", from: "w@test.local" }, { to: ["a@test.local, b@test.local"], subject: "s", text: "t" })).rejects.toThrow(/некоректна/);
    });

    it("authenticates, sends and quits against a fake server", async () => {
        const smtp = await startSmtp();
        try {
            await sendMail(
                { host: "127.0.0.1", port: smtp.port, secure: "none", user: "wiki@test.local", pass: "pw", from: "WikiRazom <wiki@test.local>" },
                { to: ["team@test.local"], subject: "Тест ✓", text: "рядок\n.крапка на початку" },
            );
            expect(smtp.commands.some((c) => c === "AUTH LOGIN")).toBe(true);
            expect(smtp.commands).toContain(Buffer.from("wiki@test.local").toString("base64"));
            expect(smtp.commands).toContain("MAIL FROM:<wiki@test.local>");
            expect(smtp.commands).toContain("RCPT TO:<team@test.local>");
            expect(smtp.messages).toHaveLength(1);
            const mail = parseMail(smtp.messages[0]);
            expect(decodeSubject(mail.headers.Subject)).toBe("Тест ✓");
            expect(mail.text).toBe("рядок\n.крапка на початку");
        } finally {
            await smtp.close();
        }
    });

    it("reports a rejected login as an error", async () => {
        const smtp = await startSmtp(false);
        try {
            await expect(
                sendMail({ host: "127.0.0.1", port: smtp.port, secure: "none", user: "u@t", pass: "bad", from: "w@t" }, { to: ["a@t"], subject: "s", text: "t" }),
            ).rejects.toThrow(/SMTP 535/);
        } finally {
            await smtp.close();
        }
    });
});

describe("sending", () => {
    let telegram: TelegramFake;
    let smtp: SmtpFake;
    let hook: Fake & { hits: string[] };

    beforeAll(async () => {
        telegram = await startTelegram();
        smtp = await startSmtp();
        hook = await startWebhook();
    });

    afterAll(async () => {
        await telegram?.close();
        await smtp?.close();
        await hook?.close();
    });

    const fullConfig = () => ({
        telegram: { token: "123:TEST", chatId: "42", apiBase: telegram.base },
        email: {
            smtp: { host: "127.0.0.1", port: smtp.port, secure: "none" as const, user: "wiki@test.local", pass: "pw", from: "WikiRazom <wiki@test.local>" },
            to: ["team@test.local"],
        },
        webhookUrl: `${hook.base}/digest`,
        allowPrivateWebhook: true,
    });

    it("sends to every channel and records the week", async () => {
        const digest = new Digest(db, fullConfig());
        const result = await digest.send(admin);
        expect(result.results.map((r) => [r.channel, r.ok])).toEqual([
            ["telegram", true],
            ["email", true],
            ["webhook", true],
        ]);
        expect(result.week).toBe(isoWeekKey(new Date()));

        const [tg] = telegram.requests;
        expect(tg.path).toBe("/bot123:TEST/sendMessage");
        expect(tg.body).toMatchObject({ chat_id: "42", disable_web_page_preview: true });
        expect(String(tg.body.text)).toContain(stalePageTitle);

        expect(smtp.messages).toHaveLength(1);
        const mail = parseMail(smtp.messages[0]);
        expect(decodeSubject(mail.headers.Subject)).toContain("тижневий дайджест");
        expect(mail.text).toContain(`Простір «${spaceName}»`);
        expect(smtp.commands).toContain("RCPT TO:<team@test.local>");

        expect(JSON.parse(hook.hits[0]).text).toContain(stalePageTitle);

        const state = await getSetting<{ week: string }>(db, "digest.state");
        expect(state?.week).toBe(result.week);
    });

    it("reports each channel's failure separately and hides the bot token", async () => {
        const failing = await startTelegram("Unauthorized: token 123:TEST was rejected");
        const badHook = await startWebhook(500);
        try {
            const digest = new Digest(db, {
                telegram: { token: "123:TEST", chatId: "42", apiBase: failing.base },
                email: fullConfig().email,
                webhookUrl: `${badHook.base}/digest`,
                allowPrivateWebhook: true,
            });
            const result = await digest.send(admin);
            const byChannel = Object.fromEntries(result.results.map((r) => [r.channel, r]));
            expect(byChannel.telegram.ok).toBe(false);
            expect(byChannel.telegram.error).toContain("***");
            expect(byChannel.telegram.error).not.toContain("123:TEST");
            expect(byChannel.email.ok).toBe(true);
            expect(byChannel.webhook).toMatchObject({ ok: false, error: "HTTP 500" });
        } finally {
            await failing.close();
            await badHook.close();
        }
    });

    it("reports a rejected SMTP login as that channel's error", async () => {
        const failingSmtp = await startSmtp(false);
        try {
            const digest = new Digest(db, { email: { smtp: { host: "127.0.0.1", port: failingSmtp.port, secure: "none", user: "u@t", pass: "x", from: "w@t" }, to: ["a@t"] } });
            const result = await digest.send(admin);
            expect(result.results[0]).toMatchObject({ channel: "email", ok: false });
            expect(result.results[0].error).toMatch(/SMTP 535/);
        } finally {
            await failingSmtp.close();
        }
    });

});

// ---- schedule ----------------------------------------------------------------------

describe("scheduler", () => {
    it("повторює тільки невдалі канали через 5 та 30 хв, навіть після перезапуску", async () => {
        const telegram = await startTelegram();
        const hook = await startWebhook(503);
        try {
            const digest = new Digest(db, {
                telegram: { token: "5:S", chatId: "7", apiBase: telegram.base },
                webhookUrl: hook.base, allowPrivateWebhook: true,
            });
            const schedule = { day: 1, hour: 9 };
            const scheduler = new DigestScheduler(db, digest, schedule);
            const at = (minute: number) => new Date(2031, 0, 6, 9, minute);
            expect(await Promise.all([scheduler.tick(at(0)), scheduler.tick(at(0))])).toEqual([true, false]);
            expect(await scheduler.tick(at(4))).toBe(false);
            expect(await scheduler.tick(at(5))).toBe(true);
            const fresh = new DigestScheduler(db, digest, schedule);
            expect(await fresh.tick(at(34))).toBe(false);
            expect(await fresh.tick(at(35))).toBe(true);
            expect(await fresh.tick(at(95))).toBe(false);
            expect(telegram.requests).toHaveLength(1);
            expect(hook.hits).toHaveLength(3);
        } finally {
            await telegram.close();
            await hook.close();
            await db.query("DELETE FROM settings WHERE key = 'digest.state'");
        }
    });

    it("sends once per ISO week, on the configured day and hour, and catches up later the same day", async () => {
        const telegram = await startTelegram();
        try {
            const digest = new Digest(db, { telegram: { token: "5:S", chatId: "7", apiBase: telegram.base } });
            const scheduler = new DigestScheduler(db, digest, { day: 1, hour: 9 });
            const monday = new Date(2031, 0, 1);
            while (monday.getDay() !== 1) monday.setDate(monday.getDate() + 1);
            const at = (d: Date, h: number, m = 0): Date => {
                const x = new Date(d);
                x.setHours(h, m, 0, 0);
                return x;
            };
            const nextMonday = new Date(monday.getTime() + 7 * DAY);

            expect(await scheduler.tick(at(monday, 8, 59))).toBe(false);
            expect(await scheduler.tick(at(monday, 9, 0))).toBe(true);
            expect(await scheduler.tick(at(monday, 15, 0))).toBe(false);
            expect(await scheduler.tick(at(new Date(monday.getTime() + DAY), 10, 0))).toBe(false);
            expect(telegram.requests).toHaveLength(1);

            expect(await scheduler.tick(at(nextMonday, 9, 5))).toBe(true);
            expect(await scheduler.tick(at(nextMonday, 12, 0))).toBe(false);
            expect(telegram.requests).toHaveLength(2);

            // A server that was down at 09:00 sends later the same day, once.
            const later = new Date(nextMonday.getTime() + 14 * DAY);
            const fresh = new DigestScheduler(db, digest, { day: 1, hour: 9 });
            expect(await fresh.tick(at(later, 17, 0))).toBe(true);
            expect(await fresh.tick(at(later, 18, 0))).toBe(false);
            expect(telegram.requests).toHaveLength(3);
        } finally {
            await telegram.close();
        }
    });

    it("does nothing without configured channels", async () => {
        const scheduler = new DigestScheduler(db, new Digest(db), { day: 1, hour: 0 });
        expect(await scheduler.tick(new Date(2031, 0, 6, 9, 0))).toBe(false);
    });
});
