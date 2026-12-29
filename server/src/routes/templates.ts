import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, parseWith, type RouteCtx } from "./shared.js";

const createTemplateBody = z.object({
    spaceId: z.string().nullable().optional(),
    pageId: z.string(),
    name: z.string(),
    description: z.string().optional(),
});

const updateTemplateBody = z.object({
    pageId: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
});

interface IdRoute {
    Params: { id: string };
}

export function registerTemplateRoutes(app: FastifyInstance, { services }: RouteCtx): void {
    app.get<IdRoute>("/api/spaces/:id/templates", async (req) => services.listTemplates(actorOf(req), req.params.id));

    app.get<IdRoute>("/api/templates/:id", async (req) => services.getTemplate(actorOf(req), req.params.id));

    app.post("/api/templates", async (req, reply) => {
        const body = parseWith(createTemplateBody, req.body);
        const dto = await services.createTemplate(actorOf(req), body);
        reply.code(201);
        return dto;
    });

    app.patch<IdRoute>("/api/templates/:id", async (req) => {
        const body = parseWith(updateTemplateBody, req.body);
        return services.updateTemplate(actorOf(req), req.params.id, body);
    });

    app.delete<IdRoute>("/api/templates/:id", async (req, reply) => {
        await services.deleteTemplate(actorOf(req), req.params.id);
        return reply.code(204).send();
    });
}
