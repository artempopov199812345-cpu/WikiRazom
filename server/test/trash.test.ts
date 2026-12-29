/**
 * The trash of a space: a deletion comes back whole, to its old place and with its old access, and only for someone who
 * could have made it.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession, hashPassword } from "../src/auth.js";
import type { PageDto, Services, SpaceDto } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { purgeExpired } from "../src/retention.js";
import { createServices } from "../src/services.js";
import { settingsFor } from "../src/settings/store.js";
import type { Actor, Level } from "../src/types.js";

let db: Db;
let svc: Services;
let admin: Actor;
let space: SpaceDto;
let seq = 0;

async function person(name: string, isAdmin = false): Promise<Actor> {
    const id = newId();
    const email = `trash-${++seq}@test.local`;
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)", [id, email, name, await hashPassword("password-123"), isAdmin]);
    return { type: "user", id, name, email, isAdmin };
}

const page = (title: string, parent?: PageDto): Promise<PageDto> => svc.createPage(admin, { spaceId: space.id, parentId: parent?.id ?? null, title, contentMd: `Текст: ${title}` });
const grant = (type: "space" | "page", id: string, who: Actor, level: Level) =>
    svc.setGrant(admin, { resourceType: type, resourceId: id, principalType: "user", principalId: who.id, level });
const tree = async (who: Actor = admin) => (await svc.getTree(who, space.id)).map((node) => node.title);
const trash = async (who: Actor = admin) => (await svc.listTrash(who, space.id)).map((item) => [item.title, item.pages]);

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    admin = await person("Адмін", true);
}, 120_000);

beforeEach(async () => {
    space = await svc.createSpace(admin, { key: `TR${++seq}`, name: `Простір ${seq}` });
});

afterAll(async () => {
    await db?.close();
});

describe("listTrash", () => {
    it("shows one entry per deletion, latest first, with who deleted it and when it goes for good", async () => {
        const root = await page("Розділ");
        await page("Підсторінка", root);
        const other = await page("Окрема");
        await svc.deletePage(admin, root.id);
        await svc.deletePage(admin, other.id);

        const items = await svc.listTrash(admin, space.id);

        expect(items.map((item) => [item.title, item.pages, item.deletedBy?.name, item.parentDeleted])).toEqual([
            ["Окрема", 1, "Адмін", false],
            ["Розділ", 2, "Адмін", false],
        ]);
        const days = settingsFor(db).get("data.trashRetentionDays");
        expect(Date.parse(items[0].purgeAt!) - Date.parse(items[0].deletedAt)).toBe(days * 86_400_000);
    });

    it("keeps a subpage deleted earlier as an entry of its own", async () => {
        const root = await page("Розділ");
        const child = await page("Видалена раніше", root);
        await page("Разом із розділом", root);
        await svc.deletePage(admin, child.id);
        await svc.deletePage(admin, root.id);

        expect(await trash()).toEqual([["Розділ", 2], ["Видалена раніше", 1]]);
        expect((await svc.listTrash(admin, space.id)).map((item) => item.parentDeleted)).toEqual([false, true]);
    });

    it("shows a deletion only to those who are admin on every page of it", async () => {
        const [spaceAdmin, editor, outsider, partial] = await Promise.all(["Адмін простору", "Редактор", "Чужий", "Без підсторінки"].map((name) => person(name)));
        await grant("space", space.id, spaceAdmin, "admin");
        await grant("space", space.id, editor, "edit");
        await grant("space", space.id, partial, "admin");
        const root = await page("Розділ");
        const child = await page("Закрита", root);
        await grant("page", child.id, partial, "none");
        await svc.deletePage(admin, root.id);

        expect(await trash(spaceAdmin)).toEqual([["Розділ", 2]]);
        expect(await trash(editor)).toEqual([]);
        expect(await trash(partial)).toEqual([]);
        await expect(svc.listTrash(outsider, space.id)).rejects.toMatchObject({ status: 404 });
    });
});

describe("undeletePage", () => {
    it("brings the page back with its subpages, to its old place, and logs it", async () => {
        await page("Перша");
        const middle = await page("Друга");
        const child = await page("Підсторінка", middle);
        await page("Третя");
        await svc.addComment(admin, child.id, "Коментар");
        await svc.deletePage(admin, middle.id);
        expect(await tree()).toEqual(["Перша", "Третя"]);

        const back = await svc.undeletePage(admin, middle.id);

        expect(back).toMatchObject({ id: middle.id, version: middle.version, contentMd: "Текст: Друга" });
        expect(await tree()).toEqual(expect.arrayContaining(["Перша", "Друга", "Підсторінка", "Третя"]));
        expect((await svc.getTree(admin, space.id)).filter((node) => node.parentId === null).map((node) => node.title)).toEqual(["Перша", "Друга", "Третя"]);
        expect(await svc.countComments(admin, child.id)).toBe(1);
        expect(await trash()).toEqual([]);
        const log = await db.one<{ detail: unknown }>("SELECT detail FROM audit_log WHERE action = 'page.undelete' AND resource_id = $1", [middle.id]);
        expect(log?.detail).toEqual({ title: "Друга", restored: 2 });
    });

    it("leaves in the trash a subpage deleted before its parent, and restores it only after the parent", async () => {
        const root = await page("Розділ");
        const child = await page("Видалена раніше", root);
        await svc.deletePage(admin, child.id);
        await svc.deletePage(admin, root.id);

        await expect(svc.undeletePage(admin, child.id)).rejects.toMatchObject({ status: 409 });
        await svc.undeletePage(admin, root.id);
        expect(await tree()).toEqual(["Розділ"]);
        await svc.undeletePage(admin, child.id);
        expect(await tree()).toEqual(expect.arrayContaining(["Розділ", "Видалена раніше"]));
    });

    it("restores the grants with the page: who could not read it before still cannot", async () => {
        const reader = await person("Читач");
        await grant("space", space.id, reader, "read");
        const closed = await page("Закрита");
        await grant("page", closed.id, reader, "none");
        await svc.deletePage(admin, closed.id);
        await svc.undeletePage(admin, closed.id);

        await expect(svc.getPage(reader, closed.id)).rejects.toMatchObject({ status: 404 });
        expect(await tree(reader)).toEqual([]);
    });

    it("refuses people without admin rights, live pages, subpages of a deletion and unknown ids alike", async () => {
        const editor = await person("Редактор");
        await grant("space", space.id, editor, "edit");
        const root = await page("Розділ");
        const child = await page("Підсторінка", root);
        const live = await page("Жива");
        await svc.deletePage(admin, root.id);

        await expect(svc.undeletePage(editor, root.id)).rejects.toMatchObject({ status: 404 });
        for (const id of [live.id, child.id, "нема-такої"]) await expect(svc.undeletePage(admin, id)).rejects.toMatchObject({ status: 404 });
        expect(await tree()).toEqual(["Жива"]);
    });

    it("keeps a restored page through the next purge, and cannot restore a purged one", async () => {
        const kept = await page("Повернута");
        const purged = await page("Прострочена");
        for (const { id } of [kept, purged]) {
            await svc.deletePage(admin, id);
            await db.query("UPDATE pages SET deleted_at = now() - interval '400 days' WHERE id = $1", [id]);
        }
        await svc.undeletePage(admin, kept.id);

        await purgeExpired(db, settingsFor(db));

        expect(await tree()).toEqual(["Повернута"]);
        await expect(svc.undeletePage(admin, purged.id)).rejects.toMatchObject({ status: 404 });
    });
});

describe("REST", () => {
    let app: FastifyInstance;

    beforeAll(async () => {
        app = await buildApp({ db });
    });
    afterAll(async () => {
        await app?.close();
    });

    it("lists the trash of a space and restores a page from it", async () => {
        const headers = { cookie: `wrz_session=${await createSession(db, admin.id)}` };
        const lost = await page("Втрачена");
        await app.inject({ method: "DELETE", url: `/api/pages/${lost.id}`, headers });

        const listed = await app.inject({ method: "GET", url: `/api/spaces/${space.id}/trash`, headers });
        expect(listed.json()).toMatchObject([{ id: lost.id, title: "Втрачена", pages: 1 }]);

        const restored = await app.inject({ method: "POST", url: `/api/pages/${lost.id}/undelete`, headers });
        expect(restored.statusCode).toBe(200);
        expect(restored.json()).toMatchObject({ id: lost.id, title: "Втрачена" });
        expect((await app.inject({ method: "GET", url: `/api/pages/${lost.id}`, headers })).statusCode).toBe(200);
    });
});
