import { existsSync } from "node:fs";
import http from "node:http";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allowDirectAgentWrites } from "./helpers/agent-policy.js";
import { hashPassword, agentFromToken } from "../src/auth.js";
import { checkUpload, contentDisposition, sanitizeFileName, sha256Hex } from "../src/attachments.js";
import type { AttachmentDto, Services, SpaceDto } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { filePath } from "../src/files.js";
import { buildApp } from "../src/http.js";
import { normalizeMarkdown } from "../src/markdown.js";
import { flushSearchIndex } from "../src/search/indexer.js";
import { createServices } from "../src/services.js";
import { settingsFor } from "../src/settings/store.js";
import type { Actor, Level } from "../src/types.js";

let db: Db;
let svc: Services;
let admin: Actor;
let app: FastifyInstance;
let seq = 0;

/** Unique suffix so keys, names and emails never collide inside the shared in-memory database. */
const uid = (prefix: string): string => `${prefix}${++seq}${Date.now().toString(36)}`;

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    await allowDirectAgentWrites(db);
    const id = newId();
    await db.query(
        "INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)",
        [id, "admin@attachments.test", "Адмін", await hashPassword("admin-pass-123")],
    );
    admin = { type: "user", id, name: "Адмін", email: "admin@attachments.test", isAdmin: true };
    app = await buildApp({ db, services: svc });
}, 60_000);

afterAll(async () => {
    await app?.close();
    await db?.close();
});

afterEach(() => {
    delete process.env.MAX_UPLOAD_MB;
});

// ---- sample files --------------------------------------------------------------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png-body")]);
const PDF = Buffer.from("%PDF-1.7\n% fake pdf body\n");
const TXT = Buffer.from("Привіт, світ\nрядок два\n", "utf8");
const ZIP_MARK = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const DOCX = Buffer.concat([ZIP_MARK, Buffer.from("[Content_Types].xml word/document.xml")]);
const PLAIN_ZIP = Buffer.concat([ZIP_MARK, Buffer.from("readme.txt")]);
const BINARY = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// ---- fixtures ------------------------------------------------------------------

async function space(): Promise<SpaceDto> {
    return svc.createSpace(admin, { key: uid("AT"), name: uid("Простір") });
}

async function page(spaceId: string, title: string): Promise<string> {
    const p = await svc.createPage(admin, { spaceId, parentId: null, title, contentMd: "Текст" });
    return p.id;
}

async function human(level: Level | null, pageId: string): Promise<Actor> {
    const u = await svc.createUser(admin, { email: `${uid("u")}@attachments.test`, name: uid("Людина"), password: "password-123" });
    if (level) await svc.setGrant(admin, { resourceType: "page", resourceId: pageId, principalType: "user", principalId: u.id, level });
    return { type: "user", id: u.id, name: u.name, email: u.email, isAdmin: false };
}

async function agent(maxLevel: Level, pageId: string, grant: Level = "edit"): Promise<Actor> {
    const ag = await svc.createAgent(admin, { name: uid("agent") });
    const { token } = await svc.createToken(admin, ag.id, { name: "main", maxLevel });
    await svc.setGrant(admin, { resourceType: "page", resourceId: pageId, principalType: "agent", principalId: ag.id, level: grant });
    const actor = await agentFromToken(db, token);
    if (!actor) throw new Error("token did not resolve");
    return actor;
}

async function auditActions(resourceId: string): Promise<string[]> {
    const rows = await db.query<{ action: string }>("SELECT action FROM audit_log WHERE resource_id = $1 ORDER BY id", [resourceId]);
    return rows.map((r) => r.action);
}

const upload = (a: Actor, pageId: string, fileName: string, mimeType: string, data: Buffer) =>
    svc.uploadAttachment(a, pageId, { fileName, mimeType, data });

// ---- services: permissions and round trip -----------------------------------------

describe("attachments: services", () => {
    it("Відмова сканера блокує і метадані, і вміст вкладення", async () => {
        const id = await page((await space()).id,"Scan");
        const editor = await human("edit",id);
        const old = process.env.WIKI_SCAN;
        const bytes = Buffer.from("unsaved attachment");
        try {
            process.env.WIKI_SCAN = "unavailable";
            await expect(upload(editor,id,"file.txt","text/plain",bytes)).rejects.toMatchObject({status:503});
            expect(await svc.listAttachments(editor,id)).toHaveLength(0);
            expect(await db.one("SELECT count(*)::int n FROM attachment_blobs WHERE sha256=$1",[sha256Hex(bytes)])).toEqual({n:0});
            expect(existsSync(filePath(sha256Hex(bytes)))).toBe(false);
        } finally {
            if (old === undefined) delete process.env.WIKI_SCAN;
            else process.env.WIKI_SCAN = old;
        }
    });
    it("ізолює однакові вкладення і серіалізує квоту простору",async()=>{
        const p=await page((await space()).id,"A");
        const q=await page((await space()).id,"B");
        const a=await human("edit",p),b=await human("edit",q);
        const file=Buffer.from("shared-test-file");
        const add=(u:Actor,id:string)=>upload(u,id,"f.txt","text/plain",file);
        const old=process.env.WIKI_SPACE_BYTES;
        try{
            process.env.WIKI_SPACE_BYTES=String(file.length);
            const results=await Promise.allSettled([add(a,p),add(a,p)]);
            expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
            const x=(await svc.listAttachments(a,p))[0];
            const y=await add(b,q);
            expect(await db.one("SELECT count(*)::int n FROM attachment_blobs WHERE sha256=$1",[sha256Hex(file)])).toEqual({n:1});
            await expect(svc.getAttachment(b,x.id)).rejects.toMatchObject({status:404});
            await expect(svc.deleteAttachment(a,y.id)).rejects.toMatchObject({status:404});
            await svc.deleteAttachment(a,x.id);
            expect((await svc.getAttachment(b,y.id)).data).toEqual(file);
            await svc.deleteAttachment(b,y.id);
            expect(await db.one("SELECT count(*)::int n FROM attachment_blobs WHERE sha256=$1",[sha256Hex(file)])).toEqual({n:0});
        }finally{if(old===undefined)delete process.env.WIKI_SPACE_BYTES;else process.env.WIKI_SPACE_BYTES=old;}
    });
    it("editor uploads, lists and downloads the same bytes; audit records the upload", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Схеми");
        const editor = await human("edit", pg);

        const dto = await upload(editor, pg, "схема.png", "image/png", PNG);
        expect(dto).toMatchObject({ pageId: pg, fileName: "схема.png", mimeType: "image/png", sizeBytes: PNG.length });
        expect(dto.url).toBe(`/api/attachments/${dto.id}`);
        expect(dto.uploadedBy).toMatchObject({ type: "user", id: editor.id });

        const list = await svc.listAttachments(editor, pg);
        expect(list.map((x) => x.id)).toEqual([dto.id]);

        const file = await svc.getAttachment(editor, dto.id);
        expect(Buffer.from(file.data).equals(PNG)).toBe(true);
        expect(await auditActions(dto.id)).toEqual(["attachment.upload"]);
    });

    it("reader can list and download but not upload (403)", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Читання");
        const editor = await human("edit", pg);
        const reader = await human("read", pg);
        const dto = await upload(editor, pg, "звіт.pdf", "application/pdf", PDF);

        expect((await svc.listAttachments(reader, pg)).map((x) => x.id)).toEqual([dto.id]);
        expect(Buffer.from((await svc.getAttachment(reader, dto.id)).data).equals(PDF)).toBe(true);
        await expect(upload(reader, pg, "x.pdf", "application/pdf", PDF)).rejects.toMatchObject({ status: 403 });
    });

    it("reader cannot delete (403); editor can, and the file disappears with an audit row", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Видалення");
        const editor = await human("edit", pg);
        const reader = await human("read", pg);
        const dto = await upload(editor, pg, "notes.txt", "text/plain", TXT);

        await expect(svc.deleteAttachment(reader, dto.id)).rejects.toMatchObject({ status: 403 });
        await svc.deleteAttachment(editor, dto.id);

        expect(await svc.listAttachments(editor, pg)).toEqual([]);
        await expect(svc.getAttachment(editor, dto.id)).rejects.toMatchObject({ status: 404 });
        await expect(svc.deleteAttachment(editor, dto.id)).rejects.toMatchObject({ status: 404 });
        expect(await auditActions(dto.id)).toEqual(["attachment.upload", "attachment.delete"]);
    });

    it("agent with a read token cannot upload; agent with an edit token can", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Агенти");
        const readAgent = await agent("read", pg);
        const editAgent = await agent("edit", pg);

        await expect(upload(readAgent, pg, "a.png", "image/png", PNG)).rejects.toMatchObject({ status: 403 });
        const dto = await upload(editAgent, pg, "a.png", "image/png", PNG);
        expect(dto.uploadedBy).toMatchObject({ type: "agent", id: editAgent.id });
        expect((await svc.listAttachments(readAgent, pg)).map((x) => x.id)).toEqual([dto.id]);
    });

    it("unreadable page gives 404 for every attachment operation", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Закрита");
        const editor = await human("edit", pg);
        const dto = await upload(editor, pg, "secret.txt", "text/plain", TXT);
        const outsider = await human(null, pg);

        await expect(svc.listAttachments(outsider, pg)).rejects.toMatchObject({ status: 404 });
        await expect(svc.getAttachment(outsider, dto.id)).rejects.toMatchObject({ status: 404 });
        await expect(upload(outsider, pg, "x.txt", "text/plain", TXT)).rejects.toMatchObject({ status: 404 });
        await expect(svc.deleteAttachment(outsider, dto.id)).rejects.toMatchObject({ status: 404 });
    });

    it("agent restricted to another page cannot reach these attachments", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Одна");
        const other = await page(sp.id, "Інша");
        const editor = await human("edit", pg);
        const dto = await upload(editor, pg, "a.txt", "text/plain", TXT);
        const otherAgent = await agent("edit", other);

        await expect(svc.getAttachment(otherAgent, dto.id)).rejects.toMatchObject({ status: 404 });
        await expect(svc.listAttachments(otherAgent, pg)).rejects.toMatchObject({ status: 404 });
    });
});

// ---- validation ------------------------------------------------------------------

describe("attachments: search follows uploads and deletes", () => {
    it("a file name is searchable once uploaded, and stops matching its page once deleted", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Звіт");
        const editor = await human("edit", pg);
        const hits = async (q: string) => (await svc.search(admin, q, { limit: 50 })).map((h) => h.pageId);

        const dto = await upload(editor, pg, "zqbalans9x.pdf", "application/pdf", PDF);
        await flushSearchIndex();
        expect(await hits("zqbalans9x")).toContain(pg);

        await svc.deleteAttachment(editor, dto.id);
        await flushSearchIndex();
        expect(await hits("zqbalans9x")).not.toContain(pg);
    });
});

describe("attachments: validation", () => {
    it("rejects SVG, even when declared as another image type", async () => {
        const sp = await space();
        const pg = await page(sp.id, "SVG");
        const editor = await human("edit", pg);

        await expect(upload(editor, pg, "logo.svg", "image/svg+xml", SVG)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "logo.png", "image/png", SVG)).rejects.toMatchObject({ status: 400 });
    });

    it("rejects a magic-byte mismatch with the declared type", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Підміна");
        const editor = await human("edit", pg);

        await expect(upload(editor, pg, "fake.pdf", "application/pdf", PNG)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "fake.png", "image/png", PDF)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "fake.docx", DOCX_MIME, PLAIN_ZIP)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "fake.docx", DOCX_MIME, PDF)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "bin.txt", "text/plain", BINARY)).rejects.toMatchObject({ status: 400 });
    });

    it("takes an image whose bytes are another allowed image type as that type", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Знімок");
        const editor = await human("edit", pg);
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

        expect(await upload(editor, pg, "знімок.png", "image/png", jpeg)).toMatchObject({ fileName: "знімок.png", mimeType: "image/jpeg" });
        await expect(upload(editor, pg, "fake.png", "image/png", PDF)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "fake.pdf", "application/pdf", jpeg)).rejects.toMatchObject({ status: 400 });
        const settings = settingsFor(db);
        const types = settings.get("content.allowedUploadTypes");
        await settings.update(admin, { "content.allowedUploadTypes": types.filter((t) => t !== "image/jpeg") });
        try {
            await expect(upload(editor, pg, "знімок.png", "image/png", jpeg)).rejects.toMatchObject({ status: 400 });
        } finally {
            await settings.update(admin, { "content.allowedUploadTypes": types });
        }
    });

    it("rejects types outside the allowlist and empty files", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Тип");
        const editor = await human("edit", pg);

        await expect(upload(editor, pg, "run.exe", "application/x-msdownload", PLAIN_ZIP)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "data.bin", "application/octet-stream", PNG)).rejects.toMatchObject({ status: 400 });
        await expect(upload(editor, pg, "empty.txt", "text/plain", Buffer.alloc(0))).rejects.toMatchObject({ status: 400 });
    });

    it("rejects files above MAX_UPLOAD_MB and accepts exactly the limit", async () => {
        process.env.MAX_UPLOAD_MB = "1";
        const sp = await space();
        const pg = await page(sp.id, "Розмір");
        const editor = await human("edit", pg);
        const limit = 1024 * 1024;
        const atLimit = Buffer.concat([PNG, Buffer.alloc(limit - PNG.length)]);
        const overLimit = Buffer.concat([PNG, Buffer.alloc(limit - PNG.length + 1)]);

        await expect(upload(editor, pg, "big.png", "image/png", overLimit)).rejects.toMatchObject({ status: 413 });
        const dto = await upload(editor, pg, "edge.png", "image/png", atLimit);
        expect(dto.sizeBytes).toBe(limit);
    });

    it("sanitizes file names: no directories, no unsafe characters, no hidden files", () => {
        expect(sanitizeFileName("../../etc/passwd.txt", "txt")).toBe("passwd.txt");
        expect(sanitizeFileName("a/b\\c:d*.png", "png")).toBe("c_d_.png");
        expect(sanitizeFileName("  .hidden  ", "pdf")).toBe("hidden.pdf");
        expect(sanitizeFileName("", "pdf")).toBe("file.pdf");
        expect(sanitizeFileName("отчет", "txt")).toBe("отчет.txt");
        expect(sanitizeFileName(`${"я".repeat(300)}.pdf`, "pdf").endsWith(".pdf")).toBe(true);
        expect(sanitizeFileName(`${"я".repeat(300)}.pdf`, "pdf").length).toBeLessThanOrEqual(200);
    });

    it("stores the sanitized name and the canonical MIME type", () => {
        const out = checkUpload({ fileName: "../схема\u0007.png", mimeType: "IMAGE/PNG; charset=binary", data: PNG });
        expect(out).toMatchObject({ fileName: "схема_.png", mimeType: "image/png" });
    });

    it("accepts each image signature and Office container with its declared type", () => {
        const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from("VP8 ")]);
        const gif = Buffer.from("GIF89a-body");
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
        const xlsx = Buffer.concat([ZIP_MARK, Buffer.from("xl/workbook.xml")]);
        const pptx = Buffer.concat([ZIP_MARK, Buffer.from("ppt/presentation.xml")]);
        const cases: [string, Buffer][] = [
            ["image/webp", webp],
            ["image/gif", gif],
            ["image/jpeg", jpeg],
            ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsx],
            ["application/vnd.openxmlformats-officedocument.presentationml.presentation", pptx],
            ["application/zip", PLAIN_ZIP],
            ["text/csv", Buffer.from("a,b\n1,2\n")],
        ];
        for (const [mimeType, data] of cases) {
            expect(() => checkUpload({ fileName: "f", mimeType, data })).not.toThrow();
        }
    });

    it("builds a Content-Disposition with an ASCII fallback and an RFC 5987 name", () => {
        expect(contentDisposition("звіт 'Q3'.pdf", false)).toBe(
            `attachment; filename="____ 'Q3'.pdf"; filename*=UTF-8''${encodeURIComponent("звіт")}%20%27Q3%27.pdf`,
        );
    });
});

// ---- markdown --------------------------------------------------------------------

describe("markdown normalization keeps attachment images", () => {
    it("keeps ![alt](/api/attachments/<id>) links intact", async () => {
        const id = newId();
        const md = `Схема нижче:\n\n![схема.png](/api/attachments/${id})\n\nКінець.`;
        const out = await normalizeMarkdown(md);
        expect(out).toContain(`![схема.png](/api/attachments/${id})`);
        // Normalization is stable: a second pass changes nothing.
        expect(await normalizeMarkdown(out)).toBe(out);
    });

    it("keeps the link when the page is saved through the service", async () => {
        const sp = await space();
        const id = newId();
        const created = await svc.createPage(admin, {
            spaceId: sp.id,
            title: "З картинкою",
            contentMd: `![logo](/api/attachments/${id})`,
        });
        expect(created.contentMd).toContain(`![logo](/api/attachments/${id})`);
    });
});

// ---- REST ------------------------------------------------------------------------

function multipart(fileName: string, mimeType: string, data: Buffer): { payload: Buffer; contentType: string } {
    const boundary = `----wrzBoundary${Date.now().toString(36)}`;
    const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
        "utf8",
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    return { payload: Buffer.concat([head, data, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function cookieFor(a: Actor): Promise<string> {
    if (a.type !== "user") throw new Error("cookie is for humans");
    const password = "password-123";
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: a.email, password } });
    const raw = res.headers["set-cookie"];
    const header = Array.isArray(raw) ? raw[0] : (raw ?? "");
    const match = /wrz_session=([^;]+)/.exec(header);
    if (!match) throw new Error(`login failed: ${res.statusCode}`);
    return `wrz_session=${match[1]}`;
}

describe("attachments: REST", () => {
    it("multipart upload, download headers, delete", async () => {
        const sp = await space();
        const pg = await page(sp.id, "REST");
        const editor = await human("edit", pg);
        const reader = await human("read", pg);
        const editorCookie = await cookieFor(editor);
        const readerCookie = await cookieFor(reader);

        // Upload an image with a Ukrainian name through multipart.
        const img = multipart("знімок екрана.png", "image/png", PNG);
        const up = await app.inject({
            method: "POST",
            url: `/api/pages/${pg}/attachments`,
            headers: { "content-type": img.contentType, cookie: editorCookie },
            payload: img.payload,
        });
        expect(up.statusCode).toBe(201);
        const dto = up.json() as AttachmentDto;
        expect(dto).toMatchObject({ pageId: pg, fileName: "знімок екрана.png", mimeType: "image/png", sizeBytes: PNG.length });

        const download = await app.inject({ method: "GET", url: dto.url, headers: { cookie: readerCookie } });
        expect(download.statusCode).toBe(200);
        expect(download.headers["content-type"]).toBe("image/png");
        expect(download.headers["content-length"]).toBe(String(PNG.length));
        expect(download.headers["content-disposition"]).toMatch(/^inline; /);
        expect(download.headers["x-content-type-options"]).toBe("nosniff");
        expect(download.headers["cache-control"]).toBe("private, max-age=3600");
        expect(download.headers["content-security-policy"]).toBeUndefined();
        expect(download.rawPayload.equals(PNG)).toBe(true);

        // A text file is an attachment with a sandboxed CSP.
        const txt = multipart("notes.txt", "text/plain", TXT);
        const upTxt = await app.inject({
            method: "POST",
            url: `/api/pages/${pg}/attachments`,
            headers: { "content-type": txt.contentType, cookie: editorCookie },
            payload: txt.payload,
        });
        const txtDto = upTxt.json() as AttachmentDto;
        const txtGet = await app.inject({ method: "GET", url: txtDto.url, headers: { cookie: readerCookie } });
        expect(txtGet.headers["content-type"]).toBe("text/plain; charset=utf-8");
        expect(txtGet.headers["content-disposition"]).toMatch(/^attachment; /);
        expect(txtGet.headers["content-security-policy"]).toContain("sandbox");

        const list = await app.inject({ method: "GET", url: `/api/pages/${pg}/attachments`, headers: { cookie: readerCookie } });
        expect(list.json().map((x: AttachmentDto) => x.id)).toEqual([dto.id, txtDto.id]);

        // Reader: no upload, no delete.
        const readerUp = await app.inject({
            method: "POST",
            url: `/api/pages/${pg}/attachments`,
            headers: { "content-type": img.contentType, cookie: readerCookie },
            payload: img.payload,
        });
        expect(readerUp.statusCode).toBe(403);
        const readerDel = await app.inject({ method: "DELETE", url: dto.url, headers: { cookie: readerCookie } });
        expect(readerDel.statusCode).toBe(403);

        // Editor deletes; the file is gone for everyone.
        const del = await app.inject({ method: "DELETE", url: dto.url, headers: { cookie: editorCookie } });
        expect(del.statusCode).toBe(204);
        const gone = await app.inject({ method: "GET", url: dto.url, headers: { cookie: readerCookie } });
        expect(gone.statusCode).toBe(404);
    });

    it("stops reading a multipart file above MAX_UPLOAD_MB with 413", async () => {
        process.env.MAX_UPLOAD_MB = "1";
        const sp = await space();
        const pg = await page(sp.id, "REST 413");
        const editor = await human("edit", pg);
        const editorCookie = await cookieFor(editor);

        const big = multipart("big.txt", "text/plain", Buffer.alloc(1024 * 1024 + 1, 0x61));
        const res = await app.inject({
            method: "POST",
            url: `/api/pages/${pg}/attachments`,
            headers: { "content-type": big.contentType, cookie: editorCookie },
            payload: big.payload,
        });
        expect(res.statusCode).toBe(413);
        expect(res.json().error.code).toBe("too_large");
        expect(await svc.listAttachments(editor, pg)).toEqual([]);
    });

    it("rejects non-multipart uploads, anonymous access and unreadable pages", async () => {
        const sp = await space();
        const pg = await page(sp.id, "REST 2");
        const editor = await human("edit", pg);
        const outsider = await human(null, pg);
        const editorCookie = await cookieFor(editor);
        const outsiderCookie = await cookieFor(outsider);

        const json = await app.inject({
            method: "POST",
            url: `/api/pages/${pg}/attachments`,
            headers: { "content-type": "application/json", cookie: editorCookie },
            payload: JSON.stringify({ fileName: "a.txt" }),
        });
        expect(json.statusCode).toBe(400);

        const svg = multipart("logo.svg", "image/svg+xml", SVG);
        const svgRes = await app.inject({
            method: "POST",
            url: `/api/pages/${pg}/attachments`,
            headers: { "content-type": svg.contentType, cookie: editorCookie },
            payload: svg.payload,
        });
        expect(svgRes.statusCode).toBe(400);
        expect(svgRes.json().error.message).toContain("SVG");

        const anon = await app.inject({ method: "GET", url: `/api/pages/${pg}/attachments` });
        expect(anon.statusCode).toBe(401);

        const ok = multipart("a.txt", "text/plain", TXT);
        const up = await app.inject({
            method: "POST",
            url: `/api/pages/${pg}/attachments`,
            headers: { "content-type": ok.contentType, cookie: editorCookie },
            payload: ok.payload,
        });
        const dto = up.json() as AttachmentDto;
        const hidden = await app.inject({ method: "GET", url: dto.url, headers: { cookie: outsiderCookie } });
        expect(hidden.statusCode).toBe(404);
    });
});

// ---- admission: uploads in flight, the per-minute budget and the access check before the body is read ----

/** Session cookie of the administrator created in beforeAll (the metrics endpoint is admin-only). */
async function adminCookieHeader(): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "admin@attachments.test", password: "admin-pass-123" } });
    const match = /wrz_session=([^;]+)/.exec(String(res.headers["set-cookie"] ?? ""));
    if (!match) throw new Error(`login failed: ${res.statusCode}`);
    return `wrz_session=${match[1]}`;
}

/** Attachment uploads and URL imports in flight, as the administrators' metrics report them. */
async function transfersInFlight(instance: FastifyInstance, cookie: string): Promise<number> {
    const res = await instance.inject({ method: "GET", url: "/api/admin/metrics", headers: { cookie } });
    return res.json().limits.attachmentSlotsInUse;
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("умова не виконалась за 3 с");
}

/** Starts an upload over a real socket. The caller decides when the body ends, so the request can be held in flight. */
function openUpload(base: URL, path: string, file: { payload: Buffer; contentType: string }, cookie: string) {
    const request = http.request({
        host: base.hostname,
        port: base.port,
        method: "POST",
        path,
        headers: { "content-type": file.contentType, "content-length": String(file.payload.length), cookie },
    });
    const status = new Promise<number>((resolve, reject) => {
        request.once("response", (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
        });
        request.once("error", reject);
    });
    return { request, status };
}

describe("attachments: admission", () => {
    it("lets one person have only the configured uploads in flight, and frees the slot when an upload ends", async () => {
        const limited = await buildApp({ db, services: svc, runtime: { attachmentMaxConcurrency: 1, attachmentMaxWaitMs: 50 } });
        const base = new URL(await limited.listen({ port: 0, host: "127.0.0.1" }));
        try {
            const sp = await space();
            const pg = await page(sp.id, "Одночасні");
            const editor = await human("edit", pg);
            const cookie = await cookieFor(editor);
            const monitor = await adminCookieHeader();
            const path = `/api/pages/${pg}/attachments`;

            // The first upload sends only part of its body, so it keeps the one slot.
            const held = multipart("held.txt", "text/plain", TXT);
            const first = openUpload(base, path, held, cookie);
            first.request.write(held.payload.subarray(0, 40));
            await waitFor(async () => (await transfersInFlight(limited, monitor)) === 1);

            const other = multipart("busy.txt", "text/plain", TXT);
            const busy = await fetch(`${base.origin}${path}`, {
                method: "POST",
                headers: { "content-type": other.contentType, cookie },
                body: new Uint8Array(other.payload),
            });
            expect(busy.status).toBe(429);
            expect(busy.headers.get("retry-after")).toBe("1");
            expect((await busy.json()).error.code).toBe("rate_limited");

            // Once the first upload has ended, its slot is free again.
            first.request.end(held.payload.subarray(40));
            expect(await first.status).toBe(201);
            await waitFor(async () => (await transfersInFlight(limited, monitor)) === 0);
            const again = multipart("next.txt", "text/plain", TXT);
            const next = await fetch(`${base.origin}${path}`, {
                method: "POST",
                headers: { "content-type": again.contentType, cookie },
                body: new Uint8Array(again.payload),
            });
            expect(next.status).toBe(201);
        } finally {
            await limited.close();
        }
    });

    it("serves a burst of one person's uploads in turn when only one may run at once, and gives up a queued upload whose client left", async () => {
        const limited = await buildApp({ db, services: svc, runtime: { attachmentMaxConcurrency: 1, attachmentMaxWaitMs: 1_000 } });
        const base = new URL(await limited.listen({ port: 0, host: "127.0.0.1" }));
        try {
            const sp = await space();
            const pg = await page(sp.id, "Черга");
            const editor = await human("edit", pg);
            const cookie = await cookieFor(editor);
            const monitor = await adminCookieHeader();
            const path = `/api/pages/${pg}/attachments`;
            const post = (name: string) => {
                const file = multipart(name, "text/plain", TXT);
                return fetch(`${base.origin}${path}`, { method: "POST", headers: { "content-type": file.contentType, cookie }, body: new Uint8Array(file.payload) });
            };

            // Three uploads at once, as a paste of three pictures sends them: each is served in its turn.
            const burst = await Promise.all([post("one.txt"), post("two.txt"), post("three.txt")]);
            expect(burst.map((r) => r.status)).toEqual([201, 201, 201]);

            // A queued upload whose client gives up must not keep the slot: the next upload still gets it.
            const held = multipart("held.txt", "text/plain", TXT);
            const holder = openUpload(base, path, held, cookie);
            holder.request.write(held.payload.subarray(0, 40));
            await waitFor(async () => (await transfersInFlight(limited, monitor)) === 1);
            const queued = openUpload(base, path, multipart("queued.txt", "text/plain", TXT), cookie);
            queued.request.write("--");
            queued.request.on("error", () => undefined);
            queued.status.catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, 100));
            queued.request.destroy();
            holder.request.end(held.payload.subarray(40));
            expect(await holder.status).toBe(201);
            await waitFor(async () => (await transfersInFlight(limited, monitor)) === 0);
            const after = await post("after.txt");
            expect(after.status).toBe(201);
        } finally {
            await limited.close();
        }
    });

    it("serves a page's pictures in turn when one person asks for several at once, with one download slot each", async () => {
        const limited = await buildApp({ db, services: svc, runtime: { attachmentDownloadConcurrency: 1, attachmentMaxWaitMs: 5_000 } });
        const base = new URL(await limited.listen({ port: 0, host: "127.0.0.1" }));
        try {
            const sp = await space();
            const pg = await page(sp.id, "Зображення");
            const editor = await human("edit", pg);
            const cookie = await cookieFor(editor);
            const picture = await svc.uploadAttachment(editor, pg, { fileName: "pic.png", mimeType: "image/png", data: PNG });

            // Four requests at once, as a page with four pictures sends them: each one is sent in its turn.
            const responses = await Promise.all([1, 2, 3, 4].map(() => fetch(`${base.origin}${picture.url}`, { headers: { cookie } })));
            expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
            for (const response of responses) expect(Buffer.from(await response.arrayBuffer()).equals(PNG)).toBe(true);

            // The slot is given back after each one: a later request is not held up.
            const later = await fetch(`${base.origin}${picture.url}`, { headers: { cookie } });
            expect(later.status).toBe(200);
        } finally {
            await limited.close();
        }
    });

    it("refuses one person's uploads past the per-minute budget, with Retry-After, and leaves other people's budgets alone", async () => {
        const limited = await buildApp({ db, services: svc, runtime: { attachmentUploadBurst: 1, attachmentUploadsPerMinute: 1 } });
        try {
            const sp = await space();
            const pg = await page(sp.id, "Бюджет");
            const editor = await human("edit", pg);
            const cookie = await cookieFor(editor);
            const path = `/api/pages/${pg}/attachments`;
            const send = (sessionCookie: string, name: string) => {
                const file = multipart(name, "text/plain", TXT);
                return limited.inject({ method: "POST", url: path, headers: { "content-type": file.contentType, cookie: sessionCookie }, payload: file.payload });
            };

            expect((await send(cookie, "first.txt")).statusCode).toBe(201);
            const refused = await send(cookie, "second.txt");
            expect(refused.statusCode).toBe(429);
            expect(refused.json().error.code).toBe("rate_limited");
            expect(Number(refused.headers["retry-after"])).toBeGreaterThanOrEqual(1);

            const otherEditor = await human("edit", pg);
            expect((await send(await cookieFor(otherEditor), "other.txt")).statusCode).toBe(201);
        } finally {
            await limited.close();
        }
    });

    it("answers a reader's upload before the file is read, so an upload it may not make is never buffered", async () => {
        const limited = await buildApp({ db, services: svc });
        const base = new URL(await limited.listen({ port: 0, host: "127.0.0.1" }));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const sp = await space();
            const pg = await page(sp.id, "Читач");
            const reader = await human("read", pg);
            const cookie = await cookieFor(reader);
            const file = multipart("blocked.txt", "text/plain", TXT);
            const { request, status } = openUpload(base, `/api/pages/${pg}/attachments`, file, cookie);
            // Only part of the body is sent and it never completes: the answer must come anyway.
            request.write(file.payload.subarray(0, 40));
            const late = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("відповідь чекала на тіло запиту")), 3000);
            });
            expect(await Promise.race([status, late])).toBe(403);
            request.destroy();
            expect(await svc.listAttachments(admin, pg)).toEqual([]);
        } finally {
            clearTimeout(timer);
            await limited.close();
        }
    });
});
