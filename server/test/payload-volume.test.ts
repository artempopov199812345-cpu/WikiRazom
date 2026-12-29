/**
 * Payload and volume correctness: a 1 MB page over REST and MCP (accepted, refused with 413 above the limit), 5000 tags,
 * 10 000 comments, audit pagination over 50 000 rows (no gaps, no repeats), and the diff and merge caps on two 1 MB
 * revisions through the production paths. Wall-clock, event-loop and heap budgets for the same workloads are in
 * test/perf-payloads.test.ts (npm run test:perf).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeCursor } from "../src/cursor.js";
import {
    MB,
    type PayloadFixture,
    agentEditToken,
    asciiPage,
    rewritten,
    seedBulkAudit,
    seedComments,
    seedConflictingProposal,
    seedRevisionedPage,
    startPayloadFixture,
} from "./helpers/payload-fixture.js";

const LONG = { timeout: 300_000 };

let fx: PayloadFixture;
let bigPageId = "";

beforeAll(async () => {
    fx = await startPayloadFixture();
}, 300_000);

afterAll(async () => {
    await fx?.close();
});

describe("1. a 1 MB page through REST", () => {
    it("POST /api/pages with 1 000 000 bytes of Markdown: accepted with 201", LONG, async () => {
        const res = await fx.call("POST", "/api/pages", { spaceId: fx.spaceId, title: "Великий документ", contentMd: asciiPage(MB, 1) });
        if (res.statusCode === 201) bigPageId = JSON.parse(res.body).id;
        expect(res.statusCode, `status ${res.statusCode}: ${res.body.slice(0, 120)}`).toBe(201);
    });

    it("GET of the 1 MB page returns the whole text", LONG, async () => {
        const res = await fx.call("GET", `/api/pages/${bigPageId}`);
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body).contentMd.length).toBeGreaterThan(MB * 0.99);
    });

    it("a body just over 1 MiB is refused with 413", LONG, async () => {
        const res = await fx.call("POST", "/api/pages", { spaceId: fx.spaceId, title: "Завеликий", contentMd: asciiPage(1_100_000, 2) });
        expect(res.statusCode).toBe(413);
    });
});

describe("2. a 1 MB page through MCP", () => {
    let agentToken = "";
    beforeAll(async () => {
        agentToken = await agentEditToken(fx, "agent-pl");
    });

    async function mcpClient(token: string): Promise<Client> {
        const client = new Client({ name: "payload-volume", version: "0.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(`${fx.baseUrl}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
        });
        await client.connect(transport);
        return client;
    }

    it("create_page with 1 000 000 bytes of Markdown: succeeds without a tool error", LONG, async () => {
        const client = await mcpClient(agentToken);
        try {
            const out = await client.callTool({ name: "create_page", arguments: { spaceId: fx.spaceId, title: "MCP великий", contentMd: asciiPage(MB, 3) } });
            const text = (out.content as { text: string }[])[0].text;
            expect(out.isError ?? false, text.slice(0, 200)).toBe(false);
        } finally {
            await client.close();
        }
    });

    it("a 1.1 MB MCP request is refused with 413 and a JSON-RPC invalid request error, not a crash", LONG, async () => {
        const res = await fetch(`${fx.baseUrl}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${agentToken}` },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "create_page", arguments: { spaceId: fx.spaceId, title: "Завеликий MCP", contentMd: asciiPage(1_100_000, 4) } },
            }),
        });
        expect(res.status).toBe(413);
        expect((await res.json()).error.code).toBe(-32600);
    });
});

describe("3. tags and comments at volume", () => {
    it("5000 tags on one page: all of them are stored and read back", LONG, async () => {
        const tags = Array.from({ length: 5000 }, (_, i) => `тег-${i}`);
        const created = await fx.svc.createPage(fx.admin, { spaceId: fx.spaceId, title: "Теги", contentMd: "x", tags });
        expect(created.tags.length).toBe(5000);
        const read = await fx.svc.getPage(fx.admin, created.id);
        expect(read.tags.length).toBe(5000);
    });

    it("10 000 comments on one page: paging returns all of them, and one REST page is under 2 MB", LONG, async () => {
        const page = await fx.svc.createPage(fx.admin, { spaceId: fx.spaceId, title: "Коментарі", contentMd: "x" });
        await seedComments(fx, page.id);
        // Comments are paged: the first page holds 100, and the pages together hold all 10 000.
        const first = await fx.svc.listComments(fx.admin, page.id);
        expect(first.length).toBe(100);
        let total = 0;
        let cursor: string | undefined;
        for (let guard = 0; guard < 100; guard++) {
            const got = await fx.svc.listComments(fx.admin, page.id, { limit: 200, cursor });
            total += got.length;
            if (got.length < 200) break;
            cursor = encodeCursor([got.at(-1)!.createdAt, got.at(-1)!.id]);
        }
        expect(total).toBe(10_000);
        const res = await fx.call("GET", `/api/pages/${page.id}/comments?limit=200`);
        expect(res.statusCode).toBe(200);
        expect(res.body.length, `comment listing body is ${res.body.length} bytes`).toBeLessThan(2_000_000);
    });
});

describe("4. audit pagination over 50 000 rows", () => {
    beforeAll(async () => {
        await seedBulkAudit(fx.db);
    });

    it("walking all 50 000 rows, 500 at a time with the before cursor: every row exactly once", LONG, async () => {
        const seen = new Set<number>();
        let before: number | undefined;
        let pages = 0;
        for (;;) {
            const rows = await fx.svc.listAudit(fx.admin, { limit: 500, before });
            if (rows.length === 0) break;
            pages++;
            for (const r of rows) {
                expect(seen.has(r.id), `row ${r.id} returned twice`).toBe(false);
                seen.add(r.id);
            }
            before = rows[rows.length - 1].id;
            if (pages > 200) break;
        }
        expect(seen.size).toBeGreaterThanOrEqual(50_000);
    });

    it("one page of audit rows filtered by resource id, which matches 1 row in 900, is not empty", async () => {
        const rows = await fx.svc.listAudit(fx.admin, { limit: 500, resourceId: "page-7" });
        expect(rows.length).toBeGreaterThan(0);
    });
});

describe("5. diff and merge of two 1 MB revisions through the production paths", () => {
    it("diff of two fully rewritten 1 MB revisions is refused with 422 diff_too_large", LONG, async () => {
        const page = await seedRevisionedPage(fx, rewritten("старий"), rewritten("новий"));
        await expect(fx.svc.diff(fx.admin, page, 1, 2)).rejects.toMatchObject({ status: 422, code: "diff_too_large" });
    });

    it("diff of a 1 MB page with 1% of lines changed marks the changed lines", LONG, async () => {
        const v1 = asciiPage(MB, 9);
        const v2 = v1
            .split("\n")
            .map((line, i) => (i % 100 === 0 ? `changed ${line}` : line))
            .join("\n");
        const page = await seedRevisionedPage(fx, v1, v2);
        const value = await fx.svc.diff(fx.admin, page, 1, 2);
        expect(value.some((l) => l.op !== "same")).toBe(true);
    });

    it("accepting an edit proposal whose change overlaps a newer version of the page is refused with 409", LONG, async () => {
        const proposalId = await seedConflictingProposal(fx, rewritten("база"), rewritten("пропозиція"), rewritten("поточна"));
        await expect(fx.svc.acceptProposal(fx.admin, proposalId)).rejects.toMatchObject({ status: 409 });
    });
});
