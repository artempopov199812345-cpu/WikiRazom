import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DEFAULT_PAGE, encodeCursor } from "../cursor.js";
import { badRequest, codePointLength, COMMENT_MAX_CHARS, COMMENT_TOO_LONG } from "../types.js";
import { actorOf, pageOfRows, parseWith, probeLimit, type RouteCtx } from "./shared.js";

const COMMENT_PAGE = 100;

const pageStatus = z.enum(["draft", "published"]);

/**
 * A version number exactly as written: digits only, at most 10 of them. Rejects signs, exponents, hex, decimals,
 * spaces and empty values. Number() alone would accept "1e0" or "" and read them as versions.
 */
const VERSION_TEXT = /^[0-9]{1,10}$/;
const versionText = z.string().regex(VERSION_TEXT, "Поле має бути цілим числом").transform((v) => Number(v));

function versionParam(raw: string, field: string): number {
    if (!VERSION_TEXT.test(raw)) throw badRequest(`Поле «${field}» має бути цілим числом`);
    return Number(raw);
}

const createPageBody = z.object({
    spaceId: z.string(),
    parentId: z.string().nullable().optional(),
    title: z.string(),
    contentMd: z.string().optional(),
    templateId: z.string().optional(),
    status: pageStatus.optional(),
    tags: z.array(z.string()).optional(),
    reviewIntervalDays: z.number().int().nullable().optional(),
    // Checked by services.ts (one emoji, a cover key); the length cap here only keeps the input small.
    icon: z.string().max(64).optional(),
    cover: z.string().max(32).optional(),
    message: z.string().optional(),
});

// baseVersion is required for content changes only; icon and cover alone may omit it (services.ts updatePage).
const updatePageBody = z.object({
    baseVersion: z.number().int().optional(),
    title: z.string().optional(),
    contentMd: z.string().optional(),
    status: pageStatus.optional(),
    tags: z.array(z.string()).optional(),
    reviewIntervalDays: z.number().int().nullable().optional(),
    ownerId: z.string().nullable().optional(),
    icon: z.string().max(64).optional(),
    cover: z.string().max(32).optional(),
    message: z.string().optional(),
});

const copyPageBody = z.object({
    spaceId: z.string(),
    parentId: z.string().nullable().optional(),
    title: z.string().optional(),
    withSubpages: z.boolean().optional(),
});

const movePageBody = z.object({
    parentId: z.string().nullable(),
    position: z.number().int().optional(),
});

/** The version the reviewer read: a verification names it, so a newer, unreviewed version is never stamped. */
const verifyPageBody = z.object({
    baseVersion: z.number().int(),
});

const diffQuery = z.object({
    from: versionText,
    to: versionText,
});

const staleQuery = z.object({
    spaceId: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: z.string().max(512).optional(),
});

const commentListQuery = z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: z.string().max(512).optional(),
});

// The block a web selection sits in and the selected text. The service cleans the quote and checks its length.
const commentAnchorBody = z.object({
    blockId: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[A-Za-z0-9_-]+$/, "Некоректний блок прив'язки коментаря"),
    quote: z.string(),
});
const commentBody = z.object({ body: z.string(), anchor: commentAnchorBody.nullable().optional(), parentId: z.string().nullable().optional() });

/**
 * The length rule answers with its own message. zod's generic message for a refinement would hide it, so the route checks
 * it here, before any database read; the service checks the same rule for every other caller.
 */
function refuseLongComment(raw: unknown): void {
    const text = (raw as { body?: unknown } | null | undefined)?.body;
    if (typeof text === "string" && codePointLength(text.trim()) > COMMENT_MAX_CHARS) throw badRequest(COMMENT_TOO_LONG);
}
const commentPatchBody = z.union([z.strictObject({ resolved: z.boolean() }), z.strictObject({ body: z.string() })]);

interface PageIdRoute {
    Params: { id: string };
}

interface RevisionRoute {
    Params: { id: string; version: string };
}

interface CommentIdRoute {
    Params: { id: string };
}

export function registerPageRoutes(app: FastifyInstance, { services }: RouteCtx): void {
    registerPageCrud(app, services);
    registerRevisionRoutes(app, services);
    registerCommentRoutes(app, services);
}

function registerPageCrud(app: FastifyInstance, services: RouteCtx["services"]): void {
    app.get<PageIdRoute>("/api/pages/:id", async (req) => services.getPage(actorOf(req), req.params.id));

    app.post("/api/pages", async (req, reply) => {
        const body = parseWith(createPageBody, req.body);
        const dto = await services.createPage(actorOf(req), body);
        reply.code(201);
        return dto;
    });

    app.patch<PageIdRoute>("/api/pages/:id", async (req) => {
        const body = parseWith(updatePageBody, req.body);
        return services.updatePage(actorOf(req), req.params.id, body);
    });

    app.post<PageIdRoute>("/api/pages/:id/copy", async (req, reply) => {
        const body = parseWith(copyPageBody, req.body);
        const dto = await services.copyPage(actorOf(req), req.params.id, body);
        reply.code(201);
        return dto;
    });

    app.post<PageIdRoute>("/api/pages/:id/move", async (req) => {
        const body = parseWith(movePageBody, req.body);
        return services.movePage(actorOf(req), req.params.id, body);
    });

    app.delete<PageIdRoute>("/api/pages/:id", async (req, reply) => {
        await services.deletePage(actorOf(req), req.params.id);
        return reply.code(204).send();
    });

    app.post<PageIdRoute>("/api/pages/:id/undelete", async (req) => services.undeletePage(actorOf(req), req.params.id));

    app.post<PageIdRoute>("/api/pages/:id/verify", async (req) => {
        const body = parseWith(verifyPageBody, req.body);
        return services.verifyPage(actorOf(req), req.params.id, body);
    });

    // Summaries (no bodies), 50 per page by default; the next cursor is in X-Next-Cursor.
    app.get("/api/stale", async (req, reply) => {
        const q = parseWith(staleQuery, req.query);
        const rows = await services.listStale(actorOf(req), {
            spaceId: q.spaceId,
            limit: probeLimit(q.limit, DEFAULT_PAGE),
            cursor: q.cursor,
        });
        return pageOfRows(reply, rows, q.limit ?? DEFAULT_PAGE, (r) => encodeCursor([Date.parse(r.reviewDueAt ?? ""), r.id]));
    });

    app.get("/api/stale/count", async (req) => {
        const q = parseWith(staleQuery, req.query);
        return { count: await services.countStale(actorOf(req), { spaceId: q.spaceId }) };
    });
}

function registerRevisionRoutes(app: FastifyInstance, services: RouteCtx["services"]): void {
    app.get<PageIdRoute>("/api/pages/:id/revisions", async (req) =>
        services.listRevisions(actorOf(req), req.params.id),
    );

    app.get<RevisionRoute>("/api/pages/:id/revisions/:version", async (req) =>
        services.getRevision(actorOf(req), req.params.id, versionParam(req.params.version, "version")),
    );

    app.get<PageIdRoute>("/api/pages/:id/diff", async (req) => {
        const q = parseWith(diffQuery, req.query);
        return services.diff(actorOf(req), req.params.id, q.from, q.to);
    });

    app.post<RevisionRoute>("/api/pages/:id/revisions/:version/restore", async (req) =>
        services.restoreRevision(actorOf(req), req.params.id, versionParam(req.params.version, "version")),
    );
}

function registerCommentRoutes(app: FastifyInstance, services: RouteCtx["services"]): void {
    // Oldest first, 100 per page by default; the next cursor is in X-Next-Cursor.
    app.get<PageIdRoute>("/api/pages/:id/comments", async (req, reply) => {
        const q = parseWith(commentListQuery, req.query);
        const rows = await services.listComments(actorOf(req), req.params.id, {
            limit: probeLimit(q.limit, COMMENT_PAGE),
            cursor: q.cursor,
        });
        return pageOfRows(reply, rows, q.limit ?? COMMENT_PAGE, (r) => encodeCursor([r.createdAt, r.id]));
    });

    app.get<PageIdRoute>("/api/pages/:id/comments/count", async (req) => ({
        count: await services.countComments(actorOf(req), req.params.id),
    }));

    app.post<PageIdRoute>("/api/pages/:id/comments", async (req, reply) => {
        refuseLongComment(req.body);
        const body = parseWith(commentBody, req.body);
        const dto = await services.addComment(actorOf(req), req.params.id, body.body, body.anchor ?? null, body.parentId ?? null);
        reply.code(201);
        return dto;
    });

    app.patch<CommentIdRoute>("/api/comments/:id", async (req) => {
        refuseLongComment(req.body);
        const patch = parseWith(commentPatchBody, req.body);
        return "body" in patch ? services.updateComment(actorOf(req), req.params.id, patch.body) : services.resolveComment(actorOf(req), req.params.id, patch.resolved);
    });

    app.delete<CommentIdRoute>("/api/comments/:id", async (req, reply) => {
        await services.deleteComment(actorOf(req), req.params.id);
        return reply.code(204).send();
    });
}
