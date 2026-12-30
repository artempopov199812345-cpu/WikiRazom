/**
 * Confluence import end to end: a fake Confluence REST server, an in-memory database and the real services layer. The
 * scenario runs in order: first import, a repeat run, an update, an edit in the wiki that turns the next update into a
 * proposal, a move, a page removed in Confluence and one deleted in the wiki. All fixtures are invented.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ImportSources } from "../src/import/sources.js";
import { hashPassword } from "../src/auth.js";
import { pixelSize } from "../src/attachments.js";
import type { Services } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { type CfAttachment, ConfluenceClient } from "../src/import/confluence/client.js";
import { type ConfluenceImportOptions, importConfluence, type PagePreview, type PageReport } from "../src/import/confluence/run.js";
import { NO_NOTICES } from "../src/notifications.js";
import { createServices } from "../src/services.js";
import { settingsFor } from "../src/settings/store.js";
import { verifyPassword } from "../src/auth.js";
import { ConfluenceDirectory } from "../src/import/confluence/directory.js";
import { ConfluenceArchive } from "../src/import/confluence/archive.js";
import { removeAcknowledgement, setAcknowledgement } from "../src/page-acknowledgements.js";
import { mkdtemp, mkdir, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directoryExport } from "./helpers/confluence-directory.js";
import { pngOf } from "./helpers/image-fixtures.js";
import { type Actor, notFound } from "../src/types.js";
import { FakeConfluence } from "./helpers/confluence-fake.js";

// Reading a file is refused through open, which the test of an unreadable attachment replaces for one path.
vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, open: vi.fn(real.open) };
});

let db: Db;
let svc: Services;
let admin: Actor;
let fake: FakeConfluence;
let client: ConfluenceClient;
let baseUrl: string;

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db, NO_NOTICES);
    const id = newId();
    await db.query("INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)", [id, "importer@test.local", "Імпорт", await hashPassword("import-pass-123")]);
    admin = { type: "user", id, name: "Імпорт", email: "importer@test.local", isAdmin: true };
    fake = new FakeConfluence();
    fake.users = [{ username: "olena", displayName: "Олена Коваль" }];
    baseUrl = await fake.start();
    client = new ConfluenceClient({ baseUrl, retryDelaysMs: [] });
}, 120_000);

afterAll(async () => {
    await fake?.stop();
    await db?.close();
});

async function runImport(options: Partial<ConfluenceImportOptions> = {}) {
    const reports: PageReport[] = [];
    const previews: PagePreview[] = [];
    const summary = await importConfluence({
        client,
        db,
        actor: admin,
        select: { spaces: ["DOC"] },
        onPage: (report) => void reports.push(report),
        onPreview: (preview) => void previews.push(preview),
        ...options,
    });
    const byTitle = (title: string): PageReport => {
        const found = reports.find((report) => report.title === title);
        if (!found) throw new Error(`no report for ${title}`);
        return found;
    };
    return { summary, reports, previews, byTitle };
}

const fakePage = (id: string) => fake.pages.find((page) => page.id === id)!;

describe("Confluence import", () => {
    const ids: Record<string, string> = {};
    let spaceId: string;

    beforeAll(() => {
        fake.spaces.push({ key: "DOC", name: "Документація", description: "Інструкції команди", homepageId: "1" });
        fake.pages.push(
            { id: "1", space: "DOC", title: "Головна", labels: ["головна"], storage:
                    '<p>Почніть з <ac:link><ri:page ri:content-title="Інструкція" /></ac:link>, ' +
                    'нотатки: <ac:link><ri:attachment ri:filename="notes.txt"><ri:page ri:content-title="Інструкція" /></ri:attachment></ac:link>.</p>' },
            {
                id: "2",
                space: "DOC",
                title: "Інструкція",
                parentId: "1",
                position: 2,
                storage:
                    '<p>Файл: <ac:link><ri:attachment ri:filename="notes.txt" /></ac:link>, програма: <ac:link><ri:attachment ri:filename="setup.exe" /></ac:link>, ' +
                    'план: <ac:link><ri:attachment ri:filename="plan.txt" /></ac:link>.</p>' +
                    '<p>Питання до <ac:link><ri:user ri:userkey="key-olena" /></ac:link>.</p>',
            },
            { id: "3", space: "DOC", title: "Довідка", parentId: "1", position: 1, storage: "<p>Довідка, версія 1</p>" },
            { id: "4", space: "DOC", title: "Вкладена", parentId: "2", storage: "<p>Вкладена, версія 1</p>" },
        );
        fake.attachments.push(
            { id: "a1", pageId: "2", title: "notes.txt", data: Buffer.from("Нотатки"), mediaType: "text/plain" },
            { id: "a2", pageId: "2", title: "setup.exe", data: Buffer.from("MZ\u0000\u0001binary"), mediaType: "application/x-msdownload" },
            { id: "a3", pageId: "2", title: "plan.txt", data: Buffer.from("План"), mediaType: "text/plain" },
        );
    });

    it("creates the space, the tree, the text, tags and attachments", async () => {
        const { summary, reports, byTitle } = await runImport();
        expect(reports.map((r) => r.action)).toEqual(["created", "created", "created", "created"]);
        for (const report of reports) ids[report.sourceId] = report.targetId!;

        const space = await svc.getSpace(admin, "DOC");
        spaceId = space.id;
        expect(space).toMatchObject({ name: "Документація", description: "Інструкції команди", pinnedPageIds: [ids["1"]] });
        const tree = await svc.getTree(admin, spaceId);
        expect(tree.filter((n) => n.parentId === ids["1"]).map((n) => n.title)).toEqual(["Довідка", "Інструкція"]);
        expect(tree.find((n) => n.title === "Вкладена")?.parentId).toBe(ids["2"]);

        const home = await svc.getPage(admin, ids["1"]);
        expect(home.contentMd).toContain(`(/p/${ids["2"]})`);
        expect(home.tags).toEqual(["головна"]);

        const guide = await svc.getPage(admin, ids["2"]);
        const notes = (await svc.listAttachments(admin, ids["2"])).find((file) => file.fileName === "notes.txt")!;
        expect(guide.contentMd).toContain(`(/api/attachments/${notes.id})`);
        expect(home.contentMd).toContain(`(/api/attachments/${notes.id})`);
        expect(guide.contentMd).toContain(`${baseUrl}/download/attachments/2/setup.exe`);
        expect(guide.contentMd).toContain("Олена Коваль");
        expect(byTitle("Інструкція").attachments).toMatchObject({ imported: 2, refused: [{ fileName: "setup.exe" }] });
        expect(summary.refusedFiles).not.toEqual({});
        expect((await svc.listRevisions(admin, ids["2"]))[0].message).toBe("Імпорт з Confluence");
    });

    it("skips everything on a repeat run without changes", async () => {
        const before = await svc.getPage(admin, ids["2"]);
        const { reports } = await runImport();
        expect(reports.map((r) => r.action)).toEqual(["skipped", "skipped", "skipped", "skipped"]);
        expect((await svc.getPage(admin, ids["2"])).version).toBe(before.version);
        expect(await svc.listAttachments(admin, ids["2"])).toHaveLength(2);
    });

    it("updates a page changed in Confluence", async () => {
        Object.assign(fakePage("4"), { version: 2, storage: "<p>Вкладена, версія 2</p>" });
        const { byTitle } = await runImport();
        expect(byTitle("Вкладена").action).toBe("updated");
        expect((await svc.getPage(admin, ids["4"])).contentMd).toContain("версія 2");
    });

    it("takes a new file version on a page Confluence did not change, keeping the old file while another page links to it", async () => {
        const fileIds = async (name: string) => (await svc.listAttachments(admin, ids["2"])).filter((f) => f.fileName === name).map((f) => f.id);
        const [oldNotes] = await fileIds("notes.txt");
        for (const id of ["a1", "a3"]) Object.assign(fake.attachments.find((a) => a.id === id)!, { version: 2, data: Buffer.from(`Версія 2 ${id}`) });

        const { byTitle } = await runImport();
        expect(byTitle("Інструкція")).toMatchObject({ action: "updated", attachments: { imported: 2 } });
        expect(byTitle("Головна").action).toBe("skipped");
        const notes = await fileIds("notes.txt");
        expect(notes).toHaveLength(2);
        expect(notes).toContain(oldNotes);
        expect(await fileIds("plan.txt")).toHaveLength(1);
        const newNotes = notes.find((id) => id !== oldNotes)!;
        expect((await svc.getPage(admin, ids["2"])).contentMd).toContain(`(/api/attachments/${newNotes})`);
        expect((await svc.getPage(admin, ids["1"])).contentMd).toContain(`(/api/attachments/${oldNotes})`);

        expect((await runImport()).reports.every((r) => r.action === "skipped")).toBe(true);
    });

    it("offers a proposal instead of overwriting a page edited in the wiki", async () => {
        const local = await svc.getPage(admin, ids["3"]);
        await svc.updatePage(admin, ids["3"], { baseVersion: local.version, contentMd: "Довідка, правка у вікі" });
        Object.assign(fakePage("3"), { version: 2, storage: "<p>Довідка, версія 2</p>" });

        const { byTitle } = await runImport();
        expect(byTitle("Довідка").action).toBe("conflict");
        expect((await svc.getPage(admin, ids["3"])).contentMd).toContain("правка у вікі");
        const [proposal] = await svc.listProposals(admin, { pageId: ids["3"], status: "open" });
        expect((await svc.getProposal(admin, proposal.id)).contentMd).toContain("версія 2");

        const again = await runImport();
        expect(again.byTitle("Довідка").action).toBe("skipped");
        expect(await svc.listProposals(admin, { pageId: ids["3"], status: "open" })).toHaveLength(1);
    });

    it("moves a page whose parent changed in Confluence", async () => {
        fakePage("4").parentId = "1";
        const { byTitle } = await runImport();
        expect(byTitle("Вкладена")).toMatchObject({ action: "skipped", moved: true });
        expect((await svc.getPage(admin, ids["4"])).parentId).toBe(ids["1"]);
    });

    it("reports a page removed in Confluence and leaves it in the wiki", async () => {
        fake.pages = fake.pages.filter((page) => page.id !== "4");
        const { byTitle } = await runImport();
        expect(byTitle("Вкладена")).toMatchObject({ action: "removed-at-source", targetId: ids["4"] });
        expect((await svc.getPage(admin, ids["4"])).title).toBe("Вкладена");
    });

    it("keeps a page deleted in the wiki deleted, unless asked to recreate it", async () => {
        await svc.deletePage(admin, ids["3"]);
        expect((await runImport()).byTitle("Довідка").action).toBe("deleted-here");

        const recreated = (await runImport({ recreateDeleted: true })).byTitle("Довідка");
        expect(recreated.action).toBe("created");
        expect(recreated.targetId).not.toBe(ids["3"]);
        expect((await svc.getPage(admin, recreated.targetId!)).contentMd).toContain("версія 2");
    });

    it("gives a recreated page its own copies of the files", async () => {
        await svc.deletePage(admin, ids["2"]);
        const recreated = (await runImport({ recreateDeleted: true })).byTitle("Інструкція");
        const files = await svc.listAttachments(admin, recreated.targetId!);
        expect(files.map((f) => f.fileName).sort()).toEqual(["notes.txt", "plan.txt"]);
        const page = await svc.getPage(admin, recreated.targetId!);
        for (const file of files) expect(page.contentMd).toContain(`(/api/attachments/${file.id})`);
    });

    it("refuses to import the same Confluence under another address", async () => {
        const alias = new ConfluenceClient({ baseUrl: baseUrl.replace("127.0.0.1", "localhost"), retryDelaysMs: [] });
        const { reports } = await runImport({ client: alias });
        expect(reports.length).toBeGreaterThan(0);
        for (const report of reports) expect(report).toMatchObject({ action: "failed", error: expect.stringContaining("тією самою адресою") });
    });
});

describe("Confluence import selection", () => {
    beforeAll(() => {
        fake.spaces.push({ key: "SEL", name: "Вибірка" }, { key: "~dry.run", name: "Особистий" });
        fake.pages.push(
            { id: "s1", space: "SEL", title: "Корінь" },
            { id: "s2", space: "SEL", title: "Розділ", parentId: "s1" },
            { id: "s3", space: "SEL", title: "Стаття", parentId: "s2", storage: "<p>Стаття</p>" },
            { id: "s4", space: "SEL", title: "Інша", position: "none" },
            { id: "s5", space: "SEL", title: "Аркуш", position: "none" },
            { id: "s6", space: "SEL", title: "Ярлик", position: 0 },
            { id: "d1", space: "~dry.run", title: "Чернетка", storage: '<p>Див. <ac:link><ri:page ri:content-title="Друга" /></ac:link></p>' },
            { id: "d2", space: "~dry.run", title: "Друга", parentId: "d1" },
        );
    });

    it("imports listed pages with their ancestors only", async () => {
        const { reports } = await runImport({ select: { pageIds: ["s3", "missing"] } });
        expect(reports.map((r) => [r.title, r.action])).toEqual([["missing", "failed"], ["Корінь", "created"], ["Розділ", "created"], ["Стаття", "created"]]);
        expect((await svc.getTree(admin, (await svc.getSpace(admin, "SEL")).id)).map((n) => n.title).sort()).toEqual(["Корінь", "Розділ", "Стаття"]);
    });

    it("puts manually ordered siblings first, then the rest by title", async () => {
        const { reports } = await runImport({ select: { spaces: ["SEL"] }, dryRun: true });
        expect(reports.filter((r) => ["s1", "s4", "s5", "s6"].includes(r.sourceId)).map((r) => r.title)).toEqual(["Ярлик", "Аркуш", "Інша", "Корінь"]);
    });

    it("writes nothing on a dry run and returns the converted pages", async () => {
        const { reports, previews } = await runImport({ select: { spaces: ["~dry.run"] }, dryRun: true, sourceNote: true });
        expect(reports.map((r) => r.action)).toEqual(["created", "created"]);
        await expect(svc.getSpace(admin, "dryrun")).rejects.toMatchObject({ status: 404 });
        expect(await db.query("SELECT 1 FROM import_sources WHERE source_id IN ('~dry.run', 'd1', 'd2')")).toEqual([]);
        expect(previews.map((p) => p.path)).toEqual([["Чернетка"], ["Чернетка", "Друга"]]);
        expect(previews[0].markdown).toMatch(/^> \[!NOTE\]\n> Імпортовано з Confluence: \[Оригінал\]\(http/);
        expect(previews[0].markdown).toContain("(/p/dry-run:d2)");
    });

    it("fails only the pages of a space whose key belongs to an archived space", async () => {
        fake.spaces.push({ key: "ARC", name: "Архів" });
        fake.pages.push({ id: "r1", space: "ARC", title: "Стара сторінка" });
        const archived = await svc.createSpace(admin, { key: "ARC", name: "Архів" });
        await db.query("UPDATE spaces SET archived_at = now() WHERE id = $1", [archived.id]);

        const { reports } = await runImport({ select: { spaces: ["ARC", "SEL"] } });
        expect(reports.find((r) => r.sourceId === "r1")).toMatchObject({ action: "failed", error: expect.stringContaining("--target") });
        expect(reports.filter((r) => r.space === "SEL").every((r) => r.action !== "failed")).toBe(true);
    });

    it("puts a new child of a page moved to another space at that space's root", async () => {
        fake.spaces.push({ key: "OLD", name: "Старий" }, { key: "NEW", name: "Новий" });
        fake.pages.push({ id: "o1", space: "OLD", title: "Батько" });
        await runImport({ select: { spaces: ["OLD"] } });
        fakePage("o1").space = "NEW";
        fake.pages.push({ id: "o2", space: "NEW", title: "Дитина", parentId: "o1" });

        const child = (await runImport({ select: { spaces: ["NEW"] } })).byTitle("Дитина");
        expect(child.action).toBe("created");
        const page = await svc.getPage(admin, child.targetId!);
        expect(page).toMatchObject({ spaceKey: "NEW", parentId: null });
    });
});

describe("Confluence import permissions", () => {
    const ann = "ann@test.local";
    const bob = "bob@test.local";
    const users: Record<string, string> = {};
    const level = async (email: string, pageId: string) =>
        (await svc.effectiveLevel(admin, { principalType: "user", principalId: users[email], resourceType: "page", resourceId: pageId })).level;
    const grantsOf = async (pageId: string) =>
        Object.fromEntries((await svc.listGrants(admin, "page", pageId)).map((g) => [g.principalName, g.level]));

    beforeAll(async () => {
        for (const email of [ann, bob]) users[email] = (await svc.createUser(admin, { email, name: email, password: "user-pass-12345" })).id;
        fake.groups.writers = [ann, "new@test.local"];
        fake.spaces.push({ key: "ACL", name: "Доступ" }, { key: "SEC", name: "Без прав" });
        fake.spacePermissions.ACL = [
            { type: "VIEWSPACE", groupName: "confluence-users" },
            { type: "VIEWSPACE" },
            { type: "EDITSPACE", groupName: "writers" },
            { type: "EXPORTSPACE", groupName: "writers" },
        ];
        fake.pages.push(
            { id: "p1", space: "ACL", title: "Відкрита" },
            { id: "p2", space: "ACL", title: "Закрита", restrictions: { read: { users: [ann, "ghost"] } } },
            { id: "p3", space: "ACL", title: "Під закритою", parentId: "p2" },
            { id: "p4", space: "ACL", title: "Лише читання", restrictions: { update: { users: [ann] } } },
            { id: "p5", space: "ACL", title: "Під лише читанням", parentId: "p4" },
            { id: "p6", space: "ACL", title: "Для всіх", restrictions: { read: { groups: ["confluence-users"] } } },
            { id: "q1", space: "SEC", title: "Сторінка", restrictions: { read: { users: [ann] } } },
        );
    });

    it("plans grants on a dry run without writing grants, groups or users", async () => {
        const { reports } = await runImport({ select: { spaces: ["ACL"] }, permissions: true, users: "create", dryRun: true });
        const planned = Object.fromEntries(reports.map((r) => [r.title, r.grants?.map((g) => `${g.principal}=${g.level}`)]));
        expect(planned).toEqual({
            Відкрита: undefined,
            Закрита: ["everyone=none", `${ann}=edit`],
            "Під закритою": undefined,
            "Лише читання": ["everyone=read", "writers=comment", `${ann}=edit`],
            "Під лише читанням": ["everyone=read", "writers=edit"],
            "Для всіх": undefined,
        });
        expect((await svc.listGroups(admin)).map((g) => g.name)).not.toContain("writers");
        expect((await svc.listUsers(admin)).map((u) => u.email)).not.toContain("new@test.local");
    });

    it("imports space permissions and page restrictions as grants that give the same access as in Confluence", async () => {
        const { summary, byTitle } = await runImport({ select: { spaces: ["ACL"] }, permissions: true });
        const id = (title: string) => byTitle(title).targetId!;
        const space = await svc.getSpace(admin, "ACL");
        expect(Object.fromEntries((await svc.listGrants(admin, "space", space.id)).map((g) => [g.principalName, g.level]))).toEqual({ Всі: "read", writers: "edit" });
        expect((await svc.listGroups(admin)).find((g) => g.name === "writers")?.members.map((m) => m.id)).toEqual([users[ann]]);

        expect(await grantsOf(id("Закрита"))).toEqual({ Всі: "none", [ann]: "edit" });
        expect(await grantsOf(id("Під закритою"))).toEqual({});
        expect(await grantsOf(id("Для всіх"))).toEqual({});
        const access: Record<string, string[]> = {};
        for (const title of ["Відкрита", "Закрита", "Під закритою", "Лише читання", "Під лише читанням"]) access[title] = [await level(ann, id(title)), await level(bob, id(title))];
        expect(access).toEqual({
            Відкрита: ["edit", "read"],
            Закрита: ["edit", "none"],
            "Під закритою": ["edit", "none"],
            "Лише читання": ["edit", "read"],
            "Під лише читанням": ["edit", "read"],
        });
        expect(summary.unknownUsers).toEqual(expect.arrayContaining(["username:ghost", "username:new@test.local"]));
        expect(summary.warnings["anonymous-access-dropped"]).toBe(1);
    });

    it("creates missing people with --users create and adds them to their groups, keeping agents and changing no grant that is in place", async () => {
        const writers = (await svc.listGroups(admin)).find((g) => g.name === "writers")!;
        const agent = await svc.createAgent(admin, { name: "Бот" });
        await svc.setGroupMembers(admin, writers.id, [{ type: "user", id: users[ann] }, { type: "agent", id: agent.id }]);
        const off = await svc.createUser(admin, { email: "off@test.local", name: "Вимкнений", password: "user-pass-12345" });
        await svc.updateUser(admin, off.id, { disabled: true });
        fake.groups.writers.push("off@test.local", "outside@elsewhere.test");
        const before = await db.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'grant.set'");
        const settings = settingsFor(db);
        await settings.update(admin, { "security.allowedEmailDomains": ["test.local"] });
        try {
            const { summary } = await runImport({ select: { spaces: ["ACL"] }, permissions: true, users: "create" });
            const created = (await svc.listUsers(admin)).find((u) => u.email === "new@test.local");
            expect(created).toBeDefined();
            const members = (await svc.listGroups(admin)).find((g) => g.name === "writers")!.members.map((m) => `${m.type}:${m.id}`).sort();
            expect(members).toEqual([`user:${users[ann]}`, `user:${created!.id}`, `agent:${agent.id}`].sort());
            expect((await svc.listUsers(admin)).filter((u) => u.email === "off@test.local")).toHaveLength(1);
            expect(summary.unknownUsers.sort()).toEqual(["username:author", "username:ghost", "username:outside@elsewhere.test"]);
            expect(await db.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'grant.set'")).toEqual(before);
        } finally {
            await settings.update(admin, { "security.allowedEmailDomains": null });
        }
    });

    it("creates a person named twice in one restriction once, and leaves out a space group whose members Confluence does not list", async () => {
        fake.groups.editors = ["dup@test.local"];
        fake.groups.reviewers = ["dup@test.local"];
        fake.spacePermissions.ACL.push({ type: "EDITSPACE", groupName: "hidden-directory" });
        fake.pages.push({ id: "p7", space: "ACL", title: "Двічі", restrictions: { read: { groups: ["editors", "reviewers"] } } });
        const { summary, byTitle } = await runImport({ select: { spaces: ["ACL"] }, permissions: true, users: "create" });
        expect(byTitle("Двічі").action).toBe("created");
        const dup = (await svc.listUsers(admin)).filter((u) => u.email === "dup@test.local");
        expect(dup).toHaveLength(1);
        expect(summary.unknownUsers).not.toContain("username:dup@test.local");
        expect(await svc.listGrants(admin, "page", byTitle("Двічі").targetId!)).toEqual(expect.arrayContaining([expect.objectContaining({ principalId: dup[0].id })]));
        expect(summary.warnings["permission-holder-skipped"]).toBe(1);
        expect((await svc.listGroups(admin)).map((g) => g.name)).not.toContain("hidden-directory");
    });

    it("keeps the wiki's grants of a space whose permissions Confluence does not show, and applies restrictions only once it has some", async () => {
        const first = await runImport({ select: { spaces: ["SEC"] }, permissions: true });
        expect(first.summary.warnings).toMatchObject({ "space-permissions-unreadable": 1, "permissions-no-space-grants": 1 });
        const page = first.byTitle("Сторінка").targetId!;
        expect(await grantsOf(page)).toEqual({});

        const space = await svc.getSpace(admin, "SEC");
        await svc.setGrant(admin, { resourceType: "space", resourceId: space.id, principalType: "group", principalId: "everyone", level: "edit" });
        const second = await runImport({ select: { spaces: ["SEC"] }, permissions: true });
        expect(second.summary.warnings["permissions-no-space-grants"]).toBeUndefined();
        expect([await level(ann, page), await level(bob, page)]).toEqual(["edit", "none"]);
    });

    it("asks again with expand when Confluence lists the people of a restriction only then, as Cloud does", async () => {
        fake.expandedRestrictions = true;
        try {
            const { byTitle, summary } = await runImport({ select: { spaces: ["ACL"] }, permissions: true });
            expect(summary.pages.failed).toBe(0);
            expect([await level(ann, byTitle("Закрита").targetId!), await level(bob, byTitle("Закрита").targetId!)]).toEqual(["edit", "none"]);
        } finally {
            fake.expandedRestrictions = false;
        }
    });

    it("reports the grants a page holds that Confluence does not give, and leaves them in place", async () => {
        const { byTitle: first } = await runImport({ select: { spaces: ["ACL"] }, permissions: true });
        const open = first("Відкрита").targetId!;
        await svc.setGrant(admin, { resourceType: "page", resourceId: open, principalType: "user", principalId: users[bob], level: "edit" });
        const { byTitle } = await runImport({ select: { spaces: ["ACL"] }, permissions: true });
        expect(byTitle("Відкрита").warnings).toContainEqual({ code: "grant-not-in-confluence" });
        expect(byTitle("Лише читання").warnings).not.toContainEqual({ code: "grant-not-in-confluence" });
        expect(await level(bob, open)).toBe("edit");
    });

    it("does not create a page whose restrictions could not be read or came without their lists, nor anything below it", async () => {
        fake.pages.push(
            { id: "f1", space: "ACL", title: "Збій", storage: "<p>таємно</p>" },
            { id: "f2", space: "ACL", title: "Під збоєм", parentId: "f1", storage: "<p>теж таємно</p>" },
            { id: "f3", space: "ACL", title: "Без списків", rawRestrictions: { read: { operation: "read", restrictions: { user: { _expandable: {} }, group: { _expandable: {} } } }, update: {} } },
        );
        fake.attachments.push({ id: "fa9", pageId: "f1", title: "salary.txt", data: Buffer.from("таємно"), mediaType: "text/plain" });
        fake.fail("/rest/api/content/f1/restriction", { status: 500 });
        const { byTitle } = await runImport({ select: { spaces: ["ACL"] }, permissions: true });
        const tree = (await svc.getTree(admin, (await svc.getSpace(admin, "ACL")).id)).map((n) => n.title);
        for (const title of ["Збій", "Під збоєм", "Без списків"]) {
            expect(byTitle(title)).toMatchObject({ action: "failed", targetId: null });
            expect(tree).not.toContain(title);
        }
        expect(await db.query("SELECT 1 FROM attachments WHERE file_name = 'salary.txt'")).toEqual([]);
    });
});

describe("Confluence import directory", () => {
    const team = ["zed", "boss"];
    const directory = () =>
        ConfluenceDirectory.parse(
            directoryExport(
                [["zed", "zed@dir.test"], ["boss", "boss@dir.test"], ["gone", "gone@dir.test", { active: "F" }], ["plain", "plain@dir.test", { credential: "{SSHA}x" }], ["keep", "keep@dir.test"]],
                [
                    ...["zed", "boss", "gone", "plain", "keep"].map((u): [string, string] => ["confluence-users", u]),
                    ["confluence-administrators", "boss"],
                    ["confluence-administrators", "keep"],
                    ...team.map((u): [string, string] => ["dir-team", u]),
                    ["   ", "zed"],
                ],
                [
                    [null, "USECONFLUENCE", "confluence-users", null],
                    [null, "ADMINISTRATECONFLUENCE", "confluence-administrators", null],
                    ["DIR", "VIEWSPACE", "confluence-users", null],
                    ["DIR", "EDITSPACE", "dir-team", null],
                    // Zed may also view on his own: in Confluence that adds to his group's edit.
                    ["DIR", "VIEWSPACE", null, "zed"],
                ],
            ),
        );
    const user = async (email: string) => (await svc.listUsers(admin)).find((u) => u.email === email);
    let keepId: string;

    beforeAll(async () => {
        keepId = (await svc.createUser(admin, { email: "keep@dir.test", name: "Вже тут", password: "own-pass-12345" })).id;
        fake.spaces.push({ key: "DIR", name: "Каталог" });
        fake.pages.push({ id: "dir1", space: "DIR", title: "Для Зеда", restrictions: { read: { users: ["zed"] } } });
    });

    it("plans accounts on a dry run without creating any", async () => {
        const { summary } = await runImport({ select: { spaces: [] }, directory: directory(), dryRun: true });
        expect(summary.accounts).toMatchObject({ created: 4, "made-admin": 1 });
        expect(await user("zed@dir.test")).toBeUndefined();
    });

    it("gives every person an account with their Confluence password, admin rights and groups, and takes space permissions from it", async () => {
        const seen = fake.requests.length;
        const { summary, byTitle } = await runImport({ select: { spaces: ["DIR"] }, directory: directory(), permissions: true });
        expect(summary.accounts).toEqual({ created: 4, "made-admin": 1, "random-password": 1, "group-refused": 1 });
        // The fake's pages are by "author", who has no account; everyone the directory names has one.
        expect(summary.unknownUsers).toEqual(["username:author"]);
        expect(fake.requests.slice(seen).some((r) => r.path.includes("/rpc/") || r.path.includes("/group/"))).toBe(false);

        const hashOf = async (email: string) => (await db.one<{ password_hash: string }>("SELECT password_hash FROM users WHERE email = $1", [email]))!.password_hash;
        expect(await verifyPassword("Пароль-123", await hashOf("zed@dir.test"))).toBe(true);
        expect(await verifyPassword("own-pass-12345", await hashOf("keep@dir.test"))).toBe(true);
        expect(await verifyPassword("Пароль-123", await hashOf("plain@dir.test"))).toBe(false);
        expect([(await user("boss@dir.test"))?.isAdmin, (await user("keep@dir.test"))?.isAdmin, (await user("zed@dir.test"))?.isAdmin]).toEqual([true, true, false]);
        expect((await user("gone@dir.test"))?.disabled).toBe(true);

        const groups = await svc.listGroups(admin);
        expect(groups.map((g) => g.name)).not.toContain("confluence-users");
        const zed = (await user("zed@dir.test"))!.id;
        const boss = (await user("boss@dir.test"))!.id;
        expect(groups.find((g) => g.name === "dir-team")?.members.map((m) => m.id).sort()).toEqual([zed, boss].sort());
        expect(groups.find((g) => g.name === "confluence-administrators")?.members.map((m) => m.id).sort()).toEqual([boss, keepId].sort());

        const space = await svc.getSpace(admin, "DIR");
        expect(Object.fromEntries((await svc.listGrants(admin, "space", space.id)).map((g) => [g.principalName, g.level]))).toEqual({ Всі: "read", "dir-team": "edit", ZED: "edit" });
        const level = async (id: string) => (await svc.effectiveLevel(admin, { principalType: "user", principalId: id, resourceType: "page", resourceId: byTitle("Для Зеда").targetId! })).level;
        // An admin sees every page; a person outside the restriction does not.
        expect([await level(zed), await level(boss), await level((await user("plain@dir.test"))!.id)]).toEqual(["edit", "admin", "none"]);
    });

    it("changes nothing on a repeat run", async () => {
        const before = (await svc.listUsers(admin)).length;
        const { summary } = await runImport({ select: { spaces: [] }, directory: directory() });
        expect(summary.accounts).toEqual({ existing: 5, "group-refused": 1 });
        expect((await svc.listUsers(admin)).length).toBe(before);
    });
});

describe("Confluence import authors, comments and favourites", () => {
    const directory = () =>
        ConfluenceDirectory.parse(directoryExport([["writer", "writer@au.test"], ["editor", "editor@au.test"]], [], [], [["writer", "au1"], ["editor", "missing"]]));
    const ids: Record<string, string> = {};
    const pageRow = (id: string) =>
        db.one<{ created_by_id: string; created_at: Date; updated_by_id: string; updated_at: Date; version: number }>("SELECT created_by_id, created_at, updated_by_id, updated_at, version FROM pages WHERE id = $1", [id]);
    const revisions = async (id: string) =>
        (await db.query<{ version: number; actor_id: string; created_at: Date }>("SELECT version, actor_id, created_at FROM revisions WHERE page_id = $1 ORDER BY version", [id])).map((r) => [r.version, r.actor_id, r.created_at.toISOString()]);

    beforeAll(async () => {
        for (const name of ["writer", "editor"]) ids[name] = (await svc.createUser(admin, { email: `${name}@au.test`, name, password: "user-pass-12345" })).id;
        fake.spaces.push({ key: "AU", name: "Автори" });
        fake.pages.push({ id: "au1", space: "AU", title: "Авторська", storage: '<p>Текст для <ac:link><ri:user ri:userkey="key-writer" /></ac:link></p>', author: "writer", created: "2025-03-01T10:00:00.000Z", editor: "editor", when: "2025-04-02T11:00:00.000Z", version: 3 });
        fake.comments.push(
            { id: "cm1", pageId: "au1", author: "writer", created: "2025-05-01T09:00:00.000Z", body: "<p>Перший</p>" },
            { id: "cm2", pageId: "au1", author: "editor", created: "2025-05-02T09:00:00.000Z", body: "<p>Про виділене</p>", quote: "важливий текст", resolved: true },
            { id: "cm3", pageId: "au1", author: "ghost", created: "2025-05-03T09:00:00.000Z", body: "<p>Відповідь</p>", parentId: "cm2" },
            { id: "cm4", pageId: "au1", author: "writer", created: "2025-05-04T09:00:00.000Z", body: "<p> </p>" },
        );
    });

    it("puts the Confluence creator, last editor and their dates on the page and its revisions", async () => {
        const { byTitle } = await runImport({ select: { spaces: ["AU"] }, directory: directory() });
        const id = byTitle("Авторська").targetId!;
        expect((await svc.getPage(admin, id)).contentMd).toContain(`Текст для [@writer](/u/${ids.writer})`);
        expect(await pageRow(id)).toMatchObject({ created_by_id: ids.writer, created_at: new Date("2025-03-01T10:00:00.000Z"), updated_by_id: ids.editor, updated_at: new Date("2025-04-02T11:00:00.000Z") });
        expect(await revisions(id)).toEqual([
            [1, ids.writer, "2025-03-01T10:00:00.000Z"],
            [2, ids.editor, "2025-04-02T11:00:00.000Z"],
        ]);
    });

    it("imports comments by their authors at their times, inline ones on their text, replies with what they answer", async () => {
        const id = (await svc.getSpace(admin, "AU")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Авторська")!.id;
        const comments = await svc.listComments(admin, page);
        expect(comments.map((c) => [c.author.id, c.createdAt, c.body, c.anchor?.quote ?? null, c.resolved])).toEqual([
            [ids.writer, "2025-05-01T09:00:00.000Z", "Перший", null, false],
            [ids.editor, "2025-05-02T09:00:00.000Z", "Про виділене", "важливий текст", true],
            [admin.id, "2025-05-03T09:00:00.000Z", "*Автор у Confluence: ghost*\n\nВідповідь", null, false],
        ]);
        expect(comments.map((c) => c.parentId)).toEqual([null, null, comments[1].id]);
    });

    it("puts replies imported before the wiki had threads into them, with what was answered to them here", async () => {
        const id = (await svc.getSpace(admin, "AU")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Авторська")!.id;
        const [, question, answer] = await svc.listComments(admin, page);
        await db.query("UPDATE comments SET parent_id = NULL, anchor_quote = 'важливий текст' WHERE id = $1", [answer.id]);
        const here = await svc.addComment(admin, page, "Відповідь у вікі", null, answer.id);
        await runImport({ select: { spaces: ["AU"] }, directory: directory() });
        const comments = await svc.listComments(admin, page);
        expect(comments.map((c) => [c.id, c.parentId, c.anchor?.quote ?? null]).slice(1)).toEqual([[question.id, null, "важливий текст"], [answer.id, question.id, null], [here.id, question.id, null]]);
        await svc.deleteComment(admin, here.id);
    });

    it("leaves a comment deleted in the wiki deleted", async () => {
        fake.comments.push({ id: "cm9", pageId: "au1", author: "writer", created: "2025-05-04T10:00:00.000Z", body: "<p>Зайвий</p>" });
        const { byTitle } = await runImport({ select: { spaces: ["AU"] }, directory: directory() });
        const page = byTitle("Авторська").targetId!;
        const extra = (await svc.listComments(admin, page)).find((c) => c.body === "Зайвий")!;
        await svc.deleteComment(admin, extra.id);
        await runImport({ select: { spaces: ["AU"] }, directory: directory() });
        expect((await svc.listComments(admin, page)).map((c) => c.body)).not.toContain("Зайвий");
    });

    it("brings back the comments of a purged page made anew, also when that run stopped before them", async () => {
        fake.pages.push({ id: "au9", space: "AU", title: "Очищена", storage: "<p>Текст</p>" });
        fake.comments.push({ id: "cm90", pageId: "au9", author: "writer", created: "2025-05-05T09:00:00.000Z", body: "<p>Давній</p>" });
        const run = async (recreateDeleted = false) => (await runImport({ select: { spaces: ["AU"] }, directory: directory(), recreateDeleted })).byTitle("Очищена");
        const first = (await run()).targetId!;
        await db.query("DELETE FROM pages WHERE id = $1", [first]);
        fake.fail("/rest/api/content/au9/child/comment", { status: 400 });
        await run(true);
        const again = await run();
        expect(again.targetId).not.toBe(first);
        expect((await svc.listComments(admin, again.targetId!)).map((c) => c.body)).toEqual(["Давній"]);
    });

    it("adds an imported reply to a resolved thread without opening it", async () => {
        const id = (await svc.getSpace(admin, "AU")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Авторська")!.id;
        fake.comments.push({ id: "cm31", pageId: "au1", author: "writer", created: "2025-05-03T10:00:00.000Z", body: "<p>Пізня відповідь</p>", parentId: "cm2" });
        await runImport({ select: { spaces: ["AU"] }, directory: directory() });
        const comments = await svc.listComments(admin, page);
        const late = comments.find((c) => c.body === "Пізня відповідь")!;
        expect(comments.find((c) => c.id === late.parentId)).toMatchObject({ body: "Про виділене", resolved: true });
        await svc.deleteComment(admin, late.id);
    });

    it("mentions a person whose account the same run creates", async () => {
        fake.spaces.push({ key: "NEWP", name: "Нові люди" });
        fake.users.push({ username: "newcomer@au.test", displayName: "Нова Людина" });
        fake.pages.push({ id: "np1", space: "NEWP", title: "Згадка", storage: '<p>Див. <ac:link><ri:user ri:userkey="key-newcomer@au.test" /></ac:link></p>', author: "newcomer@au.test" });
        const { byTitle } = await runImport({ select: { spaces: ["NEWP"] }, users: "create" });
        const user = (await svc.listUsers(admin)).find((u) => u.email === "newcomer@au.test")!;
        expect((await svc.getPage(admin, byTitle("Згадка").targetId!)).contentMd).toContain(`](/u/${user.id})`);
    });

    it("adds only new comments on a repeat run, and keeps the editor of a page edited in the wiki", async () => {
        const id = (await svc.getSpace(admin, "AU")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Авторська")!.id;
        const current = await svc.getPage(admin, page);
        await svc.updatePage(admin, page, { baseVersion: current.version, title: current.title, contentMd: "Змінено у вікі" });
        fake.comments.push({ id: "cm5", pageId: "au1", author: "editor", created: "2025-06-01T09:00:00.000Z", body: "<p>Новий</p>" });
        const { byTitle, summary } = await runImport({ select: { spaces: ["AU"] }, directory: directory() });
        expect([byTitle("Авторська").action, byTitle("Авторська").comments, summary.comments]).toEqual(["skipped", 1, 1]);
        expect((await svc.listComments(admin, page)).map((c) => c.body).at(-1)).toBe("Новий");
        expect(await svc.countComments(admin, page)).toBe(4);
        expect(await pageRow(page)).toMatchObject({ created_by_id: ids.writer, updated_by_id: admin.id });
    });

    it("adds people's Confluence favourites of the imported pages as their own, once they can read them", async () => {
        const id = (await svc.getSpace(admin, "AU")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Авторська")!.id;
        // A space without grants is for admins only: nobody else's favourite fits there yet.
        expect(await db.query("SELECT user_id FROM favorites WHERE page_id = $1", [page])).toEqual([]);
        await svc.setGrant(admin, { resourceType: "space", resourceId: id, principalType: "group", principalId: "everyone", level: "read" });
        for (const run of [1, 2]) {
            const { summary } = await runImport({ select: { spaces: ["AU"] }, directory: directory() });
            expect([run, summary.favourites]).toEqual([run, 1]);
        }
        expect(await db.query("SELECT user_id FROM favorites WHERE page_id = $1", [page])).toEqual([{ user_id: ids.writer }]);
    });

    it("carries over who watches the imported pages and spaces, and tells nobody about what it writes", async () => {
        const id = (await svc.getSpace(admin, "AU")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Авторська")!.id;
        const retired = await svc.createUser(admin, { email: "retired@au.test", name: "retired", password: "user-pass-12345" });
        await svc.updateUser(admin, retired.id, { disabled: true });
        const people = ["writer", "editor", "retired"].map((name): [string, string] => [name, `${name}@au.test`]);
        const watches = [{ username: "writer", pageId: "au1" }, { username: "writer", pageId: "au1" }, { username: "editor", space: "AU" }, { username: "retired", pageId: "au1" }, { username: "editor", pageId: "missing" }, { username: "editor", space: "ELSE" }];
        const rows = () => db.query("SELECT user_id, page_id, space_id, active FROM watches ORDER BY space_id NULLS FIRST");
        const run = async () => (await runImport({ select: { spaces: ["AU"] }, directory: ConfluenceDirectory.parse(directoryExport(people, [], [], [], [], watches)) })).summary.watches;
        expect(await run()).toBe(2);
        expect(await rows()).toEqual([
            { user_id: ids.writer, page_id: page, space_id: null, active: true },
            { user_id: ids.editor, page_id: null, space_id: id, active: true },
        ]);
        // Someone who stopped following here does not start again with the next run.
        await db.query("UPDATE watches SET active = FALSE WHERE user_id = $1", [ids.writer]);
        expect(await run()).toBe(0);
        expect((await rows())[0]).toMatchObject({ active: false });
        expect(await db.query("SELECT id FROM notifications")).toEqual([]);
    });

    it("keeps the author of the revision the import wrote when a later Confluence version became a proposal", async () => {
        const id = (await svc.getSpace(admin, "AU")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Авторська")!.id;
        Object.assign(fakePage("au1"), { version: 4, editor: "writer", when: "2025-07-01T08:00:00.000Z", storage: "<p>Нова версія</p>" });
        for (const action of ["conflict", "skipped"]) expect((await runImport({ select: { spaces: ["AU"] }, directory: directory() })).byTitle("Авторська").action).toBe(action);
        expect((await revisions(page)).slice(0, 2)).toEqual([
            [1, ids.writer, "2025-03-01T10:00:00.000Z"],
            [2, ids.editor, "2025-04-02T11:00:00.000Z"],
        ]);
    });

    it("brings the comments back with a page recreated in place of a deleted one", async () => {
        fake.pages.push({ id: "au2", space: "AU", title: "Відновлена", storage: "<p>Текст</p>" });
        fake.comments.push({ id: "cm6", pageId: "au2", author: "writer", created: "2025-05-05T09:00:00.000Z", body: "<p>Про відновлену</p>" });
        const first = (await runImport({ select: { spaces: ["AU"] }, directory: directory() })).byTitle("Відновлена").targetId!;
        await svc.deletePage(admin, first);
        fake.fail("/rest/api/content/au2/child/comment", { status: 400 });
        const interrupted = (await runImport({ select: { spaces: ["AU"] }, directory: directory(), recreateDeleted: true })).byTitle("Відновлена");
        expect(interrupted.action).toBe("failed");
        const again = (await runImport({ select: { spaces: ["AU"] }, directory: directory() })).byTitle("Відновлена");
        expect(again.targetId).toBe(interrupted.targetId);
        expect(again.targetId).not.toBe(first);
        expect((await svc.listComments(admin, again.targetId!)).map((c) => [c.author.id, c.body])).toEqual([[ids.writer, "Про відновлену"]]);
    });
});

describe("Confluence import of Digital Signature blocks", () => {
    const people = ["signer", "later", "asked"];
    const ids: Record<string, string> = {};
    const directory = (extra: Record<string, unknown>[] = []) =>
        ConfluenceDirectory.parse(
            directoryExport(people.map((name): [string, string] => [name, `${name}@sig.test`]), [], [], [], [
                { pageId: "sig1", title: "Підпис", body: "Завірено ревізію 1", signatures: { signer: "2024-02-01T10:00:00EET" }, missingSignatures: ["asked"] },
                { pageId: "sig1", title: "Підпис", body: "Завірено ревізію 2", signatures: { signer: "2024-07-01T10:00:00EEST", later: "2024-07-02T09:00:00GMT", ghost: "2024-07-03T09:00:00GMT" }, missingSignatures: [] },
                { pageId: "elsewhere", body: "Не імпортована сторінка", signatures: { signer: "2024-07-01T10:00:00GMT" } },
                { pageId: "sig2", body: "Ще ніхто не підписав", missingSignatures: ["asked"] },
                ...extra,
                { pageId: "sig1", body: "Без часу", signatures: { signer: "вчора" } },
            ]).concat('\n{"kind":"signature","value":"<string>не JSON</string>"}'),
        );

    beforeAll(async () => {
        for (const name of people) ids[name] = (await svc.createUser(admin, { email: `${name}@sig.test`, name, password: "user-pass-12345" })).id;
        fake.spaces.push({ key: "SIG", name: "Підписи" });
        fake.pages.push(
            { id: "sig1", space: "SIG", title: "Політика з підписом", storage: '<p>Текст політики.</p><ac:structured-macro ac:name="signature"><ac:parameter ac:name="title">Підпис</ac:parameter></ac:structured-macro>' },
            { id: "sig2", space: "SIG", title: "Без підписів", storage: "<p>Новий регламент.</p>" },
            { id: "sig3", space: "SIG", title: "Список у підписах", storage: "<ul><li>перший</li><li>другий</li></ul>" },
        );
    });

    it("turns the blocks of a page into its acknowledgement: everyone asked, every signature at its time, the latest text", async () => {
        const { summary, byTitle } = await runImport({ select: { spaces: ["SIG"] }, directory: directory(), timeZone: "Europe/Kyiv" });
        expect([summary.acknowledgements, summary.warnings["signature-unreadable"]]).toEqual([3, 2]);
        expect(byTitle("Політика з підписом").warnings).toContainEqual({ code: "macro-dropped", detail: "signature" });
        const page = byTitle("Політика з підписом").targetId!;
        expect(await db.one("SELECT statement FROM acknowledgement_requests WHERE page_id = $1", [page])).toEqual({ statement: "Завірено ревізію 2" });
        expect(await db.query("SELECT principal_id FROM acknowledgement_audience WHERE page_id = $1 ORDER BY principal_id", [page])).toEqual(
            [ids.signer, ids.later, ids.asked].sort().map((id) => ({ principal_id: id })),
        );
        const marks = await db.query<{ user_id: string; acknowledged_at: Date; statement: string }>(
            "SELECT user_id, acknowledged_at, statement FROM page_acknowledgements WHERE page_id = $1 AND imported ORDER BY acknowledged_at",
            [page],
        );
        expect(marks.map((m) => [m.user_id, m.acknowledged_at.toISOString(), m.statement])).toEqual([
            [ids.signer, "2024-02-01T08:00:00.000Z", "Завірено ревізію 1"],
            [ids.signer, "2024-07-01T07:00:00.000Z", "Завірено ревізію 2"],
            [ids.later, "2024-07-02T09:00:00.000Z", "Завірено ревізію 2"],
        ]);
    });

    it("converts unchanged pages again with reconvert, leaving those edited in the wiki and those that come out the same", async () => {
        const id = (await svc.getSpace(admin, "SIG")).id;
        const page = (await svc.getTree(admin, id)).find((n) => n.title === "Політика з підписом")!.id;
        await db.query("UPDATE pages SET content_md = 'Стара заглушка' WHERE id = $1", [page]);
        expect((await runImport({ select: { spaces: ["SIG"] } })).byTitle("Політика з підписом").action).toBe("skipped");
        const again = await runImport({ select: { spaces: ["SIG"] }, reconvert: true });
        expect(again.byTitle("Політика з підписом").action).toBe("updated");
        expect((await svc.getPage(admin, page)).contentMd).toBe("Текст політики.");
        const version = (await svc.getPage(admin, page)).version;
        expect((await runImport({ select: { spaces: ["SIG"] }, reconvert: true })).byTitle("Політика з підписом").action).toBe("skipped");
        // A list comes out of the converter in another form than the wiki stores, and that is no update either.
        expect((await runImport({ select: { spaces: ["SIG"] }, reconvert: true })).byTitle("Список у підписах").action).toBe("skipped");
        await svc.updatePage(admin, page, { baseVersion: version, contentMd: "Змінено у вікі" });
        expect((await runImport({ select: { spaces: ["SIG"] }, reconvert: true })).byTitle("Політика з підписом").action).toBe("skipped");
        expect((await svc.getPage(admin, page)).contentMd).toBe("Змінено у вікі");
    });

    it("adds only the new signatures on a repeat run", async () => {
        const fresh = { pageId: "sig1", body: "Завірено ревізію 3", signatures: { asked: "2024-08-01T10:00:00GMT" } };
        const { summary } = await runImport({ select: { spaces: ["SIG"] }, directory: directory([fresh]), timeZone: "Europe/Kyiv" });
        expect(summary.acknowledgements).toBe(1);
    });

    it("leaves what the wiki decided: a repeat import neither turns acknowledgement back on nor asks again", async () => {
        const target = async (source: string) => (await db.one<{ target_id: string }>("SELECT target_id FROM import_sources WHERE kind = 'page' AND source_id = $1", [source]))!.target_id;
        const [page, unsigned] = [await target("sig1"), await target("sig2")];
        const asked = (id: string) => db.query("SELECT principal_id FROM acknowledgement_audience WHERE page_id = $1", [id]);
        expect(await asked(unsigned)).toEqual([{ principal_id: ids.asked }]);
        await setAcknowledgement(db, admin, page, { statement: "Свій текст", audience: [{ type: "user", id: ids.signer }] });
        await runImport({ select: { spaces: ["SIG"] }, directory: directory(), timeZone: "Europe/Kyiv" });
        expect(await asked(page)).toEqual([{ principal_id: ids.signer }]);
        for (const id of [page, unsigned]) await removeAcknowledgement(db, admin, id);
        await db.query("DELETE FROM audit_log WHERE resource_id = ANY($1::text[])", [[page, unsigned]]);
        await runImport({ select: { spaces: ["SIG"] }, directory: directory(), timeZone: "Europe/Kyiv" });
        expect(await db.query("SELECT page_id FROM acknowledgement_requests WHERE page_id = ANY($1::text[])", [[page, unsigned]])).toEqual([]);
    });
});

describe("Confluence import from a page export", () => {
    // Real-looking ids: Confluence files them under folders derived from the space and page ids.
    const [spaceId, pageId, fileId] = ["753668", "6926391", "6926394"];
    const reader = "reader@arch.test";
    let dir: string;
    let readerId: string;
    const exported = () =>
        ConfluenceArchive.parse(
            [
                { kind: "person", userKey: "k-reader", username: reader, displayName: "Читач" },
                { kind: "page", id: pageId, spaceId, space: "XPT", title: "Закритий план", position: 0, version: 2, createdBy: "k-reader", created: "2024-03-26T12:38:15Z", updatedBy: "k-gone", updated: "2024-04-01T08:00:00Z", body: "<p>Лише для читача</p>" },
                { kind: "page", id: "6926500", spaceId, space: "XPT", title: "Під планом", position: null, version: 1, createdBy: "k-reader", created: "2024-03-27T10:00:00Z", updatedBy: "k-reader", updated: "2024-03-27T10:00:00Z", body: "<p>Глибше</p>" },
                { kind: "ancestor", pageId, id: "6926000", title: "Відкрита основа", position: 0 },
                { kind: "ancestor", pageId: "6926500", id: "6926000", title: "Відкрита основа", position: 0 },
                { kind: "ancestor", pageId: "6926500", id: pageId, title: "Закритий план", position: 1 },
                { kind: "label", pageId, prefix: "global", name: "план" },
                { kind: "restriction", pageId, operation: "View", userKey: "k-reader", group: null },
                { kind: "attachment", id: fileId, pageId, title: "plan.txt", version: 2, mediaType: "text/plain", fileSize: 9 },
                { kind: "attachment", id: "6926395", pageId, title: "lost.txt", version: 1, mediaType: "text/plain", fileSize: 4 },
                { kind: "comment", id: "9738434", pageId, parentId: null, version: 1, createdBy: "k-reader", created: "2024-03-28T09:00:00Z", updatedBy: "k-reader", updated: "2024-03-28T09:00:00Z", body: "<p>Погоджено</p>", inline: null, selection: null, status: null },
            ]
                .map((line) => JSON.stringify(line))
                .join("\n"),
            dir,
        );

    beforeAll(async () => {
        readerId = (await svc.createUser(admin, { email: reader, name: "Читач", password: "user-pass-12345" })).id;
        dir = await mkdtemp(join(tmpdir(), "confluence-attachments-"));
        const folder = join(dir, "ver003", "168", "3", spaceId, "141", "176", pageId, fileId);
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "2"), "план 2.0");
        fake.spaces.push({ key: "XPT", name: "Архів" });
        fake.spacePermissions.XPT = [{ type: "VIEWSPACE", groupName: "confluence-users" }];
        fake.pages.push({ id: "6926000", space: "XPT", title: "Відкрита основа" });
    });

    afterAll(() => rm(dir, { recursive: true, force: true }));

    it("imports the pages the REST API keeps back, with their author, restriction, files and comments", async () => {
        const { byTitle, summary } = await runImport({ client: exported().over(client), select: { spaces: ["XPT"] }, permissions: true });
        expect(summary.pages).toMatchObject({ created: 3, failed: 0 });
        const plan = byTitle("Закритий план");
        expect((await svc.getPage(admin, plan.targetId!)).contentMd).toContain("Лише для читача");
        expect(await db.one("SELECT created_by_id, created_at FROM pages WHERE id = $1", [plan.targetId])).toEqual({ created_by_id: readerId, created_at: new Date("2024-03-26T12:38:15Z") });
        expect(Object.fromEntries((await svc.listGrants(admin, "page", plan.targetId!)).map((g) => [g.principalName, g.level]))).toEqual({ Всі: "none", Читач: "read" });
        expect((await svc.listAttachments(admin, plan.targetId!)).map((f) => f.fileName)).toEqual(["plan.txt"]);
        expect(plan.attachments.refused).toEqual([{ fileName: "lost.txt", reason: "Файлу немає в Confluence" }]);
        expect((await svc.listComments(admin, plan.targetId!)).map((c) => [c.author.id, c.body])).toEqual([[readerId, "Погоджено"]]);
        const tree = await svc.getTree(admin, (await svc.getSpace(admin, "XPT")).id);
        const node = (title: string) => tree.find((n) => n.title === title)!;
        expect([node("Закритий план").parentId, node("Під планом").parentId]).toEqual([node("Відкрита основа").id, node("Закритий план").id]);
    });

    const planFile = { id: fileId, title: "plan.txt", version: { number: 2 } } as CfAttachment;

    it.each(["ENOENT", "ENOTDIR"])("лише відсутність файлу або каталогу дає 404 (%s)", async (code) => {
        vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error(code), { code }));
        await expect(exported().over(client).download(planFile, 1000)).rejects.toMatchObject({ status: 404 });
    });

    it.each(["EIO", "EMFILE", "ENFILE"])("зберігає тимчасову помилку відкриття %s для повторної спроби", async (code) => {
        const error = Object.assign(new Error("private/path"), { code });
        vi.mocked(open).mockRejectedValueOnce(error);
        await expect(exported().over(client).download(planFile, 1000)).rejects.toMatchObject({
            status: 503, message: expect.stringContaining(code),
        });
    });

    it.each(["stat", "stream"])("обробляє відмову після відкриття на етапі %s і закриває файл", async (stage) => {
        const handle = await open(join(dir, "ver003", "168", "3", spaceId, "141", "176", pageId, fileId, "2"));
        const error = Object.assign(new Error("private/path"), { code: "EACCES" });
        if (stage === "stat") vi.spyOn(handle, "stat").mockRejectedValueOnce(error);
        else {
            const create = handle.createReadStream.bind(handle);
            vi.spyOn(handle, "createReadStream").mockImplementationOnce(() => {
                const stream = create();
                queueMicrotask(() => stream.destroy(error));
                return stream;
            });
        }
        vi.mocked(open).mockResolvedValueOnce(handle);
        try {
            await expect(exported().over(client).download(planFile, 1000)).rejects.toMatchObject({
                status: 403, message: expect.not.stringContaining("private/path"),
            });
            expect(handle.fd).toBe(-1);
        } finally {
            await handle.close();
        }
    });

    it("зберігає обмеження розміру вкладень архіву", async () => {
        await expect(exported().over(client).download(planFile, 1)).rejects.toMatchObject({ status: 413 });
    });

    it("повторює імпорт після відмови в доступі й тимчасової помилки диска", async () => {
        const archive = () =>
            ConfluenceArchive.parse(
                [
                    { kind: "page", id: "6926600", spaceId, space: "XPT", title: "Закрита тека", position: null, version: 1, createdBy: "k-reader", created: "2024-03-27T10:00:00Z", updatedBy: "k-reader", updated: "2024-03-27T10:00:00Z", body: "" },
                    { kind: "attachment", id: "6926601", pageId: "6926600", title: "closed.txt", version: 1, mediaType: "text/plain", fileSize: 4 },
                ]
                    .map((line) => JSON.stringify(line))
                    .join("\n"),
                dir,
            ).over(client);
        // The file is there, so only reading it is refused, as by its own mode or its folder's.
        const folder = join(dir, "ver003", "168", "3", spaceId, "100", "176", "6926600", "6926601");
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "1"), "файл");
        const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        const refuse = (code: string) =>
            vi.mocked(open).mockImplementation(((path: Parameters<typeof realOpen>[0], ...rest: unknown[]) =>
                String(path) === join(folder, "1") ? Promise.reject(Object.assign(new Error(`${code}: permission denied`), { code })) : (realOpen as (...args: unknown[]) => unknown)(path, ...rest)) as typeof open);
        try {
            const file = { id: "6926601", title: "closed.txt", version: { number: 1 } } as CfAttachment;
            for (const code of ["EACCES", "EPERM"]) {
                refuse(code);
                await expect(archive().download(file, 1000)).rejects.toMatchObject({ status: 403, message: expect.stringContaining("не має права читати") });
            }
            const first = (await runImport({ client: archive(), select: { pageIds: ["6926600"] } })).byTitle("Закрита тека");
            expect(first.attachments.refused).toEqual([{ fileName: "closed.txt", reason: expect.stringContaining("не має права читати") }]);
            refuse("EIO");
            const retry = (await runImport({ client: archive(), select: { pageIds: ["6926600"] } })).byTitle("Закрита тека");
            expect(retry.attachments.refused).toEqual([{ fileName: "closed.txt", reason: expect.stringContaining("EIO") }]);
        } finally {
            vi.mocked(open).mockImplementation(realOpen);
        }
        const again = (await runImport({ client: archive(), select: { pageIds: ["6926600"] } })).byTitle("Закрита тека");
        expect(again.attachments).toMatchObject({ imported: 1, refused: [] });
    });

    it("finds an exported page chosen by id, and leaves it unchanged on a repeat run", async () => {
        const { byTitle } = await runImport({ client: exported().over(client), select: { pageIds: ["6926500"] }, permissions: true });
        expect(["Відкрита основа", "Закритий план", "Під планом"].map((title) => byTitle(title).action)).toEqual(["skipped", "skipped", "skipped"]);
    });
});

describe("Confluence import files", () => {
    beforeAll(() => {
        fake.spaces.push({ key: "FILES", name: "Файли" });
        fake.pages.push({ id: "fl1", space: "FILES", title: "Файли", storage: '<p><ac:image><ri:attachment ri:filename="photo.png" /></ac:image></p><p><ac:link><ri:attachment ri:filename="doc.pdf" /></ac:link></p>' });
        fake.attachments.push(
            { id: "fa1", pageId: "fl1", title: "photo.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), mediaType: "image/png" },
            { id: "fa2", pageId: "fl1", title: "doc.pdf", data: Buffer.from("%PDF-1.4 test"), mediaType: "application/pdf" },
            { id: "fa3", pageId: "fl1", title: "lost.png", data: Buffer.alloc(0), mediaType: "image/png", lost: true },
        );
    });

    it("tries a refused file again only with retryRefused, and reports a file Confluence lost", async () => {
        const settings = settingsFor(db);
        const types = settings.get("content.allowedUploadTypes");
        await settings.update(admin, { "content.allowedUploadTypes": types.filter((t) => t !== "application/pdf") });
        try {
            const first = (await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли");
            expect(first.attachments).toMatchObject({ imported: 1, refused: [{ fileName: "doc.pdf" }, { fileName: "lost.png", reason: "Файлу немає в Confluence" }] });
            const pageId = first.targetId!;
            expect((await svc.listAttachments(admin, pageId)).map((f) => f.mimeType)).toEqual(["image/png"]);

            await settings.update(admin, { "content.allowedUploadTypes": types });
            expect((await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли").action).toBe("skipped");
            const retried = (await runImport({ select: { spaces: ["FILES"] }, retryRefused: true })).byTitle("Файли");
            expect(retried).toMatchObject({ action: "updated", attachments: { imported: 1, refused: [{ fileName: "lost.png" }] } });
        } finally {
            await settings.update(admin, { "content.allowedUploadTypes": types });
        }
    });

    it("tries a file again in the next run when the disk was full", async () => {
        const file = { id: "fa4", pageId: "fl1", title: "later.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 4]), mediaType: "image/png" };
        fake.attachments.push(file);
        process.env.WIKI_STORAGE_RESERVE_BYTES = String(Number.MAX_SAFE_INTEGER);
        try {
            expect((await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли").attachments.refused.map((refused) => refused.fileName)).toContain("later.png");
        } finally {
            delete process.env.WIKI_STORAGE_RESERVE_BYTES;
        }
        expect((await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли")).toMatchObject({ action: "updated", attachments: { imported: 1 } });
    });

    it("writes the page again after a run that took a new file version in and failed before the page text", async () => {
        const page = (await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли").targetId!;
        Object.assign(fake.attachments.find((file) => file.id === "fa1")!, { version: 2, data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 2]) });
        fake.fail("/rest/api/content/fl1", { status: 400, exact: true });
        expect((await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли").action).toBe("failed");
        expect((await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли").action).toBe("updated");
        const photos = (await svc.listAttachments(admin, page)).filter((file) => file.fileName === "photo.png");
        expect(photos).toHaveLength(1);
        expect((await svc.getPage(admin, page)).contentMd).toContain(photos[0]!.id);
    });

    it("writes the page again after a run that had a new file version refused and failed before the page text", async () => {
        const settings = settingsFor(db);
        const types = settings.get("content.allowedUploadTypes");
        await settings.update(admin, { "content.allowedUploadTypes": types.filter((t) => t !== "application/pdf") });
        try {
            Object.assign(fake.attachments.find((file) => file.id === "fa2")!, { version: 2, data: Buffer.from("%PDF-1.4 second") });
            fake.fail("/rest/api/content/fl1", { status: 400, exact: true });
            expect((await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли").action).toBe("failed");
            const again = (await runImport({ select: { spaces: ["FILES"] } })).byTitle("Файли");
            expect(again.action).toBe("updated");
            expect((await svc.getPage(admin, again.targetId!)).contentMd).toContain("doc.pdf?version=2");
        } finally {
            await settings.update(admin, { "content.allowedUploadTypes": types });
        }
    });

    it("retries a failed attachment mapping without publishing a fallback link", async () => {
        const select = { spaces: ["FILES"] };
        const pageId = (await runImport({ select })).byTitle("Файли").targetId!;
        const before = await svc.getPage(admin, pageId);
        const original = ImportSources.prototype.save;
        const save = vi.spyOn(ImportSources.prototype, "save").mockImplementation(async function (this: ImportSources, record) {
            if (record.kind === "attachment" && record.sourceId === "fa2" && record.sourceVersion === 3) throw new Error("file mapping unavailable");
            await original.call(this, record);
        });
        try {
            Object.assign(fake.attachments.find((file) => file.id === "fa2")!, { version: 3, data: Buffer.from("%PDF-1.4 third") });
            expect((await runImport({ select })).byTitle("Файли").action).toBe("failed");
            expect((await svc.getPage(admin, pageId)).contentMd).toBe(before.contentMd);
        } finally {
            save.mockRestore();
        }
        expect((await runImport({ select })).byTitle("Файли").action).toBe("updated");
        expect((await runImport({ select })).byTitle("Файли").action).toBe("skipped");
    });

    it("marks the page pending before recording a file, and keeps the file if the final mapping fails", async () => {
        const select = { spaces: ["FILES"] };
        const pageId = (await runImport({ select })).byTitle("Файли").targetId!;
        const original = ImportSources.prototype.save;
        let pending = false;
        const save = vi.spyOn(ImportSources.prototype, "save").mockImplementation(async function (this: ImportSources, record) {
            if (record.kind === "attachment" && record.sourceId === "fa1") {
                const row = await db.one("SELECT source_version FROM import_sources WHERE kind = 'page' AND target_id = $1", [pageId]);
                pending = row?.source_version === null;
            }
            if (record.kind === "page" && record.targetId === pageId && record.sourceVersion !== null) throw new Error("mapping unavailable");
            await original.call(this, record);
        });
        try {
            Object.assign(fake.attachments.find((file) => file.id === "fa1")!, { version: 3, data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 3]) });
            expect((await runImport({ select })).byTitle("Файли").action).toBe("failed");
            expect(pending).toBe(true);
            const file = await db.one("SELECT target_id FROM import_sources WHERE kind = 'attachment' AND source_id = 'fa1'");
            expect((await svc.getPage(admin, pageId)).contentMd).toContain(file.target_id);
            expect((await svc.listAttachments(admin, pageId)).map((a) => a.id)).toContain(file.target_id);
        } finally {
            save.mockRestore();
        }
    });
});

describe("Confluence import: image sizes", () => {
    const image = (name: string, attrs: string, holder = ""): string => `<ac:image ${attrs}><ri:attachment ri:filename="${name}">${holder}</ri:attachment></ac:image>`;
    const textOf = async (title: string): Promise<string> => {
        const space = await svc.getSpace(admin, "IMG");
        return (await svc.getPage(admin, (await svc.getTree(admin, space.id)).find((node) => node.title === title)!.id)).contentMd;
    };

    beforeAll(() => {
        fake.spaces.push({ key: "IMG", name: "Картинки" });
        fake.pages.push(
            { id: "img1", space: "IMG", title: "Схеми", storage: `<p>${image("wide.png", 'ac:height="250"')}${image("wide.png", 'ac:width="120"')}${image("notes.png", "")}</p>` },
            { id: "img2", space: "IMG", title: "Чужа схема", storage: `<p>${image("wide.png", 'ac:height="100"', '<ri:page ri:content-title="Схеми"/>')}</p>` },
        );
        fake.attachments.push(
            { id: "img-a1", pageId: "img1", title: "wide.png", data: pngOf(1600, 800), mediaType: "image/png" },
            { id: "img-a2", pageId: "img1", title: "notes.png", data: pngOf(10, 10), mediaType: "image/png" },
        );
        fake.comments.push({ id: "img-c1", pageId: "img1", author: "olena", created: "2025-05-01T09:00:00.000Z", body: `<p>Див. ${image("wide.png", 'ac:width="50"')}</p>` });
    });

    it("keeps widths and works them out of heights by the size of the file, also one attached to another page", async () => {
        const { byTitle } = await runImport({ select: { spaces: ["IMG"] } });

        expect(byTitle("Схеми").action).toBe("created");
        const text = await textOf("Схеми");
        const href = /src="([^"]+)"/.exec(text)![1];
        expect(text.split("\n\n").slice(0, 2)).toEqual([`<img alt="wide.png" src="${href}" width="500">`, `<img alt="wide.png" src="${href}" width="120">`]);
        expect(text).toMatch(/!\[notes\.png\]\(\/api\/attachments\/[^)]+\)$/);
        expect(await textOf("Чужа схема")).toBe(`<img alt="wide.png" src="${href}" width="200">`);
    });

    it("gives the sizes to pages imported without them, and then changes nothing more", async () => {
        const sized = await textOf("Схеми");
        await db.query("UPDATE pages SET content_md = 'Без розмірів' WHERE title = 'Схеми'");

        const again = await runImport({ select: { spaces: ["IMG"] }, reconvert: true });

        expect(again.byTitle("Схеми").action).toBe("updated");
        expect(await textOf("Схеми")).toBe(sized);
        expect((await runImport({ select: { spaces: ["IMG"] }, reconvert: true })).byTitle("Схеми").action).toBe("skipped");
    });

    it("keeps the old version of a file while a page in the trash shows it", async () => {
        const space = await svc.getSpace(admin, "IMG");
        const trashed = (await svc.getTree(admin, space.id)).find((node) => node.title === "Чужа схема")!.id;
        const href = /\/api\/attachments\/([^"]+)/.exec(await textOf("Чужа схема"))![1];
        await svc.deletePage(admin, trashed);
        const file = fake.attachments.find((attachment) => attachment.id === "img-a1")!;
        Object.assign(file, { version: 2, data: pngOf(1000, 500) });

        expect((await runImport({ select: { spaces: ["IMG"] } })).byTitle("Схеми").action).toBe("updated");

        expect(await textOf("Схеми")).not.toContain(href);
        await svc.undeletePage(admin, trashed);
        expect(pixelSize((await svc.getAttachment(admin, href)).data)).toEqual({ width: 1600, height: 800 });
    });

    it("leaves the image unsized when its file is removed from the wiki during the run", async () => {
        await db.query("UPDATE pages SET content_md = 'Без розмірів' WHERE title = 'Чужа схема'");
        const services: Services = { ...svc, getAttachment: () => Promise.reject(notFound()) };

        const { byTitle } = await runImport({ select: { spaces: ["IMG"] }, reconvert: true, services });

        expect(byTitle("Чужа схема").action).toBe("updated");
        expect(await textOf("Чужа схема")).toMatch(/^!\[wide\.png\]\(\/api\/attachments\/[^)]+\)$/);
    });

    it("writes the image of a comment without a tag, which comments would show as text", async () => {
        const bodies = await db.query<{ body: string }>("SELECT c.body FROM comments c JOIN pages p ON p.id = c.page_id WHERE p.title = 'Схеми'");
        expect(bodies).toHaveLength(1);
        expect(bodies[0].body).toContain("![wide.png](/api/attachments/");
        expect(bodies[0].body).not.toContain("<img");
    });
});
