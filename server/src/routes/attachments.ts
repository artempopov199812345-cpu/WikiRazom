import { basename, dirname } from "node:path";
import type { Readable } from "node:stream";
import send from "@fastify/send";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { contentDisposition, isInlineType, maxUploadBytes, NON_IMAGE_CSP, responseContentType, formatSize } from "../attachments.js";
import { toolAllowed } from "../permissions.js";
import { actorOf, type RouteCtx } from "./shared.js";
import { settingsFor } from "../settings/store.js";
import { type Actor, AppError, atLeast, badRequest, forbidden, notFound } from "../types.js";

interface PageIdRoute {
    Params: { id: string };
}

interface AttachmentIdRoute {
    Params: { id: string };
}

export function registerAttachmentRoutes(app: FastifyInstance, { db, services }: RouteCtx): void {
    app.get("/api/admin/storage",async req=>{
        const a=actorOf(req);
        if(a.type!=="user" || !a.isAdmin) throw forbidden();
        return (await import("../storage.js")).storageUsage(db);
    });
    app.get<PageIdRoute>("/api/pages/:id/attachments", async (req) => services.listAttachments(actorOf(req), req.params.id));

    app.post<PageIdRoute>("/api/pages/:id/attachments", async (req, reply) => {
        // content.attachmentsEnabled: new uploads are refused; files already stored stay readable.
        const settings = settingsFor(db);
        await settings.ready;
        if (!settings.get("content.attachmentsEnabled")) throw forbidden("Вкладення вимкнено в налаштуваннях");
        const actor = actorOf(req);
        // Access is decided before the body is read: a caller who may not upload never makes the server buffer its file.
        await requireUploadAccess(services, actor, req.params.id);
        const file = await readFilePart(req);
        const dto = await services.uploadAttachment(actor, req.params.id, file);
        reply.code(201);
        return dto;
    });

    app.get<AttachmentIdRoute>("/api/attachments/:id", async (req, reply) => {
        const file = await services.openAttachment(actorOf(req), req.params.id);
        const body = "data" in file.content ? file.content.data : await streamFile(req, reply, file.content.path);
        reply
            .header("Content-Type", responseContentType(file.mimeType))
            .header("Content-Disposition", contentDisposition(file.fileName, isInlineType(file.mimeType)))
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "private, max-age=3600");
        // Images render without extra rules; anything else must not run scripts or load outside resources.
        if (!file.mimeType.startsWith("image/")) reply.header("Content-Security-Policy", NON_IMAGE_CSP);
        return reply.send(body);
    });

    app.delete<AttachmentIdRoute>("/api/attachments/:id", async (req, reply) => {
        await services.deleteAttachment(actorOf(req), req.params.id);
        return reply.code(204).send();
    });
}

/** Streams a file, whole or the range asked for, and answers 304 to a browser that has it. */
async function streamFile(req: FastifyRequest, reply: FastifyReply, path: string): Promise<Readable> {
    const sent = await send(req.raw, basename(path), { root: dirname(path), cacheControl: false, contentType: false });
    if (sent.type === "error") {
        if (sent.statusCode === 404) throw notFound("Вкладення не знайдено");
        reply.headers(sent.headers["Content-Range"] ? { "Content-Range": sent.headers["Content-Range"] } : {});
        throw new AppError(sent.statusCode, "range", "Такої частини файлу немає");
    }
    reply.code(sent.statusCode).headers(sent.headers);
    return sent.stream;
}

/**
 * The access uploadAttachment requires (the update_page tool, edit level on the page), asked before the file is read.
 * The answers match: a page the actor cannot read is 404, a readable page without edit access is 403.
 */
async function requireUploadAccess(services: RouteCtx["services"], actor: Actor, pageId: string): Promise<void> {
    const page = await services.getPage(actor, pageId);
    if (!atLeast(page.level, "edit") || !toolAllowed(actor, "update_page")) throw forbidden("Немає права змінювати цю сторінку");
}

/** Reads the single file of a multipart/form-data request (field "file"). Size is enforced while reading. */
async function readFilePart(req: FastifyRequest): Promise<{ fileName: string; mimeType: string; data: Buffer }> {
    if (!req.isMultipart()) throw badRequest("Очікується запит multipart/form-data з полем «file»");
    const tooLarge = () => new AppError(413, "too_large", `Файл завеликий: максимум ${formatSize(maxUploadBytes())}`);
    // One pass over every part: exactly one file under the field "file" is accepted; a second file is refused,
    // never dropped silently.
    let picked: { fileName: string; mimeType: string; data: Buffer } | null = null;
    let files = 0;
    for await (const part of req.parts({ limits: { fileSize: maxUploadBytes(), files: 2 } })) {
        if (part.type !== "file") continue;
        files++;
        if (files > 1) {
            part.file.resume();
            throw badRequest("За один запит приймається лише один файл");
        }
        if (part.fieldname !== "file") {
            part.file.resume();
            throw badRequest("Файл не передано: очікується поле «file»");
        }
        let data: Buffer;
        try {
            data = await part.toBuffer();
        } catch (err) {
            if ((err as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") throw tooLarge();
            throw err;
        }
        if (part.file.truncated) throw tooLarge();
        picked = { fileName: part.filename ?? "", mimeType: part.mimetype, data };
    }
    if (!picked) throw badRequest("Файл не передано: очікується поле «file»");
    return picked;
}
