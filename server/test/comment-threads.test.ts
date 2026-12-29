/** Threads, edits and deletion of comments: who may do what, and what happens to the replies. */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession, hashPassword } from "../src/auth.js";
import type { Services, SpaceDto } from "../src/contract.js";
import { encodeCursor } from "../src/cursor.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createServices } from "../src/services.js";
import type { Actor, Level } from "../src/types.js";

let db: Db;
let svc: Services;
let admin: Actor;
let author: Actor;
let other: Actor;
let editor: Actor;
let reader: Actor;
let space: SpaceDto;
let pageId: string;
let seq = 0;

async function person(name: string, isAdmin = false): Promise<Actor> {
    const id = newId();
    const email = `thread-${++seq}@test.local`;
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)", [id, email, name, await hashPassword("password-123"), isAdmin]);
    return { type: "user", id, name, email, isAdmin };
}
const grant = (who: Actor, level: Level) => svc.setGrant(admin, { resourceType: "space", resourceId: space.id, principalType: "user", principalId: who.id, level });
const reply = (who: Actor, to: string, body = "Відповідь") => svc.addComment(who, pageId, body, null, to);
const bodies = async () => (await svc.listComments(admin, pageId)).map((comment) => comment.body);

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    admin = await person("Адмін", true);
    author = await person("Автор");
    other = await person("Інший");
    editor = await person("Редактор");
    reader = await person("Читач");
}, 120_000);

beforeEach(async () => {
    space = await svc.createSpace(admin, { key: `TH${++seq}`, name: `Простір ${seq}` });
    for (const [who, level] of [[author, "comment"], [other, "comment"], [editor, "edit"], [reader, "read"]] as const) await grant(who, level);
    pageId = (await svc.createPage(admin, { spaceId: space.id, title: "Сторінка", contentMd: "Текст" })).id;
});

afterAll(async () => {
    await db?.close();
});

describe("replies", () => {
    it("join the thread, also when they answer another reply", async () => {
        const first = await svc.addComment(author, pageId, "Питання", { blockId: null, quote: "Текст" });
        expect(first).toMatchObject({ parentId: null, editedAt: null });
        const answer = await reply(other, first.id);
        expect(answer).toMatchObject({ parentId: first.id, anchor: null, body: "Відповідь" });
        expect((await reply(author, answer.id)).parentId).toBe(first.id);
        expect(await svc.countComments(author, pageId)).toBe(3);
    });

    it("are refused with a quote, to a comment of another page, to none, and without the right to comment", async () => {
        const first = await svc.addComment(author, pageId, "Питання");
        const elsewhere = await svc.createPage(admin, { spaceId: space.id, title: "Інша", contentMd: "Текст" });
        await expect(svc.addComment(other, pageId, "Ні", { blockId: null, quote: "Текст" }, first.id)).rejects.toMatchObject({ status: 400 });
        await expect(svc.addComment(other, elsewhere.id, "Ні", null, first.id)).rejects.toMatchObject({ status: 404 });
        await expect(reply(other, newId())).rejects.toMatchObject({ status: 404 });
        await expect(reply(reader, first.id)).rejects.toMatchObject({ status: 403 });
        expect(await bodies()).toEqual(["Питання"]);
    });

    it("are not resolved on their own", async () => {
        const first = await svc.addComment(author, pageId, "Питання");
        const answer = await reply(other, first.id);
        await expect(svc.resolveComment(other, answer.id, true)).rejects.toMatchObject({ status: 400 });
        expect((await svc.resolveComment(author, first.id, true)).resolved).toBe(true);
    });

    it("open a resolved thread again", async () => {
        const first = await svc.addComment(author, pageId, "Питання");
        await svc.resolveComment(author, first.id, true);
        await reply(other, first.id);
        expect((await svc.listComments(author, pageId))[0].resolved).toBe(false);
    });
});

describe("a list read in pages", () => {
    it("leaves nothing out when the last comment of a page is deleted before the next is read", async () => {
        const added = [];
        for (let n = 0; n < 5; n++) added.push(await svc.addComment(author, pageId, `К${n}`));
        const last = added[1];
        const next = () => svc.listComments(author, pageId, { limit: 2, cursor: encodeCursor([last.createdAt, last.id]) });
        expect((await next()).map((comment) => comment.body)).toEqual(["К2", "К3"]);
        await svc.deleteComment(author, last.id);
        expect((await next()).map((comment) => comment.body)).toContain("К2");
        for (const parts of [[last.id], ["учора", last.id], ["2026-99-99T99:99:99Z", last.id]]) await expect(svc.listComments(author, pageId, { cursor: encodeCursor(parts) })).rejects.toMatchObject({ status: 400 });
    });
});

describe("editing", () => {
    it("is for the author alone and marks the comment, unless the text is the same", async () => {
        const first = await svc.addComment(author, pageId, "Питання");
        for (const who of [other, editor, admin]) await expect(svc.updateComment(who, first.id, "Ні")).rejects.toMatchObject({ status: 403 });
        expect(await svc.updateComment(author, first.id, " Питання ")).toMatchObject({ body: "Питання", editedAt: null });
        const changed = await svc.updateComment(author, first.id, "Уточнене питання");
        expect(changed).toMatchObject({ body: "Уточнене питання", createdAt: first.createdAt });
        expect(Date.parse(changed.editedAt!)).toBeGreaterThanOrEqual(Date.parse(first.createdAt));
        await expect(svc.updateComment(author, first.id, " ")).rejects.toMatchObject({ status: 400 });
        await expect(svc.updateComment(author, first.id, "ї".repeat(5001))).rejects.toMatchObject({ status: 400 });
    });

    it("ends with the right to comment and while comments are switched off", async () => {
        const first = await svc.addComment(author, pageId, "Питання");
        await grant(author, "read");
        await expect(svc.updateComment(author, first.id, "Ні")).rejects.toMatchObject({ status: 403 });
        await grant(author, "none");
        await expect(svc.updateComment(author, first.id, "Ні")).rejects.toMatchObject({ status: 404 });
        expect(await bodies()).toEqual(["Питання"]);
    });
});

describe("deletion", () => {
    it("is for the author while nobody else has replied", async () => {
        const first = await svc.addComment(author, pageId, "Питання");
        await reply(author, first.id, "Доповнення");
        await expect(svc.deleteComment(other, first.id)).rejects.toMatchObject({ status: 403 });
        await expect(svc.deleteComment(editor, first.id)).rejects.toMatchObject({ status: 403 });
        const answer = await reply(other, first.id);
        await expect(svc.deleteComment(author, first.id)).rejects.toMatchObject({ status: 409 });
        expect(await bodies()).toEqual(["Питання", "Доповнення", "Відповідь"]);
        await svc.deleteComment(other, answer.id);
        await svc.deleteComment(author, first.id);
        expect(await bodies()).toEqual([]);
    });

    it("by an admin of the space takes the whole thread, and only it", async () => {
        const lead = await person("Адмін простору");
        await grant(lead, "admin");
        const first = await svc.addComment(author, pageId, "Питання");
        await reply(other, first.id);
        await svc.addComment(other, pageId, "Окремий");
        await svc.deleteComment(lead, first.id);
        expect(await bodies()).toEqual(["Окремий"]);
        expect(await db.one("SELECT actor_id, detail FROM audit_log WHERE action = 'comment.delete' ORDER BY id DESC LIMIT 1")).toMatchObject({ actor_id: lead.id, detail: { pageId, replies: 1 } });
    });
});

describe("over HTTP", () => {
    it("replies, changes, resolves and deletes", async () => {
        const app: FastifyInstance = await buildApp({ db });
        try {
            const headers = { cookie: `wrz_session=${await createSession(db, author.id)}` };
            const post = (payload: object) => app.inject({ method: "POST", url: `/api/pages/${pageId}/comments`, headers, payload });
            const first = (await post({ body: "Питання" })).json();
            const answer = await post({ body: "Ще", parentId: first.id });
            expect([answer.statusCode, answer.json().parentId]).toEqual([201, first.id]);
            const url = `/api/comments/${first.id}`;
            const patch = (payload: object) => app.inject({ method: "PATCH", url, headers, payload });
            expect((await patch({ body: "Нове" })).json()).toMatchObject({ body: "Нове", resolved: false });
            expect((await patch({ resolved: true })).json()).toMatchObject({ body: "Нове", resolved: true });
            for (const wrong of [{}, { body: "Нове", resolved: false }, { body: "ї".repeat(5001) }]) expect((await patch(wrong)).statusCode).toBe(400);
            expect((await app.inject({ method: "DELETE", url, headers })).statusCode).toBe(204);
            expect((await app.inject({ method: "GET", url: `/api/pages/${pageId}/comments`, headers })).json()).toEqual([]);
        } finally {
            await app.close();
        }
    });
});
