/** Copying a page: what goes along, where its links lead, and that a copy shows nothing its reader could not see before. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession, hashPassword } from "../src/auth.js";
import type { PageDto, Services, SpaceDto } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createServices, MAX_COPY_PAGES } from "../src/services.js";
import type { Actor, Level } from "../src/types.js";

let db: Db;
let svc: Services;
let admin: Actor;
let editor: Actor;
let source: SpaceDto;
let target: SpaceDto;
let seq = 0;

async function person(name: string, isAdmin = false): Promise<Actor> {
    const id = newId();
    const email = `copy-${++seq}@test.local`;
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)", [id, email, name, await hashPassword("password-123"), isAdmin]);
    return { type: "user", id, name, email, isAdmin };
}

const page = (title: string, parent?: PageDto, contentMd = `Текст: ${title}`): Promise<PageDto> => svc.createPage(admin, { spaceId: source.id, parentId: parent?.id ?? null, title, contentMd });
const grant = (type: "space" | "page", id: string, who: Actor, level: Level) => svc.setGrant(admin, { resourceType: type, resourceId: id, principalType: "user", principalId: who.id, level });
const upload = (on: PageDto, name: string) => svc.uploadAttachment(admin, on.id, { fileName: name, mimeType: "text/plain", data: Buffer.from(`Файл ${name}`) });
const write = (on: PageDto, contentMd: string) => svc.updatePage(admin, on.id, { baseVersion: on.version, contentMd });
/** Titles of a space as "parent > child". */
const tree = async (space: SpaceDto, who: Actor = admin) => {
    const nodes = await svc.getTree(who, space.id);
    const titles = new Map(nodes.map((node) => [node.id, node.title]));
    return nodes.map((node) => (node.parentId ? `${titles.get(node.parentId)} > ${node.title}` : node.title)).sort();
};

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    admin = await person("Адмін", true);
}, 120_000);

beforeEach(async () => {
    source = await svc.createSpace(admin, { key: `CS${++seq}`, name: `Звідки ${seq}` });
    target = await svc.createSpace(admin, { key: `CT${++seq}`, name: `Куди ${seq}` });
    editor = await person("Редактор");
    await grant("space", source.id, editor, "read");
    await grant("space", target.id, editor, "edit");
});

afterAll(async () => {
    await db?.close();
});

describe("copyPage", () => {
    it("keeps the team grant and blocks a new guest group including future members", async () => {
        const section = await page("Команда");
        const original = await page("Нотатки", section);
        const destination = await page("Розділ", section);
        const colleague = await person("Колега");
        const guest = await person("Гість");
        const team = await svc.createGroup(admin, { name: `Команда ${++seq}` });
        const guests = await svc.createGroup(admin, { name: `Гості ${++seq}` });
        await svc.setGroupMembers(admin, team.id, [{ type: "user", id: colleague.id }]);
        await svc.setGrant(admin, { resourceType: "space", resourceId: source.id, principalType: "group", principalId: "everyone", level: "none" });
        for (const resourceId of [section.id, destination.id]) {
            await svc.setGrant(admin, { resourceType: "page", resourceId, principalType: "group", principalId: team.id, level: "edit" });
        }
        await svc.setGrant(admin, { resourceType: "page", resourceId: destination.id, principalType: "group", principalId: guests.id, level: "read" });
        const copy = await svc.copyPage(admin, original.id, { spaceId: source.id, parentId: destination.id });
        await svc.setGroupMembers(admin, guests.id, [{ type: "user", id: guest.id }]);
        expect((await svc.getPage(guest, destination.id)).level).toBe("read");
        await expect(svc.getPage(guest, copy.id)).rejects.toMatchObject({ status: 404 });
        expect((await svc.getPage(colleague, copy.id)).level).toBe("edit");
    });

    it("keeps inherited access for a colleague when the destination grants another user read", async () => {
        const section = await page("Команда");
        const original = await page("Нотатки", section);
        const destination = await page("Публічний розділ", section);
        const colleague = await person("Колега");
        const guest = await person("Гість");
        await svc.setGrant(admin, { resourceType: "space", resourceId: source.id, principalType: "group", principalId: "everyone", level: "none" });
        await grant("page", section.id, colleague, "edit");
        await grant("page", destination.id, guest, "read");
        const copy = await svc.copyPage(admin, original.id, { spaceId: source.id, parentId: destination.id });
        await expect(svc.getPage(guest, copy.id)).rejects.toMatchObject({ status: 404 });
        expect((await svc.getPage(colleague, copy.id)).level).toBe("edit");
    });

    it("copies the text and the look of a page as the first version of a page of the copier", async () => {
        const original = await svc.createPage(admin, { spaceId: source.id, title: "Регламент", contentMd: "Текст", tags: ["hr"], reviewIntervalDays: 30, icon: "📘", cover: "mint", status: "draft" });
        await svc.verifyPage(admin, original.id, { baseVersion: 1 });
        await svc.addComment(admin, original.id, "Коментар");

        const copy = await svc.copyPage(editor, original.id, { spaceId: target.id, title: "Регламент 2" });

        expect(copy).toMatchObject({ title: "Регламент 2", spaceId: target.id, parentId: null, contentMd: "Текст", tags: ["hr"], reviewIntervalDays: 30, icon: "📘", cover: "mint", status: "draft", version: 1, verifiedAt: null, level: "edit" });
        expect([copy.owner?.name, copy.createdBy.name]).toEqual(["Редактор", "Редактор"]);
        expect(await svc.listComments(editor, copy.id)).toEqual([]);
        expect(await svc.getPage(admin, original.id)).toMatchObject({ title: "Регламент", version: 1 });
    });

    it("takes the files along: the copy shows its own, which outlive the original", async () => {
        const original = await page("Регламент");
        const file = await upload(original, "a.txt");
        const gone = await upload(original, "b.txt");
        await svc.deleteAttachment(admin, gone.id);
        await write(original, `[a](${file.url}) і [b](${gone.url})`);

        const copy = await svc.copyPage(editor, original.id, { spaceId: target.id });

        const files = await svc.listAttachments(editor, copy.id);
        expect(files.map((item) => [item.fileName, item.uploadedBy.name])).toEqual([["a.txt", "Редактор"]]);
        expect(files[0].id).not.toBe(file.id);
        expect(copy.contentMd).toBe(`[a](${files[0].url}) і [b](${gone.url})`);
        await svc.deleteAttachment(admin, file.id);
        expect((await svc.getAttachment(editor, files[0].id)).data.toString()).toBe("Файл a.txt");
    });

    it("copies the subpages only when asked, in their order, and leads the links between them to the copies", async () => {
        const root = await page("Розділ");
        const outside = await page("Поза розділом");
        const second = await page("Б", root);
        const first = await page("А", root);
        await svc.movePage(admin, first.id, { parentId: root.id, position: 0 });
        const deep = await page("Глибше", first, `[вгору](/p/${root.id}#початок) [сусід](/p/${second.id}) [поза](/p/${outside.id})`);

        const alone = await svc.copyPage(admin, root.id, { spaceId: source.id, title: "Сама" });
        expect((await svc.getTree(admin, source.id)).filter((node) => node.parentId === alone.id)).toEqual([]);

        const copy = await svc.copyPage(admin, root.id, { spaceId: target.id, withSubpages: true });
        expect(await tree(target)).toEqual(["А > Глибше", "Розділ", "Розділ > А", "Розділ > Б"]);
        const nodes = await svc.getTree(admin, target.id);
        const byTitle = new Map(nodes.map((node) => [node.title, node]));
        expect(byTitle.get("А")!.position).toBeLessThan(byTitle.get("Б")!.position);
        expect((await svc.getPage(admin, byTitle.get("Глибше")!.id)).contentMd).toBe(`[вгору](/p/${copy.id}#початок) [сусід](/p/${byTitle.get("Б")!.id}) [поза](/p/${outside.id})`);
        expect((await svc.getPage(admin, deep.id)).contentMd).toContain(root.id);
    });

    it("can put the copy under the page itself without copying the copy", async () => {
        const root = await page("Розділ");
        await page("А", root);
        await svc.copyPage(admin, root.id, { spaceId: source.id, parentId: root.id, title: "Копія", withSubpages: true });
        expect(await tree(source)).toEqual(["Копія > А", "Розділ", "Розділ > А", "Розділ > Копія"]);
    });

    it("leaves out a subpage the copier cannot see, with everything below it", async () => {
        const root = await page("Розділ");
        const hidden = await page("Закрита", root);
        const below = await page("Під закритою", hidden);
        await page("Відкрита", root);
        await grant("page", hidden.id, editor, "none");
        await grant("page", below.id, editor, "read");
        await svc.copyPage(editor, root.id, { spaceId: target.id, withSubpages: true });
        expect(await tree(target)).toEqual(["Розділ", "Розділ > Відкрита"]);
    });

    it("keeps a restricted page closed to those it was closed to, and open to the copier", async () => {
        const root = await page("Розділ");
        const restricted = await page("Обмежена", root);
        const outsider = await person("Сторонній");
        const group = await svc.createGroup(admin, { name: `Усі, крім ${++seq}` });
        await svc.setGroupMembers(admin, group.id, [{ type: "user", id: outsider.id }, { type: "user", id: editor.id }]);
        await grant("space", target.id, outsider, "edit");
        await svc.setGrant(admin, { resourceType: "page", resourceId: restricted.id, principalType: "group", principalId: group.id, level: "none" });
        await grant("page", restricted.id, editor, "read");

        await svc.copyPage(editor, root.id, { spaceId: target.id, withSubpages: true });

        expect(await tree(target, outsider)).toEqual(["Розділ"]);
        const copy = (await svc.getTree(editor, target.id)).find((node) => node.title === "Обмежена");
        expect(copy?.level).toBe("edit");
        const grants = await svc.listGrants(admin, "page", copy!.id);
        expect(grants.map((item) => [item.principalType, item.level]).sort()).toEqual([["group", "none"], ["user", "edit"]]);
    });

    it("keeps the denials a page inherits, unless its new place has them too or a nearer rule lifts them", async () => {
        const section = await page("Закритий розділ");
        const salaries = await page("Зарплати", section);
        const outsider = await person("Сторонній");
        const exception = await person("Виняток");
        for (const who of [outsider, exception]) {
            await grant("space", target.id, who, "read");
            await grant("page", section.id, who, "none");
        }
        await grant("page", salaries.id, exception, "read");

        const copy = await svc.copyPage(editor, salaries.id, { spaceId: target.id });
        expect(await tree(target, outsider)).toEqual([]);
        expect(await tree(target, exception)).toEqual(["Зарплати"]);
        expect((await svc.getPage(editor, copy.id)).level).toBe("edit");

        const beside = await svc.copyPage(admin, salaries.id, { spaceId: source.id, parentId: section.id });
        expect(await svc.listGrants(admin, "page", beside.id)).toEqual([]);
    });

    it("keeps a denial that the page and its new place share, when the new place gives access nearer", async () => {
        const original = await page("Обмежена");
        const open = await page("Відкритий розділ");
        const below = await page("Підрозділ", open);
        const [outsider, member] = [await person("Сторонній"), await person("Учасник")];
        const group = await svc.createGroup(admin, { name: `Гості ${++seq}` });
        await svc.setGroupMembers(admin, group.id, [{ type: "user", id: member.id }]);
        await grant("space", source.id, outsider, "none");
        await svc.setGrant(admin, { resourceType: "space", resourceId: source.id, principalType: "group", principalId: group.id, level: "none" });
        const closed = await page("Закритий розділ");
        await grant("page", closed.id, member, "none");
        for (const parentId of [null, closed.id]) {
            const copy = await svc.copyPage(admin, original.id, { spaceId: source.id, parentId, title: "Копія" });
            expect(await svc.listGrants(admin, "page", copy.id)).toEqual([]); // the denial of the space holds there by itself
        }
        for (const who of [outsider, member]) await grant("page", open.id, who, "read");
        await grant("page", open.id, editor, "edit");

        await svc.copyPage(editor, original.id, { spaceId: source.id, parentId: open.id, title: "Копія" });
        await svc.copyPage(editor, original.id, { spaceId: source.id, parentId: below.id, title: "Копія нижче" });
        for (const who of [outsider, member]) expect(await tree(source, who)).toEqual(["Відкритий розділ", "Відкритий розділ > Підрозділ"]);
        expect(await tree(source, editor)).toContain("Підрозділ > Копія нижче");
    });

    it("leaves a copy beside its original open to those who can read the original", async () => {
        const section = await page("Розділ команди");
        const original = await page("Нотатки", section);
        const colleague = await person("Колега");
        const team = await svc.createGroup(admin, { name: `Команда ${++seq}` });
        await svc.setGroupMembers(admin, team.id, [editor, colleague].map(({ id }) => ({ type: "user", id })));
        await db.query("DELETE FROM grants WHERE resource_id = $1", [source.id]);
        await svc.setGrant(admin, { resourceType: "space", resourceId: source.id, principalType: "group", principalId: "everyone", level: "none" });
        await svc.setGrant(admin, { resourceType: "page", resourceId: section.id, principalType: "group", principalId: team.id, level: "edit" });

        const copy = await svc.copyPage(editor, original.id, { spaceId: source.id, parentId: section.id, title: "Копія" });
        expect((await svc.getPage(colleague, copy.id)).level).toBe("edit");
        expect(await svc.listGrants(admin, "page", copy.id)).toEqual([]);
    });

    it("keeps the denials of a whole space", async () => {
        const original = await page("Регламент");
        const outsider = await person("Сторонній");
        await grant("space", source.id, outsider, "none");
        await grant("space", target.id, outsider, "read");
        await svc.copyPage(editor, original.id, { spaceId: target.id });
        expect(await tree(target, outsider)).toEqual([]);
    });

    it("leaves an admin of the new place an admin of a restricted copy", async () => {
        const original = await page("Обмежена");
        const outsider = await person("Сторонній");
        await grant("page", original.id, outsider, "none");
        await grant("space", target.id, editor, "admin");
        const copy = await svc.copyPage(editor, original.id, { spaceId: target.id });
        expect(copy.level).toBe("admin");
        await svc.deletePage(editor, copy.id);
        expect(await tree(target)).toEqual([]);
    });

    it("needs read on the page and edit on the new place", async () => {
        const original = await page("Регламент");
        const parent = await svc.createPage(admin, { spaceId: target.id, title: "Батьківська" });
        const outsider = await person("Сторонній");
        await expect(svc.copyPage(outsider, original.id, { spaceId: target.id })).rejects.toMatchObject({ status: 404 });
        await expect(svc.copyPage(editor, original.id, { spaceId: source.id })).rejects.toMatchObject({ status: 403 });
        await expect(svc.copyPage(editor, original.id, { spaceId: source.id, parentId: parent.id })).rejects.toMatchObject({ status: 400 });
        await expect(svc.copyPage(editor, original.id, { spaceId: target.id, title: "  " })).rejects.toMatchObject({ status: 400 });
        expect(await tree(target)).toEqual(["Батьківська"]);
        expect((await svc.copyPage(editor, original.id, { spaceId: target.id, parentId: parent.id })).parentId).toBe(parent.id);
    });

    it("is refused to an agent whose token may not create pages", async () => {
        const original = await page("Регламент");
        const agent: Actor = { type: "agent", id: newId(), name: "Агент", token: { id: newId(), spaceIds: null, pageIds: null, maxLevel: "edit", tools: ["update_page"] } };
        await expect(svc.copyPage(agent, original.id, { spaceId: target.id })).rejects.toMatchObject({ status: 403 });
    });

    it("counts the copied files towards the quota of the space, and writes nothing when they do not fit", async () => {
        const original = await page("Регламент");
        await upload(original, "a.txt");
        process.env.WIKI_SPACE_BYTES = "5";
        try {
            await expect(svc.copyPage(editor, original.id, { spaceId: target.id })).rejects.toMatchObject({ status: 413 });
        } finally {
            delete process.env.WIKI_SPACE_BYTES;
        }
        expect(await tree(target)).toEqual([]);
    });

    it("refuses a branch over the limit", async () => {
        const root = await page("Розділ");
        await db.query("INSERT INTO pages (id, space_id, parent_id, title, created_by_type, updated_by_type) SELECT gen_random_uuid()::text, $1, $2, 'п' || n, 'user', 'user' FROM generate_series(1, $3::int) n", [source.id, root.id, MAX_COPY_PAGES]);
        await db.query("UPDATE spaces SET name = name WHERE id = $1", [source.id]);
        await expect(svc.copyPage(admin, root.id, { spaceId: target.id, withSubpages: true })).rejects.toMatchObject({ status: 400 });
    });

    it("answers 201 over HTTP and records each new page with its source", async () => {
        const root = await page("Розділ");
        await page("А", root);
        const app = await buildApp({ db });
        try {
            const headers = { cookie: `wrz_session=${await createSession(db, editor.id)}` };
            const reply = await app.inject({ method: "POST", url: `/api/pages/${root.id}/copy`, headers, payload: { spaceId: target.id, withSubpages: true } });
            expect(reply.statusCode).toBe(201);
            const rows = await db.query("SELECT action, detail FROM audit_log WHERE detail->>'spaceId' = $1 AND action = 'page.create' ORDER BY id", [target.id]);
            expect(rows.map((row) => row.detail.title)).toEqual(["Розділ", "А"]);
            expect(rows[0].detail.copiedFrom).toBe(root.id);
        } finally {
            await app.close();
        }
    });
});
