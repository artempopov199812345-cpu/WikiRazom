/** Page templates: who sees and changes them, what a page made from one gets, and that their files need no other page. */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fileIdsIn } from "../src/page-links.js";
import { createSession, hashPassword } from "../src/auth.js";
import type { PageDto, Services, SpaceDto } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createServices } from "../src/services.js";
import type { Actor, Level } from "../src/types.js";

let db: Db;
let svc: Services;
let admin: Actor;
let owner: Actor;
let editor: Actor;
let space: SpaceDto;
let other: SpaceDto;
let seq = 0;

async function person(name: string, isAdmin = false): Promise<Actor> {
    const id = newId();
    const email = `template-${++seq}@test.local`;
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)", [id, email, name, await hashPassword("password-123"), isAdmin]);
    return { type: "user", id, name, email, isAdmin };
}

const grant = (on: SpaceDto, who: Actor, level: Level) => svc.setGrant(admin, { resourceType: "space", resourceId: on.id, principalType: "user", principalId: who.id, level });
const page = (contentMd = "## Мета"): Promise<PageDto> => svc.createPage(admin, { spaceId: space.id, title: "Зразок", contentMd });
const blobs = async () => Number((await db.one("SELECT count(*) n FROM attachment_blobs"))!.n);
/** A sample page that shows one of its two files. */
async function pageWithFile(): Promise<{ sample: PageDto; fileUrl: string }> {
    const sample = await page();
    const file = await svc.uploadAttachment(admin, sample.id, { fileName: "схема.txt", mimeType: "text/plain", data: Buffer.from(`Схема ${++seq}`) });
    await svc.uploadAttachment(admin, sample.id, { fileName: "зайвий.txt", mimeType: "text/plain", data: Buffer.from(`Зайвий ${++seq}`) });
    return { sample: await svc.updatePage(admin, sample.id, { baseVersion: 1, contentMd: `[Схема](${file.url})` }), fileUrl: file.url };
}

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    admin = await person("Адмін", true);
}, 120_000);

beforeEach(async () => {
    await db.query("DELETE FROM page_templates");
    space = await svc.createSpace(admin, { key: `TA${++seq}`, name: `Простір ${seq}` });
    other = await svc.createSpace(admin, { key: `TB${++seq}`, name: `Інший ${seq}` });
    owner = await person("Власник");
    editor = await person("Редактор");
    await grant(space, owner, "admin");
    await grant(space, editor, "edit");
});

afterAll(async () => {
    await db?.close();
});

describe("page templates", () => {
    it("does not publish an attachment mentioned only in an example on the sample page", async () => {
        const { sample, fileUrl } = await pageWithFile();
        await svc.setGrant(admin, { resourceType: "page", resourceId: sample.id, principalType: "user", principalId: editor.id, level: "none" });
        const contentMd = [fileUrl, "`[inline](" + fileUrl + ")`", "~~~text\nGET " + fileUrl + "\n![example](" + fileUrl + ")\n~~~"].join("\n\n");
        const saved = await svc.updatePage(admin, sample.id, { baseVersion: sample.version, contentMd });
        const template = await svc.createTemplate(admin, { pageId: sample.id, name: "API" });
        const made = await svc.createPage(editor, { spaceId: space.id, title: "API", templateId: template.id });
        expect(await svc.listAttachments(editor, made.id)).toEqual([]);
        expect(made.contentMd).toBe(saved.contentMd);
    });

    it("recognizes displayed attachments in Markdown, sized images and HTML tables", () => {
        const text = [
            "[file](/api/attachments/a?download=1) ![image](/api/attachments/b)",
            '<img alt="scheme" src="/api/attachments/c" width="300">',
            '<table><tr><td><a href="/api/attachments/d">doc</a></td></tr></table>',
            "[external](https://example.org/api/attachments/e)",
            "    [code](/api/attachments/f)",
            "<!-- <img alt=\"example\" src=\"/api/attachments/g\"> -->",
        ].join("\n\n");
        expect(fileIdsIn(text)).toEqual(new Set(["a", "b", "c", "d"]));
    });

    it("gives a new page the text of the template, as the page of its author", async () => {
        const template = await svc.createTemplate(owner, { spaceId: space.id, pageId: (await page()).id, name: " Протокол\nзустрічі ", description: "Для нарад" });
        expect(template).toMatchObject({ name: "Протокол зустрічі", description: "Для нарад", spaceId: space.id, canManage: true, updatedBy: { name: "Власник" } });
        const made = await svc.createPage(editor, { spaceId: space.id, title: "Нарада", templateId: template.id });
        expect(made).toMatchObject({ title: "Нарада", contentMd: "## Мета", version: 1, createdBy: { name: "Редактор" } });
    });

    it("lists the templates of the space, then those of the whole wiki, and says which the viewer manages", async () => {
        const { id: pageId } = await page();
        await svc.createTemplate(admin, { pageId, name: "Загальний" });
        await svc.createTemplate(admin, { spaceId: space.id, pageId, name: "Б" });
        await svc.createTemplate(admin, { spaceId: space.id, pageId, name: "а" });
        await svc.createTemplate(admin, { spaceId: other.id, pageId, name: "Чужий" });
        const list = async (who: Actor) => (await svc.listTemplates(who, space.id)).map((item) => [item.name, item.canManage]);
        expect(await list(owner)).toEqual([["а", true], ["Б", true], ["Загальний", false]]);
        expect(await list(editor)).toEqual([["а", false], ["Б", false], ["Загальний", false]]);
        expect(await list(admin)).toEqual([["а", true], ["Б", true], ["Загальний", true]]);
        await expect(svc.listTemplates(editor, other.id)).rejects.toMatchObject({ status: 404 });
    });

    it("lets only the admins of a space change its templates, and only workspace admins those of the wiki", async () => {
        const { id: pageId } = await page();
        const own = await svc.createTemplate(owner, { spaceId: space.id, pageId, name: "Свій" });
        const wide = await svc.createTemplate(admin, { pageId, name: "Загальний" });
        await expect(svc.createTemplate(editor, { spaceId: space.id, pageId, name: "Ні" })).rejects.toMatchObject({ status: 403 });
        await expect(svc.createTemplate(owner, { pageId, name: "Ні" })).rejects.toMatchObject({ status: 403 });
        for (const [who, id] of [[editor, own.id], [owner, wide.id]] as const) {
            await expect(svc.updateTemplate(who, id, { name: "Ні" })).rejects.toMatchObject({ status: 403 });
            await expect(svc.deleteTemplate(who, id)).rejects.toMatchObject({ status: 403 });
        }
        expect(await svc.updateTemplate(owner, own.id, { name: "Новий" })).toMatchObject({ name: "Новий", description: "" });
        expect((await svc.getTemplate(owner, own.id)).contentMd).toBe("## Мета");
    });

    it("hides a template from those who do not see its space, and is not used outside it", async () => {
        const { id: pageId } = await page();
        const foreign = await svc.createTemplate(admin, { spaceId: other.id, pageId, name: "Чужий" });
        await expect(svc.getTemplate(editor, foreign.id)).rejects.toMatchObject({ status: 404, message: "Шаблон не знайдено" });
        await expect(svc.updateTemplate(editor, foreign.id, {})).rejects.toMatchObject({ status: 404 });
        await expect(svc.createPage(editor, { spaceId: space.id, title: "Ні", templateId: foreign.id })).rejects.toMatchObject({ status: 404 });
        await expect(svc.createPage(editor, { spaceId: space.id, title: "Ні", templateId: "немає" })).rejects.toMatchObject({ status: 404 });
        expect((await svc.getTree(admin, space.id)).map((node) => node.title)).toEqual(["Зразок"]);
    });

    it("does not take the text of a page its author cannot read", async () => {
        const hidden = await svc.createPage(admin, { spaceId: other.id, title: "Закрита", contentMd: "Таємно" });
        await expect(svc.createTemplate(owner, { spaceId: space.id, pageId: hidden.id, name: "Ні" })).rejects.toMatchObject({ status: 404 });
        const own = await svc.createTemplate(owner, { spaceId: space.id, pageId: (await page()).id, name: "Свій" });
        await expect(svc.updateTemplate(owner, own.id, { pageId: hidden.id })).rejects.toMatchObject({ status: 404 });
    });

    it("keeps the files it shows after the sample page has lost them, and gives each page its own", async () => {
        const { sample, fileUrl } = await pageWithFile();
        const template = await svc.createTemplate(owner, { spaceId: space.id, pageId: sample.id, name: "Зі схемою" });
        for (const file of await svc.listAttachments(admin, sample.id)) await svc.deleteAttachment(admin, file.id);

        const made = await svc.createPage(editor, { spaceId: space.id, title: "Сторінка", templateId: template.id });
        const files = await svc.listAttachments(editor, made.id);
        expect(files.map((file) => [file.fileName, file.uploadedBy.name])).toEqual([["схема.txt", "Редактор"]]);
        expect(made.contentMd).toBe(`[Схема](${files[0].url})`);
        expect(files[0].url).not.toBe(fileUrl);
        expect((await svc.getAttachment(editor, files[0].id)).data.toString()).toContain("Схема");
    });

    it("frees its files when it is deleted or takes another text", async () => {
        const before = await blobs();
        const { sample } = await pageWithFile();
        const first = await svc.createTemplate(owner, { spaceId: space.id, pageId: sample.id, name: "Перший" });
        const second = await svc.createTemplate(owner, { spaceId: space.id, pageId: sample.id, name: "Другий" });
        for (const file of await svc.listAttachments(admin, sample.id)) await svc.deleteAttachment(admin, file.id);
        expect(await blobs()).toBe(before + 1);
        await svc.updateTemplate(owner, first.id, { name: "Інша назва" });
        await svc.deleteTemplate(owner, second.id);
        expect(await blobs()).toBe(before + 1);
        await svc.updateTemplate(owner, first.id, { pageId: (await page()).id });
        expect(await blobs()).toBe(before);

        const again = await pageWithFile();
        const third = await svc.createTemplate(owner, { spaceId: space.id, pageId: again.sample.id, name: "Третій" });
        for (const file of await svc.listAttachments(admin, again.sample.id)) await svc.deleteAttachment(admin, file.id);
        await svc.deleteTemplate(owner, third.id);
        expect(await blobs()).toBe(before);
    });

    it("gives a page with a text of its own only the files that text shows", async () => {
        const { sample, fileUrl } = await pageWithFile();
        const template = await svc.createTemplate(owner, { spaceId: space.id, pageId: sample.id, name: "Зі схемою" });
        const filled = await svc.createPage(editor, { spaceId: space.id, title: "Заповнена", templateId: template.id, contentMd: `Ось [схема](${fileUrl})` });
        const [file] = await svc.listAttachments(editor, filled.id);
        expect(filled.contentMd).toBe(`Ось [схема](${file.url})`);
        const bare = await svc.createPage(editor, { spaceId: space.id, title: "Без схеми", templateId: template.id, contentMd: "Текст" });
        expect(await svc.listAttachments(editor, bare.id)).toEqual([]);
    });

    it("leads the links of the sample to itself to the new page, after a change of the template as well", async () => {
        const sample = await page();
        const elsewhere = await page();
        await svc.updatePage(admin, sample.id, { baseVersion: 1, contentMd: `[Мета](/p/${sample.id}#мета) [інша](/p/${elsewhere.id})` });
        const template = await svc.createTemplate(owner, { spaceId: space.id, pageId: sample.id, name: "Зі змістом" });
        const first = await svc.createPage(editor, { spaceId: space.id, title: "Перша", templateId: template.id });
        expect(first.contentMd).toBe(`[Мета](/p/${first.id}#мета) [інша](/p/${elsewhere.id})`);
        await svc.updateTemplate(owner, template.id, { pageId: first.id });
        const second = await svc.createPage(editor, { spaceId: space.id, title: "Друга", templateId: template.id });
        expect(second.contentMd).toBe(`[Мета](/p/${second.id}#мета) [інша](/p/${elsewhere.id})`);
    });

    it("leaves a file of another page there, also when its author can read that page", async () => {
        const secret = await svc.createPage(admin, { spaceId: other.id, title: "Закрита" });
        const file = await svc.uploadAttachment(admin, secret.id, { fileName: "зарплати.txt", mimeType: "text/plain", data: Buffer.from("Зарплати") });
        const contentMd = `[файл](${file.url})\n\nПриклад \`${file.url}\`:\n\n\`\`\`text\n${file.url}\n\`\`\``;
        const template = await svc.createTemplate(admin, { pageId: (await page(contentMd)).id, name: "З чужим файлом" });
        const made = await svc.createPage(editor, { spaceId: space.id, title: "Сторінка", templateId: template.id });
        expect([made.contentMd, await svc.listAttachments(editor, made.id)]).toEqual([contentMd, []]);
        await expect(svc.getAttachment(editor, file.id)).rejects.toMatchObject({ status: 404 });
    });

    it("shows none of a space to those who read only a page of it, and none at all to a token of certain pages", async () => {
        const open = await page();
        const { id: pageId } = await page("Закритий текст");
        const own = await svc.createTemplate(admin, { spaceId: space.id, pageId, name: "Простору" });
        const wide = await svc.createTemplate(admin, { pageId, name: "Загальний" });
        const guest = await person("Гість");
        await svc.setGrant(admin, { resourceType: "page", resourceId: open.id, principalType: "user", principalId: guest.id, level: "edit" });
        expect((await svc.listTemplates(guest, space.id)).map((item) => item.name)).toEqual(["Загальний"]);
        await expect(svc.getTemplate(guest, own.id)).rejects.toMatchObject({ status: 404 });
        await expect(svc.createPage(guest, { spaceId: space.id, parentId: open.id, title: "Ні", templateId: own.id })).rejects.toMatchObject({ status: 404 });
        expect((await svc.createPage(guest, { spaceId: space.id, parentId: open.id, title: "Так", templateId: wide.id })).contentMd).toBe("Закритий текст");

        const { id: agentId } = await svc.createAgent(admin, { name: `Агент ${++seq}` });
        await svc.setGrant(admin, { resourceType: "space", resourceId: space.id, principalType: "agent", principalId: agentId, level: "edit" });
        const agent = async (pageIds: string[] | null): Promise<Actor> => {
            const { info } = await svc.createToken(admin, agentId, { name: "Токен", maxLevel: "edit", spaceIds: null, pageIds });
            return { type: "agent", id: agentId, name: "Агент", token: { id: info.id, spaceIds: null, pageIds, maxLevel: "edit", tools: null } };
        };
        expect(await svc.listTemplates(await agent(null), space.id)).toHaveLength(2);
        const limited = await agent([open.id]);
        expect(await svc.listTemplates(limited, space.id)).toEqual([]);
        for (const id of [own.id, wide.id]) await expect(svc.getTemplate(limited, id)).rejects.toMatchObject({ status: 404 });
    });

    it("counts its files towards the quota of the space of the page", async () => {
        const { sample } = await pageWithFile();
        const template = await svc.createTemplate(admin, { pageId: sample.id, name: "Загальний" });
        await grant(other, editor, "edit");
        process.env.WIKI_SPACE_BYTES = "5";
        try {
            await expect(svc.createPage(editor, { spaceId: other.id, title: "Ні", templateId: template.id })).rejects.toMatchObject({ status: 413 });
        } finally {
            delete process.env.WIKI_SPACE_BYTES;
        }
        expect(await svc.getTree(admin, other.id)).toEqual([]);
    });

    it("works over HTTP", async () => {
        const app: FastifyInstance = await buildApp({ db });
        try {
            const headers = { cookie: `wrz_session=${await createSession(db, owner.id)}` };
            const { id: pageId } = await page();
            const created = await app.inject({ method: "POST", url: "/api/templates", headers, payload: { spaceId: space.id, pageId, name: "Шаблон" } });
            expect(created.statusCode).toBe(201);
            const url = `/api/templates/${created.json().id}`;
            expect((await app.inject({ method: "PATCH", url, headers, payload: { description: "Опис" } })).json()).toMatchObject({ name: "Шаблон", description: "Опис" });
            expect((await app.inject({ method: "GET", url, headers })).json().contentMd).toBe("## Мета");
            expect((await app.inject({ method: "PATCH", url, headers, payload: { name: "ї".repeat(201) } })).statusCode).toBe(400);
            expect((await app.inject({ method: "DELETE", url, headers })).statusCode).toBe(204);
            expect((await app.inject({ method: "GET", url: `/api/spaces/${space.id}/templates`, headers })).json()).toEqual([]);
        } finally {
            await app.close();
        }
    });
});
