import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ACK_AUDIENCE_MAX, acknowledge, getAcknowledgement, remindToAcknowledge, removeAcknowledgement, setAcknowledgement } from "../page-acknowledgements.js";
import { actorOf, parseWith, type RouteCtx } from "./shared.js";

/** Raw input is accepted up to this size and cut to ACK_STATEMENT_CHARS after cleaning. */
const STATEMENT_INPUT_CHARS = 1000;

const setupBody = z.object({
    statement: z.string().max(STATEMENT_INPUT_CHARS).optional(),
    audience: z.array(z.object({ type: z.enum(["user", "group"]), id: z.string().min(1).max(128) })).max(ACK_AUDIENCE_MAX),
});

const confirmBody = z.object({ version: z.number().int().positive() });

interface PageIdRoute {
    Params: { id: string };
}

/** Acknowledgement of a page: its setup by the people who look after it, and readers' confirmations. Rules: page-acknowledgements.ts. */
export function registerPageAcknowledgementRoutes(app: FastifyInstance, { db }: RouteCtx): void {
    app.get<PageIdRoute>("/api/pages/:id/acknowledgement", async (req) => getAcknowledgement(db, actorOf(req), req.params.id));

    app.put<PageIdRoute>("/api/pages/:id/acknowledgement", async (req) => setAcknowledgement(db, actorOf(req), req.params.id, parseWith(setupBody, req.body)));

    app.delete<PageIdRoute>("/api/pages/:id/acknowledgement", async (req, reply) => {
        await removeAcknowledgement(db, actorOf(req), req.params.id);
        return reply.code(204).send();
    });

    app.post<PageIdRoute>("/api/pages/:id/acknowledgement/remind", async (req) => remindToAcknowledge(db, actorOf(req), req.params.id));

    app.post<PageIdRoute>("/api/pages/:id/acknowledgement/confirm", async (req) => acknowledge(db, actorOf(req), req.params.id, parseWith(confirmBody, req.body ?? {}).version));
}
