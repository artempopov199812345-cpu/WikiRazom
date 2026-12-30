import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { statfs } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest, LogController } from "fastify";
import { z } from "zod";
import { agentFromToken, userFromSession } from "./auth.js";
import { MCP_TOOLS, type Services } from "./contract.js";
import { type Db, dbPoolStats } from "./db.js";
import { markdownPool } from "./markdown.js";
import { textPool } from "./text-ops.js";
import { registerWorkspace } from "./agent-workspace.js";
import { registerMcp } from "./mcp.js";
import { COMPRESS_MIN_BYTES, ETAG_MAX_BYTES, encodeBody, encodeStream, ifNoneMatchHits, isCompressibleType, negotiateEncoding, weakEtag } from "./runtime/compress.js";
import { InFlightLimiter, RuntimeMetrics, TokenBuckets, WaitingLimiter } from "./runtime/metrics.js";
import { registerAccessRoutes } from "./routes/access.js";
import { registerAttachmentRoutes } from "./routes/attachments.js";
import { registerAttachmentFromUrlRoutes, type UrlImportOptions } from "./routes/attachments-from-url.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerDiagramRoutes } from "./routes/diagrams.js";
import { registerIntegrationRoutes } from "./routes/integrations.js";
import { registerPageRoutes } from "./routes/pages.js";
import { registerTemplateRoutes } from "./routes/templates.js";
import { registerDiscoveryRoutes } from "./routes/discovery.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerPageAcknowledgementRoutes } from "./routes/page-acknowledgements.js";
import { registerPageFeedbackRoutes } from "./routes/page-feedback.js";
import { registerPagePreviewRoutes } from "./routes/page-preview.js";
import { registerProposalRoutes } from "./routes/proposals.js";
import { registerSpaceRoutes } from "./routes/spaces.js";
import { formatZodError, type RouteCtx, SESSION_COOKIE } from "./routes/shared.js";
import { Digest } from "./digest.js";
import { createServices } from "./services.js";
import { STUDIO_PREFIX, type StudioBridge } from "./studio.js";
import { type Actor, AppError, badRequest, forbidden, unauthorized } from "./types.js";
import { CROSS_SITE_MESSAGE, crossSiteWriteRefused, WRITE_METHODS } from "./origin.js";
import { registerAiRoutes } from "./routes/ai.js";
import { registerVoiceRoutes } from "./routes/voice.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { type SettingsStore, settingsFor } from "./settings/index.js";
import { registerLinkPreviews } from "./link-preview.js";
import { FileShell, RemoteShell, type WebShell } from "./web-shell.js";

declare module "fastify" {
    interface FastifyRequest {
        /** Arrival time (monotonic, ns) for the route latency histogram. */
        startedAt: bigint;
        /** This request holds one of the agent's in-flight slots. */
        agentSlot: boolean;
        /** Gives back the attachment transfer slot this request holds (upload or URL import), when it holds one. */
        transferRelease: (() => void) | null;
    }
}

export interface BuildAppOptions {
    localSetup?: boolean;
    db: Db;
    services?: Services;
    /** Built SPA directory. When it holds index.html, the server serves the site and unknown GET pages fall back to it. */
    webDist?: string;
    /**
     * Internal address of index.html when another container serves the site files (docker-compose.yml): unknown GET pages
     * are answered with that shell. Used only when webDist has no build.
     */
    webShellUrl?: string;
    logger?: boolean;
    /** Diagram studio mounted under /studio/ (raw requests bypass Fastify so the studio reads its own bodies). */
    studio?: StudioBridge;
    /** Weekly digest. Without it, previews work and sends report that no channel is configured. */
    digest?: Digest;
    /** Workspace settings. Defaults to the store registered for this database (created lazily). */
    settings?: SettingsStore;
    /** Google re-hosting (POST .../attachments/from-url): the resolver, transport and time budget. Tests replace them. */
    attachmentFromUrl?: Partial<UrlImportOptions>;
    /** Fairness limits. Defaults come from the environment (see runtimeOptionsFromEnv). */
    runtime?: Partial<RuntimeOptions>;
    /** Proxies whose X-Forwarded-For and X-Forwarded-Proto are believed, as in TRUST_PROXY (see trustedProxies). Default: the environment. */
    trustProxy?: string;
}

export interface RuntimeOptions {
    /** Requests one agent token may have in flight at once. */
    agentMaxConcurrency: number;
    /** Sustained requests per minute, per user or agent, for search, diff, export, MCP search and the discovery reads. */
    expensivePerMinute: number;
    /** Burst size for the same limit. */
    expensiveBurst: number;
    /** Attachment uploads and URL imports one actor (person or agent) may have in flight at once. The rest wait in line. */
    attachmentMaxConcurrency: number;
    /** Longest wait in line for an attachment transfer slot; past it the request is refused with 429. */
    attachmentMaxWaitMs: number;
    /** Attachment downloads one actor may have in flight at once; a page's images queue for their turn. */
    attachmentDownloadConcurrency: number;
    /** Sustained attachment uploads and URL imports per minute, per user or agent. */
    attachmentUploadsPerMinute: number;
    /** Burst size for the same limit. */
    attachmentUploadBurst: number;
    /** Sustained write calls per minute for one agent token: REST writes and MCP tools above read level. */
    agentWritesPerMinute: number;
    /** Burst size for the same limit. */
    agentWriteBurst: number;
}

export function runtimeOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): RuntimeOptions {
    const int = (raw: string | undefined, fallback: number): number => {
        const n = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
        if (!Number.isInteger(n) || n < 1) throw new Error(`Некоректне значення змінної середовища: ${raw}`);
        return n;
    };
    return {
        agentMaxConcurrency: int(env.AGENT_MAX_CONCURRENCY, 4),
        expensivePerMinute: int(env.EXPENSIVE_REQUESTS_PER_MINUTE, 60),
        expensiveBurst: int(env.EXPENSIVE_REQUEST_BURST, 20),
        attachmentMaxConcurrency: int(env.ATTACHMENT_MAX_CONCURRENCY, 3),
        attachmentMaxWaitMs: int(env.ATTACHMENT_MAX_WAIT_MS, 10_000),
        attachmentDownloadConcurrency: int(env.ATTACHMENT_DOWNLOAD_CONCURRENCY, 8),
        attachmentUploadsPerMinute: int(env.ATTACHMENT_UPLOADS_PER_MINUTE, 120),
        attachmentUploadBurst: int(env.ATTACHMENT_UPLOAD_BURST, 40),
        agentWritesPerMinute: int(env.AGENT_WRITES_PER_MINUTE, 60),
        agentWriteBurst: int(env.AGENT_WRITE_BURST, 30),
    };
}

/** Studio's reading of TRUST_PROXY, so the server and Studio believe the same proxies. */
const studioTrust: { parseTrust(value: string | undefined): unknown; isTrusted(trusted: unknown, address: string): boolean } = createRequire(import.meta.url)("../../studio/lib/util.js");

/**
 * TRUST_PROXY as Fastify takes it: addresses and subnets of the proxies in front of the server, comma-separated, whose
 * client address and scheme are believed; "1" or "true" is this machine. Only the peer itself is checked, as in Studio:
 * the client is the address it added last, and what the client wrote before that is never read.
 */
export function trustedProxies(value: string | undefined): ((address: string, hop: number) => boolean) | false {
    const trusted = studioTrust.parseTrust(value);
    return trusted ? (address, hop) => hop === 0 && studioTrust.isTrusted(trusted, address) : false;
}

/** Routes whose cost is high enough to be rate-limited per actor. */
const EXPENSIVE_ROUTES = new Set([
    "/api/search",
    "/api/pages/:id/diff",
    "/api/spaces/:id/export",
    // Each of these reads runs a visibility pass over the actor's readable pages (discovery.ts).
    "/api/discovery/recent-changes",
    "/api/discovery/recently-viewed",
    "/api/favorites",
    "/api/discovery/mine/drafts",
    "/api/discovery/mine/stale",
    // The structure view reads every page row of a space; related pages run a text search per page (page-related.ts).
    "/api/spaces/:id/pages-meta",
    "/api/pages/:id/related",
]);
const EXPENSIVE_MCP_TOOLS = new Set(["search", "validate_content"]);
/** MCP tools that change content or comments: every tool above read level. */
const MCP_WRITE_TOOLS: ReadonlySet<string> = new Set(MCP_TOOLS.filter((t) => t.level !== "read" || t.name === "request_space_access").map((t) => t.name));
/** Attachment routes that take a file from the actor (both POST): a multipart upload and a URL import. */
const TRANSFER_ROUTES: ReadonlySet<string> = new Set(["/api/pages/:id/attachments", "/api/pages/:id/attachments/from-url"]);
/** The route that sends one attachment (GET); its file is held in memory while it is sent. */
const ATTACHMENT_FILE_ROUTE = "/api/attachments/:id";

const EXPENSIVE_MESSAGE = "Забагато запитів до важкої операції, повторіть пізніше";
const WRITE_MESSAGE = "Забагато змін від агента, повторіть пізніше";
const UPLOAD_MESSAGE = "Забагато завантажень вкладень, повторіть пізніше";
const UPLOAD_SLOT_MESSAGE = "Забагато одночасних завантажень вкладень, повторіть пізніше";
const BATCH_MESSAGE = "Забагато викликів в одному запиті, надішліть їх частинами";

/** Budget key of an actor: a person and an agent never share a budget, even when their ids were equal. */
const actorKey = (actor: Actor): string => `${actor.type}:${actor.id}`;

/** Budget cost of one MCP body: each search call is charged to the expensive budget, each write call to the write budget. */
export function mcpCallCosts(body: unknown): { expensive: number; writes: number } {
    // A JSON-RPC batch is one HTTP request but several calls: the SDK dispatches every message in it.
    const messages: unknown[] = Array.isArray(body) ? body : [body];
    let expensive = 0;
    let writes = 0;
    for (const message of messages) {
        if (typeof message !== "object" || message === null) continue;
        const call = message as { method?: unknown; params?: { name?: unknown } | null };
        if (call.method !== "tools/call") continue;
        const name = call.params?.name;
        if (typeof name !== "string") continue;
        if (EXPENSIVE_MCP_TOOLS.has(name)) expensive++;
        if (MCP_WRITE_TOOLS.has(name)) writes++;
    }
    return { expensive, writes };
}

/** A request slower than this is logged even when it succeeded. */
const SLOW_REQUEST_MS = 2_000;

/**
 * Request logging keeps what needs attention: failed requests and slow ones. Fastify's "incoming request" line is not
 * written: it carried the query string (where search text is sent) and doubled the log volume of every request.
 */
export class RequestLogController extends LogController {
    override incomingRequest(_request: FastifyRequest, _reply: FastifyReply): void {}

    override requestCompleted(...args: Parameters<LogController["requestCompleted"]>): void {
        const [error, , reply] = args;
        if (error || reply.statusCode >= 500 || reply.elapsedTime >= SLOW_REQUEST_MS) super.requestCompleted(...args);
    }
}

/** Fields of a request that a log line may carry: the path without its query string, never the search text. */
export function loggedRequest(req: { method?: string; url?: string; host?: string; ip?: string; socket?: { remotePort?: number } }) {
    return { method: req.method, url: pathOf(req.url ?? ""), host: req.host, remoteAddress: req.ip, remotePort: req.socket?.remotePort };
}

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
    const { db } = opts;
    const services = opts.services ?? createServices(db);
    const settings = opts.settings ?? settingsFor(db);
    const studio = opts.studio;
    const runtime: RuntimeOptions = { ...runtimeOptionsFromEnv(), ...opts.runtime };
    const metrics = new RuntimeMetrics();
    const agentSlots = new InFlightLimiter(runtime.agentMaxConcurrency);
    const transferSlots = new WaitingLimiter(runtime.attachmentMaxConcurrency, runtime.attachmentMaxWaitMs);
    const downloadSlots = new WaitingLimiter(runtime.attachmentDownloadConcurrency, runtime.attachmentMaxWaitMs);
    const expensive = new TokenBuckets(runtime.expensiveBurst, runtime.expensivePerMinute);
    const uploads = new TokenBuckets(runtime.attachmentUploadBurst, runtime.attachmentUploadsPerMinute);
    const agentWrites = new TokenBuckets(runtime.agentWriteBurst, runtime.agentWritesPerMinute);
    const app = Fastify({
        logger: opts.logger ? { level: "info", serializers: { req: loggedRequest } } : false,
        trustProxy: trustedProxies(opts.trustProxy ?? process.env.TRUST_PROXY),
        logController: new RequestLogController(),
        // Browsers and proxies reuse connections for a while; the default 72 s is kept explicit here.
        keepAliveTimeout: 72_000,
        // Router-level failures (bad percent escapes, over-long path parameters) must use the same error envelope.
        routerOptions: {
            onBadUrl: (_path, _req, res) => sendRawError(res, 400, "bad_request", "Некоректний запит: неправильно закодований шлях"),
            onMaxParamLength: (_path, _req, res) => sendRawError(res, 404, "not_found", "Не знайдено"),
        },
        ...(studio
            ? {
                  serverFactory: (handler: (req: IncomingMessage, res: ServerResponse) => void) =>
                      createServer((req, res) => {
                          const url = req.url ?? "/";
                          if (url === STUDIO_PREFIX || url.startsWith(STUDIO_PREFIX + "/") || url.startsWith(STUDIO_PREFIX + "?")) studio.handle(req, res);
                          else handler(req, res);
                      }),
              }
            : {}),
    });

    await app.register(fastifyCookie);
    // Only the route reads files; the per-file size limit is applied where the file is read.
    await app.register(fastifyMultipart, { limits: { files: 2, fields: 10 } });
    app.decorateRequest("actor", null);
    app.decorateRequest("startedAt", 0n);
    app.decorateRequest("agentSlot", false);
    app.decorateRequest("transferRelease", null);
    app.server.keepAliveTimeout = 72_000;
    // Above Node's 60 s default: slow proxies can take a while to send the request headers.
    app.server.headersTimeout = 75_000;
    app.addHook("onClose", async () => metrics.close());
    // The SPA policy depends on google.enabled (docs/google.md): it is built once and rebuilt after any settings change.
    let spaPolicy: string | null = null;
    const stopSettingsWatch = settings.onChange(() => {
        spaPolicy = null;
    });
    app.addHook("onClose", async () => stopSettingsWatch());
    const spaCsp = (): string => (spaPolicy ??= spaContentSecurityPolicy(settings.get("google.enabled")));

    // Empty JSON bodies (for example a POST with only a Content-Type header) mean "no body", not a parse error.
    app.removeContentTypeParser("application/json");
    // Only JSON bodies are accepted: any other type is refused with 415 instead of Fastify's default text parser.
    app.removeContentTypeParser("text/plain");
    app.addContentTypeParser("text/plain", { parseAs: "string" }, (_req, _body, done) => {
        done(Object.assign(new Error("Непідтримуваний тип вмісту"), { statusCode: 415 }), undefined);
    });
    app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
        const text = typeof body === "string" ? body.trim() : "";
        if (!text) return done(null, undefined);
        try {
            done(null, JSON.parse(text));
        } catch {
            done(badRequest("Некоректний JSON у тілі запиту"), undefined);
        }
    });

    app.addHook("onRequest", async (req, reply) => {
        req.startedAt = process.hrtime.bigint();
        // A byte range refers to the identity representation. Dropping Accept-Encoding stops the static plugin from
        // slicing a precompressed .br/.gz file, so the 206 carries plain bytes.
        if (req.headers.range !== undefined) delete req.headers["accept-encoding"];
        if (!isProtectedPath(req.url)) return;
        req.actor = await resolveActor(db, req);
        const route = req.routeOptions;
        if (route.url?.startsWith("/api/") && !route.config?.public && !req.actor) throw unauthorized();
        const actor = req.actor;
        if (!actor) return;
        const url = route.url;
        // Budgets come before the in-flight slots, so a refused request never holds a slot.
        if (url && EXPENSIVE_ROUTES.has(url)) takeBudget(expensive, req, reply, 1, EXPENSIVE_MESSAGE);
        // Agent writes are charged here, except MCP: its calls are charged in the preHandler, once the body is parsed.
        if (actor.type === "agent" && url !== undefined && url !== "/mcp" && WRITE_METHODS.includes(req.method)) {
            takeBudget(agentWrites, req, reply, 1, WRITE_MESSAGE);
        }
        const transfer = req.method === "POST" && url !== undefined && TRANSFER_ROUTES.has(url);
        if (transfer) takeBudget(uploads, req, reply, 1, UPLOAD_MESSAGE);
        if (actor.type === "agent") {
            // Fairness: one agent token cannot occupy more than its share of the server at once.
            if (!agentSlots.tryAcquire(actor.id)) {
                reply.header("Retry-After", "1");
                throw new AppError(429, "rate_limited", "Забагато одночасних запитів агента, повторіть пізніше");
            }
            req.agentSlot = true;
        }
        // An upload or URL import is held in memory whole, and so is a download: each actor has only a few in flight.
        // The rest wait their turn (a paste of several pictures is a burst the client does not pace itself).
        const slots = transfer ? transferSlots : url === ATTACHMENT_FILE_ROUTE && req.method === "GET" ? downloadSlots : null;
        if (slots) {
            const release = await slots.acquire(actorKey(actor));
            if (!release) {
                reply.header("Retry-After", "1");
                throw new AppError(429, "rate_limited", UPLOAD_SLOT_MESSAGE);
            }
            req.transferRelease = release;
            // The client may have gone while the request waited in line: its slot goes back at once.
            if (req.raw.destroyed) {
                releaseSlots(req);
                throw new AppError(429, "rate_limited", UPLOAD_SLOT_MESSAGE);
            }
        }
    });

    // Fastify відхиляє запит за Content-Length до читання потоку. На Windows це інколи
    // обриває передачу відповіді 413. Коротко дочитуємо невеликий надлишок без буферизації.
    app.addHook("preParsing", async (req, reply, stream) => {
        if (req.method !== "POST" || req.routeOptions.url !== "/mcp") return stream;
        const size = Number(req.headers["content-length"]);
        const limit = req.routeOptions.bodyLimit;
        if (size > limit && size <= limit + 256 * 1024 && !req.headers.expect) {
            await discardPendingBody(req.raw);
            return reply.code(413).send(mcpTransportError(null, 413));
        }
        return stream;
    });

    // The MCP tools are charged here: their names are known only once the JSON-RPC body is parsed. Search is expensive;
    // a tool above read level is a write. A batch is charged for every call in it.
    app.addHook("preHandler", async (req, reply) => {
        if (!req.actor || req.routeOptions.url !== "/mcp") return;
        const cost = mcpCallCosts(req.body);
        takeBudget(expensive, req, reply, cost.expensive, EXPENSIVE_MESSAGE);
        if (req.actor.type === "agent") takeBudget(agentWrites, req, reply, cost.writes, WRITE_MESSAGE);
    });

    const releaseSlots = (req: FastifyRequest): void => {
        const actor = req.actor;
        if (!actor) return;
        if (req.agentSlot && actor.type === "agent") {
            req.agentSlot = false;
            agentSlots.release(actor.id);
        }
        const release = req.transferRelease;
        if (release) {
            req.transferRelease = null;
            release();
        }
    };
    app.addHook("onRequestAbort", async (req) => releaseSlots(req));
    app.addHook("onResponse", async (req, reply) => {
        releaseSlots(req);
        const route = req.routeOptions.url ?? "unmatched";
        metrics.record(`${req.method} ${route}`, reply.statusCode, Number(process.hrtime.bigint() - req.startedAt) / 1e6);
    });

    /**
     * Takes `cost` tokens of one per-actor budget, or refuses with 429 and Retry-After. A cost above the burst can never
     * be paid, so no wait helps: that refusal carries no Retry-After and asks for fewer calls per request.
     */
    function takeBudget(bucket: TokenBuckets, req: FastifyRequest, reply: { header(name: string, value: string): unknown }, cost: number, refusal: string): void {
        if (!req.actor || cost <= 0) return;
        if (cost > bucket.capacity) throw new AppError(429, "rate_limited", BATCH_MESSAGE);
        const taken = bucket.take(actorKey(req.actor), Date.now(), cost);
        if (taken.ok) return;
        reply.header("Retry-After", String(taken.retryAfterSec));
        throw new AppError(429, "rate_limited", refusal);
    }


    // CSRF (see origin.ts), after body parsing so an unsupported body type still gets its 415 first.
    app.addHook("preValidation", async (req) => {
        if (!WRITE_METHODS.includes(req.method) || !isProtectedPath(req.url)) return;
        // Bearer requests carry no cookie authority and are exempt. Login has no cookie yet; it is refused only when it names a foreign Origin.
        const cookieWrite = req.actor?.type === "user";
        const loginAttempt = req.routeOptions.url === "/api/auth/login" && req.headers.origin !== undefined;
        if ((cookieWrite || loginAttempt) && crossSiteWriteRefused(req.headers)) throw forbidden(CROSS_SITE_MESSAGE);
    });

    app.addHook("onSend", async (_req, reply, payload) => {
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header("Referrer-Policy", "same-origin");
        reply.header("X-Frame-Options", "DENY");
        // The SPA shell renders user-authored pages: it gets a CSP (defence in depth against injected script).
        // Responses that bring their own policy (attachments) keep it.
        const isHtml = String(reply.getHeader("content-type") ?? "").startsWith("text/html");
        // Dictation records from the microphone of this page only; no other device feature is used.
        if (isHtml) reply.header("Permissions-Policy", SPA_PERMISSIONS_POLICY);
        if (isHtml && !reply.hasHeader("Content-Security-Policy")) {
            reply.header("Content-Security-Policy", spaCsp());
            reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
        }
        return payload;
    });
    app.addHook("onSend", async (req, reply, payload) => shapePayload(req, reply, payload));

    app.setErrorHandler((rawErr, req, reply) => {
        const err = mapInfrastructureError(rawErr);
        if (err instanceof AppError && err.status === 503) reply.header("Retry-After", "2");
        // MCP clients speak JSON-RPC: their transport errors use that envelope, not the application one.
        if (isMcpPath(req.url) && (err instanceof AppError || typeof (err as FastifyError).statusCode === "number")) {
            const status = err instanceof AppError ? err.status : ((err as FastifyError).statusCode ?? 500);
            const rpc = mcpTransportError(err, status);
            if (rpc) return reply.code(status).send(rpc);
        }
        if (err instanceof AppError) {
            return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
        }
        if (err instanceof z.ZodError) {
            return reply.code(400).send({ error: { code: "bad_request", message: formatZodError(err) } });
        }
        const statusCode = (err as FastifyError).statusCode;
        if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
            return reply.code(statusCode).send({ error: { code: codeForStatus(statusCode), message: messageForStatus(statusCode) } });
        }
        req.log.error({ err }, "необроблена помилка");
        return reply.code(500).send({ error: { code: "internal", message: "Внутрішня помилка" } });
    });

    const shell = await registerWeb(app, opts, db, settings);
    app.setNotFoundHandler(async (req, reply) => {
        const path = pathOf(req.url);
        if (shell && req.method === "GET" && !isApiOrMcp(path)) {
            const html = await shell.read().catch((err: unknown) => void req.log.error({ err }, "оболонка сайту недоступна"));
            if (html === undefined) throw new AppError(503, "unavailable", "Сайт тимчасово недоступний");
            return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-cache").send(html);
        }
        return reply.code(404).send({ error: { code: "not_found", message: "Не знайдено" } });
    });

    app.get("/api/health", { config: { public: true } }, async () => ({ ok: true }));

    // Перевірки контейнера ділять один запит навіть під час тривалого збою PostgreSQL.
    // /api/health залишається перевіркою самого процесу.
    let checking: Promise<boolean> | undefined;
    app.get("/api/health/ready", { config: { public: true } }, async (_req, reply) => {
        reply.header("Cache-Control", "no-store");
        checking ??= Promise.all([db.one("SELECT 1 AS alive"), studio?.ready() ?? true])
            .then(([row, studioOk]) => row?.alive === 1 && studioOk)
            .catch(() => false)
            .finally(() => { checking = undefined; });
        let timer: NodeJS.Timeout | undefined;
        try {
            const ok = await Promise.race([
                checking,
                new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2_500); }),
            ]);
            return reply.code(ok ? 200 : 503).send({ ok });
        } finally { clearTimeout(timer); }
    });

    // Operational numbers for administrators. Admin-only: it reveals load and pool state, not content.
    app.get("/api/admin/metrics", async (req) => {
        const actor = req.actor;
        if (!actor || actor.type !== "user" || !actor.isAdmin) throw forbidden();
        const markdown = markdownPool()?.stats() ?? null;
        const cpu = process.cpuUsage();
        const freeBytes = await statfs(".").then(fs => fs.bavail * fs.bsize).catch(() => null);
        return {
            uptimeSec: metrics.uptimeSeconds(),
            averageCpuCores: Math.round((cpu.user + cpu.system) / (10000 * Math.max(1, process.uptime()))) / 100,
            appDiskFreeBytes: freeBytes,
            rssMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
            eventLoop: metrics.eventLoop(),
            db: dbPoolStats() ?? { mode: "pglite" },
            markdownWorkers: markdown,
            textWorkers: textPool()?.stats() ?? null,
            limits: {
                agentMaxConcurrency: runtime.agentMaxConcurrency,
                agentSlotsInUse: agentSlots.total(),
                expensivePerMinute: runtime.expensivePerMinute,
                expensiveBurst: runtime.expensiveBurst,
                attachmentMaxConcurrency: runtime.attachmentMaxConcurrency,
                attachmentMaxWaitMs: runtime.attachmentMaxWaitMs,
                attachmentDownloadConcurrency: runtime.attachmentDownloadConcurrency,
                attachmentSlotsInUse: transferSlots.total(),
                attachmentDownloadsInUse: downloadSlots.total(),
                attachmentUploadsPerMinute: runtime.attachmentUploadsPerMinute,
                attachmentUploadBurst: runtime.attachmentUploadBurst,
                agentWritesPerMinute: runtime.agentWritesPerMinute,
                agentWriteBurst: runtime.agentWriteBurst,
            },
            routes: metrics.routeSnapshots(),
        };
    });

    const ctx: RouteCtx = { db, services };
    registerAuthRoutes(app, ctx, settings, opts.localSetup === true);
    registerSpaceRoutes(app, ctx);
    registerPageRoutes(app, ctx);
    registerTemplateRoutes(app, ctx);
    registerDiscoveryRoutes(app, ctx);
    registerPageFeedbackRoutes(app, ctx);
    registerPageAcknowledgementRoutes(app, ctx);
    registerNotificationRoutes(app, ctx, settings);
    registerPagePreviewRoutes(app, ctx);
    registerAttachmentRoutes(app, ctx);
    registerAttachmentFromUrlRoutes(app, ctx, settings, opts.attachmentFromUrl);
    registerSettingsRoutes(app, ctx, settings);
    registerAiRoutes(app, ctx, settings);
    registerVoiceRoutes(app, ctx, settings);
    registerProposalRoutes(app, ctx);
    registerAccessRoutes(app, ctx);
    registerAdminRoutes(app, ctx);
    registerDiagramRoutes(app, ctx, studio);
    registerIntegrationRoutes(app, ctx, opts.digest ?? new Digest(db));
    registerWorkspace(app,ctx);
    await registerMcp(app, { db, services, studio });

    return app;
}

/**
 * The site: the local build served as files, or only the shell of a site another container serves. Returns the shell
 * that unknown pages fall back to. Bots that fetch a link get the card from link-preview.ts; the hook is added before the
 * static plugin so that it also answers "/".
 */
async function registerWeb(
    app: FastifyInstance,
    { webDist, webShellUrl }: Pick<BuildAppOptions, "webDist" | "webShellUrl">,
    db: Db,
    settings: SettingsStore,
): Promise<WebShell | undefined> {
    if (!webDist || !existsSync(webDist)) {
        if (!webShellUrl) return undefined;
        const shell = new RemoteShell(webShellUrl);
        registerLinkPreviews(app, { db, settings, shell });
        return shell;
    }
    const indexHtml = join(webDist, "index.html");
    const shell = existsSync(indexHtml) ? new FileShell(indexHtml) : undefined;
    if (shell) registerLinkPreviews(app, { db, settings, shell });
    await app.register(fastifyStatic, {
        root: webDist,
        prefix: "/",
        // Serves <file>.br / <file>.gz written by scripts/precompress.ts when the client accepts them.
        preCompressed: true,
        setHeaders: (reply, path) => {
            // Vite names bundles with a content hash under /assets/: they never change, so they are cached for a year.
            // Everything else (index.html above all, which names those bundles) is revalidated on every load.
            if (/[\\/]assets[\\/][^\\/]+$/.test(path)) reply.header("Cache-Control", "public, max-age=31536000, immutable");
            // Brand files at the root (icons, manifest) change rarely: an hour of caching is moderate, and a redeploy shows within it.
            else if (/\.(svg|png|webmanifest)$/.test(path)) reply.header("Cache-Control", "public, max-age=3600");
            else reply.header("Cache-Control", "no-cache");
        },
    });
    return shell;
}

/** CSP of the wiki SPA shell (web/dist/index.html: one module script and one stylesheet from this origin, favicon as data: URL). */
const SPA_CSP_BASE: readonly (readonly [string, readonly string[]])[] = [
    ["default-src", ["'self'"]],
    ["script-src", ["'self'"]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    // Recorded dictation is played back from a blob: URL (media-src below).
    ["img-src", ["'self'", "data:", "blob:"]],
    ["font-src", ["'self'", "data:"]],
    ["media-src", ["'self'", "blob:"]],
    ["connect-src", ["'self'"]],
    ["frame-src", ["'self'"]],
    ["frame-ancestors", ["'self'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["object-src", ["'none'"]],
];

/** Origins that the Google Drive import and embeds need, added to the directives they name (docs/google.md). */
const SPA_CSP_GOOGLE: Readonly<Record<string, readonly string[]>> = {
    "script-src": ["https://apis.google.com", "https://accounts.google.com"],
    "frame-src": ["https://docs.google.com", "https://drive.google.com", "https://accounts.google.com", "https://content.googleapis.com"],
    "connect-src": ["https://www.googleapis.com", "https://content.googleapis.com", "https://sheets.googleapis.com"],
    "img-src": ["https://*.googleusercontent.com", "https://drive-thirdparty.googleusercontent.com"],
};

/** CSP of the SPA shell. With Google off it is exactly the base policy; with Google on, only the origins above are added. */
export function spaContentSecurityPolicy(googleEnabled: boolean): string {
    return SPA_CSP_BASE.map(([directive, sources]) => {
        const extra = googleEnabled ? (SPA_CSP_GOOGLE[directive] ?? []) : [];
        return [directive, ...sources, ...extra].join(" ");
    }).join("; ");
}

/** Permissions-Policy of the SPA shell: the page may use its own microphone (dictation); camera, location and payments are off. */
const SPA_PERMISSIONS_POLICY = "microphone=(self), camera=(), geolocation=(), payment=()";

const pathOf = (url: string): string => url.split("?")[0];
const isApiOrMcp = (path: string): boolean => path.startsWith("/api/") || path === "/mcp";
const isProtectedPath = (url: string): boolean => isApiOrMcp(pathOf(url));

const isMcpPath = (url: string | undefined): boolean => (url ?? "").split("?")[0] === "/mcp";

function discardPendingBody(raw: IncomingMessage): Promise<void> {
    if (raw.readableEnded || raw.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            raw.off("end", done);
            raw.off("close", done);
            raw.off("error", done);
            resolve();
        };
        const timer = setTimeout(done, 1000);
        raw.once("end", done);
        raw.once("close", done);
        raw.once("error", done);
        raw.resume();
    });
}

/** JSON-RPC error for a transport failure on /mcp: parse error (-32700), oversized request (-32600), busy server (-32000). */
function mcpTransportError(err: unknown, status: number): { jsonrpc: "2.0"; id: null; error: { code: number; message: string } } | null {
    if (status === 400 && err instanceof AppError && err.code === "bad_request") {
        return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: некоректний JSON" } };
    }
    if (status === 413) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Запит завеликий" } };
    if (status === 429 || status === 503) {
        return { jsonrpc: "2.0", id: null, error: { code: -32000, message: err instanceof Error ? err.message : "Сервер перевантажений" } };
    }
    return null;
}

/**
 * Turns database failures that mean "the server is saturated" into 503, instead of a 500 or a hung request:
 * no connection within connectionTimeoutMillis (pg-pool's message), or a statement past statement_timeout (SQLSTATE 57014).
 */
function mapInfrastructureError(err: unknown): unknown {
    if (err instanceof Error && /timeout exceeded when trying to connect/i.test(err.message)) {
        return new AppError(503, "overloaded", "Сервер перевантажений");
    }
    if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "57014") {
        return new AppError(503, "overloaded", "Запит виконується занадто довго, повторіть пізніше");
    }
    return err;
}

const appendVary = (current: unknown, token: string): string => {
    const existing = typeof current === "string" ? current.split(",").map((s) => s.trim()).filter(Boolean) : [];
    return existing.some((t) => t.toLowerCase() === token.toLowerCase()) ? existing.join(", ") : [...existing, token].join(", ");
};

/**
 * Runs last in onSend. Two jobs, both skipped for responses that carry their own encoding or partial content:
 * - ETag and 304 for GET API responses (weak tag over the body; bodies above ETAG_MAX_BYTES are not hashed).
 * - Compression of text-like bodies of at least COMPRESS_MIN_BYTES: brotli if the client takes it, else gzip.
 */
async function shapePayload(req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> {
    const body = typeof payload === "string" || Buffer.isBuffer(payload) ? payload : undefined;
    const isBuffered = body !== undefined;
    if (body !== undefined && req.method === "GET" && reply.statusCode === 200 && isApiOrMcp(pathOf(req.url)) && !reply.hasHeader("etag")) {
        const size = typeof body === "string" ? Buffer.byteLength(body) : body.length;
        if (size <= ETAG_MAX_BYTES && isCompressibleType(reply.getHeader("content-type"))) {
            const etag = weakEtag(body);
            reply.header("ETag", etag);
            if (!reply.hasHeader("cache-control")) reply.header("Cache-Control", "private, no-cache");
            if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
                reply.code(304);
                reply.removeHeader("content-type");
                reply.removeHeader("content-length");
                return "";
            }
        }
    }

    const ranged = req.headers.range !== undefined || reply.hasHeader("content-range") || reply.statusCode === 206;
    const bodyless = req.method === "HEAD" || reply.statusCode === 204 || reply.statusCode === 304;
    if (bodyless || ranged || reply.hasHeader("content-encoding") || !isCompressibleType(reply.getHeader("content-type"))) return payload;

    reply.header("Vary", appendVary(reply.getHeader("vary"), "Accept-Encoding"));
    const encoding = negotiateEncoding(typeof req.headers["accept-encoding"] === "string" ? req.headers["accept-encoding"] : undefined);
    if (!encoding) return payload;

    let encoded: Readable;
    if (body !== undefined) {
        if (Buffer.byteLength(body) < COMPRESS_MIN_BYTES) return payload;
        encoded = encodeBody(body, encoding);
    } else if (payload instanceof Readable) {
        const declared = reply.getHeader("content-length");
        if (declared !== undefined && Number(declared) < COMPRESS_MIN_BYTES) return payload;
        encoded = encodeStream(payload, encoding);
    } else {
        return payload;
    }
    reply.header("Content-Encoding", encoding);
    reply.removeHeader("content-length");
    return encoded;
}

/** Writes a JSON error straight to the socket, for failures that happen before Fastify's own error handling. */
function sendRawError(res: ServerResponse, status: number, code: string, message: string): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(JSON.stringify({ error: { code, message } }));
}

/** Session cookie for humans, Bearer token for agents. A Bearer header is authoritative and never falls back. */
async function resolveActor(db: Db, req: FastifyRequest): Promise<Actor | null> {
    const header = req.headers.authorization;
    if (header !== undefined) {
        // An Authorization header is authoritative: a malformed or invalid one is refused and never falls back
        // to the session cookie. The scheme is case-insensitive (RFC 7235).
        const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
        return match ? agentFromToken(db, match[1]) : null;
    }
    return userFromSession(db, req.cookies[SESSION_COOKIE], !req.routeOptions.config?.automatic);
}

function codeForStatus(status: number): string {
    switch (status) {
        case 401:
            return "unauthorized";
        case 403:
            return "forbidden";
        case 404:
            return "not_found";
        case 409:
            return "conflict";
        default:
            return "bad_request";
    }
}

function messageForStatus(status: number): string {
    switch (status) {
        case 413:
            return "Запит завеликий";
        case 415:
            return "Непідтримуваний тип вмісту, очікується application/json";
        default:
            return "Некоректний запит";
    }
}
