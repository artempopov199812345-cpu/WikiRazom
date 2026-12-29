import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Services } from "../contract.js";
import type { Db } from "../db.js";
import { type Actor, badRequest, unauthorized } from "../types.js";

declare module "fastify" {
    interface FastifyRequest {
        /** Human session or agent token, resolved once per request by the auth hook. */
        actor: Actor | null;
    }
    interface FastifyContextConfig {
        /** Route is reachable without a session or token (health, login). */
        public?: boolean;
        /** The page sends it by itself: it does not keep an idle session alive. */
        automatic?: boolean;
    }
}

export interface RouteCtx {
    db: Db;
    services: Services;
}

export const SESSION_COOKIE = "wrz_session";

/** The acting principal of a request that passed the auth hook. */
export function actorOf(req: FastifyRequest): Actor {
    if (!req.actor) throw unauthorized();
    return req.actor;
}

/** Validates a body or query object; a failure becomes 400 bad_request with a readable message. */
export function parseWith<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
    const result = schema.safeParse(raw ?? {}, { reportInput: true });
    if (!result.success) throw badRequest(formatZodError(result.error));
    return result.data;
}

/** Strict integer from a path segment such as /revisions/:version. */
export function intParam(raw: string, field: string): number {
    const n = Number(raw);
    if (!Number.isInteger(n)) throw badRequest(`Поле «${field}» має бути цілим числом`);
    return n;
}

/** Turns the first zod issue into a Ukrainian sentence. Service-level rules are checked in services.ts. */
export function formatZodError(err: z.ZodError): string {
    const issue = err.issues[0];
    if (!issue) return "Некоректний запит";
    const field = issue.path.map(String).join(".");
    const label = field ? `Поле «${field}»` : "Тіло запиту";
    switch (issue.code) {
        case "invalid_type":
            return issue.input === undefined ? `${label} є обов'язковим` : `${label} має неправильний тип`;
        case "invalid_value":
            return `${label}: допустимі значення — ${issue.values.map(String).join(", ")}`;
        case "too_small":
            return issue.origin === "string" && issue.minimum === 1 ? `${label} не може бути порожнім` : `${label} занадто коротке`;
        case "too_big":
            return `${label} занадто велике`;
        default:
            return `${label}: некоректне значення`;
    }
}

/**
 * A page of a list: the route asked the service for one row more than `limit`. When that row exists, the rows are cut
 * to `limit` and the cursor of the last returned row goes into X-Next-Cursor (send it back as `cursor`).
 */
export function pageOfRows<T>(reply: FastifyReply, rows: T[], limit: number, cursorOf: (row: T) => string): T[] {
    if (rows.length <= limit) return rows;
    const items = rows.slice(0, limit);
    reply.header("X-Next-Cursor", cursorOf(items[items.length - 1] as T));
    return items;
}

/** limit + 1, so pageOfRows can tell whether a next page exists. */
export const probeLimit = (limit: number | undefined, fallback: number): number => (limit ?? fallback) + 1;
