import { Readable } from "node:stream";
import { spaceExport } from "../services.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { settingsFor } from "../settings/store.js";
import { checkSpaceField, forbidden } from "../types.js";
import { actorOf, parseWith, type RouteCtx } from "./shared.js";

const createSpaceBody = z.object({
    key: z.string(),
    name: z.string(),
    description: z.string().optional(),
    icon: z.string().optional(),
});

const updateSpaceBody = z.object({
    name: z.string().optional(),
    description: z.string().optional(),
    icon: z.string().optional(),
    cover: z.string().max(32).optional(),
    // Shape and count are checked by the service (Ukrainian messages); the array is ordered as the pins are.
    pinnedPageIds: z.array(z.string()).optional(),
    // The pins the client saw. When sent and not equal (order included) to the stored pins, the save answers 409.
    expectedPinnedPageIds: z.array(z.string()).optional(),
});

interface SpaceIdRoute {
    Params: { id: string };
}

/**
 * A new space's fields are checked before any database read, with the messages of checkSpaceField. An update is checked by
 * the service, and only for the values it changes: a value the space already holds stays as it is.
 */
function refuseBadSpaceFields(raw: unknown): void {
    const f = (raw ?? {}) as Record<string, unknown>;
    if (typeof f.name === "string") checkSpaceField("name", f.name);
    if (typeof f.description === "string") checkSpaceField("description", f.description);
    if (typeof f.icon === "string") checkSpaceField("icon", f.icon);
}

export function registerSpaceRoutes(app: FastifyInstance, { db, services }: RouteCtx): void {
    app.get("/api/spaces", async (req) => services.listSpaces(actorOf(req)));

    app.post("/api/spaces", async (req, reply) => {
        refuseBadSpaceFields(req.body);
        const body = parseWith(createSpaceBody, req.body);
        const dto = await services.createSpace(actorOf(req), body);
        reply.code(201);
        return dto;
    });

    // :id accepts either the space id or its key (services.getSpace resolves both).
    app.get<SpaceIdRoute>("/api/spaces/:id", async (req) => services.getSpace(actorOf(req), req.params.id));

    app.patch<SpaceIdRoute>("/api/spaces/:id", async (req) => {
        const body = parseWith(updateSpaceBody, req.body);
        return services.updateSpace(actorOf(req), req.params.id, body);
    });

    app.get<SpaceIdRoute>("/api/spaces/:id/tree", async (req) => services.getTree(actorOf(req), req.params.id));

    app.get<SpaceIdRoute>("/api/spaces/:id/start-here", async (req) => services.getStartHere(actorOf(req), req.params.id));

    app.get<SpaceIdRoute>("/api/spaces/:id/pages-meta", async (req) => services.getPagesMeta(actorOf(req), req.params.id));

    app.get<SpaceIdRoute>("/api/spaces/:id/trash", async (req) => services.listTrash(actorOf(req), req.params.id));

    async function requireExport() {
        const settings = settingsFor(db);
        await settings.ready;
        if (!settings.get("content.exportEnabled")) throw forbidden("Експорт вимкнено адміністратором");
    }
    app.get<SpaceIdRoute>("/api/spaces/:id/export", async (req, reply) => {
        await requireExport();
        const files = await spaceExport(db, actorOf(req), req.params.id, 16);
        async function* json() {
            let separator = "[";
            for await (const file of files) {
                yield separator + JSON.stringify(file);
                separator = ",";
            }
            yield separator === "[" ? "[]" : "]";
        }
        return reply.type("application/json; charset=utf-8").send(Readable.from(json(), { objectMode: false }));
    });
    app.get<SpaceIdRoute>("/api/pages/:id/export", async (req) => {
        await requireExport();
        const page = await services.getPage(actorOf(req), req.params.id);
        return {title:page.title,contentMd:page.contentMd};
    });
}
