/**
 * Notifications: who is told of what, what is gathered, what access hides, following, reminders and mail. Every person has
 * a session, so what they get is read through the HTTP API as the browser does.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth.js";
import type { NotificationDto, PageDto, Services, SpaceDto } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { MAIL_RETRY_MIN, UNREAD_MAX } from "../src/notifications.js";
import { NotificationMailer } from "../src/notification-mail.js";
import { REMIND_AGAIN_MIN } from "../src/page-acknowledgements.js";
import { READ_NOTICE_DAYS, purgeExpired } from "../src/retention.js";
import { createServices } from "../src/services.js";
import { settingsFor } from "../src/settings/store.js";
import type { Actor, Level } from "../src/types.js";
import { decodeSubject, parseMail, type SmtpFake, startSmtp } from "./helpers/smtp-fake.js";

const PASSWORD = "password-123";
const ORIGIN = "http://localhost:80";

let db: Db;
let svc: Services;
let app: FastifyInstance;
let space: SpaceDto;
let seq = 0;

interface Human {
    id: string;
    name: string;
    email: string;
    cookie: string;
    actor: Actor;
}
let admin: Human;
let olena: Human;
let petro: Human;
let maria: Human;
let outsider: Human;
let agent: Actor;

const call = (method: string, url: string, who: Human, payload?: unknown) =>
    app.inject({ method: method as "GET", url, headers: { cookie: who.cookie, origin: ORIGIN }, payload: payload as string | undefined });
const list = async (who: Human): Promise<NotificationDto[]> => (await call("GET", "/api/notifications", who)).json().items;
/** What a person is told, newest first, as "kind title". */
const told = async (who: Human) => (await list(who)).map((n) => `${n.kind} ${n.title}`);
const unread = async (who: Human): Promise<number> => (await call("GET", "/api/notifications/count", who)).json().unread;
const mention = (who: Human) => `[@${who.name}](/u/${who.id})`;
const newPage = (by: Actor, over: Partial<Parameters<Services["createPage"]>[1]> = {}): Promise<PageDto> => svc.createPage(by, { spaceId: space.id, title: `Сторінка ${++seq}`, contentMd: "Текст.", ...over });
const edit = async (by: Actor, page: PageDto, over: Partial<Parameters<Services["updatePage"]>[2]>) => svc.updatePage(by, page.id, { baseVersion: (await svc.getPage(by, page.id)).version, ...over });
const watch = (who: Human, page: PageDto, method = "PUT") => call(method, `/api/pages/${page.id}/watch`, who);
const watching = async (who: Human, page: PageDto): Promise<boolean> => (await call("GET", `/api/pages/${page.id}/watch`, who)).json().watching;

async function makeHuman(name: string, level: Level | null, isAdmin = false): Promise<Human> {
    const id = newId();
    const email = `n${++seq}@notice.test`;
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)", [id, email, name, await hashPassword(PASSWORD), isAdmin]);
    if (level) await svc.setGrant(admin.actor, { resourceType: "space", resourceId: space.id, principalType: "user", principalId: id, level });
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
    const raw = res.headers["set-cookie"];
    const cookie = /wrz_session=([^;]+)/.exec(Array.isArray(raw) ? raw[0] : (raw ?? ""))?.[0] ?? "";
    return { id, name, email, cookie, actor: { type: "user", id, name, email, isAdmin } };
}

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    app = await buildApp({ db, services: svc });
    admin = await makeHuman("Адмін", null, true);
    space = await svc.createSpace(admin.actor, { key: "NT", name: "Новини" });
    olena = await makeHuman("Олена", "edit");
    petro = await makeHuman("Петро", "edit");
    maria = await makeHuman("Марія", "comment");
    outsider = await makeHuman("Сторонній", null);
    const created = await svc.createAgent(admin.actor, { name: "notice-agent" });
    await svc.setGrant(admin.actor, { resourceType: "space", resourceId: space.id, principalType: "agent", principalId: created.id, level: "edit" });
    agent = { type: "agent", id: created.id, name: "notice-agent", token: null } as unknown as Actor;
}, 120_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
});

beforeEach(async () => {
    await db.query("DELETE FROM notifications");
    await db.query("DELETE FROM watches");
});

describe("who is told", () => {
    it("tells followers of a change once however many edits follow, never the author, and starts anew after it is read", async () => {
        const page = await newPage(olena.actor);
        await watch(maria, page);
        await edit(petro.actor, page, { contentMd: "Друга версія." });
        await edit(petro.actor, page, { contentMd: "Третя версія." });
        await edit(olena.actor, page, { title: `${page.title} нова` });
        const [notice, ...more] = await list(maria);
        expect(more).toEqual([]);
        expect(notice).toMatchObject({ kind: "update", changes: 3, read: false, title: `${page.title} нова`, pageId: page.id, spaceName: "Новини", actor: { type: "user", id: olena.id, name: "Олена" } });
        expect(await list(olena)).toMatchObject([{ kind: "update", changes: 2, actor: { name: "Петро" } }]);
        expect(await list(petro)).toMatchObject([{ kind: "update", changes: 1, actor: { name: "Олена" } }]);

        await call("POST", "/api/notifications/read", maria, { ids: [notice.id] });
        await edit(petro.actor, page, { contentMd: "Четверта версія." });
        expect((await list(maria)).map((n) => [n.changes, n.read])).toEqual([[1, false], [3, true]]);
    });

    it("says nothing about a change of tags, status quo saves or an icon", async () => {
        const page = await newPage(olena.actor);
        await watch(maria, page);
        await edit(petro.actor, page, { tags: ["звіт"] });
        await edit(petro.actor, page, { contentMd: page.contentMd });
        await svc.updatePage(petro.actor, page.id, { icon: "🚀" });
        expect(await list(maria)).toEqual([]);
        expect(await watching(petro, page)).toBe(false);
    });

    it("tells the people a text newly mentions, once and for that reason alone", async () => {
        const page = await newPage(olena.actor, { contentMd: `Питання до ${mention(maria)} і ще раз ${mention(maria)}.` });
        expect(await told(maria)).toEqual([`mention ${page.title}`]);
        await watch(maria, page);
        await watch(petro, page);
        await edit(olena.actor, page, { contentMd: `Питання до ${mention(maria)}, ${mention(petro)}, ${mention(olena)}.` });
        expect(await told(petro)).toEqual([`mention ${page.title}`]);
        expect(await told(maria)).toEqual([`update ${page.title}`, `mention ${page.title}`]);
        expect(await list(olena)).toEqual([]);
    });

    it("announces a draft when it is published: new page to the space's followers, mentions included", async () => {
        await call("PUT", `/api/spaces/${space.id}/watch`, petro);
        const draft = await newPage(olena.actor, { status: "draft", contentMd: `Для ${mention(maria)}.` });
        await edit(olena.actor, draft, { contentMd: `Для ${mention(maria)}. Ще.` });
        expect([await list(petro), await list(maria)]).toEqual([[], []]);
        await edit(olena.actor, draft, { status: "published" });
        expect([await told(petro), await told(maria)]).toEqual([[`new_page ${draft.title}`], [`mention ${draft.title}`]]);
    });

    it("tells of a page published again as a change of what readers saw last, not as a new page", async () => {
        const page = await newPage(olena.actor, { contentMd: `Для ${mention(maria)}.` });
        await call("PUT", `/api/spaces/${space.id}/watch`, petro);
        await watch(maria, page);
        await call("POST", "/api/notifications/read", maria, { until: new Date().toISOString() });
        const text = `Для ${mention(maria)} і ${mention(petro)}.`;
        await edit(olena.actor, page, { status: "draft" });
        await edit(olena.actor, page, { status: "published" });
        expect([await list(petro), await unread(maria)]).toEqual([[], 0]);

        await edit(olena.actor, page, { status: "draft" });
        await edit(olena.actor, page, { contentMd: text });
        expect([await list(petro), await unread(maria)]).toEqual([[], 0]);
        await edit(olena.actor, page, { status: "published" });
        expect([await told(petro), (await told(maria))[0], await unread(maria)]).toEqual([[`mention ${page.title}`], `update ${page.title}`, 1]);
    });

    it("announces a copied branch by its first page and does not repeat the mentions of the copied text", async () => {
        const root = await newPage(olena.actor, { contentMd: `Для ${mention(maria)}.` });
        await newPage(olena.actor, { parentId: root.id });
        await db.query("DELETE FROM notifications");
        await call("PUT", `/api/spaces/${space.id}/watch`, petro);
        const copy = await svc.copyPage(olena.actor, root.id, { spaceId: space.id, title: "Копія", withSubpages: true });
        expect(await told(petro)).toEqual(["new_page Копія"]);
        expect(await list(maria)).toEqual([]);
        expect(await watching(olena, copy)).toBe(true);
    });

    it("tells everyone in a thread of a reply, followers of a comment, and the mentioned of a mention", async () => {
        const page = await newPage(olena.actor);
        const first = await svc.addComment(maria.actor, page.id, "Чи **актуально**?");
        expect(await list(olena)).toMatchObject([{ kind: "comment", commentId: first.id, excerpt: "Чи актуально?" }]);
        await call("DELETE", `/api/pages/${page.id}/watch`, maria);
        await svc.addComment(petro.actor, page.id, `Так, ${mention(olena)}`, null, first.id);
        await svc.addComment(maria.actor, page.id, "Дякую", null, first.id);
        expect(await told(maria)).toEqual([`reply ${page.title}`]);
        expect(await told(petro)).toEqual([`reply ${page.title}`]);
        expect(await told(olena)).toEqual([`comment ${page.title}`, `mention ${page.title}`, `comment ${page.title}`]);
    });

    it("tells a person mentioned by an edit of a comment, and drops the notification with the comment", async () => {
        const page = await newPage(olena.actor);
        const comment = await svc.addComment(olena.actor, page.id, `Для ${mention(petro)}`);
        await svc.updateComment(olena.actor, comment.id, `Для ${mention(petro)} та ${mention(maria)}`);
        expect([(await list(petro)).length, await told(maria)]).toEqual([1, [`mention ${page.title}`]]);
        await svc.deleteComment(olena.actor, comment.id);
        expect([await list(petro), await list(maria)]).toEqual([[], []]);
    });

    it("tells the author of a suggestion how it ended, and the followers of the page what changed", async () => {
        const page = await newPage(olena.actor);
        const edited = await svc.createProposal(maria.actor, { kind: "edit", pageId: page.id, baseVersion: page.version, contentMd: "Запропоновано." }).catch((error: Error) => error);
        expect(edited).toBeInstanceOf(Error); // "comment" is not enough to suggest
        const first = await svc.createProposal(petro.actor, { kind: "edit", pageId: page.id, baseVersion: page.version, contentMd: "Запропоновано." });
        await watch(maria, page);
        await svc.acceptProposal(olena.actor, first.id);
        expect(await list(petro)).toMatchObject([{ kind: "proposal_accepted", proposalId: first.id, pageId: page.id, title: page.title }]);
        expect(await list(maria)).toMatchObject([{ kind: "update", actor: { name: "Петро" } }]);
        expect(await list(olena)).toEqual([]);
        expect(await watching(petro, page)).toBe(true);

        const second = await svc.createProposal(petro.actor, { kind: "create", spaceId: space.id, title: "Нова ідея", contentMd: "Ідея." });
        await svc.rejectProposal(olena.actor, second.id, { note: "Не зараз" });
        expect((await list(petro))[0]).toMatchObject({ kind: "proposal_rejected", proposalId: second.id, pageId: null, title: "Нова ідея", spaceName: null });
    });

    it("tells people what an agent does, and an agent nothing", async () => {
        const page = await newPage(olena.actor);
        const comment = await svc.addComment(agent, page.id, `Готово, ${mention(maria)}`);
        await svc.addComment(olena.actor, page.id, "Бачу", null, comment.id);
        expect(await list(maria)).toMatchObject([{ kind: "mention", actor: { type: "agent", name: "notice-agent" } }]);
        expect(await db.query("SELECT DISTINCT user_id FROM notifications WHERE user_id = $1", [agent.id])).toEqual([]);
        expect(await db.query("SELECT 1 FROM watches WHERE user_id = $1", [agent.id])).toEqual([]);
    });

    it("leaves out disabled accounts and people who do not exist", async () => {
        const gone = await makeHuman("Колишня", "read");
        const page = await newPage(olena.actor);
        await watch(gone, page);
        await svc.updateUser(admin.actor, gone.id, { disabled: true });
        await edit(olena.actor, page, { contentMd: `Для ${mention(gone)} і [@Нікого](/u/none).` });
        expect(await db.query("SELECT kind FROM notifications")).toEqual([]);
    });

    it("writes nothing when the action itself fails", async () => {
        const page = await newPage(olena.actor);
        await watch(maria, page);
        await expect(svc.updatePage(petro.actor, page.id, { baseVersion: page.version + 5, contentMd: `${mention(maria)}` })).rejects.toThrow();
        expect(await list(maria)).toEqual([]);
        expect(await watching(petro, page)).toBe(false);
    });
});

describe("following", () => {
    it("comes with creating, editing and commenting, and does not come back once the person stopped", async () => {
        const page = await newPage(olena.actor);
        await edit(petro.actor, page, { contentMd: "Правка." });
        await svc.addComment(maria.actor, page.id, "Коментар");
        expect([await watching(olena, page), await watching(petro, page), await watching(maria, page), await watching(admin, page)]).toEqual([true, true, true, false]);
        expect((await call("DELETE", `/api/pages/${page.id}/watch`, petro)).json()).toEqual({ watching: false });
        await edit(petro.actor, page, { contentMd: "Ще правка." });
        await svc.addComment(petro.actor, page.id, "Ще коментар");
        expect(await watching(petro, page)).toBe(false);
        expect((await watch(petro, page)).json()).toEqual({ watching: true });
        expect(await watching(petro, page)).toBe(true);
    });

    it("needs read access, and an agent follows nothing", async () => {
        const page = await newPage(olena.actor);
        for (const url of [`/api/pages/${page.id}/watch`, `/api/spaces/${space.id}/watch`]) {
            for (const method of ["GET", "PUT", "DELETE"]) expect([method, (await call(method, url, outsider)).statusCode]).toEqual([method, 404]);
        }
        expect(await db.query("SELECT 1 FROM watches WHERE user_id = $1", [outsider.id])).toEqual([]);
    });
});

describe("reading", () => {
    it("hides what the person can no longer open, from the list, the count and the cursor", async () => {
        const open = await newPage(olena.actor);
        const closed = await newPage(olena.actor);
        const trashed = await newPage(olena.actor);
        for (const page of [open, closed, trashed]) await svc.addComment(olena.actor, page.id, `Для ${mention(maria)}`);
        expect([(await list(maria)).length, await unread(maria)]).toEqual([3, 3]);
        await svc.setGrant(admin.actor, { resourceType: "page", resourceId: closed.id, principalType: "user", principalId: maria.id, level: "none" });
        await svc.deletePage(admin.actor, trashed.id);
        expect([await told(maria), await unread(maria)]).toEqual([[`mention ${open.title}`], 1]);
        const paged = (await call("GET", "/api/notifications?limit=1", maria)).json();
        expect([paged.items.length, paged.next]).toEqual([1, null]);
    });

    it("pages through the list without repeats or gaps", async () => {
        const page = await newPage(olena.actor);
        for (let i = 0; i < 7; i++) await svc.addComment(olena.actor, page.id, `№${i} ${mention(maria)}`);
        // Several with one time, as one transaction writes them.
        await db.query("UPDATE notifications SET updated_at = '2026-01-05T10:00:00.123456Z' WHERE id IN (SELECT id FROM notifications LIMIT 4)");
        const seen: string[] = [];
        let cursor = "";
        do {
            const { items, next } = (await call("GET", `/api/notifications?limit=2${cursor && `&cursor=${cursor}`}`, maria)).json();
            seen.push(...items.map((n: NotificationDto) => n.id));
            cursor = next ?? "";
        } while (cursor);
        expect([seen.length, new Set(seen).size]).toEqual([7, 7]);
        for (const bad of ["zzz", Buffer.from('["x","y"]').toString("base64url")]) expect((await call("GET", `/api/notifications?cursor=${bad}`, maria)).statusCode).toBe(400);
    });

    it("reads by id, by comment and all at once, and only the person's own", async () => {
        const page = await newPage(olena.actor);
        const comments = [];
        for (let i = 0; i < 3; i++) comments.push(await svc.addComment(olena.actor, page.id, `№${i} ${mention(maria)} ${mention(petro)}`));
        const [newest] = await list(maria);
        expect((await call("POST", "/api/notifications/read", petro, { ids: [newest.id] })).json()).toEqual({ unread: 3 });
        expect((await call("POST", "/api/notifications/read", maria, { ids: [newest.id] })).json()).toEqual({ unread: 2 });
        expect((await call("POST", "/api/notifications/read", maria, { commentId: comments[0].id })).json()).toEqual({ unread: 1 });
        expect((await call("POST", "/api/notifications/read", maria, {})).statusCode).toBe(400);
        const late = await svc.addComment(olena.actor, page.id, `Пізніше ${mention(maria)}`);
        await db.query("UPDATE notifications SET updated_at = date_trunc('milliseconds', updated_at) + interval '2 milliseconds 400 microseconds' WHERE comment_id = $1", [late.id]);
        expect((await call("POST", "/api/notifications/read", maria, { until: newest.at })).json()).toEqual({ unread: 1 });
        const [shownLate, ...rest] = await list(maria);
        expect([shownLate.read, ...rest.map((n) => n.read)]).toEqual([false, true, true, true]);
        expect((await call("POST", "/api/notifications/read", maria, { until: shownLate.at })).json()).toEqual({ unread: 0 });
        expect(await unread(petro)).toBe(3);
    });

    it("opening a page reads what is said of the page, not its comments or a request to acknowledge it", async () => {
        const page = await newPage(olena.actor, { contentMd: `Для ${mention(maria)}` });
        await watch(maria, page);
        await edit(petro.actor, page, { contentMd: `Для ${mention(maria)}: нове` });
        await svc.addComment(olena.actor, page.id, "Коментар");
        await call("PUT", `/api/pages/${page.id}/acknowledgement`, olena, { audience: [{ type: "user", id: maria.id }] });
        expect(await unread(maria)).toBe(4);
        await call("POST", `/api/discovery/views/${page.id}`, maria);
        expect((await list(maria)).filter((n) => !n.read).map((n) => n.kind).sort()).toEqual(["acknowledgement", "comment"]);
    });

    it("counts at most the newest unread ones", async () => {
        const page = await newPage(olena.actor);
        await db.query(
            "INSERT INTO notifications (id, user_id, kind, page_id, actor_type, actor_id) SELECT 'bulk' || i, $1, 'comment', $2, 'user', $3 FROM generate_series(1, $4::int) i",
            [maria.id, page.id, olena.id, UNREAD_MAX + 20],
        );
        expect(await unread(maria)).toBe(UNREAD_MAX);
    });

    it("keeps a read notification for its time and an unread one for good", async () => {
        const page = await newPage(olena.actor);
        for (const who of [maria, petro]) await svc.addComment(olena.actor, page.id, `Для ${mention(who)}`);
        await db.query("UPDATE notifications SET updated_at = now() - interval '400 days', read_at = CASE WHEN user_id = $1 THEN now() - $2::int * interval '1 day' END", [maria.id, READ_NOTICE_DAYS - 1]);
        const settings = { get: () => 0 } as unknown as Parameters<typeof purgeExpired>[1];
        expect((await purgeExpired(db, settings)).notifications).toBe(0);
        expect((await purgeExpired(db, settings, { now: new Date(Date.now() + 2 * 86_400_000) })).notifications).toBe(1);
        expect([await list(maria), (await list(petro)).length]).toEqual([[], 1]);
    });
});

describe("requests to acknowledge a page", () => {
    const setUp = (page: PageDto, people: Human[], statement = "") => call("PUT", `/api/pages/${page.id}/acknowledgement`, olena, { statement, audience: people.map(({ id }) => ({ type: "user", id })) });
    const remind = (page: PageDto, who = olena) => call("POST", `/api/pages/${page.id}/acknowledgement/remind`, who);
    const anHourPasses = () => db.query("UPDATE notifications SET updated_at = updated_at - $1::int * interval '1 minute'", [REMIND_AGAIN_MIN + 1]);

    it("ask each person once, and only those added when the list changes", async () => {
        const page = await newPage(olena.actor);
        await setUp(page, [maria, olena]);
        await setUp(page, [maria, olena], "Новий текст");
        expect(await told(maria)).toEqual([`acknowledgement ${page.title}`]);
        await setUp(page, [maria, petro]);
        expect([(await list(maria)).length, (await list(petro)).length, await list(olena)]).toEqual([1, 1, []]);
    });

    it("take the request back from people the page no longer asks", async () => {
        const page = await newPage(olena.actor);
        await call("PUT", `/api/pages/${page.id}/acknowledgement`, olena, { audience: [{ type: "group", id: "everyone" }] });
        expect([(await list(petro)).length, (await list(maria)).length]).toEqual([1, 1]);
        await setUp(page, [maria]);
        expect([await list(petro), (await list(maria)).length]).toEqual([[], 1]);
    });

    it("are told only while the page still asks: not to someone who left the group, nor with the feature off", async () => {
        const page = await newPage(olena.actor);
        const group = (await call("POST", "/api/admin/groups", admin, { name: `Продаж ${page.id}` })).json();
        const members = (...people: Human[]) => call("PUT", `/api/admin/groups/${group.id}/members`, admin, { members: people.map(({ id }) => ({ type: "user", id })) });
        expect((await members(maria, petro)).statusCode).toBe(200);
        await call("PUT", `/api/pages/${page.id}/acknowledgement`, olena, { audience: [{ type: "group", id: group.id }] });
        const seen = async () => [(await list(maria)).length, await unread(maria), (await list(petro)).length, await unread(petro)];
        expect(await seen()).toEqual([1, 1, 1, 1]);
        await members(petro);
        expect(await seen()).toEqual([0, 0, 1, 1]);
        const settings = settingsFor(db);
        await settings.update(admin.actor, { "content.acknowledgementsEnabled": false });
        expect(await seen()).toEqual([0, 0, 0, 0]);
        await settings.update(admin.actor, { "content.acknowledgementsEnabled": null });
        await call("POST", `/api/pages/${page.id}/acknowledgement/confirm`, petro, { version: 1 });
        await members();
        expect((await list(petro)).map((n) => n.read)).toEqual([true]);
    });

    it("asks a whole group, but nobody who has acknowledged already", async () => {
        const page = await newPage(olena.actor);
        await setUp(page, []);
        await call("POST", `/api/pages/${page.id}/acknowledgement/confirm`, maria, { version: 1 });
        await call("PUT", `/api/pages/${page.id}/acknowledgement`, olena, { audience: [{ type: "group", id: "everyone" }] });
        expect([(await list(petro)).length, await list(maria)]).toEqual([1, []]);
    });

    it("are read by acknowledging and withdrawn when the page stops asking", async () => {
        const page = await newPage(olena.actor);
        await setUp(page, [maria, petro]);
        await call("POST", `/api/pages/${page.id}/acknowledgement/confirm`, maria, { version: 1 });
        expect(await unread(maria)).toBe(0);
        await call("DELETE", `/api/pages/${page.id}/acknowledgement`, olena);
        expect([(await list(maria)).length, await list(petro)]).toEqual([1, []]);
    });

    it("are repeated by a reminder to those who have not answered, at most once an hour", async () => {
        const page = await newPage(olena.actor);
        await setUp(page, [maria, petro, olena]);
        expect((await remind(page)).json()).toEqual({ reminded: 0 });
        await call("POST", `/api/pages/${page.id}/acknowledgement/confirm`, petro, { version: 1 });
        await anHourPasses();
        expect((await Promise.all([remind(page), remind(page)])).map((res) => res.json().reminded).sort()).toEqual([0, 1]);
        expect(await list(maria)).toMatchObject([{ kind: "acknowledgement", changes: 2, read: false }]);
        expect(await db.query("SELECT detail->>'people' AS people FROM audit_log WHERE action = 'acknowledgement.remind' AND resource_id = $1", [page.id])).toEqual([{ people: "1" }]);
        expect((await remind(page, maria)).statusCode).toBe(403);
        await call("DELETE", `/api/pages/${page.id}/acknowledgement`, olena);
        expect((await remind(page)).statusCode).toBe(409);
    });
});

describe("mail", () => {
    let smtp: SmtpFake;
    const errors: unknown[] = [];
    const mailer = () => new NotificationMailer(db, settingsFor(db), (err) => errors.push(err));
    const due = () => db.query("UPDATE notifications SET mail_at = now() - interval '1 second' WHERE mail_at IS NOT NULL");
    const letters = () => smtp.messages.map((raw) => {
        const { headers, text } = parseMail(raw);
        return { to: headers.To, subject: decodeSubject(headers.Subject), text };
    });
    const configure = (over: Record<string, unknown> = {}) =>
        settingsFor(db).update(admin.actor, { "digest.smtpHost": "127.0.0.1", "digest.smtpPort": smtp.port, "digest.smtpTls": "none", "digest.smtpFrom": "wiki@notice.test", "general.publicUrl": "https://wiki.notice.test/", "notifications.mailEnabled": true, ...over } as never);

    beforeAll(async () => {
        smtp = await startSmtp();
        await configure();
    });
    afterAll(() => smtp?.close());
    beforeEach(() => {
        smtp.messages.length = 0;
        errors.length = 0;
    });

    it("goes out some minutes later to the person, with the whole comment and a link to it", async () => {
        const page = await newPage(olena.actor);
        const comment = await svc.addComment(olena.actor, page.id, `Глянь, ${mention(maria)}:\nдругий рядок`);
        expect(await mailer().tick()).toBe(0);
        await due();
        expect(await mailer().tick()).toBe(1);
        expect(letters()).toEqual([
            {
                to: maria.email,
                subject: `[WikiRazom] Олена згадує вас: ${page.title}`,
                text: `Олена згадує вас: ${page.title}\nПростір: Новини\n\nГлянь, @Марія:\nдругий рядок\n\nhttps://wiki.notice.test/p/${page.id}?comment=${comment.id}\n\nПро що надсилати листи, обирають тут: https://wiki.notice.test/notifications`,
            },
        ]);
        await due();
        expect(await mailer().tick()).toBe(0);
    });

    it("follows the person's choice: personal matters by default, everything, or nothing", async () => {
        const page = await newPage(olena.actor);
        const happen = async (n: number): Promise<string[]> => {
            await edit(olena.actor, page, { contentMd: `Версія ${n}` });
            await svc.addComment(olena.actor, page.id, `Для ${mention(maria)}`);
            await due();
            await mailer().tick();
            await call("POST", "/api/notifications/read", maria, { until: new Date().toISOString() });
            return letters().filter(({ to }) => to === maria.email).map(({ subject }) => subject.replace(/^\[WikiRazom] |: .*/g, ""));
        };
        await watch(maria, page);
        expect((await call("GET", "/api/notifications/mail", maria)).json()).toEqual({ mail: "personal", available: true });
        expect(await happen(1)).toEqual(["Олена згадує вас"]);
        smtp.messages.length = 0;
        expect((await call("PUT", "/api/notifications/mail", maria, { mail: "all" })).statusCode).toBe(204);
        expect((await happen(2)).sort()).toEqual(["Олена згадує вас", "Олена змінює сторінку"]);
        smtp.messages.length = 0;
        await call("PUT", "/api/notifications/mail", maria, { mail: "off" });
        expect(await happen(3)).toEqual([]);
        expect((await call("PUT", "/api/notifications/mail", maria, { mail: "sometimes" })).statusCode).toBe(400);
        await call("PUT", "/api/notifications/mail", maria, { mail: "personal" });
    });

    it("is not sent about what was read here first or can no longer be opened", async () => {
        const read = await newPage(olena.actor, { contentMd: `Для ${mention(maria)}` });
        const closed = await newPage(olena.actor, { contentMd: `Для ${mention(maria)}` });
        await call("POST", `/api/discovery/views/${read.id}`, maria);
        await svc.setGrant(admin.actor, { resourceType: "page", resourceId: closed.id, principalType: "user", principalId: maria.id, level: "none" });
        await due();
        expect(await mailer().tick()).toBe(0);
        expect(await db.query("SELECT 1 FROM notifications WHERE mail_at IS NOT NULL")).toEqual([]);
    });

    it("is tried again later when the server refuses, and given up after the last attempt", async () => {
        const page = await newPage(olena.actor);
        await svc.addComment(olena.actor, page.id, `Для ${mention(maria)}`);
        await configure({ "digest.smtpPort": 1 });
        for (const [index, minutes] of [...MAIL_RETRY_MIN, null].entries()) {
            await due();
            expect(await mailer().tick()).toBe(0);
            const [row] = await db.query<{ wait: number | null; mail_attempts: number }>("SELECT (EXTRACT(EPOCH FROM mail_at - now()) / 60)::float8 AS wait, mail_attempts FROM notifications");
            expect(row.mail_attempts).toBe(index + 1);
            if (minutes === null) expect(row.wait).toBeNull();
            else expect(row.wait).toBeCloseTo(minutes, 0);
        }
        expect(errors).toHaveLength(MAIL_RETRY_MIN.length + 1);
        await configure();
    });

    it("leaves the rest for the next pass when the server does not answer", async () => {
        const page = await newPage(olena.actor);
        for (let i = 0; i < 5; i++) await svc.addComment(olena.actor, page.id, `№${i} ${mention(maria)}`);
        await due();
        await configure({ "digest.smtpPort": 1 });
        await mailer().tick();
        expect(errors).toHaveLength(3);
        await configure();
        expect(await mailer().tick()).toBe(2);
    });

    it("mails news that came while a letter was being sent in a letter of its own", async () => {
        const page = await newPage(olena.actor);
        await call("PUT", "/api/notifications/mail", maria, { mail: "all" });
        await watch(maria, page);
        await edit(olena.actor, page, { contentMd: "Раз" });
        await due();
        const send = db.query.bind(db);
        let isLate = true;
        const slow = Object.assign(Object.create(db) as Db, {
            query: async (sql: string, params?: unknown[]) => {
                if (isLate && sql.startsWith("UPDATE notifications SET mail_at = NULL, mail_attempts = 0")) {
                    isLate = false;
                    await edit(olena.actor, page, { contentMd: "Два" });
                }
                return send(sql, params);
            },
        });
        const once = new NotificationMailer(slow, settingsFor(db), (err) => errors.push(err));
        expect(await once.tick()).toBe(1);
        expect(await db.query("SELECT changes, mail_at IS NOT NULL AS waits FROM notifications WHERE user_id = $1", [maria.id])).toEqual([{ changes: 2, waits: true }]);
        await due();
        expect(await mailer().tick()).toBe(1);
        expect(letters().at(-1)?.subject).toBe(`[WikiRazom] Олена змінює сторінку (змін: 2): ${page.title}`);
        await call("PUT", "/api/notifications/mail", maria, { mail: "personal" });
    });

    it("is off until it is turned on, and without a server, a sender or a public address; what was due then is never sent", async () => {
        const page = await newPage(olena.actor);
        for (const off of [{ "digest.smtpHost": null }, { "digest.smtpFrom": null }, { "general.publicUrl": null }, { "notifications.mailEnabled": null }]) {
            await configure(off);
            expect((await call("GET", "/api/notifications/mail", maria)).json().available).toBe(false);
            await svc.addComment(olena.actor, page.id, `Для ${mention(maria)}`);
            await due();
            expect(await mailer().tick()).toBe(0);
            await configure();
            expect(await mailer().tick()).toBe(0);
        }
        expect([smtp.messages, errors]).toEqual([[], []]);
    });

    it("stops in the middle of a queue when mail is turned off", async () => {
        const page = await newPage(olena.actor);
        for (const who of [maria, petro]) await svc.addComment(olena.actor, page.id, `Для ${mention(who)}`);
        await due();
        const settings = settingsFor(db);
        const watched = Object.create(settings, {
            get: { value: (key: Parameters<typeof settings.get>[0]) => (key === "notifications.mailEnabled" ? smtp.messages.length === 0 : settings.get(key)) },
        }) as typeof settings;
        expect(await new NotificationMailer(db, watched).tick()).toBe(1);
        expect([smtp.messages.length, await db.query("SELECT 1 FROM notifications WHERE mail_at IS NOT NULL")]).toEqual([1, []]);
    });

    it("reaches working addresses behind a queue of refused ones", async () => {
        const page = await newPage(olena.actor);
        const gone = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => makeHuman(`Колишній ${n}`, "read")));
        for (const [index, who] of gone.entries()) {
            await db.query("UPDATE users SET email = $2 WHERE id = $1", [who.id, index % 2 ? `gone${index}@notice.test` : `gone ${index}@notice.test`]);
            await svc.addComment(olena.actor, page.id, `Для ${mention(who)}`);
        }
        await svc.addComment(olena.actor, page.id, `Для ${mention(maria)}`);
        await db.query("UPDATE notifications SET mail_at = now() - CASE WHEN user_id = $1 THEN interval '1 second' ELSE interval '1 minute' END WHERE mail_at IS NOT NULL", [maria.id]);
        expect(await mailer().tick()).toBe(1);
        expect([letters().map(({ to }) => to), errors.length]).toEqual([[maria.email], 6]);
    });

    it("pauses when the server relays for nobody", async () => {
        const page = await newPage(olena.actor);
        for (const n of [1, 2, 3, 4]) {
            const who = await makeHuman(`Далекий ${n}`, "read");
            await db.query("UPDATE users SET email = $2 WHERE id = $1", [who.id, `far${n}@notice.test`]);
            await svc.addComment(olena.actor, page.id, `Для ${mention(who)}`);
        }
        await due();
        expect([await mailer().tick(), errors.length]).toEqual([0, 3]);
        expect(await db.query("SELECT 1 FROM notifications WHERE mail_attempts = 0")).toHaveLength(1);
    });

    it("does not take an SMTP login that is no address for the sender", async () => {
        const missing = async () => (await call("GET", "/api/admin/settings/mail", admin)).json().missing;
        await configure({ "digest.smtpFrom": null, "digest.smtpUser": "apikey" });
        expect(await missing()).toEqual(["digest.smtpFrom"]);
        await configure({ "digest.smtpFrom": null, "digest.smtpUser": "wiki@notice.test" });
        expect(await missing()).toEqual([]);
        await configure({ "digest.smtpFrom": "Вікі <wiki@notice.test>", "digest.smtpUser": null });
        expect(await missing()).toEqual([]);
        await configure();
    });

    it("tells administrators what is missing and why the last letter failed, until one goes out", async () => {
        const status = async () => (await call("GET", "/api/admin/settings/mail", admin)).json();
        expect((await call("GET", "/api/admin/settings/mail", maria)).statusCode).toBe(403);
        await configure({ "digest.smtpHost": null, "digest.smtpFrom": null, "general.publicUrl": null });
        expect((await status()).missing).toEqual(["digest.smtpHost", "digest.smtpFrom", "general.publicUrl"]);

        const strict = await startSmtp(false);
        const login = { "digest.smtpUser": "wiki", "digest.smtpPassword": "wrong-PASSWORD-1" };
        const page = await newPage(olena.actor);
        const fail = async () => {
            await configure({ ...login, "digest.smtpPort": strict.port });
            await svc.addComment(olena.actor, page.id, `Для ${mention(maria)}`);
            await due();
            expect(await mailer().tick()).toBe(0);
            expect(await status()).toEqual({ missing: [], failure: { at: expect.any(String), reason: "SMTP-сервер не прийняв логін або пароль", code: "535" } });
        };
        try {
            await fail();
            await configure(login);
            expect((await call("POST", "/api/admin/settings/test/smtp", admin)).json()).toEqual({ ok: true, message: `Лист надіслано на ${admin.email}` });
            expect((await status()).failure).toBeNull();

            await fail();
            await configure(login);
            await due();
            expect(await mailer().tick()).toBe(2);
            expect((await status()).failure).toBeNull();
        } finally {
            await configure({ "digest.smtpUser": null, "digest.smtpPassword": null });
            await strict.close();
        }
    });

    it("speaks the language of the wiki", async () => {
        const page = await newPage(olena.actor, { contentMd: `Для ${mention(maria)}` });
        await configure({ "general.language": "en" });
        await due();
        await mailer().tick();
        expect(letters()[0].subject).toBe(`[WikiRazom] Олена mentions you: ${page.title}`);
        await configure({ "general.language": null });
    });
});

it("starts again on a database that has the tables", async () => {
    const checks = () => db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM pg_constraint WHERE conrelid IN ('users'::regclass, 'watches'::regclass, 'notifications'::regclass)");
    const before = await checks();
    const { readFileSync } = await import("node:fs");
    await db.query("SELECT 1");
    for (const line of readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8").split("\n").filter((l) => l.includes("mail_notifications"))) await db.query(line.replace(/;$/, ""));
    expect(await checks()).toEqual(before);
});
