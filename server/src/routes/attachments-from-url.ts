/**
 * POST /api/pages/:id/attachments/from-url: re-hosts a file that lives at Google (docs/google.md), for example an image
 * pasted from Google Docs. The server fetches the file, so the address is checked before any byte is read:
 *   1. the URL: https only, no user name or password, default port, no IP literal, and a host from the allowlist
 *      (docs.google.com, drive.google.com, or a subdomain of googleusercontent.com), matched on the parsed URL;
 *   2. DNS: every address the host resolves to must be public (outbound.ts isPrivateAddress);
 *   3. each redirect (at most 3) passes the same checks before it is followed;
 *   4. the socket itself resolves through a guarded lookup, so an answer that changes between step 2 and the connect
 *      still cannot reach a private address.
 * The body is capped at the upload limit while it streams, its type is decided by the upload rules (magic bytes), and
 * the upload goes through services.uploadAttachment, so page access and the upload rules are the same as for a file
 * picked in the browser. The whole operation has a 10 s budget.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { lookup as dnsLookupAsync } from "node:dns/promises";
import type { IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ALLOWED_MIME_TYPES, checkUpload, formatSize, maxUploadBytes, sanitizeFileName } from "../attachments.js";
import type { Services } from "../contract.js";
import { isPrivateAddress } from "../outbound.js";
import { toolAllowed } from "../permissions.js";
import type { SettingsStore } from "../settings/store.js";
import { type Actor, AppError, atLeast, badRequest, forbidden } from "../types.js";
import { actorOf, parseWith, type RouteCtx } from "./shared.js";

const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const MAX_URL_LENGTH = 2048;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UPDATE_PAGE_TOOL = "update_page";
const GOOGLE_CONTENT_SUFFIX = ".googleusercontent.com";
const EXACT_HOSTS = new Set(["docs.google.com", "drive.google.com"]);
const ACCEPT = "image/*, application/pdf, application/vnd.openxmlformats-officedocument.*, text/csv, text/plain, */*;q=0.5";

const TIMED_OUT = "Джерело не відповіло вчасно";
const UNREACHABLE = "Не вдалося отримати файл з джерела";

/** Extensions per allowed type; the first one is written when the name has none of them. */
const EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
    "image/png": ["png"],
    "image/jpeg": ["jpg", "jpeg"],
    "image/gif": ["gif"],
    "image/webp": ["webp"],
    "application/pdf": ["pdf"],
    "text/plain": ["txt"],
    "text/csv": ["csv"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
    "application/zip": ["zip"],
};

/** One response of an upstream GET. `body` yields the raw bytes (identity encoding is requested). */
export interface UpstreamResponse {
    status: number;
    headers: IncomingHttpHeaders;
    body: AsyncIterable<Uint8Array>;
    destroy(): void;
}

/** Dependencies of the import. Tests replace the resolver and the transport; production uses the defaults. */
export interface UrlImportOptions {
    /** Every address a host name resolves to. */
    resolve: (hostname: string) => Promise<string[]>;
    /** One GET of an https URL whose host has already passed the checks. */
    get: (url: URL, signal: AbortSignal) => Promise<UpstreamResponse>;
    /** Budget for the whole operation: DNS, every hop and the body. */
    timeoutMs: number;
}

export interface FetchedFile {
    fileName: string;
    mimeType: string;
    data: Buffer;
    /** Host the bytes came from (after any redirect). */
    host: string;
}

interface PageIdRoute {
    Params: { id: string };
}

const bodySchema = z.object({ url: z.string().trim().min(1).max(MAX_URL_LENGTH) });

export function registerAttachmentFromUrlRoutes(
    app: FastifyInstance,
    { services }: RouteCtx,
    settings: SettingsStore,
    options: Partial<UrlImportOptions> = {},
): void {
    const deps: UrlImportOptions = { resolve: defaultResolve, get: httpsGet, timeoutMs: FETCH_TIMEOUT_MS, ...options };

    app.post<PageIdRoute>("/api/pages/:id/attachments/from-url", async (req, reply) => {
        const actor = actorOf(req);
        const body = parseWith(bodySchema, req.body);
        // Same switch as a browser upload: with attachments turned off, nothing new is stored from a URL either.
        await settings.ready;
        if (!settings.get("content.attachmentsEnabled")) throw forbidden("Вкладення вимкнено в налаштуваннях");
        // Access first: a fetch is made only for an actor who may edit the page.
        await requireEdit(services, actor, req.params.id);
        const file = await fetchSourceFile(body.url, deps, maxUploadBytes());
        // The attachment.upload audit row is written by services.uploadAttachment, which does not yet take a source or host.
        const dto = await services.uploadAttachment(actor, req.params.id, { fileName: file.fileName, mimeType: file.mimeType, data: file.data });
        reply.code(201);
        return dto;
    });
}

/** Fetches one allowlisted file and returns it checked and named. Throws AppError with the status to answer with. */
export async function fetchSourceFile(raw: string, deps: UrlImportOptions, limit: number): Promise<FetchedFile> {
    const signal = AbortSignal.timeout(deps.timeoutMs);
    try {
        return await fetchWithRedirects(raw, deps, limit, signal);
    } catch (err) {
        if (err instanceof AppError) throw err;
        throw upstream(signal.aborted ? TIMED_OUT : UNREACHABLE);
    }
}

async function fetchWithRedirects(raw: string, deps: UrlImportOptions, limit: number, signal: AbortSignal): Promise<FetchedFile> {
    let url = await admit(raw, true, deps, signal);
    for (let redirects = 0; ; redirects++) {
        const response = await untilAborted(deps.get(url, signal), signal);
        if (!REDIRECT_STATUSES.has(response.status)) return receive(response, url, limit, signal);
        response.destroy();
        if (redirects === MAX_REDIRECTS) throw upstream("Джерело перенаправило забагато разів");
        const location = firstHeader(response.headers.location);
        if (!location) throw upstream("Джерело перенаправило без адреси");
        url = await admit(resolveLocation(location, url), false, deps, signal);
    }
}

/**
 * Checks one address: the URL rules, then DNS. The first address of the import is answered with 400; an address
 * that a redirect leads to is a failure of the upstream, so it is answered with 502.
 */
async function admit(raw: string, first: boolean, deps: UrlImportOptions, signal: AbortSignal): Promise<URL> {
    const url = parseSource(raw);
    if (!url.ok) throw first ? badRequest(url.reason) : upstream(`Джерело перенаправило на недозволену адресу: ${url.reason}`);
    let addresses: string[];
    try {
        addresses = await untilAborted(deps.resolve(url.value.hostname), signal);
    } catch {
        if (signal.aborted) throw upstream(TIMED_OUT);
        throw first ? badRequest("Сервер джерела не знайдено") : upstream(UNREACHABLE);
    }
    if (addresses.length === 0) throw first ? badRequest("Сервер джерела не знайдено") : upstream(UNREACHABLE);
    if (addresses.some((address) => isPrivateAddress(address))) {
        throw first ? badRequest("Адреса веде до внутрішньої мережі") : upstream("Джерело перенаправило на внутрішню адресу");
    }
    return url.value;
}

type Parsed = { ok: true; value: URL } | { ok: false; reason: string };

/** The URL rules, on the parsed URL. Pure: no DNS here. */
export function parseSource(raw: string): Parsed {
    const refuse = (reason: string): Parsed => ({ ok: false, reason });
    if (raw.length > MAX_URL_LENGTH) return refuse("адреса завелика");
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return refuse("некоректна адреса");
    }
    if (url.protocol !== "https:") return refuse("потрібна адреса https://");
    if (url.username !== "" || url.password !== "") return refuse("адреса не може містити ім'я користувача чи пароль");
    if (url.port !== "") return refuse("нестандартний порт не дозволено");
    // URL keeps the brackets of an IPv6 literal; isIP wants the bare address.
    if (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0) return refuse("адреса за IP-числом не дозволена");
    if (!hostAllowed(url.hostname)) return refuse("хост не дозволено: дозволені лише джерела Google");
    return { ok: true, value: url };
}

/** Exact host names, or a real subdomain of googleusercontent.com (the bare domain is not allowed). */
const hostAllowed = (host: string): boolean =>
    EXACT_HOSTS.has(host) || (host.endsWith(GOOGLE_CONTENT_SUFFIX) && host.length > GOOGLE_CONTENT_SUFFIX.length);

function resolveLocation(location: string, base: URL): string {
    try {
        return new URL(location, base).href;
    } catch {
        throw upstream("Некоректна адреса перенаправлення");
    }
}

/** Status and body of the final response, then the type decided by the upload rules. */
async function receive(response: UpstreamResponse, url: URL, limit: number, signal: AbortSignal): Promise<FetchedFile> {
    if (response.status < 200 || response.status > 299) {
        response.destroy();
        throw upstream(`Джерело повернуло помилку (HTTP ${response.status})`);
    }
    const declared = mimeEssence(firstHeader(response.headers["content-type"]));
    if (declared === "text/html" || declared === "application/xhtml+xml") {
        response.destroy();
        throw unsupported("Джерело повернуло веб-сторінку, а не файл. Перевірте, що файл доступний за посиланням, або завантажте його вручну");
    }
    const data = await readCapped(response, limit, signal);
    if (data.length === 0) throw badRequest("Файл порожній");

    const sentName = dispositionFileName(firstHeader(response.headers["content-disposition"])) ?? pathFileName(url) ?? "";
    const nameHint = mimeOfExtension(extensionOf(sentName));
    const mimeType = detectType(data, [declared, nameHint].filter((m): m is string => m !== null));
    if (!mimeType) throw unsupported("Вміст файлу не відповідає дозволеним типам вкладень");
    return { fileName: fileNameFor(sentName, mimeType), mimeType, data, host: url.hostname };
}

/**
 * The first allowed type whose rules accept the bytes. Hints from the response (Content-Type, file name) are tried
 * first, then every allowed type: the same checks as checkUpload, so the answer never disagrees with an upload.
 */
function detectType(data: Buffer, hints: readonly string[]): string | null {
    for (const mime of new Set([...hints, ...ALLOWED_MIME_TYPES])) {
        if (!ALLOWED_MIME_TYPES.includes(mime)) continue;
        try {
            return checkUpload({ fileName: "file", mimeType: mime, data }).mimeType;
        } catch (err) {
            if (!(err instanceof AppError)) throw err;
        }
    }
    return null;
}

/** A safe file name that ends with an extension of the detected type (renamed when the sent one does not match). */
function fileNameFor(sentName: string, mimeType: string): string {
    const extensions = EXTENSIONS[mimeType] ?? [];
    const canonical = extensions[0] ?? "bin";
    const base = sanitizeFileName(sentName, canonical);
    const dot = base.lastIndexOf(".");
    if (extensions.includes(base.slice(dot + 1).toLowerCase())) return base;
    const stem = dot > 0 ? base.slice(0, dot) : base;
    return sanitizeFileName(`${stem}.${canonical}`, canonical);
}

/** Reads the body up to `limit` bytes. A larger body (or a declared one) is refused with 413 and the connection is closed. */
export async function readCapped(response: UpstreamResponse, limit: number, signal: AbortSignal): Promise<Buffer> {
    const declared = firstHeader(response.headers["content-length"]);
    if (declared !== undefined && Number(declared) > limit) {
        response.destroy();
        throw tooLarge(limit);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const iterator = response.body[Symbol.asyncIterator]();
    try {
        for (;;) {
            const step = await untilAborted(iterator.next(), signal);
            if (step.done) break;
            const chunk = Buffer.from(step.value);
            total += chunk.length;
            if (total > limit) throw tooLarge(limit);
            chunks.push(chunk);
        }
    } catch (err) {
        response.destroy();
        throw err;
    }
    return Buffer.concat(chunks, total);
}

async function requireEdit(services: Services, actor: Actor, pageId: string): Promise<void> {
    // A page the actor cannot read answers 404 from the service; a readable page without edit access answers 403 here.
    const page = await services.getPage(actor, pageId);
    if (!atLeast(page.level, "edit") || !toolAllowed(actor, UPDATE_PAGE_TOOL)) throw forbidden("Немає права змінювати цю сторінку");
}

/** The default transport: node:https with the address checked inside the socket lookup (see the header comment). */
export function httpsGet(url: URL, signal: AbortSignal): Promise<UpstreamResponse> {
    return new Promise<UpstreamResponse>((resolve, reject) => {
        const req = httpsRequest(
            {
                method: "GET",
                hostname: url.hostname,
                path: `${url.pathname}${url.search}`,
                headers: { accept: ACCEPT, "accept-encoding": "identity", "user-agent": "WikiRazom" },
                lookup: guardedLookup as never,
                signal,
            },
            (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res, destroy: () => res.destroy() }),
        );
        req.on("error", reject);
        req.end();
    });
}

/** Lookup for the socket: every address must be public, else the connection is refused. */
function guardedLookup(
    hostname: string,
    options: unknown,
    callback: (err: Error | null, address?: string | LookupAddress[], family?: number) => void,
): void {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
        if (err) return callback(err);
        if (addresses.some((a) => isPrivateAddress(a.address))) {
            return callback(Object.assign(new Error("адреса у внутрішній мережі заборонена"), { code: "SOURCE_PRIVATE" }));
        }
        const wantsAll = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
        if (wantsAll) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
    });
}

async function defaultResolve(hostname: string): Promise<string[]> {
    return (await dnsLookupAsync(hostname, { all: true, verbatim: true })).map((a) => a.address);
}

/** Rejects with the signal's reason when the budget runs out first, so a hung step cannot outlive the operation. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        work.catch(() => undefined);
        return Promise.reject(signal.reason);
    }
    return new Promise<T>((resolve, reject) => {
        const stop = (): void => reject(signal.reason);
        signal.addEventListener("abort", stop, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
}

const upstream = (message: string): AppError => new AppError(502, "upstream_failed", message);
const unsupported = (message: string): AppError => new AppError(415, "unsupported_type", message);
const tooLarge = (limit: number): AppError => new AppError(413, "too_large", `Файл завеликий: максимум ${formatSize(limit)}`);

const firstHeader = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/** Lower-case essence of a Content-Type (parameters dropped), or null when absent. */
function mimeEssence(value: string | undefined): string | null {
    const essence = value?.split(";")[0].trim().toLowerCase();
    return essence ? essence : null;
}

/** File name from Content-Disposition: filename* (RFC 5987) first, then the quoted or plain filename. */
export function dispositionFileName(value: string | undefined): string | null {
    if (!value) return null;
    const star = /filename\*\s*=\s*([^;]+)/i.exec(value);
    if (star) {
        const encoded = star[1].trim().replace(/^UTF-8''/i, "").replace(/^"|"$/g, "");
        try {
            return decodeURIComponent(encoded).trim() || null;
        } catch {
            // Malformed escapes: fall through to the plain parameter.
        }
    }
    const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(value);
    const name = (plain?.[1] ?? plain?.[2] ?? "").trim();
    return name === "" ? null : name;
}

function pathFileName(url: URL): string | null {
    const last = url.pathname.split("/").filter((part) => part !== "").pop();
    if (!last) return null;
    try {
        return decodeURIComponent(last);
    } catch {
        return last;
    }
}

function extensionOf(name: string): string {
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function mimeOfExtension(ext: string): string | null {
    if (ext === "") return null;
    for (const [mime, extensions] of Object.entries(EXTENSIONS)) if (extensions.includes(ext)) return mime;
    return null;
}
