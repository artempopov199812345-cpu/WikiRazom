import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { MAIL_MODES, type WatchTarget } from "../contract.js";
import { countUnread, isWatching, listNotifications, mailMode, markRead, NOTICES_MAX, setMailMode, setWatching } from "../notifications.js";
import { noticeMailFrom } from "../notification-mail.js";
import { readablePage } from "../page-feedback.js";
import type { SettingsStore } from "../settings/index.js";
import type { Actor } from "../types.js";
import { actorOf, parseWith, type RouteCtx } from "./shared.js";

const listQuery = z.object({ limit: z.coerce.number().int().optional(), cursor: z.string().optional() });

const id = z.string().min(1).max(128);
const readBody = z.union([z.object({ ids: z.array(id).max(NOTICES_MAX) }), z.object({ commentId: id }), z.object({ until: z.iso.datetime() })]);

const mailBody = z.object({ mail: z.enum(MAIL_MODES) });

interface IdRoute {
    Params: { id: string };
}

/** The person's notifications, what they follow, and what is mailed to them. Rules: notifications.ts. */
export function registerNotificationRoutes(app: FastifyInstance, { db, services }: RouteCtx, settings: SettingsStore): void {
    app.get("/api/notifications", async (req) => listNotifications(db, actorOf(req), parseWith(listQuery, req.query)));

    // Asked for every minute by an open tab, whether or not anyone is there.
    app.get("/api/notifications/count", { config: { automatic: true } }, async (req) => ({ unread: await countUnread(db, actorOf(req)) }));

    app.post("/api/notifications/read", async (req) => {
        await markRead(db, actorOf(req), parseWith(readBody, req.body));
        return { unread: await countUnread(db, actorOf(req)) };
    });

    /** `available` is false while the wiki itself cannot send mail. */
    app.get("/api/notifications/mail", async (req) => ({ mail: await mailMode(db, actorOf(req)), available: noticeMailFrom(settings) !== undefined }));

    app.put("/api/notifications/mail", async (req, reply) => {
        await setMailMode(db, actorOf(req), parseWith(mailBody, req.body).mail);
        return reply.code(204).send();
    });

    /** Following needs read access, as opening does: `readable` answers 404 for what the person cannot see. */
    const watchRoutes = (type: WatchTarget["type"], readable: (actor: Actor, id: string) => Promise<string>): void => {
        const url = `/api/${type}s/:id/watch`;
        const target = async (req: FastifyRequest<IdRoute>): Promise<WatchTarget> => ({ type, id: await readable(actorOf(req), req.params.id) });
        const choose = async (req: FastifyRequest<IdRoute>, on: boolean) => {
            await setWatching(db, actorOf(req), await target(req), on);
            return { watching: on };
        };
        app.get<IdRoute>(url, async (req) => ({ watching: await isWatching(db, actorOf(req), await target(req)) }));
        app.put<IdRoute>(url, async (req) => choose(req, true));
        app.delete<IdRoute>(url, async (req) => choose(req, false));
    };
    watchRoutes("page", async (actor, pageId) => (await readablePage(db, actor, pageId)).page.id);
    watchRoutes("space", async (actor, spaceId) => (await services.getSpace(actor, spaceId)).id);
}
