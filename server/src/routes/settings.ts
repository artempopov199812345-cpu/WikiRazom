import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { mailStatus, rememberMailFailure } from "../notification-mail.js";
import { CHECK_KINDS, type CheckKind, runCheck } from "../settings/checks.js";
import type { SettingsStore } from "../settings/store.js";
import { type Actor, badRequest, forbidden } from "../types.js";
import { actorOf, parseWith, type RouteCtx } from "./shared.js";

const patchBody = z.object({
    values: z.record(z.string(), z.unknown()),
});

/**
 * Workspace settings endpoints (docs/settings.md). Values are validated and audited by the store; secrets never
 * leave the server, and every response is built from the registry's scopes.
 */
export function registerSettingsRoutes(app: FastifyInstance, { db }: RouteCtx, store: SettingsStore): void {
    // No session: only fields with scope public (login screen and branding).
    app.get("/api/settings/public", { config: { public: true } }, async () => {
        await store.ready;
        return { values: store.public() };
    });

    // Any signed-in person: public and client scopes (appearance, feature flags the interface needs).
    app.get("/api/settings/client", async (req) => {
        const actor = actorOf(req);
        if (actor.type !== "user") throw forbidden("Налаштування інтерфейсу доступні лише людям");
        await store.ready;
        return { values: store.client() };
    });

    app.get("/api/admin/settings", async (req) => {
        adminOf(req);
        await store.ready;
        return store.adminView();
    });

    app.patch("/api/admin/settings", async (req) => {
        const actor = adminOf(req);
        const body = parseWith(patchBody, req.body);
        await store.ready;
        return store.update(actor, body.values);
    });

    app.post<{ Params: { kind: string } }>("/api/admin/settings/test/:kind", async (req) => {
        const { email } = adminOf(req);
        const kind = checkKindOf(req.params.kind);
        await store.ready;
        const result = await runCheck(kind, store, email);
        if (kind === "smtp" && result.ok) await rememberMailFailure(db, null);
        return result;
    });

    /** What keeps the wiki from mailing people (docs/notifications.md). */
    app.get("/api/admin/settings/mail", async (req) => {
        adminOf(req);
        await store.ready;
        return mailStatus(db, store);
    });
}

/** Workspace admins only. The store repeats the check before it writes anything. */
function adminOf(req: FastifyRequest): Extract<Actor, { type: "user" }> {
    const actor = actorOf(req);
    if (actor.type !== "user" || !actor.isAdmin) throw forbidden();
    return actor;
}

function checkKindOf(raw: string): CheckKind {
    const kind = (CHECK_KINDS as readonly string[]).includes(raw) ? (raw as CheckKind) : null;
    if (!kind) throw badRequest(`Невідомий вид перевірки: допустимі значення — ${CHECK_KINDS.join(", ")}`);
    return kind;
}
