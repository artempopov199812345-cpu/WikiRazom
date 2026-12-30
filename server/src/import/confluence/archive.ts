/**
 * Pages of a Confluence Server/DC exported from its database (the query is in docs/import-confluence.md), with their
 * restrictions, attachments and comments, one JSON object per line; the files are read from Confluence's attachment
 * folder. It serves the pages the REST API keeps from the import account: restricted ones it is not allowed to view.
 * Over a client (`over`), the exported pages answer from here and everything else from the REST API.
 */
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readCapped } from "../../routes/attachments-from-url.js";
import type { CfAttachment, CfComment, CfPage, CfPageRestrictions, CfPageSummary, CfUser, ConfluenceSource } from "./client.js";
import { ConfluenceError, groupBy } from "./client.js";
import { parseJsonLines } from "./directory.js";

const id = z.string().regex(/^\d+$/);
const when = z.string().nullable();
const line = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("person"), userKey: z.string(), username: z.string().nullable(), displayName: z.string().nullable() }),
    z.object({
        kind: z.literal("page"),
        id,
        spaceId: id,
        space: z.string(),
        title: z.string(),
        position: z.number().nullable(),
        version: z.number(),
        createdBy: z.string().nullable(),
        created: when,
        updatedBy: z.string().nullable(),
        updated: when,
        body: z.string().nullable(),
    }),
    z.object({ kind: z.literal("ancestor"), pageId: id, id, title: z.string(), position: z.number() }),
    z.object({ kind: z.literal("label"), pageId: id, prefix: z.string(), name: z.string() }),
    z.object({ kind: z.literal("restriction"), pageId: id, operation: z.enum(["View", "Edit"]), userKey: z.string().nullable(), group: z.string().nullable() }),
    z.object({ kind: z.literal("attachment"), id, pageId: id, title: z.string(), version: z.number(), mediaType: z.string().nullable(), fileSize: z.number().nullable() }),
    z.object({
        kind: z.literal("comment"),
        id,
        pageId: id,
        parentId: id.nullable(),
        version: z.number(),
        createdBy: z.string().nullable(),
        created: when,
        updatedBy: z.string().nullable(),
        updated: when,
        body: z.string().nullable(),
        inline: z.string().nullable(),
        selection: z.string().nullable(),
        status: z.string().nullable(),
    }),
]);
type Line = z.infer<typeof line>;
type Of<K extends Line["kind"]> = Extract<Line, { kind: K }>;

const OPERATION = { View: "read", Edit: "update" } as const;

/** Confluence's folder of an id: the last three digits and the three before them, each modulo 250, then the id. */
const hashed = (n: string): string[] => [String(Number(n) % 250), String(Math.floor(Number(n) / 1000) % 250), n];

async function* listOf<T>(items: readonly T[]): AsyncIterable<T> {
    yield* items;
}

export class ConfluenceArchive {
    private readonly pages = new Map<string, CfPage>();
    private readonly restrictions = new Map<string, CfPageRestrictions>();
    private readonly attachments: Map<string, CfAttachment[]>;
    private readonly comments: Map<string, CfComment[]>;
    /** File on disk of each attachment by id. */
    private readonly files = new Map<string, string>();

    static async read(file: string, attachmentsDir: string): Promise<ConfluenceArchive> {
        return ConfluenceArchive.parse(await readFile(file, "utf8"), attachmentsDir);
    }

    static parse(text: string, attachmentsDir: string): ConfluenceArchive {
        return new ConfluenceArchive(parseJsonLines(text, line), attachmentsDir);
    }

    private constructor(lines: Line[], attachmentsDir: string) {
        const of = <K extends Line["kind"]>(kind: K): Of<K>[] => lines.filter((item): item is Of<K> => item.kind === kind);
        const people = new Map(of("person").map((p) => [p.userKey, p]));
        // A user deleted from Confluence keeps only their key.
        const user = (key: string | null): CfUser | undefined => {
            if (!key) return undefined;
            const person = people.get(key);
            return { type: "known", userKey: key, username: person?.username ?? undefined, displayName: person?.displayName ?? undefined };
        };
        const ancestors = groupBy(of("ancestor").sort((a, b) => a.position - b.position), (a) => a.pageId);
        const labels = groupBy(of("label"), (l) => l.pageId);
        const spaces = new Map<string, string>();
        for (const page of of("page")) {
            spaces.set(page.id, page.spaceId);
            this.pages.set(page.id, {
                id: page.id,
                type: "page",
                status: "current",
                title: page.title,
                space: { key: page.space },
                version: { number: page.version, when: page.updated ?? undefined, by: user(page.updatedBy) },
                history: { createdDate: page.created ?? undefined, createdBy: user(page.createdBy) },
                ancestors: (ancestors.get(page.id) ?? []).map((a) => ({ id: a.id, title: a.title })),
                extensions: { position: page.position ?? "none" },
                body: { storage: { value: page.body ?? "" } },
                metadata: { labels: { results: (labels.get(page.id) ?? []).map((l) => ({ prefix: l.prefix, name: l.name })) } },
                _links: { webui: `/pages/viewpage.action?pageId=${page.id}` },
            });
            const empty = () => ({ restrictions: { user: { results: [] as CfUser[] }, group: { results: [] as { name: string }[] } } });
            this.restrictions.set(page.id, { read: empty(), update: empty() });
        }
        for (const r of of("restriction")) {
            const lists = this.restrictions.get(r.pageId)?.[OPERATION[r.operation]]?.restrictions;
            if (r.userKey) lists?.user?.results.push(user(r.userKey)!);
            if (r.group) lists?.group?.results.push({ name: r.group });
        }
        const files = groupBy(of("attachment").filter((file) => spaces.has(file.pageId)), (file) => file.pageId);
        this.attachments = new Map(
            [...files].map(([pageId, list]) => [
                pageId,
                list.map((file): CfAttachment => {
                    this.files.set(file.id, join(attachmentsDir, "ver003", ...hashed(spaces.get(pageId)!), ...hashed(pageId), file.id, String(file.version)));
                    const mediaType = file.mediaType ?? undefined;
                    const download = `/download/attachments/${pageId}/${encodeURIComponent(file.title)}?version=${file.version}&api=v2`;
                    return { id: file.id, title: file.title, version: { number: file.version }, metadata: { mediaType }, extensions: { mediaType, fileSize: file.fileSize ?? undefined }, _links: { download } };
                }),
            ]),
        );
        const comments = of("comment");
        const parents = new Map(comments.map((c) => [c.id, c.parentId]));
        // The comments each replies to, outermost first; the length cap guards against a cycle.
        const chainOf = (c: Of<"comment">): { id: string; type: string }[] => {
            const chain: { id: string; type: string }[] = [];
            for (let parent = c.parentId; parent && chain.length < comments.length; parent = parents.get(parent) ?? null) chain.unshift({ id: parent, type: "comment" });
            return chain;
        };
        this.comments = new Map(
            [...groupBy(comments, (c) => c.pageId)].map(([pageId, list]) => [
                pageId,
                list.map((c): CfComment => ({
                    id: c.id,
                    version: { number: c.version, when: c.updated ?? undefined, by: user(c.updatedBy) },
                    history: { createdDate: c.created ?? undefined, createdBy: user(c.createdBy) },
                    body: { storage: { value: c.body ?? "" } },
                    ancestors: chainOf(c),
                    extensions: {
                        location: c.inline === "true" ? "inline" : "footer",
                        inlineProperties: c.selection ? { originalSelection: c.selection } : undefined,
                        resolution: c.status ? { status: c.status } : undefined,
                    },
                })),
            ]),
        );
    }

    /** `client` with the exported pages, their restrictions, files and comments answered from the export. */
    over(client: ConfluenceSource): ConfluenceSource {
        const has = (pageId: string): boolean => this.pages.has(pageId);
        return {
            url: (path) => client.url(path),
            webUrl: (link) => client.webUrl(link),
            space: (key) => client.space(key),
            search: (cql) => client.search(cql),
            user: (ref) => client.user(ref),
            groupMembers: (group) => client.groupMembers(group),
            spacePermissions: (key) => client.spacePermissions(key),
            spacePages: (key) => this.withSpacePages(key, client.spacePages(key)),
            page: async (pageId) => this.pages.get(pageId) ?? client.page(pageId),
            restrictions: async (pageId) => this.restrictions.get(pageId) ?? client.restrictions(pageId),
            attachments: (pageId) => (has(pageId) ? listOf(this.attachments.get(pageId) ?? []) : client.attachments(pageId)),
            comments: (pageId) => (has(pageId) ? listOf(this.comments.get(pageId) ?? []) : client.comments(pageId)),
            download: (file, maxBytes) => (this.files.has(file.id) ? this.download(file, maxBytes) : client.download(file, maxBytes)),
        };
    }

    /** A space's pages as the REST API lists them, then the exported ones it left out. */
    private async *withSpacePages(key: string, listed: AsyncIterable<CfPageSummary>): AsyncIterable<CfPageSummary> {
        const seen = new Set<string>();
        for await (const page of listed) {
            seen.add(page.id);
            yield this.pages.get(page.id) ?? page;
        }
        for (const page of this.pages.values()) if (page.space?.key === key && !seen.has(page.id)) yield page;
    }

    private async download(file: CfAttachment, maxBytes: number): Promise<Buffer> {
        try {
            const handle = await open(this.files.get(file.id)!);
            try {
                const { size } = await handle.stat();
                const stream = handle.createReadStream();
                return await readCapped(
                    { status: 200, headers: { "content-length": String(size) }, body: stream, destroy: () => stream.destroy() },
                    maxBytes,
                    new AbortController().signal,
                );
            } finally {
                await handle.close();
            }
        } catch (error) {
            if (!(error instanceof Error) || !("code" in error)) throw error;
            const { code } = error;
            if (code === "EACCES" || code === "EPERM") {
                throw new ConfluenceError(403, file.title, "імпорт не має права читати файл на диску Confluence");
            }
            // Імпорт запам’ятовує 404 і не повторює спробу для незміненої версії.
            if (code === "ENOENT" || code === "ENOTDIR") throw new ConfluenceError(404, file.title, "файлу немає в Confluence");
            if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) {
                throw new ConfluenceError(503, file.title, `не вдалося прочитати файл на диску Confluence (${code})`);
            }
            throw error;
        }
    }
}
