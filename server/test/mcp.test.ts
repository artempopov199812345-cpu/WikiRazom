import { flushSearchIndex } from "../src/search/indexer.js";
import { allowDirectAgentWrites } from "./helpers/agent-policy.js";
import Fastify, { type FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth.js";
import { MCP_TOOLS, type Services, type SpaceDto } from "../src/contract.js";
import { type Db, newId, openDb } from "../src/db.js";
import { registerMcp } from "../src/mcp.js";
import { createServices } from "../src/services.js";
import type { Actor, Level } from "../src/types.js";

let db: Db;
let svc: Services;
let admin: Actor;
let app: FastifyInstance;
let baseUrl: string;
const clients: Client[] = [];
let seq = 0;

/** Unique, alphanumeric suffix so keys, names and emails never collide. */
const uid = (prefix: string): string => `${prefix}${++seq}${Date.now().toString(36)}`;

beforeAll(async () => {
    db = await openDb({ pgliteDir: "memory" });
    svc = createServices(db);
    await allowDirectAgentWrites(db);
    const id = newId();
    await db.query(
        "INSERT INTO users (id, email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4, TRUE)",
        [id, "admin-mcp@test.local", "Адмін", await hashPassword("admin-pass-123")],
    );
    admin = { type: "user", id, name: "Адмін", email: "admin-mcp@test.local", isAdmin: true };

    app = Fastify({ logger: false });
    await registerMcp(app, { db, services: svc });
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
}, 60_000);

afterAll(async () => {
    for (const c of clients) await c.close().catch(() => undefined);
    await app.close();
    await db.close();
});

// ---- fixtures ----------------------------------------------------------------

async function space(): Promise<SpaceDto> {
    return svc.createSpace(admin, { key: uid("MC"), name: uid("Простір") });
}

async function page(spaceId: string, title: string, contentMd = "") {
    return svc.createPage(admin, { spaceId, parentId: null, title, contentMd });
}

interface AgentToken {
    agentId: string;
    token: string;
}

async function makeAgent(opts: { maxLevel?: Level; spaceIds?: string[] | null; pageIds?: string[] | null; tools?: string[] | null } = {}): Promise<AgentToken> {
    const ag = await svc.createAgent(admin, { name: uid("agent") });
    const { token } = await svc.createToken(admin, ag.id, {
        name: "main",
        maxLevel: opts.maxLevel ?? "edit",
        spaceIds: opts.spaceIds ?? null,
        pageIds: opts.pageIds ?? null,
        tools: opts.tools ?? null,
    });
    return { agentId: ag.id, token };
}

function grantAgent(resourceType: "space" | "page", resourceId: string, agentId: string, level: Level) {
    return svc.setGrant(admin, { resourceType, resourceId, principalType: "agent", principalId: agentId, level });
}

async function connect(token: string): Promise<Client> {
    const client = new Client({ name: "mcp-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
}

const textOf = (result: unknown): string =>
    (((result as { content?: { text?: string }[] }).content) ?? []).map((c) => c.text ?? "").join("\n");

const toolNames = async (client: Client): Promise<string[]> => (await client.listTools()).tools.map((t) => t.name).sort();

const readToolNames = MCP_TOOLS.filter((t) => t.level === "read").map((t) => t.name).sort();

// ---- auth --------------------------------------------------------------------

it("паралельні виклики однієї схеми не ділять права чи обробники агентів", async () => {
    const sp = await space();
    const pg = await page(sp.id, "Окремий контекст", uid("private"));
    const allowed = await makeAgent({ maxLevel: "read" });
    const other = await makeAgent({ maxLevel: "read" });
    await grantAgent("space", sp.id, allowed.agentId, "read");
    const [first, second] = await Promise.all([connect(allowed.token), connect(other.token)]);
    const read = (client: Client) => client.callTool({ name: "read_page", arguments: { pageId: pg.id } });
    const [ok, denied] = await Promise.all([read(first), read(second)]);
    expect(ok.isError).toBeFalsy();
    expect(textOf(ok)).toContain("Окремий контекст");
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).not.toContain("Окремий контекст");
    expect(await toolNames(first)).toEqual(readToolNames);
});

describe("auth", () => {
    const initialize = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    };
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

    it("answers 401 with WWW-Authenticate when no token is sent", async () => {
        const res = await fetch(`${baseUrl}/mcp`, { method: "POST", headers, body: JSON.stringify(initialize) });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe('Bearer realm="wikirazom"');
        expect(await res.json()).toEqual({ error: { code: "unauthorized", message: "Потрібен дійсний токен агента" } });
    });

    it("answers 401 for an unknown token", async () => {
        const res = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { ...headers, Authorization: "Bearer wrz_not-a-real-token" },
            body: JSON.stringify(initialize),
        });
        expect(res.status).toBe(401);
    });

    it("rejects GET and DELETE with 405 (stateless: no SSE stream, no sessions)", async () => {
        const get = await fetch(`${baseUrl}/mcp`, { method: "GET", headers: { Accept: "text/event-stream" } });
        expect(get.status).toBe(405);
        expect((await get.json()).error.code).toBe(-32000);
        const del = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
        expect(del.status).toBe(405);
    });
});

// ---- tool list gating ----------------------------------------------------------

describe("tool list", () => {
    it("lists only read tools for a read-only token", async () => {
        const ag = await makeAgent({ maxLevel: "read" });
        const client = await connect(ag.token);
        expect(await toolNames(client)).toEqual(readToolNames);
        const info = client.getServerVersion();
        expect(info?.name).toBe("wikirazom");
        expect(info?.version).toBe("0.1.0");
        expect(client.getInstructions()).toMatch(/propose_edit/);
    });

    it("adds comment for a comment token and nothing that writes content", async () => {
        const ag = await makeAgent({ maxLevel: "comment" });
        const client = await connect(ag.token);
        expect(await toolNames(client)).toEqual([...readToolNames, "add_comment"].sort());
    });

    it("gives every listed tool a description, annotations and described fields", async () => {
        const ag = await makeAgent({ maxLevel: "edit" });
        const client = await connect(ag.token);
        const { tools } = await client.listTools();
        expect(tools).toHaveLength(MCP_TOOLS.length);
        for (const t of tools) {
            expect(t.description, t.name).toBeTruthy();
            expect(t.annotations, t.name).toBeDefined();
            const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
            for (const [field, schema] of Object.entries(props)) {
                expect(schema.description, `${t.name}.${field}`).toBeTruthy();
            }
        }
        const read = tools.find((t) => t.name === "read_page");
        expect(read?.annotations?.readOnlyHint).toBe(true);
        const propose = tools.find((t) => t.name === "propose_edit");
        expect(propose?.annotations?.destructiveHint).toBe(false);
    });

    it("honours the token tools allowlist", async () => {
        const ag = await makeAgent({ maxLevel: "edit", tools: ["search", "read_page"] });
        const client = await connect(ag.token);
        expect(await toolNames(client)).toEqual(["read_page", "search"]);
    });

    it("does not list update_page for a propose-level token and refuses to call it", async () => {
        const ag = await makeAgent({ maxLevel: "propose" });
        const client = await connect(ag.token);
        const names = await toolNames(client);
        expect(names).not.toContain("update_page");
        expect(names).not.toContain("create_page");
        expect(names).toContain("propose_edit");
        const forced = await client.callTool({ name: "update_page", arguments: { pageId: newId(), baseVersion: 1, message: "x" } });
        expect(forced.isError).toBe(true);
        expect(textOf(forced)).toMatch(/not found/i);
    });
});

// ---- tool behaviour --------------------------------------------------------------

describe("tools", () => {
    it("whoami describes the token scope and visible spaces", async () => {
        const sp = await space();
        const ag = await makeAgent({ maxLevel: "read", spaceIds: [sp.id] });
        await grantAgent("space", sp.id, ag.agentId, "read");
        const client = await connect(ag.token);
        const result = await client.callTool({ name: "whoami", arguments: {} });
        const body = textOf(result);
        expect(result.isError).toBeFalsy();
        expect(body).toContain("максимальний рівень read");
        expect(body).toContain(sp.id);
        expect(body).toContain(sp.key);
    });

    it("replies in a thread and shows it", async () => {
        const sp = await space();
        const ag = await makeAgent({ maxLevel: "comment", spaceIds: [sp.id] });
        await grantAgent("space", sp.id, ag.agentId, "comment");
        const page = await svc.createPage(admin, { spaceId: sp.id, title: "Сторінка", contentMd: "Текст" });
        const first = await svc.addComment(admin, page.id, "Питання");
        const client = await connect(ag.token);
        const added = await client.callTool({ name: "add_comment", arguments: { pageId: page.id, body: "Відповідь", replyTo: first.id } });
        expect(added.isError).toBeFalsy();
        expect(textOf(await client.callTool({ name: "list_comments", arguments: { pageId: page.id } }))).toContain(`відповідь у гілці ${first.id}`);
    });

    it("shows the templates of a space and makes a page from one", async () => {
        const sp = await space();
        const ag = await makeAgent({ maxLevel: "edit", spaceIds: [sp.id] });
        await grantAgent("space", sp.id, ag.agentId, "edit");
        const sample = await svc.createPage(admin, { spaceId: sp.id, title: "Зразок", contentMd: "## Порядок денний" });
        const template = await svc.createTemplate(admin, { spaceId: sp.id, pageId: sample.id, name: "Протокол", description: "Для нарад" });
        const client = await connect(ag.token);
        const call = async (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });

        expect(textOf(await call("list_templates", { spaceId: sp.id }))).toContain(`- Протокол (${template.id}, простору): Для нарад`);
        expect(textOf(await call("read_template", { templateId: template.id }))).toContain("## Порядок денний");
        const made = JSON.parse(textOf(await call("create_page", { spaceId: sp.id, title: "Нарада", templateId: template.id, format: "json" })));
        expect((await svc.getPage(admin, made.id)).contentMd).toBe("## Порядок денний");
        expect((await call("create_page", { spaceId: sp.id, title: "Порожня" })).isError).toBe(true);
    });

    it("returns page content from search and read_page", async () => {
        const sp = await space();
        const marker = uid("kestrel");
        const pg = await page(sp.id, "Посібник з відпусток", `Заявки подаються за два тижні. ${marker}`);
        const ag = await makeAgent({ maxLevel: "read" });
        await grantAgent("space", sp.id, ag.agentId, "read");
        const client = await connect(ag.token);

        await flushSearchIndex();
        const hits = await client.callTool({ name: "search", arguments: { query: marker } });
        expect(hits.isError).toBeFalsy();
        expect(textOf(hits)).toContain(pg.id);

        const read = await client.callTool({ name: "read_page", arguments: { pageId: pg.id } });
        const body = textOf(read);
        expect(read.isError).toBeFalsy();
        expect(body).toContain("# Посібник з відпусток");
        expect(body).toContain(`- id: ${pg.id}`);
        expect(body).toContain("версія: 1");
        expect(body).toContain("ваш рівень: read");
        expect(body).toContain("Заявки подаються за два тижні.");
    });

    it("list_attachments returns names, types, sizes and urls, never the file bytes", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Звіти", "Текст");
        const marker = uid("bytesmarker");
        const file = await svc.uploadAttachment(admin, pg.id, {
            fileName: "звіт.txt",
            mimeType: "text/plain",
            data: Buffer.from(`вміст ${marker}`, "utf8"),
        });
        const ag = await makeAgent({ maxLevel: "read" });
        await grantAgent("space", sp.id, ag.agentId, "read");
        const client = await connect(ag.token);

        const result = await client.callTool({ name: "list_attachments", arguments: { pageId: pg.id } });
        const body = textOf(result);
        expect(result.isError).toBeFalsy();
        expect(body).toContain("звіт.txt · text/plain");
        expect(body).toContain(`/api/attachments/${file.id}`);
        expect(body).not.toContain(marker);
    });

    it("never leaks a page under an explicit deny", async () => {
        const sp = await space();
        const marker = uid("zebrafinch");
        const secret = await page(sp.id, "Зарплати команди", `Таємні цифри. ${marker}`);
        const open = await page(sp.id, "Загальна сторінка", "Публічний текст");
        const ag = await makeAgent({ maxLevel: "read" });
        await grantAgent("space", sp.id, ag.agentId, "read");
        await svc.setGrant(admin, { resourceType: "page", resourceId: secret.id, principalType: "agent", principalId: ag.agentId, level: "none" });
        const client = await connect(ag.token);

        await flushSearchIndex();
        const search = await client.callTool({ name: "search", arguments: { query: marker } });
        expect(textOf(search)).not.toContain(secret.id);
        expect(textOf(search)).toContain("нічого не знайдено");

        const read = await client.callTool({ name: "read_page", arguments: { pageId: secret.id } });
        expect(read.isError).toBe(true);
        expect(textOf(read)).toContain("не знайдено");
        expect(textOf(read)).not.toContain("Таємні цифри");

        const tree = await client.callTool({ name: "get_page_tree", arguments: { spaceId: sp.id } });
        expect(textOf(tree)).not.toContain("Зарплати команди");
        expect(textOf(tree)).toContain(open.id);

        const list = await client.callTool({ name: "list_spaces", arguments: {} });
        expect(textOf(list)).toContain(sp.key);
    });

    it("propose_edit creates an open proposal and leaves the page unchanged", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Регламент", "Старий текст");
        const ag = await makeAgent({ maxLevel: "propose" });
        await grantAgent("space", sp.id, ag.agentId, "propose");
        const client = await connect(ag.token);

        const result = await client.callTool({
            name: "propose_edit",
            arguments: { pageId: pg.id, baseVersion: 1, contentMd: "Новий текст", rationale: "Оновлено за наказом 12" },
        });
        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toContain("Пропозицію створено");

        const proposals = await svc.listProposals(admin, { pageId: pg.id });
        expect(proposals).toHaveLength(1);
        expect(proposals[0].status).toBe("open");
        expect(proposals[0].author.id).toBe(ag.agentId);
        expect((await svc.getPage(admin, pg.id)).version).toBe(1);
        expect((await svc.getPage(admin, pg.id)).contentMd).toBe("Старий текст");
    });

    it("update_page with an edit token and a stale baseVersion returns a conflict", async () => {
        const sp = await space();
        const pg = await page(sp.id, "Контакти", "v1");
        await svc.updatePage(admin, pg.id, { baseVersion: 1, contentMd: "v2" });
        const ag = await makeAgent({ maxLevel: "edit" });
        await grantAgent("space", sp.id, ag.agentId, "edit");
        const client = await connect(ag.token);

        const result = await client.callTool({
            name: "update_page",
            arguments: { pageId: pg.id, baseVersion: 1, contentMd: "від агента", message: "спроба" },
        });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("вже змінили");
        expect((await svc.getPage(admin, pg.id)).contentMd).toBe("v2");
    });

    it("a token restricted to one space cannot read another space", async () => {
        const s1 = await space();
        const s2 = await space();
        const inOther = await page(s2.id, "Таємниця другого простору", "секрет");
        const ag = await makeAgent({ maxLevel: "read", spaceIds: [s1.id] });
        await grantAgent("space", s1.id, ag.agentId, "read");
        await grantAgent("space", s2.id, ag.agentId, "read");
        const client = await connect(ag.token);

        const read = await client.callTool({ name: "read_page", arguments: { pageId: inOther.id } });
        expect(read.isError).toBe(true);
        expect(textOf(read)).toContain("не знайдено");

        await flushSearchIndex();
        const search = await client.callTool({ name: "search", arguments: { query: "Таємниця другого простору" } });
        expect(textOf(search)).not.toContain(inOther.id);

        const spaces = await client.callTool({ name: "list_spaces", arguments: {} });
        expect(textOf(spaces)).toContain(s1.key);
        expect(textOf(spaces)).not.toContain(s2.key);
    });
});
