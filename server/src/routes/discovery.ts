import type { FastifyInstance, FastifyRequest } from "fastify";
import {
    addFavorite,
    clampLimit,
    clampMineLimit,
    listFavorites,
    myDrafts,
    myStale,
    pageNeighbours,
    recentChanges,
    recentlyViewed,
    recordView,
    removeFavorite,
    RECENT_DEFAULT,
    VIEWED_DEFAULT,
} from "../discovery.js";
import { markPageRead } from "../notifications.js";
import { actorOf, type RouteCtx } from "./shared.js";

interface PageIdRoute {
    Params: { pageId: string };
}

interface PageRoute {
    Params: { id: string };
}

/** A query value as text; a repeated or missing parameter is simply absent. */
function queryText(req: FastifyRequest, key: string): string | undefined {
    const raw = (req.query as Record<string, unknown>)[key];
    return typeof raw === "string" && raw !== "" ? raw : undefined;
}

/** Discovery endpoints (docs/API.md). Permission rules live in discovery.ts and permissions.ts. */
export function registerDiscoveryRoutes(app: FastifyInstance, { db }: RouteCtx): void {
    app.get("/api/discovery/recent-changes", async (req) =>
        recentChanges(db, actorOf(req), {
            limit: clampLimit(queryText(req, "limit"), RECENT_DEFAULT),
            spaceId: queryText(req, "spaceId"),
        }),
    );

    app.get("/api/discovery/recently-viewed", async (req) => recentlyViewed(db, actorOf(req), clampLimit(queryText(req, "limit"), VIEWED_DEFAULT)));

    // Humans only, and idempotent within the throttle window: 204 whether or not a row was written.
    app.post<PageIdRoute>("/api/discovery/views/:pageId", async (req, reply) => {
        await recordView(db, actorOf(req), req.params.pageId);
        await markPageRead(db, actorOf(req).id, req.params.pageId);
        return reply.code(204).send();
    });

    // The home page's "mine" blocks: the owner's own drafts, and their pages whose review is due or overdue. At most 20.
    app.get("/api/discovery/mine/drafts", async (req) => myDrafts(db, actorOf(req), clampMineLimit(queryText(req, "limit"))));

    app.get("/api/discovery/mine/stale", async (req) => myStale(db, actorOf(req), clampMineLimit(queryText(req, "limit"))));

    app.get("/api/favorites", async (req) => listFavorites(db, actorOf(req)));

    app.put<PageIdRoute>("/api/favorites/:pageId", async (req, reply) => {
        await addFavorite(db, actorOf(req), req.params.pageId);
        return reply.code(204).send();
    });

    app.delete<PageIdRoute>("/api/favorites/:pageId", async (req, reply) => {
        await removeFavorite(db, actorOf(req), req.params.pageId);
        return reply.code(204).send();
    });

    app.get<PageRoute>("/api/pages/:id/neighbours", async (req) => pageNeighbours(db, actorOf(req), req.params.id));
}
