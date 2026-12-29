/**
 * Service layer: implements the `Services` contract (contract.ts) on top of `Db`.
 *
 * Structure: request-scoped helpers (Scope = db + actor + name cache + per-space access cache),
 * row -> DTO mappers, then one factory per area of the contract. Every permission decision goes
 * through permissions.ts; every mutation writes audit_log in the same transaction.
 *
 * Inside `db.tx(async (t) => ...)` only `t` is used (PGlite is single-connection).
 */
import { readFile } from "node:fs/promises";
import { forgetComments } from "./import/sources.js";
import { fileIdsIn, relinkCopy, syncLinks } from "./page-links.js";
import { semanticHits } from "./semantic.js";
import { scanFile } from "./scanner.js";
import { attachStored, collectBlobs, filesOf, lockBlobs, type StoredFile, storeBlob, storedFile } from "./storage.js";
import { checkUpload, sha256Hex } from "./attachments.js";
import { agentsEnabled, createAgentToken, effectiveTokenLevel, forgetAgent, forgetToken, forgetUser, hashPassword, isPasswordHash, sha256 } from "./auth.js";
import { type Db, newId } from "./db.js";
import { settingsFor } from "./settings/store.js";
import { isPlausibleEmail, normalizeEmail, normalizeName } from "./identity.js";
const STUDIO_TOKEN_TOOLS = new Set(["studio.list_projects", "studio.get_guide", "studio.read_diagram", "studio.edit_diagram", "studio.write_diagram", "studio.validate_diagram", "studio.find_nodes", "studio.list_comments", "studio.add_comment", "studio.resolve_comment", "studio.get_changes", "studio.list_changesets", "studio.revert_changeset", "studio.list_proposals"]);
import { MCP_TOOLS } from "./contract.js";
import { checkWebhookTarget, deliverTest, newWebhookSecret, normalizeEvents, parseWebhookUrl, type WebhookRow } from "./webhooks.js";
import { normalizeMarkdown } from "./markdown.js";
import { checkCover, checkIcon } from "./content/covers.js";
import { plainTags } from "./content/inline-tags.js";
import { IN_PROCESS_MAX_CHARS, lineDiffAsync, mergeResultAsync, type MergeResult } from "./text-ops.js";
import { countChangedLines, proposalLines } from "./proposal-stats.js";
import { runSearch } from "./search/run.js";
import { scheduleIndex, startSearchIndexer } from "./search/indexer.js";
import { computeLevels, explicitLevel, type GrantRow as AccessGrant, pageChainLevels, type PageNode, pageLevel, type Principals, type SpaceAccess, spaceAccess, spaceAccessMap, spaceAccessWithTrash, spaceCounts, spaceLevel, spacesAccessBatch, readablePagesBatch, toolAllowed } from "./permissions.js";
import { DEFAULT_PAGE, decodeCursor, MAX_PAGE } from "./cursor.js";
import { EXCERPT_SOURCE_CHARS, excerptOf } from "./discovery.js";
import { type NoticePage, type Notices, wikiNotices } from "./notifications.js";
import { pluralUk } from "./plural.js";
import type {
    TemplateDto,
    ActorRef,
    AgentDto,
    AttachmentDto,
    AttachmentFileDto,
    AuditDto,
    CommentAnchor,
    CommentDto,
    DiffLine,
    GrantDto,
    GroupDto,
    PageMetaDto,
    PrincipalGrantDto,
    PageDto,
    PageSummaryDto,
    PrincipalRefDto,
    ProposalDto,
    ProposalSummaryDto,
    RevisionDto,
    SearchOptions,
    SearchResult,
    Services,
    SpaceDto,
    StartHereItemDto,
    TokenDto,
    TreeNode,
    UserDto,
    WebhookDto,
    WebhookTestResult,
} from "./contract.js";
import { type Actor, AppError, atLeast, type Level, isLevel, maxLevel, notFound, forbidden, badRequest, conflict, rank, codePointLength, COMMENT_MAX_CHARS, COMMENT_TOO_LONG, checkSpaceField } from "./types.js";

type Part<K extends keyof Services> = Pick<Services, K>;
type Author = { type: "user" | "agent"; id: string };
type PrincipalKind = "user" | "agent" | "group";
type DbDate = Date | string;

const DAY_MS = 86_400_000;
const EVERYONE = "everyone";
const TOKEN_LEVELS: Level[] = ["read", "comment", "propose", "edit"];
const SLUG_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** Longest review interval accepted. 100 years: far below the INTEGER column and keeps every due date representable. */
const MAX_REVIEW_DAYS = 36_500;
export const MAX_TAG_CHARS = 50;
const MAX_ID_CHARS = 128;
const INT4_MAX = 2_147_483_647;
/** Longest export path segment and whole export trail, in characters. Deeper trees keep the top and nearest levels. */
const MAX_EXPORT_SEGMENT_CHARS = 120;
const MAX_EXPORT_TRAIL_CHARS = 480;
/** Showcase: pinned pages per space, owners shown per space, and page rows the structure view reads at most. */
export const MAX_PINNED = 6;
const MAX_OWNERS = 5;
const MAX_PAGE_META = 2000;
/** Pages one copy may make: they are all written in one transaction, which holds the tree of the space. */
export const MAX_COPY_PAGES = 500;
/** Showcase card excerpts are shorter than the discovery ones (160). */
const START_EXCERPT_CHARS = 140;

/**
 * MCP tool an agent token must list (tools allowlist) for a REST or MCP write. One table for every write, so
 * the REST routes and the MCP tools apply the same rule. A null allowlist allows all tools.
 */
const WRITE_TOOL = {
    createPage: "create_page",
    updatePage: "update_page",
    copyPage: "create_page",
    movePage: "update_page",
    deletePage: "update_page",
    undeletePage: "update_page",
    verifyPage: "update_page",
    restoreRevision: "update_page",
    uploadAttachment: "update_page",
    deleteAttachment: "update_page",
    acceptEdit: "update_page",
    acceptCreate: "create_page",
    rejectProposal: "update_page",
    proposeEdit: "propose_edit",
    proposeCreate: "propose_new_page",
    addComment: "add_comment",
    resolveComment: "add_comment",
    updateComment: "add_comment",
    deleteComment: "add_comment",
} as const;

function requireTool(a: Actor, tool: string): void {
    if (!toolAllowed(a, tool)) throw forbidden(`Токен не дозволяє інструмент «${tool}»`);
}

/**
 * A unique-index violation (SQLSTATE 23505) is a lost race against the same duplicate the pre-check looks for: it answers
 * 409 like the pre-check, never 500.
 */
async function onDuplicate<T>(message: string, fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        if ((e as { code?: unknown } | null)?.code === "23505") throw conflict(message);
        throw e;
    }
}

// ---------------------------------------------------------------------------
// Row shapes (what the SQL returns)
// ---------------------------------------------------------------------------

interface SpaceRow {
    id: string;
    key: string;
    name: string;
    description: string;
    icon: string;
    cover: string;
    pinned_page_ids: unknown;
    created_at: DbDate;
    archived_at: DbDate | null;
}

/** A pinned page on the showcase: the columns of its card, the body only for the excerpt. */
interface ShowcasePageRow {
    id: string;
    title: string;
    icon: string;
    status: "draft" | "published";
    owner_id: string | null;
    content_md: string;
    updated_at: DbDate;
    updated_by_type: string;
    updated_by_id: string | null;
}

/** The structure view's metadata of one page: when it changed and by whom. */
interface PageMetaRow {
    id: string;
    updated_at: DbDate;
    updated_by_type: string;
    updated_by_id: string | null;
}

interface PageRow {
    id: string;
    space_id: string;
    space_key: string;
    parent_id: string | null;
    title: string;
    content_md: string;
    version: number;
    position: number;
    icon: string;
    cover: string;
    status: "draft" | "published";
    owner_id: string | null;
    tags: unknown;
    review_interval_days: number | null;
    verified_at: DbDate | null;
    verified_by: string | null;
    created_by_type: string;
    created_by_id: string | null;
    updated_by_type: string;
    updated_by_id: string | null;
    created_at: DbDate;
    updated_at: DbDate;
    deleted_at: DbDate | null;
}

interface RevisionRow {
    id: string;
    page_id: string;
    version: number;
    title: string;
    content_md: string;
    message: string;
    actor_type: string;
    actor_id: string | null;
    created_at: DbDate;
}

/** A revision without its body: what the history list reads. */
type RevisionMeta = Omit<RevisionRow, "content_md">;

interface ProposalRow {
    id: string;
    kind: "edit" | "create";
    space_id: string;
    page_id: string | null;
    parent_id: string | null;
    base_version: number | null;
    title: string;
    title_explicit: boolean;
    content_md: string;
    rationale: string;
    status: "open" | "accepted" | "rejected" | "withdrawn";
    author_type: string;
    author_id: string | null;
    reviewed_by: string | null;
    review_note: string;
    reviewed_at: DbDate | null;
    result_page_id: string | null;
    created_at: DbDate;
    current_version: number | null;
}

interface CommentRow {
    id: string;
    page_id: string;
    body: string;
    author_type: string;
    author_id: string | null;
    resolved: boolean;
    created_at: DbDate;
    anchor_block_id: string | null;
    anchor_quote: string | null;
    parent_id: string | null;
    edited_at: DbDate | null;
}

interface GrantRow {
    id: string;
    resource_type: "space" | "page";
    resource_id: string;
    principal_type: PrincipalKind;
    principal_id: string;
    level: Level;
}

interface UserRow {
    id: string;
    email: string;
    name: string;
    password_hash: string;
    is_admin: boolean;
    disabled: boolean;
    created_at: DbDate;
}

interface AgentRow {
    id: string;
    name: string;
    description: string;
    disabled: boolean;
    created_at: DbDate;
}

interface GroupRow {
    id: string;
    name: string;
    description: string;
    is_everyone: boolean;
}

interface TokenRow {
    id: string;
    agent_id: string;
    name: string;
    prefix: string;
    space_ids: unknown;
    page_ids: unknown;
    max_level: Level;
    tools: unknown;
    expires_at: DbDate | null;
    revoked_at: DbDate | null;
    last_used_at: DbDate | null;
    created_at: DbDate;
}

interface AuditRow {
    id: number | string;
    ts: DbDate;
    actor_type: string;
    actor_id: string | null;
    token_id: string | null;
    action: string;
    resource_type: string | null;
    resource_id: string | null;
    detail: unknown;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const toMs = (v: DbDate): number => (v instanceof Date ? v.getTime() : new Date(v).getTime());
const toIso = (v: DbDate): string => new Date(toMs(v)).toISOString();
const toIsoOrNull = (v: DbDate | null): string | null => (v === null ? null : toIso(v));

function asStringList(v: unknown): string[] {
    const arr = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(arr) ? arr.map(String) : [];
}

function asNullableList(v: unknown): string[] | null {
    return v === null || v === undefined ? null : asStringList(v);
}

function asObject(v: unknown): Record<string, unknown> {
    const obj = typeof v === "string" ? JSON.parse(v) : v;
    return obj && typeof obj === "object" ? (obj as Record<string, unknown>) : {};
}

function clampLimit(v: number | undefined, fallback: number, max: number): number {
    if (v === undefined || !Number.isFinite(v)) return fallback;
    return Math.min(Math.max(1, Math.floor(v)), max);
}

function requireText(v: unknown, field: string): string {
    const text = typeof v === "string" ? v.trim() : "";
    if (!text) throw badRequest(`Поле «${field}» не може бути порожнім`);
    return text;
}

/** Longest quoted text a comment keeps. */
export const ANCHOR_QUOTE_MAX = 300;
const ANCHOR_BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The quoted text as it is stored, the same for every client: line breaks and tabs become spaces, other control characters
 * are dropped, runs of spaces collapse and the ends are trimmed. The stored quote stays one line, so it cannot forge lines
 * in what an agent reads.
 */
export function cleanAnchorQuote(text: string): string {
    return text
        .replace(/[\r\n\t\v\f\p{Zl}\p{Zp}]+/gu, " ")
        .replace(/\p{Cc}/gu, "")
        .replace(/ {2,}/g, " ")
        .trim();
}

/** An anchor checked and cleaned: the block id is a short token, the quote 1-300 characters after cleaning. */
function requireAnchor(anchor: CommentAnchor): CommentAnchor {
    // null is a quote without a block (agents); anything else that is not a short token is refused, undefined included.
    const { blockId } = anchor;
    if (blockId !== null && (typeof blockId !== "string" || !ANCHOR_BLOCK_ID.test(blockId))) {
        throw badRequest("Некоректний блок прив'язки коментаря");
    }
    const quote = cleanAnchorQuote(typeof anchor.quote === "string" ? anchor.quote : "");
    const length = Array.from(quote).length;
    if (length < 1 || length > ANCHOR_QUOTE_MAX) throw badRequest(`Цитата має містити від 1 до ${ANCHOR_QUOTE_MAX} символів`);
    return { blockId, quote };
}

/** Line breaks and control characters (Unicode Cc), and line and paragraph separators (Zl, Zp): none stays in a page title. */
const TITLE_BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

/**
 * A page title is one line of text: each run of line breaks and control characters becomes one space, and outer whitespace
 * is trimmed. The MCP tools print titles on one output line, so a break kept in a title could forge metadata lines (the
 * level, the version) in what an agent reads. Collapsing, not refusing, keeps every client that sends a title working.
 */
function oneLineTitle(text: string): string {
    return text.replace(TITLE_BREAKS, " ").trim();
}

function requireTitle(v: unknown, field: string): string {
    return requireText(typeof v === "string" ? oneLineTitle(v) : v, field);
}

function checkInt(v: unknown, field: string): number {
    if (!Number.isInteger(v)) throw badRequest(`Поле «${field}» має бути цілим числом`);
    return v as number;
}

function checkInterval(v: unknown): number | null {
    if (v === null || v === undefined) return null;
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_REVIEW_DAYS) {
        throw badRequest(`Строк перегляду має бути цілим числом від 1 до ${MAX_REVIEW_DAYS} ${pluralUk(MAX_REVIEW_DAYS, "день", "дні", "днів")}`);
    }
    return v as number;
}

function checkStatus(v: unknown): "draft" | "published" {
    if (v !== "draft" && v !== "published") throw badRequest("Статус має бути «чернетка» або «опубліковано»");
    return v;
}

/** Password rules of security.passwordMinLength and security.passwordRequireMixed. They apply to new and changed passwords. */
function checkPassword(db: Db, v: unknown): string {
    const settings = settingsFor(db);
    const minLength = settings.get("security.passwordMinLength");
    if (typeof v !== "string" || v.length < minLength) throw badRequest(`Пароль має містити щонайменше ${minLength} ${pluralUk(minLength, "символ", "символи", "символів")}`);
    if (settings.get("security.passwordRequireMixed") && !(/\p{L}/u.test(v) && /\d/.test(v))) {
        throw badRequest("Пароль має містити літери і цифри");
    }
    return v;
}

/**
 * Expiry of a new agent token under security.agentTokenMaxDays. Without a date the token gets the longest term the
 * workspace allows, so no token is created without an end. A date past that term is refused.
 */
function tokenExpiry(db: Db, requested: string | null): string {
    const maxDays = settingsFor(db).get("security.agentTokenMaxDays");
    const latest = Date.now() + maxDays * DAY_MS;
    if (requested === null) return new Date(latest).toISOString();
    if (Number.isNaN(Date.parse(requested))) throw badRequest("Некоректна дата закінчення");
    // A token that is already expired could never authenticate: refuse it at creation.
    if (Date.parse(requested) <= Date.now()) throw badRequest("Дата закінчення має бути в майбутньому");
    if (Date.parse(requested) > latest) throw badRequest(`Строк дії токена не може перевищувати ${maxDays} ${pluralUk(maxDays, "день", "дні", "днів")}`);
    return requested;
}

/**
 * Tags: strings only, NFC-normalized and trimmed, empty ones dropped, duplicates removed case-insensitively
 * (the first spelling wins). A tag longer than MAX_TAG_CHARS is refused rather than cut.
 */
function normalizeTags(v: unknown): string[] {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw badRequest("Мітки мають бути списком рядків");
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of v) {
        if (typeof item !== "string") throw badRequest("Кожна мітка має бути рядком");
        const tag = item.normalize("NFC").trim();
        if (!tag) continue;
        if ([...tag].length > MAX_TAG_CHARS) throw badRequest(`Мітка довша за ${MAX_TAG_CHARS} символів`);
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
    }
    return out;
}

function changedKeys(input: object): string[] {
    return Object.entries(input)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key);
}

function assertWorkspaceAdmin(a: Actor): void {
    if (a.type !== "user" || !a.isAdmin) throw forbidden();
}

const byOf = (a: Actor): Author => ({ type: a.type, id: a.id });
const isAuthor = (a: Actor, r: { author_type: string; author_id: string | null }): boolean =>
    r.author_type === a.type && r.author_id === a.id;
const authorOf = (r: { author_type: string; author_id: string | null }): Author => ({ type: r.author_type === "agent" ? "agent" : "user", id: r.author_id ?? "" });

/** Review interval deadline in epoch ms: (verified_at ?? updated_at) + interval. Null without interval. */
function reviewDueMs(row: Pick<PageRow, "review_interval_days" | "verified_at" | "updated_at">): number | null {
    if (row.review_interval_days == null) return null;
    return toMs(row.verified_at ?? row.updated_at) + row.review_interval_days * DAY_MS;
}

/** One file-system path segment from a page title: no separators, no control characters, never "." or "..". */
function sanitizeSegment(segment: string): string {
    const clean = segment.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim();
    if (clean === "") return "untitled";
    if (/^\.+$/.test(clean)) return "-";
    return clean;
}

/**
 * Replaces every `[text](url)` and `![text](url)` by its text, in one left-to-right pass. Equivalent to the regex
 * /!?\[([^\]]*)\]\([^)]*\)/g, but linear: the regex retried from every "[" and rescanned to the end each time.
 */
function stripLinks(s: string): string {
    let out = "";
    let last = 0;
    let i = s.indexOf("[");
    while (i !== -1) {
        const close = s.indexOf("]", i + 1);
        if (close === -1) break; // no "]" left: no later "[" can form a link either
        if (s[close + 1] === "(") {
            const end = s.indexOf(")", close + 2);
            if (end === -1) break; // no ")" left: the same holds for every later link
            const start = i > last && s[i - 1] === "!" ? i - 1 : i;
            out += s.slice(last, start) + s.slice(i + 1, close);
            last = end + 1;
            i = s.indexOf("[", last);
        } else {
            // Every "[" before `close` shares this "]" and fails the same way: resume after it.
            i = s.indexOf("[", close + 1);
        }
    }
    return out + s.slice(last);
}

/**
 * Export path of a page from its sanitized trail (ancestors' titles, then its own). Each segment is capped; a trail
 * longer than MAX_EXPORT_TRAIL_CHARS keeps the top level, a "~" for the levels in between, and the nearest levels, so
 * a deep tree does not produce paths that grow with depth squared.
 */
function exportTrail(segments: string[]): string {
    const capped = segments.map((seg) => [...seg].slice(0, MAX_EXPORT_SEGMENT_CHARS).join(""));
    const joined = capped.join("/");
    if (joined.length <= MAX_EXPORT_TRAIL_CHARS || capped.length < 3) return joined;
    const head = capped[0];
    const budget = MAX_EXPORT_TRAIL_CHARS - head.length - 4; // room for "/~/" plus separators
    const tail: string[] = [];
    let used = 0;
    for (let k = capped.length - 1; k >= 1; k--) {
        if (used + capped[k].length + 1 > budget && tail.length > 0) break;
        tail.unshift(capped[k]);
        used += capped[k].length + 1;
    }
    return [head, "~", ...tail].join("/");
}

/** Plain text of Markdown for snippets. Linear in the input size. */
export function stripMarkdown(md: string): string {
    return stripLinks(plainTags(md))
        .replace(/[#*`>[\]()_]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}


/**
 * Line diff as DiffLine[] (computed on a worker when the texts are large, see text-ops.ts).
 * Texts whose difference cannot be computed within the cap are refused with 422.
 */
async function toDiffLines(before: string, after: string): Promise<DiffLine[]> {
    const lines = await lineDiffAsync(before, after);
    if (lines === null) throw new AppError(422, "diff_too_large", "Зміни завеликі для порівняння");
    return lines;
}

/** Synchronous, in-process three-way merge (the tests call it directly). The services use mergeTextsAsync. */
export { mergeTexts as mergeProposal } from "./text-ops.js";

/** Tiny WHERE builder: `add("col = ?", value)` appends a positional parameter. */
class Where {
    private readonly parts: string[] = [];
    readonly params: unknown[] = [];

    add(cond: string, value: unknown): void {
        this.params.push(value);
        this.parts.push(cond.split("?").join(`$${this.params.length}`));
    }

    get sql(): string {
        return this.parts.length ? `WHERE ${this.parts.join(" AND ")}` : "";
    }
}

// ---------------------------------------------------------------------------
// Request scope: names, per-space access, audit
// ---------------------------------------------------------------------------

const PRINCIPAL_TABLE: Record<PrincipalKind, string> = { user: "users", agent: "agents", group: "groups" };

/** Resolves ids to display names; one lookup per (kind, id) per request. Unknown -> "—". */
class Names {
    private readonly cache = new Map<string, string>();

    constructor(private readonly db: Db) {}

    async name(kind: PrincipalKind, id: string | null): Promise<string> {
        if (!id) return "—";
        const key = `${kind}:${id}`;
        const hit = this.cache.get(key);
        if (hit !== undefined) return hit;
        const row = await this.db.one<{ name: string }>(`SELECT name FROM ${PRINCIPAL_TABLE[kind]} WHERE id = $1`, [id]);
        const name = row?.name ?? "—";
        this.cache.set(key, name);
        return name;
    }

    async ref(type: string, id: string | null): Promise<ActorRef> {
        const kind: "user" | "agent" = type === "agent" ? "agent" : "user";
        return { type: kind, id, name: await this.name(kind, id) };
    }

    /** Loads every not-yet-cached name of the given refs with one query per kind, so a list does not look up row by row. */
    async prefetchRefs(refs: { type: string; id: string | null }[]): Promise<void> {
        const byKind: Record<"user" | "agent", Set<string>> = { user: new Set(), agent: new Set() };
        for (const r of refs) {
            if (!r.id) continue;
            const kind: "user" | "agent" = r.type === "agent" ? "agent" : "user";
            if (!this.cache.has(`${kind}:${r.id}`)) byKind[kind].add(r.id);
        }
        for (const kind of ["user", "agent"] as const) {
            const ids = [...byKind[kind]];
            if (ids.length === 0) continue;
            const rows = await this.db.query<{ id: string; name: string }>(
                `SELECT id, name FROM ${PRINCIPAL_TABLE[kind]} WHERE id = ANY($1::text[])`,
                [ids],
            );
            const found = new Map(rows.map((r) => [r.id, r.name]));
            for (const id of ids) this.cache.set(`${kind}:${id}`, found.get(id) ?? "—");
        }
    }
}

/** Page columns the access view needs. The body is never part of it: a space view must not read every page's text. */
type PageMeta = Pick<PageRow, "id" | "space_id" | "space_key" | "parent_id" | "title" | "icon" | "status" | "position" | "review_interval_days" | "verified_at" | "updated_at">;

interface SpaceView {
    row: SpaceRow;
    /** The actor's level on the space root (spaceLevel). */
    level: Level;
    /** Level per non-deleted page of the space (spaceAccessMap). */
    levels: Map<string, Level>;
    /** Non-deleted pages of the space, without their bodies. */
    pages: Map<string, PageMeta>;
    /** Number of pages the actor can read. */
    readable: number;
}

/** What a single page's DTO needs: levels and the titles and parents of its ancestors (a chain, not the whole space). */
interface PageView {
    pages: Map<string, Pick<PageMeta, "id" | "parent_id" | "title">>;
    levels: Map<string, Level>;
}

const isVisible = (v: SpaceView): boolean => atLeast(v.level, "read") || v.readable > 0;

/** Caches one SpaceView per space for the lifetime of a request. */
class Access {
    private readonly views = new Map<string, Promise<SpaceView | undefined>>();
    private readonly levelViews = new Map<string, Promise<SpaceAccess | undefined>>();
    private readonly pageViews = new Map<string, Promise<PageView | undefined>>();
    private tokenLive?: Promise<boolean>;

    constructor(
        private readonly db: Db,
        private readonly actor: Actor,
    ) {}

    view(spaceId: string): Promise<SpaceView | undefined> {
        let hit = this.views.get(spaceId);
        if (!hit) {
            hit = this.load(spaceId);
            this.views.set(spaceId, hit);
        }
        return hit;
    }

    /**
     * Root level and page levels of a space, without the page rows: for listings that need access only. Memoized per
     * request. Undefined for an archived or implausible space, or a dead agent token.
     */
    levels(spaceId: string): Promise<SpaceAccess | undefined> {
        let hit = this.levelViews.get(spaceId);
        if (!hit) {
            hit = this.loadLevels(spaceId);
            this.levelViews.set(spaceId, hit);
        }
        return hit;
    }

    private async loadLevels(spaceId: string): Promise<SpaceAccess | undefined> {
        if (!plausibleId(spaceId) || !(await this.isTokenLive())) return undefined;
        const acc = await spaceAccess(this.db, this.actor, spaceId);
        return acc.archived ? undefined : acc;
    }

    /**
     * Loads the access of several spaces in one pass (one access-version check), for a list that touches many spaces.
     * Spaces already loaded are left alone. Results land in the same memo that levels() reads.
     */
    async prefetchLevels(spaceIds: string[]): Promise<void> {
        const need = [...new Set(spaceIds)].filter((id) => plausibleId(id) && !this.levelViews.has(id));
        if (need.length === 0 || !(await this.isTokenLive())) return;
        const maps = await spacesAccessBatch(this.db, this.actor, need);
        for (const id of need) {
            const acc = maps.get(id);
            this.levelViews.set(id, Promise.resolve(acc && !acc.archived ? acc : undefined));
        }
    }

    /** Whether the actor is still valid right now (an agent token may have been revoked since authentication). */
    alive(): Promise<boolean> {
        return this.isTokenLive();
    }

    /** Access for one page and its ancestors only: O(depth) rows, not the whole space. */
    pageView(pageId: string, spaceId?: string): Promise<PageView | undefined> {
        let hit = this.pageViews.get(pageId);
        if (!hit) {
            hit = this.loadPageView(pageId, spaceId);
            this.pageViews.set(pageId, hit);
        }
        return hit;
    }

    private async loadPageView(pageId: string, spaceId?: string): Promise<PageView | undefined> {
        if (!plausibleId(pageId) || !(await this.isTokenLive())) return undefined;
        const chain = await pageChainLevels(this.db, this.actor, pageId, spaceId);
        if (!chain) return undefined;
        return {
            pages: new Map(chain.nodes.map((n) => [n.id, { id: n.id, parent_id: n.parent_id, title: n.title }])),
            levels: chain.levels,
        };
    }

    /**
     * An agent actor is only as valid as its token at this moment: a token revoked, expired or disabled-agent after
     * the request authenticated must stop working in the service layer too. Checked once per request.
     */
    private isTokenLive(): Promise<boolean> {
        if (this.actor.type !== "agent" || !this.actor.token) return Promise.resolve(true);
        // Switching agents off (security.agentsEnabled) stops an agent that is already inside a request too.
        if (!agentsEnabled(this.db)) return Promise.resolve(false);
        this.tokenLive ??= this.db
            .one(
                `SELECT 1 AS ok FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
                 WHERE t.id = $1 AND t.revoked_at IS NULL AND NOT a.disabled
                   AND (t.expires_at IS NULL OR t.expires_at > now())`,
                [this.actor.token.id],
            )
            .then((row) => row !== undefined);
        return this.tokenLive;
    }

    private async load(spaceId: string): Promise<SpaceView | undefined> {
        if (!(await this.isTokenLive())) return undefined;
        if (!plausibleId(spaceId)) return undefined;
        const row = await this.db.one<SpaceRow>("SELECT * FROM spaces WHERE id = $1 AND archived_at IS NULL", [spaceId]);
        if (!row) return undefined;
        const acc = await spaceAccess(this.db, this.actor, spaceId);
        if (acc.archived) return undefined;
        const { level, levels } = acc;
        const rows = await this.db.query<PageMeta>(
            `SELECT p.id, p.space_id, p.parent_id, p.title, p.icon, p.status, p.position, p.review_interval_days,
                    p.verified_at, p.updated_at, s.key AS space_key
             FROM pages p JOIN spaces s ON s.id = p.space_id
             WHERE p.space_id = $1 AND p.deleted_at IS NULL`,
            [spaceId],
        );
        const pages = new Map(rows.map((r) => [r.id, r]));
        const readable = [...levels.values()].filter((l) => atLeast(l, "read")).length;
        return { row, level, levels, pages, readable };
    }
}

interface Scope {
    db: Db;
    actor: Actor;
    names: Names;
    access: Access;
}

function scope(db: Db, actor: Actor): Scope {
    return { db, actor, names: new Names(db), access: new Access(db, actor) };
}

export async function audit(
    db: Db,
    actor: Actor,
    action: string,
    resourceType: string | null,
    resourceId: string | null,
    detail: Record<string, unknown> = {},
): Promise<void> {
    await db.query(
        `INSERT INTO audit_log (actor_type, actor_id, token_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
            actor.type,
            actor.id,
            actor.type === "agent" ? (actor.token?.id ?? null) : null,
            action,
            resourceType,
            resourceId,
            JSON.stringify(detail),
        ],
    );
}

// ---------------------------------------------------------------------------
// Space and page access guards
// ---------------------------------------------------------------------------

/** Space must be visible to the actor (else 404). `need` additionally requires that level on the space root. */
async function spaceFor(s: Scope, spaceId: string, need?: Level): Promise<SpaceView> {
    const view = await s.access.view(spaceId);
    if (!view || !isVisible(view)) throw notFound("Простір не знайдено");
    if (need && !atLeast(view.level, need)) throw forbidden();
    return view;
}

// Пошукові вектори й основи слів не входять у DTO сторінки.
const PAGE_SQL = `SELECT p.id, p.space_id, s.key AS space_key, p.parent_id, p.title, p.content_md,
    p.version, p.position, p.icon, p.cover, p.status, p.owner_id, p.tags, p.review_interval_days,
    p.verified_at, p.verified_by, p.created_by_type, p.created_by_id, p.updated_by_type,
    p.updated_by_id, p.created_at, p.updated_at, p.deleted_at FROM pages p JOIN spaces s ON s.id = p.space_id`;

async function requireReadablePage(s: Scope, id: string) {
    // Списки коментарів, вкладень та історія не показують заголовки предків.
    if (!plausibleId(id) || !(await s.access.alive())) throw notFound("Сторінку не знайдено");
    const view = await pageChainLevels(s.db, s.actor, id, undefined, false);
    if (!view || !atLeast(view.levels.get(id) ?? "none", "read")) throw notFound("Сторінку не знайдено");
}

/** Ids are opaque strings from the URL: anything implausible is simply "not found", never a database error. */
const plausibleId = (id: unknown): id is string =>
    typeof id === "string" && id.length > 0 && id.length <= MAX_ID_CHARS && !id.includes("\u0000");

async function loadPageRow(db: Db, id: string): Promise<PageRow | undefined> {
    if (!plausibleId(id)) return undefined;
    return db.one<PageRow>(`${PAGE_SQL} WHERE p.id = $1 AND p.deleted_at IS NULL AND s.archived_at IS NULL`, [id]);
}

/** Loads a page the actor can read (else 404) and requires `need` on it (else 403). */
async function readPage(s: Scope, id: string, need: Level = "read"): Promise<{ row: PageRow; view: PageView; level: Level }> {
    const row = await loadPageRow(s.db, id);
    if (!row) throw notFound("Сторінку не знайдено");
    const view = await s.access.pageView(row.id, row.space_id);
    const level = view?.levels.get(id) ?? "none";
    if (!view || !atLeast(level, "read")) throw notFound("Сторінку не знайдено");
    if (!atLeast(level, need)) throw forbidden();
    return { row, view, level };
}

/** Row lock for writes inside a transaction. `t` must be the transaction handle. */
async function lockPage(t: Db, id: string): Promise<PageRow> {
    const row = await t.one<PageRow>(`${PAGE_SQL} WHERE p.id = $1 AND p.deleted_at IS NULL FOR UPDATE OF p`, [id]);
    if (!row) throw notFound("Сторінку не знайдено");
    return row;
}

/**
 * Serializes every tree change in one space. Called first inside a write transaction: creates, moves, deletes, restores
 * and purges wait for each other, so positions are allocated against committed siblings and a delete's subtree
 * snapshot cannot miss a child that a concurrent create just added.
 */
export async function lockSpaceTree(t: Db, spaceId: string): Promise<void> {
    // NO KEY UPDATE серіалізує зміни дерева, але не блокує KEY SHARE зовнішнього ключа Studio.
    await t.one("SELECT id FROM spaces WHERE id = $1 FOR NO KEY UPDATE", [spaceId]);
}

/**
 * Locks a parent for a child insert or move, inside the transaction, and proves it is still live in the same
 * space. Must run after lockSpaceTree. A parent deleted in the meantime is a 404, never a live child under it.
 */
async function lockLiveParent(t: Db, spaceId: string, parentId: string): Promise<void> {
    const parent = await t.one<{ space_id: string }>(
        "SELECT space_id FROM pages WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        [parentId],
    );
    if (!parent) throw notFound("Батьківську сторінку не знайдено");
    if (parent.space_id !== spaceId) throw badRequest("Батьківська сторінка належить іншому простору");
}

interface NewPagePlace {
    level: Level;
    /** What the new page inherits its access from, the nearest first: its parent, the pages above it, the space. */
    path: string[];
}

/** Where a new page goes, once the actor may edit its parent there, or the space itself for a top-level page. */
async function placeForNewPage(s: Scope, spaceId: string, parentId: string | null): Promise<NewPagePlace> {
    if (!parentId) return { level: (await spaceFor(s, spaceId, "edit")).level, path: [spaceId] };
    const parent = await readPage(s, parentId, "edit");
    if (parent.row.space_id !== spaceId) throw badRequest("Батьківська сторінка належить іншому простору");
    return { level: parent.level, path: accessPath(parent.view, parent.row) };
}

/** The page, the pages above it and their space: the resources whose permissions decide on the page, the nearest first. */
function accessPath(view: PageView, row: Pick<PageRow, "id" | "space_id">): string[] {
    const path = new Set<string>();
    for (let id: string | null | undefined = row.id; id && !path.has(id); id = view.pages.get(id)?.parent_id) path.add(id);
    return [...path, row.space_id];
}

async function nextPosition(db: Db, spaceId: string, parentId: string | null): Promise<number> {
    const row = await db.one<{ p: number }>(
        `SELECT COALESCE(MAX(position), -1) + 1 AS p FROM pages
         WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2::text AND deleted_at IS NULL`,
        [spaceId, parentId],
    );
    return Number(row?.p ?? 0);
}

/**
 * True when `ancestorId` is `nodeId` itself or one of its ancestors. The walk has no depth cap, so a legal move under a
 * deep page works. UNION (not UNION ALL) drops rows already seen, so a parent loop in the data ends the walk.
 */
async function isAncestorOrSelf(db: Db, ancestorId: string, nodeId: string): Promise<boolean> {
    const row = await db.one<{ ok: number }>(
        `WITH RECURSIVE up(id, parent_id) AS (
             SELECT id, parent_id FROM pages WHERE id = $1
             UNION
             SELECT p.id, p.parent_id FROM pages p JOIN up ON p.id = up.parent_id
         )
         SELECT 1 AS ok FROM up WHERE id = $2 LIMIT 1`,
        [nodeId, ancestorId],
    );
    return row !== undefined;
}

/** The page and every live descendant, walked over a snapshot of the space's live pages. */
function subtreeIds(live: { id: string; parent_id: string | null }[], rootId: string): string[] {
    const children = new Map<string, string[]>();
    for (const p of live) {
        if (!p.parent_id) continue;
        const list = children.get(p.parent_id) ?? [];
        list.push(p.id);
        children.set(p.parent_id, list);
    }
    const out: string[] = [];
    const seen = new Set<string>([rootId]);
    const queue = [rootId];
    while (queue.length) {
        const cur = queue.shift() as string;
        out.push(cur);
        for (const child of children.get(cur) ?? []) {
            if (!seen.has(child)) {
                seen.add(child);
                queue.push(child);
            }
        }
    }
    return out;
}

/** A page and the pages below it as the actor sees them in the tree: a page under one they cannot read is not shown there. */
async function readableBranch(s: Scope, root: PageRow): Promise<string[]> {
    const { pages, levels } = await spaceFor(s, root.space_id);
    return subtreeIds(sortPages(pages).filter((page) => atLeast(levels.get(page.id) ?? "none", "read")), root.id);
}

/**
 * Denials of the copied pages stay on their copies, so copying never opens a page to those it was closed to. The first copy
 * also gets those its page inherits, unless they hold in its new place as well. Permissions that widen access stay
 * behind: giving them takes an admin. The copier keeps the level of the new place on every copy with a denial.
 */
async function copyDenials(t: Db, a: Actor, pageIds: ReadonlyMap<string, string>, sourcePath: readonly string[], place: NewPagePlace): Promise<void> {
    const grants = await t.query<AccessGrant>(
        "SELECT resource_type, resource_id, principal_type, principal_id, level FROM grants WHERE resource_id = ANY($1::text[])",
        [[...pageIds.keys(), ...sourcePath, ...place.path]],
    );
    const rootId = sourcePath[0];
    const isCopier = (grant: (typeof grants)[number]) => grant.principal_type === a.type && grant.principal_id === a.id;
    const denials = new Map<string, typeof grants>();
    for (const pageId of pageIds.keys()) {
        if (pageId !== rootId) denials.set(pageId, grants.filter((grant) => grant.resource_id === pageId));
    }
    // The nearest rule for a principal hides the ones above it.
    const nearest = new Map<string, (typeof grants)[number]>();
    for (const id of sourcePath) {
        for (const grant of grants.filter((item) => item.resource_id === id)) {
            const principal = `${grant.principal_type}:${grant.principal_id}`;
            if (!nearest.has(principal)) nearest.set(principal, grant);
        }
    }
    const denied = [...nearest.values()].filter((grant) => grant.level === "none");
    const shared = denied.filter((grant) => place.path.includes(grant.resource_id));
    const own = denied.filter((grant) => !place.path.includes(grant.resource_id));
    if (shared.length) {
        const extra = grants.filter((g) => g.level !== "none" && place.path.includes(g.resource_id) && !sourcePath.includes(g.resource_id));
        // Групові правила мають діяти і після зміни складу груп. Не фіксуємо список їхніх учасників у копії.
        const groups = extra.filter((g) => g.principal_type === "group");
        for (const group of groups) {
            const previous = nearest.get("group:" + group.principal_id);
            for (const rule of shared) {
                // Повторний дозвіл команді, що вже має ближче правило на джерелі, нічого не відкриває.
                if (rule.principal_type === "group" && previous && previous.level !== "none"
                    && sourcePath.indexOf(previous.resource_id) < sourcePath.indexOf(rule.resource_id)) continue;
                const everyone = rule.principal_type === "group" && rule.principal_id === "everyone";
                own.push(everyone ? { ...group, level: "none" } : rule);
            }
        }
        own.push(...await reopenedDenials(t, grants, sourcePath, place.path, extra));
    }
    const unique = new Map(own.map((g) => [g.principal_type + ":" + g.principal_id, g]));
    denials.set(rootId, [...unique.values()]);

    // A workspace admin needs no grant, and must not keep the admin level on the page after losing that role.
    const copierLevel = a.type === "user" && a.isAdmin ? "edit" : place.level;
    for (const [pageId, own] of denials) {
        const kept = own.filter((grant) => grant.level === "none" && !isCopier(grant));
        if (kept.length === 0) continue;
        for (const grant of [...kept, { principal_type: a.type, principal_id: a.id, level: copierLevel }]) {
            await t.query("INSERT INTO grants (id, resource_type, resource_id, principal_type, principal_id, level) VALUES ($1, 'page', $2, $3, $4, $5)", [newId(), pageIds.get(pageId), grant.principal_type, grant.principal_id, grant.level]);
        }
    }
}

async function reopenedDenials(t: Db, grants: AccessGrant[], source: readonly string[], destination: readonly string[], extra: AccessGrant[]): Promise<AccessGrant[]> {
    // Для персонального дозволу порівнюємо права саме цього отримувача, включно з його групами.
    const candidates = new Map<string, Principals>();
    for (const { principal_type: type, principal_id: id } of extra) {
        if (type !== "group") candidates.set(type + ":" + id, { direct: { type, id }, groups: new Set(type === "user" ? ["everyone"] : []) });
    }
    if (!candidates.size) return [];
    const byResource = new Map<string, AccessGrant[]>();
    for (const g of grants) {
        const list = byResource.get(g.resource_id) ?? [];
        list.push(g);
        byResource.set(g.resource_id, list);
    }
    const memberships = await t.query<{ member_type: string; member_id: string; group_id: string }>(
        "SELECT member_type, member_id, group_id FROM group_members WHERE member_id = ANY($1::text[])",
        [[...candidates.values()].map((p) => p.direct.id)]);
    for (const m of memberships) candidates.get(m.member_type + ":" + m.member_id)?.groups.add(m.group_id);
    const result: AccessGrant[] = [];
    for (const p of candidates.values()) {
        if (explicitLevel(source, byResource, p) !== "none" || explicitLevel(destination, byResource, p) === "none") continue;
        result.push({ resource_type: "page", resource_id: source[0], principal_type: p.direct.type, principal_id: p.direct.id, level: "none" });
    }
    return result;
}

/** The actor must be admin on every page of a branch that goes to the trash or comes back, not only on its root. */
function isBranchAdmin(levels: ReadonlyMap<string, Level>, branch: readonly string[]): boolean {
    return branch.every((id) => atLeast(levels.get(id) ?? "none", "admin"));
}

interface TrashRow {
    id: string;
    parent_id: string | null;
    title: string;
    icon: string;
    deleted_at: DbDate;
    /** deleted_at in full precision, which a Date does not keep: one deletion stamps all its pages with the same moment. */
    batch: string;
    actor_type: string | null;
    actor_id: string | null;
}

interface Deletion {
    root: TrashRow;
    /** The root and every page that was deleted together with it. */
    pageIds: string[];
    parentDeleted: boolean;
}

/**
 * Deletions of a space the actor may undo, latest first. A page deleted on its own before its parent is a deletion of its
 * own. The audit row of a deletion is written in the same transaction, so it has the same time.
 */
async function deletionsOf(db: Db, a: Actor, spaceId: string): Promise<Deletion[]> {
    const rows = await db.query<TrashRow>(
        `SELECT p.id, p.parent_id, p.title, p.icon, p.deleted_at, p.deleted_at::text AS batch, l.actor_type, l.actor_id
         FROM pages p LEFT JOIN audit_log l ON l.ts = p.deleted_at AND l.action = 'page.delete' AND l.resource_id = p.id
         WHERE p.space_id = $1 AND p.deleted_at IS NOT NULL ORDER BY p.deleted_at DESC, p.title, p.id`,
        [spaceId],
    );
    const { levels } = await spaceAccessWithTrash(db, a, spaceId);
    const batchOf = new Map(rows.map((row) => [row.id, row.batch]));
    const batches = new Map<string, TrashRow[]>();
    for (const row of rows) {
        const batch = batches.get(row.batch);
        if (batch) batch.push(row);
        else batches.set(row.batch, [row]);
    }
    return rows
        .filter((row) => row.parent_id === null || batchOf.get(row.parent_id) !== row.batch)
        .map((root) => ({
            root,
            pageIds: subtreeIds(batches.get(root.batch)!, root.id),
            parentDeleted: root.parent_id !== null && batchOf.has(root.parent_id),
        }))
        .filter((deletion) => isBranchAdmin(levels, deletion.pageIds));
}

/**
 * Renumbers the live siblings of a page so that `pageId` lands at `index` and positions are 0..n-1 without
 * duplicates. The page's own row is updated too. Runs inside the caller's transaction.
 */
async function placeAmongSiblings(t: Db, spaceId: string, parentId: string | null, pageId: string, index: number): Promise<void> {
    const siblings = await t.query<{ id: string }>(
        `SELECT id FROM pages
         WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2::text AND deleted_at IS NULL AND id <> $3
         ORDER BY position, title, id`,
        [spaceId, parentId, pageId],
    );
    const order = siblings.map((r) => r.id);
    order.splice(Math.min(Math.max(0, index), order.length), 0, pageId);
    for (let n = 0; n < order.length; n++) {
        await t.query("UPDATE pages SET position = $2 WHERE id = $1 AND position <> $2", [order[n], n]);
    }
}

/**
 * Engine inputs that evaluate each principal alone (a user or agent with its groups, or a group on its own grants),
 * keyed by "type:id". Memberships of all candidates come in one query.
 */
async function evaluatorsFor(
    t: Db,
    candidates: { type: "user" | "agent" | "group"; id: string }[],
): Promise<Map<string, { actor: Actor; principals: Principals }>> {
    const userIds = [...new Set(candidates.filter((c) => c.type === "user").map((c) => c.id))];
    const agentIds = [...new Set(candidates.filter((c) => c.type === "agent").map((c) => c.id))];
    const memberOf = new Map<string, Set<string>>();
    if (userIds.length || agentIds.length) {
        const rows = await t.query<{ group_id: string; member_type: string; member_id: string }>(
            `SELECT group_id, member_type, member_id FROM group_members
             WHERE (member_type = 'user' AND member_id = ANY($1::text[])) OR (member_type = 'agent' AND member_id = ANY($2::text[]))`,
            [userIds, agentIds],
        );
        for (const r of rows) {
            const key = `${r.member_type}:${r.member_id}`;
            const set = memberOf.get(key) ?? new Set<string>();
            set.add(r.group_id);
            memberOf.set(key, set);
        }
    }
    const out = new Map<string, { actor: Actor; principals: Principals }>();
    for (const c of candidates) {
        const key = `${c.type}:${c.id}`;
        if (out.has(key)) continue;
        if (c.type === "group") {
            // No member is named: the group's own grant decides, and the placeholder id matches no grant.
            const nobody = "\u0000";
            out.set(key, {
                actor: { type: "user", id: nobody, name: "", email: "", isAdmin: false },
                principals: { direct: { type: "user", id: nobody }, groups: new Set([c.id]) },
            });
            continue;
        }
        const groups = new Set(memberOf.get(key) ?? []);
        if (c.type === "user") {
            groups.add(EVERYONE);
            out.set(key, {
                actor: { type: "user", id: c.id, name: "", email: "", isAdmin: false },
                principals: { direct: { type: "user", id: c.id }, groups },
            });
        } else {
            out.set(key, {
                actor: { type: "agent", id: c.id, name: "", token: null },
                principals: { direct: { type: "agent", id: c.id }, groups },
            });
        }
    }
    return out;
}

/**
 * Each live token of the given agents as an evaluation: the token's own scope and cap (with the workspace ceiling, as the
 * token gets when it authenticates) and the agent's groups. A disabled agent, or any agent while agents are switched off,
 * has none. Keyed by agent id.
 */
async function agentTokenEvaluators(t: Db, agentIds: string[]): Promise<Map<string, { actor: Actor; principals: Principals }[]>> {
    const out = new Map<string, { actor: Actor; principals: Principals }[]>();
    if (agentIds.length === 0 || !agentsEnabled(t)) return out;
    const agents = await t.query<{ id: string; name: string; disabled: boolean }>("SELECT id, name, disabled FROM agents WHERE id = ANY($1::text[])", [
        agentIds,
    ]);
    const enabled = new Map(agents.filter((ag) => !ag.disabled).map((ag) => [ag.id, ag]));
    if (enabled.size === 0) return out;
    const tokens = await t.query<TokenRow>(
        `SELECT * FROM agent_tokens WHERE agent_id = ANY($1::text[]) AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())`,
        [[...enabled.keys()]],
    );
    const base = await evaluatorsFor(
        t,
        [...enabled.keys()].map((id) => ({ type: "agent" as const, id })),
    );
    for (const tk of tokens) {
        const agent = enabled.get(tk.agent_id);
        const principals = base.get(`agent:${tk.agent_id}`)?.principals;
        if (!agent || !principals) continue;
        const actor: Actor = {
            type: "agent",
            id: tk.agent_id,
            name: agent.name,
            token: {
                id: tk.id,
                spaceIds: asNullableList(tk.space_ids),
                pageIds: asNullableList(tk.page_ids),
                maxLevel: effectiveTokenLevel(t, tk.max_level),
                tools: asNullableList(tk.tools),
            },
        };
        out.set(tk.agent_id, [...(out.get(tk.agent_id) ?? []), { actor, principals }]);
    }
    return out;
}

/**
 * Keeps the audience of a moved page unchanged. The page inherits its new ancestors' grants, so before the move
 * every principal whose level on the page would RISE is pinned to the level it has now, as an explicit page
 * grant. Principals whose level stays the same or falls are untouched. Runs before the move is written.
 * Returns the number of pinned grants.
 */
async function pinAudienceForMove(t: Db, spaceId: string, pageId: string, newParentId: string | null): Promise<number> {
    const pages = await t.query<PageNode>(
        "SELECT id, parent_id, owner_id, created_by_type, created_by_id FROM pages WHERE space_id = $1 AND deleted_at IS NULL",
        [spaceId],
    );
    const movedPages = pages.map((p) => (p.id === pageId ? { ...p, parent_id: newParentId } : p));
    const grants = await t.query<{
        resource_type: "space" | "page";
        resource_id: string;
        principal_type: "user" | "agent" | "group";
        principal_id: string;
        level: Level;
    }>(
        `SELECT g.* FROM grants g
         WHERE (g.resource_type = 'space' AND g.resource_id = $1)
            OR (g.resource_type = 'page' AND g.resource_id IN (SELECT id FROM pages WHERE space_id = $1))`,
        [spaceId],
    );
    const candidates = new Map<string, { type: "user" | "agent" | "group"; id: string }>();
    for (const g of grants) candidates.set(`${g.principal_type}:${g.principal_id}`, { type: g.principal_type, id: g.principal_id });
    // An agent reaches a group's grants through its membership, so each agent member is a candidate of its own: the
    // group's level alone does not show that the agent's token gains the page.
    const groupIds = [...new Set(grants.filter((g) => g.principal_type === "group").map((g) => g.principal_id))];
    if (groupIds.length) {
        const members = await t.query<{ member_id: string }>(
            "SELECT DISTINCT member_id FROM group_members WHERE member_type = 'agent' AND group_id = ANY($1::text[])",
            [groupIds],
        );
        for (const m of members) candidates.set(`agent:${m.member_id}`, { type: "agent", id: m.member_id });
    }
    const tokenEvals = await agentTokenEvaluators(t, [...candidates.values()].filter((c) => c.type === "agent").map((c) => c.id));
    const evaluators = await evaluatorsFor(t, [...candidates.values()].filter((c) => c.type !== "agent"));
    // The best level a principal gets on the page over the evaluations it stands for: one per live token for an agent.
    const levelOn = (list: { actor: Actor; principals: Principals }[], view: PageNode[]): Level => {
        let best: Level = "none";
        for (const { actor, principals } of list) best = maxLevel(best, computeLevels(actor, view, grants, principals, spaceId).get(pageId) ?? "none");
        return best;
    };

    let pinned = 0;
    for (const c of candidates.values()) {
        const list = c.type === "agent" ? (tokenEvals.get(c.id) ?? []) : [evaluators.get(`${c.type}:${c.id}`)!];
        const before = levelOn(list, pages);
        const after = levelOn(list, movedPages);
        if (rank(after) <= rank(before)) continue;
        await t.query(
            `INSERT INTO grants (id, resource_type, resource_id, principal_type, principal_id, level)
             VALUES ($1, 'page', $2, $3, $4, $5)
             ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO UPDATE SET level = EXCLUDED.level`,
            [newId(), pageId, c.type, c.id, before],
        );
        pinned++;
    }
    return pinned;
}

type TreeRow = Omit<PageMeta, "space_id" | "space_key">;
const comparePages = (x: TreeRow, y: TreeRow) => x.position - y.position || x.title.localeCompare(y.title);
const sortPages = (pages: Map<string, PageMeta>): PageMeta[] => [...pages.values()].sort(comparePages);

/** Readable ancestors of a page, root first. Unreadable ancestors are skipped, never revealed. Walks up to the root. */
function ancestorsOf(view: PageView, row: Pick<PageRow, "id" | "parent_id">): { id: string; title: string }[] {
    const chain: { id: string; title: string }[] = [];
    const seen = new Set<string>([row.id]);
    let cur = row.parent_id;
    while (cur && !seen.has(cur)) {
        seen.add(cur);
        const node = view.pages.get(cur);
        if (!node) break;
        if (atLeast(view.levels.get(cur) ?? "none", "read")) chain.unshift({ id: node.id, title: node.title });
        cur = node.parent_id;
    }
    return chain;
}

async function openProposalCounts(db: Db, pageIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (pageIds.length === 0) return out;
    const placeholders = pageIds.map((_, idx) => `$${idx + 1}`).join(", ");
    const rows = await db.query<{ page_id: string; n: number }>(
        `SELECT page_id, COUNT(*)::int AS n FROM proposals
         WHERE status = 'open' AND page_id IN (${placeholders}) GROUP BY page_id`,
        pageIds,
    );
    for (const r of rows) out.set(r.page_id, Number(r.n));
    return out;
}

// ---------------------------------------------------------------------------
// DTO mappers
// ---------------------------------------------------------------------------

function spaceDto(v: Pick<SpaceView, "row" | "level" | "readable">): SpaceDto {
    return {
        id: v.row.id,
        key: v.row.key,
        name: v.row.name,
        description: v.row.description,
        icon: v.row.icon,
        cover: v.row.cover,
        level: v.level,
        pageCount: v.readable,
    };
}

/**
 * The space as one view shows it: the list fields, its pins the actor can read (in pin order), and its owners. The list
 * never carries these two, so a list of spaces costs no owner query.
 */
async function spaceDetail(s: Scope, view: SpaceView): Promise<SpaceDto> {
    const pinned = pinnedIdsOf(view.row.pinned_page_ids).filter((id) => view.pages.has(id) && atLeast(view.levels.get(id) ?? "none", "read"));
    return { ...spaceDto(view), pinnedPageIds: pinned, owners: await spaceOwners(s.db, view.row.id) };
}

/** The stored pin list as ids: non-strings are dropped, the order is kept, and no more than MAX_PINNED are read. */
function pinnedIdsOf(v: unknown): string[] {
    const arr = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(arr) ? arr.filter((id): id is string => typeof id === "string").slice(0, MAX_PINNED) : [];
}

/** Shape of a pin list in a request: an array of distinct page ids, at most MAX_PINNED. Pages are checked in the space later. */
function checkPinnedShape(v: unknown): string[] {
    if (!Array.isArray(v) || v.some((id) => typeof id !== "string" || id === "" || id.length > MAX_ID_CHARS)) {
        throw badRequest("Закріплені сторінки: список ідентифікаторів сторінок");
    }
    const ids = v as string[];
    if (ids.length > MAX_PINNED) throw badRequest(`Можна закріпити не більше ${MAX_PINNED} сторінок`);
    if (new Set(ids).size !== ids.length) throw badRequest("Одну сторінку можна закріпити лише раз");
    return ids;
}

/** Every pin must be a live page of this space: a page of another space, a deleted one or a missing one is refused. */
async function assertPinnable(t: Db, spaceId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const rows = await t.query<{ id: string }>(
        "SELECT id FROM pages WHERE space_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])",
        [spaceId, ids],
    );
    if (rows.length !== ids.length) throw badRequest("Закріпити можна лише живі сторінки цього простору");
}

/**
 * Who leads a space: the enabled users and agents that hold the admin grant on its root, by name, at most MAX_OWNERS.
 * Groups are not expanded, and no email or other service field is read.
 */
async function spaceOwners(db: Db, spaceId: string): Promise<PrincipalRefDto[]> {
    const rows = await db.query<{ type: "user" | "agent"; id: string; name: string }>(
        `SELECT g.principal_type AS type, g.principal_id AS id, COALESCE(u.name, ag.name) AS name
         FROM grants g
         LEFT JOIN users u ON g.principal_type = 'user' AND u.id = g.principal_id AND NOT u.disabled
         LEFT JOIN agents ag ON g.principal_type = 'agent' AND ag.id = g.principal_id AND NOT ag.disabled
         WHERE g.resource_type = 'space' AND g.resource_id = $1 AND g.level = 'admin'
           AND g.principal_type IN ('user', 'agent') AND COALESCE(u.id, ag.id) IS NOT NULL
         ORDER BY COALESCE(u.name, ag.name), g.principal_id
         LIMIT $2`,
        [spaceId, MAX_OWNERS],
    );
    return rows.map((r) => ({ type: r.type, id: r.id, name: r.name }));
}

/** A person or agent as the showcase names it (an `updatedBy` field); null without an id. Names come from the request's cache. */
async function principalRef(s: Scope, type: string, id: string | null): Promise<PrincipalRefDto | null> {
    if (!id) return null;
    const ref = await s.names.ref(type, id);
    return { type: ref.type, id, name: ref.name };
}

/** A showcase excerpt: the discovery excerpt (plain text, a title heading dropped), cut to START_EXCERPT_CHARS. */
function showcaseExcerpt(markdown: string, title: string): string {
    const chars = [...excerptOf(markdown, title)];
    if (chars.length <= START_EXCERPT_CHARS) return chars.join("");
    return `${chars.slice(0, START_EXCERPT_CHARS - 1).join("").trimEnd()}…`;
}

/**
 * The access a space's showcase reads need: the actor's levels on its pages, from the cached access map (no page rows),
 * and the space's own row. A missing or archived space, or one the actor cannot see, is "not found", the rule of spaceFor.
 * The row is checked here because the access map alone says yes for a workspace admin about any id.
 */
async function spaceVisibleTo(s: Scope, spaceId: string): Promise<{ acc: SpaceAccess; row: { pinned_page_ids: unknown } }> {
    const acc = await s.access.levels(spaceId);
    const row = acc ? await s.db.one<{ pinned_page_ids: unknown }>("SELECT pinned_page_ids FROM spaces WHERE id = $1 AND archived_at IS NULL", [spaceId]) : undefined;
    if (!acc || !row || !(atLeast(acc.level, "read") || [...acc.levels.values()].some((l) => atLeast(l, "read")))) {
        throw notFound("Простір не знайдено");
    }
    return { acc, row };
}

/** DTOs for pages. `viewOf` gives the access view a row is read through (a page chain, or its whole space). */
async function pageDtos(
    s: Scope,
    rows: PageRow[],
    viewOf: (row: PageRow) => Promise<PageView | undefined> = (row) => s.access.view(row.space_id),
): Promise<PageDto[]> {
    const open = await openProposalCounts(s.db, rows.map((r) => r.id));
    await s.names.prefetchRefs(
        rows.flatMap((r) => [
            { type: "user", id: r.owner_id },
            { type: r.created_by_type, id: r.created_by_id },
            { type: r.updated_by_type, id: r.updated_by_id },
        ]),
    );
    const now = Date.now();
    const out: PageDto[] = [];
    for (const row of rows) {
        const view = await viewOf(row);
        if (!view) throw notFound("Сторінку не знайдено");
        const due = reviewDueMs(row);
        // The parent id is shown only when the actor can read the parent; an unreadable parent stays hidden.
        const parentVisible = row.parent_id !== null && atLeast(view.levels.get(row.parent_id) ?? "none", "read");
        out.push({
            id: row.id,
            spaceId: row.space_id,
            spaceKey: row.space_key,
            parentId: parentVisible ? row.parent_id : null,
            title: row.title,
            icon: row.icon,
            cover: row.cover,
            contentMd: row.content_md,
            version: row.version,
            status: row.status,
            tags: asStringList(row.tags),
            owner: row.owner_id ? await s.names.ref("user", row.owner_id) : null,
            reviewIntervalDays: row.review_interval_days,
            verifiedAt: toIsoOrNull(row.verified_at),
            verifiedBy: row.verified_by,
            reviewDueAt: due === null ? null : new Date(due).toISOString(),
            stale: due !== null && due < now,
            createdBy: await s.names.ref(row.created_by_type, row.created_by_id),
            updatedBy: await s.names.ref(row.updated_by_type, row.updated_by_id),
            createdAt: toIso(row.created_at),
            updatedAt: toIso(row.updated_at),
            level: view.levels.get(row.id) ?? "none",
            breadcrumbs: ancestorsOf(view, row),
            openProposals: open.get(row.id) ?? 0,
        });
    }
    return out;
}

async function pageDtoById(db: Db, actor: Actor, id: string): Promise<PageDto> {
    const row = await loadPageRow(db, id);
    if (!row) throw notFound("Сторінку не знайдено");
    const s = scope(db, actor);
    return (await pageDtos(s, [row], () => s.access.pageView(row.id, row.space_id)))[0];
}

async function revisionDto(s: Scope, r: RevisionMeta & { content_md?: string }, withContent: boolean): Promise<RevisionDto> {
    const dto: RevisionDto = {
        id: r.id,
        version: r.version,
        title: r.title,
        message: r.message,
        author: await s.names.ref(r.actor_type, r.actor_id),
        createdAt: toIso(r.created_at),
    };
    if (withContent) dto.contentMd = r.content_md;
    return dto;
}

async function commentDto(s: Scope, r: CommentRow): Promise<CommentDto> {
    return {
        id: r.id,
        pageId: r.page_id,
        body: r.body,
        author: await s.names.ref(r.author_type, r.author_id),
        resolved: r.resolved,
        createdAt: toIso(r.created_at),
        anchor: r.anchor_quote === null ? null : { blockId: r.anchor_block_id, quote: r.anchor_quote },
        parentId: r.parent_id,
        editedAt: r.edited_at && toIso(r.edited_at),
    };
}

async function grantDto(s: Scope, r: GrantRow): Promise<GrantDto> {
    return {
        id: r.id,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        principalType: r.principal_type,
        principalId: r.principal_id,
        principalName: await s.names.name(r.principal_type, r.principal_id),
        level: r.level,
    };
}

function userDto(r: UserRow): UserDto {
    return { id: r.id, email: r.email, name: r.name, isAdmin: r.is_admin, disabled: r.disabled, createdAt: toIso(r.created_at) };
}

function agentDto(r: AgentRow): AgentDto {
    return { id: r.id, name: r.name, description: r.description, disabled: r.disabled, createdAt: toIso(r.created_at) };
}

function tokenDto(r: TokenRow): TokenDto {
    return {
        id: r.id,
        agentId: r.agent_id,
        name: r.name,
        prefix: r.prefix,
        spaceIds: asNullableList(r.space_ids),
        pageIds: asNullableList(r.page_ids),
        maxLevel: r.max_level,
        tools: asNullableList(r.tools),
        expiresAt: toIsoOrNull(r.expires_at),
        revokedAt: toIsoOrNull(r.revoked_at),
        lastUsedAt: toIsoOrNull(r.last_used_at),
        createdAt: toIso(r.created_at),
    };
}

async function auditDto(s: Scope, r: AuditRow): Promise<AuditDto> {
    const actor = await s.names.ref(r.actor_type, r.actor_id);
    return {
        id: Number(r.id),
        ts: toIso(r.ts),
        actorType: r.actor_type,
        actorId: r.actor_id,
        actorName: actor.name,
        tokenId: r.token_id,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        detail: asObject(r.detail),
    };
}

async function loadGroups(db: Db, names: Names, groupId?: string): Promise<GroupDto[]> {
    const groups = groupId
        ? await db.query<GroupRow>("SELECT * FROM groups WHERE id = $1", [groupId])
        : await db.query<GroupRow>("SELECT * FROM groups ORDER BY name");
    const members = await db.query<{ group_id: string; member_type: "user" | "agent"; member_id: string }>(
        `SELECT group_id, member_type, member_id FROM group_members
         ${groupId ? "WHERE group_id = $1" : ""} ORDER BY member_type, member_id`,
        groupId ? [groupId] : [],
    );
    await names.prefetchRefs(members.map((m) => ({ type: m.member_type, id: m.member_id })));
    const byGroup = new Map<string, GroupDto["members"]>();
    for (const m of members) {
        const list = byGroup.get(m.group_id) ?? [];
        list.push({ type: m.member_type, id: m.member_id, name: await names.name(m.member_type, m.member_id) });
        byGroup.set(m.group_id, list);
    }
    return groups.map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        isEveryone: g.is_everyone,
        members: byGroup.get(g.id) ?? [],
    }));
}

// ---------------------------------------------------------------------------
// Row loaders (outside transactions)
// ---------------------------------------------------------------------------

async function userRow(db: Db, id: string): Promise<UserRow> {
    const row = plausibleId(id) ? await db.one<UserRow>("SELECT * FROM users WHERE id = $1", [id]) : undefined;
    if (!row) throw notFound("Користувача не знайдено");
    return row;
}

async function agentRow(db: Db, id: string): Promise<AgentRow> {
    const row = plausibleId(id) ? await db.one<AgentRow>("SELECT * FROM agents WHERE id = $1", [id]) : undefined;
    if (!row) throw notFound("Агента не знайдено");
    return row;
}

async function tokenRow(db: Db, id: string): Promise<TokenRow> {
    const row = plausibleId(id) ? await db.one<TokenRow>("SELECT * FROM agent_tokens WHERE id = $1", [id]) : undefined;
    if (!row) throw notFound("Токен не знайдено");
    return row;
}

async function revisionRow(db: Db, pageId: string, version: number): Promise<RevisionRow> {
    // A version outside the INTEGER column cannot exist: answer 404 instead of a database range error.
    if (!Number.isInteger(version) || version < 1 || version > INT4_MAX) throw notFound("Версію не знайдено");
    const row = await db.one<RevisionRow>("SELECT * FROM revisions WHERE page_id = $1 AND version = $2", [pageId, version]);
    if (!row) throw notFound("Версію не знайдено");
    return row;
}

/** `lock` holds the row until the transaction ends: "FOR KEY SHARE" against its deletion, "FOR UPDATE" against new replies too. */
async function commentRow(db: Db, id: string, lock: "" | "FOR KEY SHARE" | "FOR UPDATE" = ""): Promise<CommentRow> {
    const row = plausibleId(id) ? await db.one<CommentRow>(`SELECT * FROM comments WHERE id = $1 ${lock}`, [id]) : undefined;
    if (!row) throw notFound("Коментар не знайдено");
    return row;
}

async function principalExists(db: Db, kind: PrincipalKind, id: string): Promise<boolean> {
    const row = await db.one(`SELECT 1 AS ok FROM ${PRINCIPAL_TABLE[kind]} WHERE id = $1`, [id]);
    return row !== undefined;
}

/** Actor object for a principal, used by effectiveLevel to evaluate the permission engine as that principal. */
async function actorFor(db: Db, kind: "user" | "agent", id: string): Promise<Actor> {
    if (kind === "user") {
        const u = await userRow(db, id);
        return { type: "user", id: u.id, name: u.name, email: u.email, isAdmin: u.is_admin };
    }
    const ag = await agentRow(db, id);
    return { type: "agent", id: ag.id, name: ag.name, token: null };
}

/**
 * What a principal can do on a resource. A user is evaluated directly. An agent acts through its tokens, so its
 * level is the best of its live tokens, each evaluated with that token's scope and cap (a grant alone overstates it).
 */
async function effectiveFor(
    db: Db,
    kind: "user" | "agent",
    id: string,
    resourceType: "space" | "page",
    resourceId: string,
): Promise<Level> {
    if (kind === "user") {
        const actor = await actorFor(db, "user", id);
        if (resourceType === "space") return spaceLevel(db, actor, resourceId);
        return (await pageLevel(db, actor, resourceId))?.level ?? "none";
    }
    const ag = await agentRow(db, id);
    if (ag.disabled) return "none";
    const tokens = await db.query<TokenRow>(
        `SELECT * FROM agent_tokens WHERE agent_id = $1 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())`,
        [id],
    );
    let best: Level = "none";
    for (const tk of tokens) {
        const actor: Actor = {
            type: "agent",
            id,
            name: ag.name,
            token: {
                id: tk.id,
                spaceIds: asNullableList(tk.space_ids),
                pageIds: asNullableList(tk.page_ids),
                // The same ceiling the token gets when it authenticates (workspace policy included).
                maxLevel: effectiveTokenLevel(db, tk.max_level),
                tools: asNullableList(tk.tools),
            },
        };
        const level = resourceType === "space" ? await spaceLevel(db, actor, resourceId) : ((await pageLevel(db, actor, resourceId))?.level ?? "none");
        best = maxLevel(best, level);
    }
    return best;
}

// ---------------------------------------------------------------------------
// Write helpers (take the transaction handle `t`)
// ---------------------------------------------------------------------------

interface PageFields {
    title: string;
    contentMd: string;
    status: "draft" | "published";
    tags: string[];
    reviewIntervalDays: number | null;
    ownerId: string | null;
}

const fieldsOf = (row: PageRow): PageFields => ({
    title: row.title,
    contentMd: row.content_md,
    status: row.status,
    tags: asStringList(row.tags),
    reviewIntervalDays: row.review_interval_days,
    ownerId: row.owner_id,
});

/** A page as notifications see it, with the fields about to be written when they are given. */
const pageOf = (row: PageRow, fields: PageFields = fieldsOf(row)): NoticePage => ({ id: row.id, spaceId: row.space_id, status: fields.status, title: fields.title, contentMd: fields.contentMd });

async function insertRevision(
    t: Db,
    pageId: string,
    version: number,
    title: string,
    contentMd: string,
    message: string,
    by: Author,
): Promise<void> {
    await t.query(
        `INSERT INTO revisions (id, page_id, version, title, content_md, message, actor_type, actor_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [newId(), pageId, version, title, contentMd, message, by.type, by.id],
    );
    await syncLinks(t,pageId,contentMd,version === 1);
}

/** Bumps the version, stores the new state and its revision. Returns the new version number. */
async function writeVersion(t: Db, root: Db, page: PageRow, f: PageFields, by: Author, message: string): Promise<number> {
    const version = page.version + 1;
    // A verified page whose text changed must be verified again.
    const textChanged = f.title !== page.title || f.contentMd !== page.content_md;
    await t.query(
        `UPDATE pages SET title = $2, content_md = $3, status = $4, tags = $5::jsonb, review_interval_days = $6,
             owner_id = $7, version = $8, updated_at = now(), updated_by_type = $9, updated_by_id = $10,
             verified_at = CASE WHEN $11 THEN NULL ELSE verified_at END,
             verified_by = CASE WHEN $11 THEN NULL ELSE verified_by END
         WHERE id = $1`,
        [page.id, f.title, f.contentMd, f.status, JSON.stringify(f.tags), f.reviewIntervalDays, f.ownerId, version, by.type, by.id, textChanged],
    );
    scheduleIndex(root, page.id); // indexed by the worker after this commit: a row this transaction still holds is skipped and retried
    await insertRevision(t, page.id, version, f.title, f.contentMd, message, by);
    return version;
}

/**
 * Icon and cover, written in place: no revision and no new version of the content. Like a tag change it moves updated_at
 * and the updater, and it is audited the same way. A value that stays the same writes nothing.
 */
async function writeAppearance(t: Db, a: Actor, cur: PageRow, next: { icon?: string; cover?: string }): Promise<void> {
    const icon = next.icon ?? cur.icon;
    const cover = next.cover ?? cur.cover;
    if (icon === cur.icon && cover === cur.cover) return;
    await t.query(
        "UPDATE pages SET icon = $2, cover = $3, updated_at = now(), updated_by_type = $4, updated_by_id = $5 WHERE id = $1",
        [cur.id, icon, cover, a.type, a.id],
    );
    const changed: string[] = [];
    if (icon !== cur.icon) changed.push("icon");
    if (cover !== cur.cover) changed.push("cover");
    await audit(t, a, "page.update", "page", cur.id, { changed });
}

interface NewPage {
    id: string;
    spaceId: string;
    parentId: string | null;
    title: string;
    contentMd: string;
    status: "draft" | "published";
    tags: string[];
    reviewIntervalDays: number | null;
    ownerId: string | null;
    icon: string;
    cover: string;
    by: Author;
    message: string;
}

async function insertPage(t: Db, root: Db, p: NewPage): Promise<void> {
    const position = await nextPosition(t, p.spaceId, p.parentId);
    await t.query(
        `INSERT INTO pages (id, space_id, parent_id, title, content_md, version, position, status, owner_id, tags,
                            review_interval_days, created_by_type, created_by_id, updated_by_type, updated_by_id, icon, cover)
         VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9::jsonb, $10, $11, $12, $11, $12, $13, $14)`,
        [
            p.id,
            p.spaceId,
            p.parentId,
            p.title,
            p.contentMd,
            position,
            p.status,
            p.ownerId,
            JSON.stringify(p.tags),
            p.reviewIntervalDays,
            p.by.type,
            p.by.id,
            p.icon,
            p.cover,
        ],
    );
    scheduleIndex(root, p.id);
    await insertRevision(t, p.id, 1, p.title, p.contentMd, p.message, p.by);
}

// ---------------------------------------------------------------------------
// Spaces
// ---------------------------------------------------------------------------

function spaceServices(db: Db): Part<"listSpaces" | "getSpace" | "createSpace" | "updateSpace" | "getTree" | "getStartHere" | "getPagesMeta"> {
    return {
        async listSpaces(a) {
            // Access only: one version check for all spaces, and no page rows (pageCount counts the levels in memory).
            const s = scope(db, a);
            if (!(await s.access.alive())) return [];
            // One set-based statement for the root levels and the readable page counts: no page rows are read.
            const rows = await db.query<SpaceRow>("SELECT * FROM spaces WHERE archived_at IS NULL ORDER BY key");
            const counts = await spaceCounts(db, a, rows.map((r) => r.id));
            const out: SpaceDto[] = [];
            for (const row of rows) {
                const c = counts.get(row.id);
                // The same rule as isVisible: a level on the root, or at least one readable page.
                if (c && (atLeast(c.level, "read") || c.readable > 0)) out.push(spaceDto({ row, level: c.level, readable: c.readable }));
            }
            return out;
        },

        async getSpace(a, idOrKey) {
            const s = scope(db, a);
            const row = await db.one<{ id: string }>(
                "SELECT id FROM spaces WHERE (id = $1 OR lower(key) = lower($1)) AND archived_at IS NULL",
                [idOrKey],
            );
            if (!row) throw notFound("Простір не знайдено");
            return spaceDetail(s, await spaceFor(s, row.id));
        },

        async createSpace(a, i) {
            assertWorkspaceAdmin(a);
            const key = typeof i.key === "string" ? i.key.trim() : "";
            if (!SLUG_RE.test(key)) throw badRequest("Ключ простору: 1–32 латинські літери, цифри, «-» або «_»");
            const name = requireText(i.name, "Назва");
            const description = i.description ?? "";
            const icon = i.icon ?? "";
            checkSpaceField("name", name);
            checkSpaceField("description", description);
            checkSpaceField("icon", icon);
            const duplicate = `Простір з ключем ${key} вже існує`;
            if (await db.one("SELECT id FROM spaces WHERE lower(key) = lower($1)", [key])) throw conflict(duplicate);
            const id = newId();
            await onDuplicate(duplicate, () =>
                db.tx(async (t) => {
                    await t.query(
                        "INSERT INTO spaces (id, key, name, description, icon, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
                        [id, key, name, description, icon, a.id],
                    );
                    await audit(t, a, "space.create", "space", id, { key, name });
                }),
            );
            const s = scope(db, a);
            return spaceDetail(s, await spaceFor(s, id));
        },

        async updateSpace(a, id, i) {
            assertWorkspaceAdmin(a);
            const exists = await db.one("SELECT id FROM spaces WHERE id = $1 AND archived_at IS NULL", [id]);
            if (!exists) throw notFound("Простір не знайдено");
            const requestedName = i.name === undefined ? undefined : requireText(i.name, "Назва");
            const requestedCover = i.cover === undefined ? undefined : checkCover(i.cover);
            const requestedPins = i.pinnedPageIds === undefined ? undefined : checkPinnedShape(i.pinnedPageIds);
            await db.tx(async (t) => {
                // Read under the row lock: the other columns are kept as they are now, not as they were before this call.
                const row = await t.one<SpaceRow>("SELECT * FROM spaces WHERE id = $1 AND archived_at IS NULL FOR NO KEY UPDATE", [id]);
                if (!row) throw notFound("Простір не знайдено");
                // Only a value that differs from the stored one is checked: a legacy value the row already holds stays as it is.
                if (requestedName !== undefined && requestedName !== row.name) checkSpaceField("name", requestedName);
                if (i.description !== undefined && i.description !== row.description) checkSpaceField("description", i.description);
                if (i.icon !== undefined && i.icon !== row.icon) checkSpaceField("icon", i.icon);
                // Compared under the row lock, so a save made from an older list cannot overwrite a newer one.
                const stored = pinnedIdsOf(row.pinned_page_ids);
                const expected = i.expectedPinnedPageIds;
                if (expected !== undefined && (expected.length !== stored.length || expected.some((pid, n) => pid !== stored[n]))) {
                    throw conflict("Закріплені сторінки вже змінили: оновіть вітрину");
                }
                if (requestedPins !== undefined) await assertPinnable(t, id, requestedPins);
                const name = requestedName ?? row.name;
                const description = i.description ?? row.description;
                const icon = i.icon ?? row.icon;
                const cover = requestedCover ?? row.cover;
                const pins = requestedPins ?? pinnedIdsOf(row.pinned_page_ids);
                await t.query("UPDATE spaces SET name = $2, description = $3, icon = $4, cover = $5, pinned_page_ids = $6::jsonb WHERE id = $1", [
                    id,
                    name,
                    description,
                    icon,
                    cover,
                    JSON.stringify(pins),
                ]);
                await audit(t, a, "space.update", "space", id, { changed: changedKeys(i) });
            });
            const s = scope(db, a);
            return spaceDetail(s, await spaceFor(s, id));
        },

        async getStartHere(a, spaceId) {
            const s = scope(db, a);
            // The pin list, then the pinned pages in one query, then the names in at most two: the count does not follow the pins.
            const { acc, row } = await spaceVisibleTo(s, spaceId);
            const ids = pinnedIdsOf(row.pinned_page_ids);
            if (ids.length === 0) return [];
            const rows = await db.query<ShowcasePageRow>(
                `SELECT p.id, p.title, p.icon, p.status, p.owner_id, left(p.content_md, ${EXCERPT_SOURCE_CHARS}) AS content_md, p.updated_at, p.updated_by_type, p.updated_by_id
                 FROM pages p WHERE p.id = ANY($1::text[]) AND p.space_id = $2 AND p.deleted_at IS NULL`,
                [ids, spaceId],
            );
            const byId = new Map(rows.map((r) => [r.id, r]));
            // Pin order is kept. A draft is shown only to its owner, the rule of the discovery feeds.
            const shown = ids.flatMap((id) => {
                const row = byId.get(id);
                if (!row || !atLeast(acc.levels.get(id) ?? "none", "read")) return [];
                if (row.status === "draft" && !(a.type === "user" && row.owner_id === a.id)) return [];
                return [row];
            });
            await s.names.prefetchRefs(shown.map((r) => ({ type: r.updated_by_type, id: r.updated_by_id })));
            const out: StartHereItemDto[] = [];
            for (const r of shown) {
                out.push({
                    id: r.id,
                    title: r.title,
                    icon: r.icon,
                    excerpt: showcaseExcerpt(r.content_md, r.title),
                    updatedAt: toIso(r.updated_at),
                    updatedBy: await principalRef(s, r.updated_by_type, r.updated_by_id),
                });
            }
            return out;
        },

        async getPagesMeta(a, spaceId) {
            const s = scope(db, a);
            const { acc } = await spaceVisibleTo(s, spaceId);
            // One statement for the space's live pages, read through the space index. Titles and bodies are not selected.
            // When the actor can read every live page, the newest rows are the readable ones, so the SQL cap gives the same
            // reply and reads less. Otherwise the cap stays after the filter: a cut in SQL could drop readable pages.
            const allReadable = [...acc.levels.values()].every((l) => atLeast(l, "read"));
            const cap = allReadable ? `LIMIT ${MAX_PAGE_META * 2}` : "";
            const rows = await db.query<PageMetaRow>(
                `SELECT p.id, p.updated_at, p.updated_by_type, p.updated_by_id FROM pages p
                 WHERE p.space_id = $1 AND p.deleted_at IS NULL
                 ORDER BY p.updated_at DESC, p.id ${cap}`,
                [spaceId],
            );
            // The same pages the tree lists (readable ones), newest first, capped so one reply stays bounded.
            const readable = rows.filter((r) => atLeast(acc.levels.get(r.id) ?? "none", "read")).slice(0, MAX_PAGE_META);
            await s.names.prefetchRefs(readable.map((r) => ({ type: r.updated_by_type, id: r.updated_by_id })));
            const out: PageMetaDto[] = [];
            for (const r of readable) {
                out.push({ id: r.id, updatedAt: toIso(r.updated_at), updatedBy: await principalRef(s, r.updated_by_type, r.updated_by_id) });
            }
            return out;
        },

        async getTree(a, spaceId) {
            const view = await new Access(db, a).levels(spaceId);
            if (!view) throw notFound("Простір не знайдено");
            // Для порожнього простору відрізняємо відсутність сторінок від відсутності самого простору.
            const rows = await db.query<TreeRow>(
                `SELECT p.id, p.parent_id, p.title, p.icon, p.status, p.position, p.review_interval_days,
                        p.verified_at, p.updated_at
                 FROM pages p WHERE p.space_id = $1 AND p.deleted_at IS NULL
                   AND EXISTS (SELECT 1 FROM spaces WHERE id = $1 AND archived_at IS NULL)`,
                [spaceId],
            );
            if (!rows.length && !(await db.one("SELECT 1 FROM spaces WHERE id = $1 AND archived_at IS NULL", [spaceId]))) {
                throw notFound("Простір не знайдено");
            }
            const now = Date.now();
            const nodes: TreeNode[] = [];
            for (const row of rows.sort(comparePages)) {
                const level = view.levels.get(row.id) ?? "none";
                if (!atLeast(level, "read")) continue;
                const parentReadable = row.parent_id !== null && atLeast(view.levels.get(row.parent_id) ?? "none", "read");
                const due = reviewDueMs(row);
                nodes.push({
                    id: row.id,
                    parentId: parentReadable ? row.parent_id : null,
                    title: row.title,
                    icon: row.icon,
                    status: row.status,
                    position: row.position,
                    level,
                    stale: row.status === "published" && due !== null && due < now,
                    verifiedAt: toIsoOrNull(row.verified_at),
                    reviewIntervalDays: row.review_interval_days,
                });
            }
            if (!nodes.length && !atLeast(view.level, "read")) throw notFound("Простір не знайдено");
            return nodes;
        },
    };
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/** Published pages with a review interval, with the columns a list shows: no bodies. */
const STALE_SQL = `SELECT p.id, p.space_id, p.parent_id, p.title, p.status, p.version, p.owner_id, p.review_interval_days,
        p.verified_at, p.verified_by, p.updated_at, s.key AS space_key, u.name AS owner_name
    FROM pages p JOIN spaces s ON s.id = p.space_id LEFT JOIN users u ON u.id = p.owner_id
    WHERE p.deleted_at IS NULL AND s.archived_at IS NULL AND p.status = 'published' AND p.review_interval_days IS NOT NULL`;

interface StaleRow {
    id: string;
    space_id: string;
    parent_id: string | null;
    title: string;
    status: "draft" | "published";
    version: number;
    owner_id: string | null;
    review_interval_days: number | null;
    verified_at: DbDate | null;
    verified_by: string | null;
    updated_at: DbDate;
    space_key: string;
    owner_name: string | null;
}

interface StaleItem {
    row: StaleRow;
    /** When the review fell due, in ms. */
    at: number;
    acc: SpaceAccess;
}

/** Overdue pages the actor may read, most overdue first (ties by id). Drafts are never stale: the digest's rule. */
async function visibleStale(db: Db, a: Actor, i: { spaceId?: string }): Promise<StaleItem[]> {
    const s = scope(db, a);
    // Overdue only, decided in SQL with the same rule as reviewDueMs: due = (verified_at or updated_at) + interval days.
    const overdue = `${STALE_SQL} AND COALESCE(p.verified_at, p.updated_at) + p.review_interval_days * interval '1 day' < now()`;
    const rows = i.spaceId
        ? await db.query<StaleRow>(`${overdue} AND p.space_id = $1`, [i.spaceId])
        : await db.query<StaleRow>(overdue);
    const now = Date.now();
    await s.access.prefetchLevels(rows.map((r) => r.space_id));
    const out: StaleItem[] = [];
    for (const row of rows) {
        const at = reviewDueMs(row);
        if (at === null || at >= now) continue;
        const acc = await s.access.levels(row.space_id);
        if (acc && atLeast(acc.levels.get(row.id) ?? "none", "read")) out.push({ row, at, acc });
    }
    return out.sort((x, y) => x.at - y.at || (x.row.id < y.row.id ? -1 : x.row.id > y.row.id ? 1 : 0));
}

/** Keeps the items after the cursor (sort key: due time in ms, then id; both ascending). */
function afterStaleCursor(items: StaleItem[], cursor: string[] | undefined): StaleItem[] {
    if (!cursor) return items;
    const at = Number(cursor[0]);
    const id = cursor[1] ?? "";
    return items.filter((o) => o.at > at || (o.at === at && o.row.id > id));
}

function staleSummaryDto(o: StaleItem): PageSummaryDto {
    const { row, acc } = o;
    const parentVisible = row.parent_id !== null && atLeast(acc.levels.get(row.parent_id) ?? "none", "read");
    return {
        id: row.id,
        spaceId: row.space_id,
        spaceKey: row.space_key,
        parentId: parentVisible ? row.parent_id : null,
        title: row.title,
        status: row.status,
        version: row.version,
        owner: row.owner_id ? { type: "user", id: row.owner_id, name: row.owner_name ?? "—" } : null,
        reviewIntervalDays: row.review_interval_days,
        verifiedAt: toIsoOrNull(row.verified_at),
        verifiedBy: row.verified_by,
        reviewDueAt: new Date(o.at).toISOString(),
        stale: true,
        level: acc.levels.get(row.id) ?? "none",
        updatedAt: toIso(row.updated_at),
    };
}

// Перевіряємо доступ до відкриття HTTP-потоку. Внутрішній API зберігає одну вибірку.
export async function spaceExport(db: Db, a: Actor, spaceId: string, batchSize = Infinity) {
    if (batchSize !== Infinity && (!Number.isSafeInteger(batchSize) || batchSize < 1)) throw new RangeError("batchSize");
    const view = await spaceFor(scope(db, a), spaceId);
    const readable = sortPages(view.pages).filter(p => atLeast(view.levels.get(p.id) ?? "none", "read"));
    return (async function* () {
        const used = new Set<string>();
        for (let i = 0; i < readable.length; i += batchSize) {
            const batch = readable.slice(i, i + batchSize);
            const current = i === 0 ? view : await new Access(db, a).levels(spaceId);
            if (!current) throw forbidden();
            for (const p of batch) {
                if (!atLeast(current.levels.get(p.id) ?? "none", "read")) throw forbidden();
            }
            const rows = await db.query<{ id: string; content_md: string }>(
                "SELECT id, content_md FROM pages WHERE id = ANY($1::text[]) AND space_id = $2 AND deleted_at IS NULL",
                [batch.map(p => p.id), spaceId],
            );
            const bodies = new Map(rows.map(r => [r.id, r.content_md]));
            for (const p of batch) {
                const ancestors = ancestorsOf(view, p);
                if (ancestors.some(parent => !atLeast(current.levels.get(parent.id) ?? "none", "read"))) throw forbidden();
                const trail = exportTrail([...ancestors.map((x) => x.title), p.title].map(sanitizeSegment));
                let path = `${trail}.md`;
                if (used.has(path)) path = `${trail} (${p.id.slice(0, 8)}).md`;
                used.add(path);
                if (bodies.has(p.id)) yield { path, contentMd: `# ${p.title}\n\n${bodies.get(p.id)}` };
            }
        }
    })();
}

function pageServices(db: Db, notices: Notices): Part<
    "getPage" | "visiblePageIds" | "createPage" | "updatePage" | "copyPage" | "movePage" | "deletePage" | "listTrash" | "undeletePage" | "verifyPage" | "listStale" | "countStale" | "exportSpace"
> {
    return {
        async getPage(a, id) {
            const s = scope(db, a);
            const { row, view } = await readPage(s, id);
            return (await pageDtos(s, [row], async () => view))[0];
        },

        async visiblePageIds(a, ids) {
            const s = scope(db, a);
            const out = new Set<string>();
            const wanted = [...new Set(ids)].filter(plausibleId);
            if (wanted.length === 0) return out;
            // Live pages of live spaces, with their space: no content column. Then each space's levels come from the
            // request's memoized access (Access.levels), the same answer getPage gives for a page.
            const rows = await db.query<{ id: string; space_id: string }>(
                `SELECT p.id, p.space_id FROM pages p JOIN spaces s ON s.id = p.space_id
                 WHERE p.id = ANY($1::text[]) AND p.deleted_at IS NULL AND s.archived_at IS NULL`,
                [wanted],
            );
            const bySpace = new Map<string, string[]>();
            for (const r of rows) {
                const list = bySpace.get(r.space_id) ?? [];
                list.push(r.id);
                bySpace.set(r.space_id, list);
            }
            for (const [spaceId, pageIds] of bySpace) {
                const acc = await s.access.levels(spaceId);
                if (!acc) continue;
                for (const id of pageIds) if (atLeast(acc.levels.get(id) ?? "none", "read")) out.add(id);
            }
            return out;
        },

        async createPage(a, i) {
            requireTool(a, WRITE_TOOL.createPage);
            const s = scope(db, a);
            const title = requireTitle(i.title, "Назва");
            const parentId = i.parentId ?? null;
            const { spaceId } = i;
            await placeForNewPage(s, spaceId, parentId);
            if (i.templateId !== undefined) await visibleTemplate(s, i.templateId);
            const page: NewPage = {
                id: newId(),
                spaceId,
                parentId,
                title,
                contentMd: await normalizeMarkdown(i.contentMd ?? ""),
                status: checkStatus(i.status ?? "published"),
                tags: normalizeTags(i.tags),
                reviewIntervalDays: checkInterval(i.reviewIntervalDays ?? null),
                ownerId: a.type === "user" ? a.id : null,
                icon: i.icon === undefined ? "" : checkIcon(i.icon),
                cover: i.cover === undefined ? "" : checkCover(i.cover),
                by: byOf(a),
                message: i.message ?? "Створено",
            };
            await db.tx(async (t) => {
                await lockSpaceTree(t, spaceId);
                // Before the parent's row, as in copyPage.
                if (i.templateId !== undefined) await lockBlobs(t);
                // Re-checked under the lock: the parent may have been deleted since the read above.
                if (parentId) await lockLiveParent(t, spaceId, parentId);
                const template = i.templateId === undefined ? null : await templateRow(t, i.templateId);
                if (template?.space_id && template.space_id !== spaceId) throw notFound(NO_TEMPLATE);
                const text = i.contentMd === undefined && template ? template.content_md : page.contentMd;
                const shown = template?.files.length ? fileIdsIn(text) : new Set<string>();
                const files = (template?.files ?? []).filter((file) => shown.has(file.id));
                const fileIds = new Map(files.map((file) => [file.id, newId()]));
                const created = { ...page, contentMd: relinkCopy(text, new Map(template ? [[template.id, page.id]] : []), fileIds) };
                await insertPage(t, db, created);
                await attachStored(t, spaceId, files.map((file) => ({ ...file, id: fileIds.get(file.id)!, pageId: page.id })), byOf(a));
                await audit(t, a, "page.create", "page", page.id, { spaceId, parentId, title, ...(template ? { templateId: template.id } : {}) });
                await notices.pageCreated(t, a, created);
            });
            return pageDtoById(db, a, page.id);
        },

        async updatePage(a, id, i) {
            requireTool(a, WRITE_TOOL.updatePage);
            const s = scope(db, a);
            await readPage(s, id, "edit");
            // Icon and cover change no content: alone they need no baseVersion, so a reader one version behind is not refused.
            const icon = i.icon === undefined ? undefined : checkIcon(i.icon);
            const cover = i.cover === undefined ? undefined : checkCover(i.cover);
            const contentChange = (["title", "contentMd", "status", "tags", "reviewIntervalDays", "ownerId"] as const).some((key) => i[key] !== undefined);
            const versioned = contentChange || (icon === undefined && cover === undefined);
            if (versioned && !Number.isInteger(i.baseVersion)) throw badRequest("Потрібна baseVersion");
            // The fields the call leaves out are taken from the locked row below, never from the read above: an icon-only
            // call has no baseVersion to refuse it, so a title changed meanwhile must not be written back.
            const title = i.title === undefined ? undefined : requireTitle(i.title, "Назва");
            const status = i.status === undefined ? undefined : checkStatus(i.status);
            const reviewIntervalDays = i.reviewIntervalDays === undefined ? undefined : checkInterval(i.reviewIntervalDays);
            if (i.ownerId !== undefined && i.ownerId !== null) {
                if (typeof i.ownerId !== "string" || !i.ownerId.trim()) throw badRequest("Власник має бути користувачем або порожнім значенням");
                await userRow(db, i.ownerId);
            }
            const contentMd = i.contentMd === undefined ? undefined : await normalizeMarkdown(i.contentMd);
            await db.tx(async (t) => {
                const cur = await lockPage(t, id);
                if (versioned && cur.version !== i.baseVersion) throw conflict(`Сторінку вже змінили: версія ${cur.version}`);
                const next: PageFields = {
                    title: title ?? cur.title,
                    contentMd: contentMd ?? cur.content_md,
                    status: status ?? cur.status,
                    tags: i.tags === undefined ? asStringList(cur.tags) : normalizeTags(i.tags),
                    reviewIntervalDays: reviewIntervalDays === undefined ? cur.review_interval_days : reviewIntervalDays,
                    ownerId: i.ownerId === undefined ? cur.owner_id : i.ownerId,
                };
                // Saving without changes must not create a new version.
                if (JSON.stringify(next) !== JSON.stringify(fieldsOf(cur))) {
                    const version = await writeVersion(t, db, cur, next, byOf(a), i.message ?? "");
                    await notices.pageChanged(t, a, pageOf(cur), pageOf(cur, next));
                    await audit(t, a, "page.update", "page", id, {
                        fromVersion: cur.version,
                        version,
                        changed: changedKeys(i).filter((k) => k !== "baseVersion" && k !== "message" && k !== "icon" && k !== "cover"),
                        ...(next.status === cur.status ? {} : { status: next.status }),
                    });
                }
                await writeAppearance(t, a, cur, { icon, cover });
            });
            return pageDtoById(db, a, id);
        },

        async copyPage(a, id, i) {
            requireTool(a, WRITE_TOOL.copyPage);
            const s = scope(db, a);
            const { row: source, view } = await readPage(s, id);
            const title = i.title === undefined ? source.title : requireTitle(i.title, "Назва");
            const { spaceId } = i;
            const parentId = i.parentId ?? null;
            const place = await placeForNewPage(s, spaceId, parentId);
            const branch = i.withSubpages ? await readableBranch(s, source) : [id];
            if (branch.length > MAX_COPY_PAGES) throw badRequest(`За раз можна скопіювати не більше ${MAX_COPY_PAGES} сторінок, а тут ${branch.length}`);
            const copyId = newId();
            await db.tx(async (t) => {
                await lockSpaceTree(t, spaceId);
                // Before the parent's row: an upload to the parent takes these two locks in the same order.
                await lockBlobs(t);
                if (parentId) await lockLiveParent(t, spaceId, parentId);
                const rows = new Map((await t.query<PageRow>(`${PAGE_SQL} WHERE p.id = ANY($1::text[]) AND p.deleted_at IS NULL`, [branch])).map((row) => [row.id, row]));
                if (!rows.has(id)) throw notFound("Сторінку не знайдено");
                // Parents come first, so a page whose parent was deleted since the read above is left out with it.
                const pageIds = new Map([[id, copyId]]);
                for (const pageId of branch) {
                    const parent = rows.get(pageId)?.parent_id;
                    if (parent && pageIds.has(parent) && pageId !== id) pageIds.set(pageId, newId());
                }
                const files = await filesOf(t, [...pageIds.keys()]);
                const fileIds = new Map(files.map((file) => [file.id, newId()]));
                const copies: NewPage[] = [];
                for (const [pageId, newPageId] of pageIds) {
                    const row = rows.get(pageId)!;
                    const page: NewPage = {
                        ...fieldsOf(row),
                        id: newPageId,
                        spaceId,
                        parentId: pageId === id ? parentId : pageIds.get(row.parent_id!)!,
                        title: pageId === id ? title : row.title,
                        contentMd: relinkCopy(row.content_md, pageIds, fileIds),
                        ownerId: a.type === "user" ? a.id : null,
                        icon: row.icon,
                        cover: row.cover,
                        by: byOf(a),
                        message: "Скопійовано",
                    };
                    await insertPage(t, db, page);
                    await audit(t, a, "page.create", "page", page.id, { spaceId, parentId: page.parentId, title: page.title, copiedFrom: pageId });
                    copies.push(page);
                }
                await notices.pageCopied(t, a, copies[0], copies.map((page) => page.id));
                await attachStored(t, spaceId, files.map((file) => ({ ...file, id: fileIds.get(file.id)!, pageId: pageIds.get(file.pageId)! })), byOf(a));
                await copyDenials(t, a, pageIds, accessPath(view, source), place);
            });
            return pageDtoById(db, a, copyId);
        },

        async movePage(a, id, i) {
            requireTool(a, WRITE_TOOL.movePage);
            const s = scope(db, a);
            const { row } = await readPage(s, id, "edit");
            const parentId = i.parentId ?? null;
            if (parentId === id) throw badRequest("Сторінку не можна перенести в саму себе");
            if (parentId) {
                // Edit on the destination is required: the page joins that audience.
                const parent = await readPage(s, parentId, "edit");
                if (parent.row.space_id !== row.space_id) throw badRequest("Перенесення між просторами не підтримується");
            } else {
                await spaceFor(s, row.space_id, "edit");
            }
            const explicit = i.position === undefined ? null : checkInt(i.position, "position");
            await db.tx(async (t) => {
                // Space lock first: two moves (or a move and a create or delete) never interleave in one tree.
                await lockSpaceTree(t, row.space_id);
                const cur = await lockPage(t, id);
                if (parentId) await lockLiveParent(t, row.space_id, parentId);
                if (parentId && (await isAncestorOrSelf(t, id, parentId))) throw badRequest("Не можна перенести сторінку у власну підсторінку");
                // A page takes on the audience of its new location. Principals who would gain access are pinned
                // to their current level first, so a move never widens who can read the page. A reorder under the same
                // parent changes no ancestor, so no audience can change and the scan is skipped.
                const pinned = cur.parent_id === parentId ? 0 : await pinAudienceForMove(t, row.space_id, id, parentId);
                const appendAt = explicit === null ? await nextPosition(t, row.space_id, parentId) : 0;
                await t.query("UPDATE pages SET parent_id = $2, position = $3 WHERE id = $1", [id, parentId, appendAt]);
                // An explicit position renumbers the siblings so positions stay unique.
                if (explicit !== null) await placeAmongSiblings(t, row.space_id, parentId, id, Math.max(0, explicit));
                await audit(t, a, "page.move", "page", id, { fromParentId: cur.parent_id, toParentId: parentId, pinned });
            });
            return pageDtoById(db, a, id);
        },

        async deletePage(a, id) {
            requireTool(a, WRITE_TOOL.deletePage);
            const { row } = await readPage(scope(db, a), id, "admin");
            await db.tx(async (t) => {
                await lockSpaceTree(t, row.space_id);
                await lockPage(t, id);
                // The actor must be admin on every page that would go, not only on the root.
                const levels = await spaceAccessMap(t, a, row.space_id);
                const live = await t.query<{ id: string; parent_id: string | null }>(
                    "SELECT id, parent_id FROM pages WHERE space_id = $1 AND deleted_at IS NULL",
                    [row.space_id],
                );
                const subtree = subtreeIds(live, id);
                if (!isBranchAdmin(levels, subtree)) throw forbidden("Немає права адміністратора на всі сторінки гілки");
                const removed = await t.query<{ id: string }>(
                    "UPDATE pages SET deleted_at = now() WHERE id = ANY($1::text[]) AND deleted_at IS NULL RETURNING id",
                    [subtree],
                );
                await audit(t, a, "page.delete", "page", id, { title: row.title, removed: removed.length });
            });
        },

        async listTrash(a, spaceId) {
            const s = scope(db, a);
            await spaceFor(s, spaceId);
            const deletions = await deletionsOf(db, a, spaceId);
            await s.names.prefetchRefs(deletions.map(({ root }) => ({ type: root.actor_type ?? "user", id: root.actor_id })));
            const keepDays = settingsFor(db).get("data.trashRetentionDays");
            return Promise.all(
                deletions.map(async ({ root, pageIds, parentDeleted }) => ({
                    id: root.id,
                    title: root.title,
                    icon: root.icon,
                    pages: pageIds.length,
                    deletedAt: toIso(root.deleted_at),
                    deletedBy: root.actor_type ? await s.names.ref(root.actor_type, root.actor_id) : null,
                    parentDeleted,
                    purgeAt: keepDays > 0 ? toIso(new Date(toMs(root.deleted_at) + keepDays * DAY_MS)) : null,
                })),
            );
        },

        async undeletePage(a, id) {
            requireTool(a, WRITE_TOOL.undeletePage);
            const missing = "Сторінку не знайдено в кошику";
            const page = plausibleId(id)
                ? await db.one<{ space_id: string }>("SELECT space_id FROM pages WHERE id = $1 AND deleted_at IS NOT NULL", [id])
                : undefined;
            if (!page) throw notFound(missing);
            await db.tx(async (t) => {
                await lockSpaceTree(t, page.space_id);
                const deletion = (await deletionsOf(t, a, page.space_id)).find(({ root }) => root.id === id);
                if (!deletion) throw notFound(missing);
                // At the root instead, the page could reach readers its parent kept out.
                if (deletion.parentDeleted) throw conflict("Батьківська сторінка теж у кошику: спершу відновіть її");
                await t.query("UPDATE pages SET deleted_at = NULL WHERE id = ANY($1::text[])", [deletion.pageIds]);
                await audit(t, a, "page.undelete", "page", id, { title: deletion.root.title, restored: deletion.pageIds.length });
            });
            return pageDtoById(db, a, id);
        },

        async verifyPage(a, id, i) {
            requireTool(a, WRITE_TOOL.verifyPage);
            await readPage(scope(db, a), id, "edit");
            if (!Number.isInteger(i?.baseVersion)) throw badRequest("Потрібна baseVersion");
            await db.tx(async (t) => {
                // A verification names the version the reviewer read. The check runs under the row lock, so a save that
                // lands first is refused here instead of being stamped as reviewed.
                const cur = await lockPage(t, id);
                if (cur.version !== i.baseVersion) throw conflict(`Сторінку вже змінили: версія ${cur.version}`);
                await t.query("UPDATE pages SET verified_at = now(), verified_by = $2 WHERE id = $1", [id, a.id]);
                await audit(t, a, "page.verify", "page", id, { version: cur.version });
            });
            return pageDtoById(db, a, id);
        },

        async listStale(a, i = {}) {
            const overdue = afterStaleCursor(await visibleStale(db, a, i), decodeCursor(i.cursor, 2));
            return overdue.slice(0, pageSize(i.limit)).map(staleSummaryDto);
        },

        async countStale(a, i = {}) {
            return (await visibleStale(db, a, i)).length;
        },

        async exportSpace(a, spaceId) {
            const files = [];
            for await (const file of await spaceExport(db, a, spaceId)) files.push(file);
            return files;
        },
    };
}

// ---------------------------------------------------------------------------
// Page templates
// ---------------------------------------------------------------------------

const NO_TEMPLATE = "Шаблон не знайдено";
const MAX_TEMPLATE_NAME_CHARS = 200;
const MAX_TEMPLATE_DESCRIPTION_CHARS = 500;
const TEMPLATE_META = "id, space_id, name, description, updated_by_type, updated_by_id, updated_at";

interface TemplateMeta {
    id: string;
    /** Null for a template of the whole wiki. */
    space_id: string | null;
    name: string;
    description: string;
    updated_by_type: string;
    updated_by_id: string | null;
    updated_at: DbDate;
}

interface TemplateRow extends TemplateMeta {
    content_md: string;
    files: StoredFile[];
}

async function templateRow(db: Db, id: string): Promise<TemplateRow> {
    const row = plausibleId(id) ? await db.one<TemplateRow>(`SELECT ${TEMPLATE_META}, content_md, files FROM page_templates WHERE id = $1`, [id]) : undefined;
    if (!row) throw notFound(NO_TEMPLATE);
    return row;
}

/** Templates of a space belong to its admins, those of the whole wiki to workspace admins. */
async function requireTemplateAdmin(s: Scope, spaceId: string | null): Promise<void> {
    if (spaceId === null) assertWorkspaceAdmin(s.actor);
    else await spaceFor(s, spaceId, "admin");
}

/** A template the actor can see (else 404) and manage (else 403). */
async function manageableTemplate(s: Scope, id: string): Promise<TemplateRow> {
    const row = await visibleTemplate(s, id);
    await requireTemplateAdmin(s, row.space_id);
    return row;
}

/**
 * Whether the actor sees the templates of a space, or of the whole wiki when `spaceId` is null. A template holds the text of
 * some page, so one page of a space does not show them, nor do any to a token limited to certain pages.
 */
async function seesTemplates(s: Scope, spaceId: string | null): Promise<boolean> {
    if (spaceId === null) return s.actor.type === "user" || !s.actor.token?.pageIds;
    return atLeast((await s.access.view(spaceId))?.level ?? "none", "read");
}

async function visibleTemplate(s: Scope, id: string): Promise<TemplateRow> {
    const row = await templateRow(s.db, id);
    if (!(await seesTemplates(s, row.space_id))) throw notFound(NO_TEMPLATE);
    return row;
}

/**
 * The text of a page the actor can read, with the files of the page that it shows. A file of another page stays there, under
 * the access of that page. Links of the page to itself lead to the id of the template, which createPage replaces with that
 * of the new page. Under lockBlobs.
 */
async function templateSource(t: Db, a: Actor, pageId: string, templateId: string): Promise<{ contentMd: string; files: StoredFile[] }> {
    const { row } = await readPage(scope(t, a), pageId);
    const shown = fileIdsIn(row.content_md);
    const files = (await filesOf(t, [pageId])).filter((file) => shown.has(file.id)).map(({ pageId: _, ...file }) => file);
    return { contentMd: relinkCopy(row.content_md, new Map([[pageId, templateId]]), new Map()), files };
}

function checkTemplateName(v: unknown): string {
    const name = requireTitle(v, "Назва");
    if (codePointLength(name) > MAX_TEMPLATE_NAME_CHARS) throw badRequest(`Назва шаблону: до ${MAX_TEMPLATE_NAME_CHARS} символів`);
    return name;
}

function checkTemplateDescription(v: string): string {
    const description = oneLineTitle(v);
    if (codePointLength(description) > MAX_TEMPLATE_DESCRIPTION_CHARS) throw badRequest(`Опис шаблону: до ${MAX_TEMPLATE_DESCRIPTION_CHARS} символів`);
    return description;
}

async function templateDto(s: Scope, row: TemplateMeta): Promise<TemplateDto> {
    const canManage = row.space_id === null ? s.actor.type === "user" && s.actor.isAdmin : atLeast((await spaceFor(s, row.space_id)).level, "admin");
    return {
        id: row.id,
        spaceId: row.space_id,
        name: row.name,
        description: row.description,
        updatedAt: toIso(row.updated_at),
        updatedBy: await s.names.ref(row.updated_by_type, row.updated_by_id),
        canManage,
    };
}

function templateServices(db: Db): Part<"listTemplates" | "getTemplate" | "createTemplate" | "updateTemplate" | "deleteTemplate"> {
    return {
        async listTemplates(a, spaceId) {
            const s = scope(db, a);
            await spaceFor(s, spaceId);
            const rows = await db.query<TemplateMeta>(`SELECT ${TEMPLATE_META} FROM page_templates WHERE space_id = $1 OR space_id IS NULL ORDER BY space_id IS NULL, lower(name), id`, [spaceId]);
            await s.names.prefetchRefs(rows.map((row) => ({ type: row.updated_by_type, id: row.updated_by_id })));
            const out: TemplateDto[] = [];
            for (const row of rows) if (await seesTemplates(s, row.space_id)) out.push(await templateDto(s, row));
            return out;
        },

        async getTemplate(a, id) {
            const s = scope(db, a);
            const row = await visibleTemplate(s, id);
            return { ...(await templateDto(s, row)), contentMd: row.content_md };
        },

        async createTemplate(a, i) {
            const spaceId = i.spaceId ?? null;
            await requireTemplateAdmin(scope(db, a), spaceId);
            const id = newId();
            const name = checkTemplateName(i.name);
            const description = checkTemplateDescription(i.description ?? "");
            await db.tx(async (t) => {
                await lockBlobs(t);
                const { contentMd, files } = await templateSource(t, a, i.pageId, id);
                await t.query(
                    `INSERT INTO page_templates (id, space_id, name, description, content_md, files, created_by_type, created_by_id, updated_by_type, updated_by_id)
                     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $7, $8)`,
                    [id, spaceId, name, description, contentMd, JSON.stringify(files), a.type, a.id],
                );
                await audit(t, a, "template.create", "template", id, { spaceId, name, pageId: i.pageId });
            });
            return templateDto(scope(db, a), await templateRow(db, id));
        },

        async updateTemplate(a, id, i) {
            await manageableTemplate(scope(db, a), id);
            const name = i.name === undefined ? undefined : checkTemplateName(i.name);
            const description = i.description === undefined ? undefined : checkTemplateDescription(i.description);
            await db.tx(async (t) => {
                await lockBlobs(t);
                const cur = await templateRow(t, id);
                const source = i.pageId === undefined ? { contentMd: cur.content_md, files: cur.files } : await templateSource(t, a, i.pageId, id);
                await t.query(
                    `UPDATE page_templates SET name = $2, description = $3, content_md = $4, files = $5::jsonb, updated_by_type = $6, updated_by_id = $7, updated_at = now()
                     WHERE id = $1`,
                    [id, name ?? cur.name, description ?? cur.description, source.contentMd, JSON.stringify(source.files), a.type, a.id],
                );
                if (i.pageId !== undefined) for (const file of cur.files) await collectBlobs(t, file.sha256);
                await audit(t, a, "template.update", "template", id, { spaceId: cur.space_id, changed: changedKeys(i) });
            });
            return templateDto(scope(db, a), await templateRow(db, id));
        },

        async deleteTemplate(a, id) {
            await manageableTemplate(scope(db, a), id);
            await db.tx(async (t) => {
                await lockBlobs(t);
                const cur = await templateRow(t, id);
                await t.query("DELETE FROM page_templates WHERE id = $1", [id]);
                for (const file of cur.files) await collectBlobs(t, file.sha256);
                await audit(t, a, "template.delete", "template", id, { spaceId: cur.space_id, name: cur.name });
            });
        },
    };
}

// ---------------------------------------------------------------------------
// Revisions
// ---------------------------------------------------------------------------

function revisionServices(db: Db, notices: Notices): Part<"listRevisions" | "getRevision" | "diff" | "restoreRevision"> {
    return {
        async listRevisions(a, pageId, i = {}) {
            const s = scope(db, a);
            await requireReadablePage(s, pageId);
            // Metadata only (the bodies are read by getRevision), newest first, and at most `limit` rows when one is given.
            const limit = i.limit === undefined ? null : clampLimit(i.limit, 20, 100);
            const rows = await db.query<RevisionMeta>(
                `SELECT id, page_id, version, title, message, actor_type, actor_id, created_at FROM revisions
                 WHERE page_id = $1 ORDER BY version DESC${limit === null ? "" : " LIMIT $2"}`,
                limit === null ? [pageId] : [pageId, limit],
            );
            await s.names.prefetchRefs(rows.map((r) => ({ type: r.actor_type, id: r.actor_id })));
            const out: RevisionDto[] = [];
            for (const r of rows) out.push(await revisionDto(s, r, false));
            return out;
        },

        async getRevision(a, pageId, version) {
            const s = scope(db, a);
            await requireReadablePage(s, pageId);
            return revisionDto(s, await revisionRow(db, pageId, version), true);
        },

        async diff(a, pageId, from, to) {
            await readPage(scope(db, a), pageId);
            const before = await revisionRow(db, pageId, from);
            const after = await revisionRow(db, pageId, to);
            return toDiffLines(before.content_md, after.content_md);
        },

        async restoreRevision(a, pageId, version) {
            requireTool(a, WRITE_TOOL.restoreRevision);
            await readPage(scope(db, a), pageId, "edit");
            const rev = await revisionRow(db, pageId, version);
            await db.tx(async (t) => {
                const cur = await lockPage(t, pageId);
                const target: PageFields = { ...fieldsOf(cur), title: rev.title, contentMd: rev.content_md };
                // Restoring the text that is already current is a no-op, like a save without changes.
                if (JSON.stringify(target) === JSON.stringify(fieldsOf(cur))) return;
                const next = await writeVersion(t, db, cur, target, byOf(a), `Відновлено з версії ${version}`);
                await audit(t, a, "page.restore", "page", pageId, { fromVersion: version, version: next });
                await notices.pageChanged(t, a, pageOf(cur), pageOf(cur, target));
            });
            return pageDtoById(db, a, pageId);
        },
    };
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

const PROPOSAL_SQL = "SELECT pr.*, pg.version AS current_version FROM proposals pr LEFT JOIN pages pg ON pg.id = pr.page_id";

/**
 * Level that governs a proposal: the target page (edit) or the parent page / space (create).
 * When the target page or parent is soft-deleted, only workspace admins keep access to the proposal
 * (so it can still be rejected); everyone else sees nothing.
 */
async function proposalLevel(s: Scope, r: ProposalRow): Promise<Level> {
    return levelOfProposal(s.actor, await s.access.levels(r.space_id), r);
}

/** The rule of proposalLevel, given the access of the proposal's space (undefined = space gone or archived). */
function levelOfProposal(actor: Actor, acc: SpaceAccess | undefined, r: Pick<ProposalRow, "kind" | "page_id" | "parent_id">): Level {
    if (!acc) return "none";
    const goneForEveryoneElse = actor.type === "user" && actor.isAdmin ? "admin" : "none";
    if (r.kind === "edit") return acc.levels.get(r.page_id ?? "") ?? goneForEveryoneElse;
    if (r.parent_id) return acc.levels.get(r.parent_id) ?? goneForEveryoneElse;
    return acc.level;
}

/**
 * A proposal is visible to its author and to whoever can read its target. Listings show only the second group:
 * an author who lost read access no longer sees the proposal in a list. Their own record (getProposal) stays,
 * without the diff and mergeable fields, which would show the page text.
 */
async function canSeeProposal(s: Scope, r: ProposalRow): Promise<boolean> {
    return isAuthor(s.actor, r) || atLeast(await proposalLevel(s, r), "read");
}

async function proposalDto(s: Scope, r: ProposalRow): Promise<ProposalDto> {
    return {
        id: r.id,
        kind: r.kind,
        spaceId: r.space_id,
        pageId: r.page_id,
        parentId: r.parent_id,
        baseVersion: r.base_version,
        currentVersion: r.kind === "edit" ? r.current_version : null,
        title: r.title,
        contentMd: r.content_md,
        rationale: r.rationale,
        status: r.status,
        author: await s.names.ref(r.author_type, r.author_id),
        reviewedBy: r.reviewed_by,
        reviewNote: r.review_note,
        reviewedAt: toIsoOrNull(r.reviewed_at),
        resultPageId: r.result_page_id,
        createdAt: toIso(r.created_at),
    };
}

/** Rows a proposal listing needs: no bodies, no diff. Author names come from a JOIN, not one lookup per row. */
// Спочатку обмежуємо набір пропозицій. Дані сторінок і авторів потрібні
// тільки для цієї порції. Обидва сортування мають збігатися з ключем курсора.
const PROPOSAL_ORDER = "date_trunc('milliseconds', pr.created_at) DESC, pr.id DESC";
function proposalSummarySql(where: string, limitParam: string): string {
    return `SELECT pr.*, COALESCE(u.name, ag.name, '—') AS author_name,
            CASE WHEN pr.page_id IS NOT NULL THEN tp.version END AS current_version, tp.title AS target_title
        FROM (
            SELECT pr.id, pr.kind, pr.space_id, pr.page_id, pr.parent_id, pr.base_version, pr.title, pr.rationale,
                pr.status, pr.author_type, pr.author_id, pr.reviewed_by, pr.reviewed_at, pr.result_page_id,
                pr.created_at, pr.added_lines, pr.removed_lines
            FROM proposals pr ${where} ORDER BY ${PROPOSAL_ORDER} LIMIT ${limitParam}
        ) pr
        LEFT JOIN pages tp ON tp.id = COALESCE(pr.page_id, pr.parent_id)
        LEFT JOIN users u ON pr.author_type = 'user' AND u.id = pr.author_id
        LEFT JOIN agents ag ON pr.author_type = 'agent' AND ag.id = pr.author_id
        ORDER BY ${PROPOSAL_ORDER}`;
}

interface ProposalSummaryRow {
    id: string;
    kind: "edit" | "create";
    space_id: string;
    page_id: string | null;
    parent_id: string | null;
    base_version: number | null;
    title: string;
    rationale: string;
    status: "open" | "accepted" | "rejected" | "withdrawn";
    author_type: string;
    author_id: string | null;
    author_name: string;
    reviewed_by: string | null;
    reviewed_at: DbDate | null;
    result_page_id: string | null;
    created_at: DbDate;
    current_version: number | null;
    target_title: string | null;
    added_lines: number | null;
    removed_lines: number | null;
}

/** Page size of a list: the default when unset, never below 1 and at most one above the public maximum (the route asks for one more to see whether a next page exists). */
function pageSize(limit: number | undefined, fallback = DEFAULT_PAGE): number {
    if (limit === undefined) return fallback;
    return Math.min(Math.max(1, Math.floor(limit)), MAX_PAGE + 1);
}

/** Proposals a listing shows: the target is readable by the actor (same rule as before), newest first. */
const PROPOSAL_BATCH = 200;

/**
 * Proposals a listing shows, newest first (created to the millisecond, then id), read in keyset batches from SQL until
 * `limit` visible rows are found or the rows run out. `after` is the cursor key [ms, id] of the last row of the previous
 * page. Visibility is checked against the cached levels of each space.
 */
async function visibleProposalRows(
    db: Db,
    a: Actor,
    i: { status?: string; spaceId?: string; pageId?: string; mine?: boolean },
    page: { limit: number; after?: string[] } = { limit: Infinity },
): Promise<ProposalSummaryRow[]> {
    const s = scope(db, a);
    const filters: { sql: string; value: unknown }[] = [];
    if (i.status) filters.push({ sql: "pr.status = ?", value: i.status });
    if (i.spaceId) filters.push({ sql: "pr.space_id = ?", value: i.spaceId });
    if (i.pageId) filters.push({ sql: "pr.page_id = ?", value: i.pageId });
    if (i.mine) {
        filters.push({ sql: "pr.author_type = ?", value: a.type });
        filters.push({ sql: "pr.author_id = ?", value: a.id });
    }
    const build = (after: string[] | undefined): { where: string; params: unknown[] } => {
        const clauses: string[] = [];
        const params: unknown[] = [];
        for (const f of filters) {
            params.push(f.value);
            clauses.push(f.sql.replace("?", `$${params.length}`));
        }
        if (after) {
            params.push(new Date(Number(after[0])).toISOString());
            const t = params.length;
            params.push(after[1] ?? "");
            const k = params.length;
            clauses.push(
                `(date_trunc('milliseconds', pr.created_at) < $${t}::timestamptz OR (date_trunc('milliseconds', pr.created_at) = $${t}::timestamptz AND pr.id < $${k}))`,
            );
        }
        return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
    };
    const out: ProposalSummaryRow[] = [];
    let after = page.after;
    // За малої видимості наступні порції завжди повні.
    let batch = Math.min(PROPOSAL_BATCH, page.limit + 16);
    for (;;) {
        const q = build(after);
        const rows = await db.query<ProposalSummaryRow>(
            proposalSummarySql(q.where, `$${q.params.length + 1}`),
            [...q.params, batch],
        );
        await s.access.prefetchLevels(rows.map((r) => r.space_id));
        for (const r of rows) {
            if (atLeast(levelOfProposal(a, await s.access.levels(r.space_id), r), "read")) {
                out.push(r);
                if (out.length >= page.limit) return out;
            }
        }
        if (rows.length < batch) return out;
        batch = PROPOSAL_BATCH;
        const last = rows[rows.length - 1] as ProposalSummaryRow;
        after = [String(toMs(last.created_at)), last.id];
    }
}

/**
 * Lazy fill for proposals written before the line counts existed: at most this many rows per list request. Each diff runs
 * in this process, so a few keep a list response short.
 */
const LINE_COUNT_FILL_PER_LIST = 5;
/** Only open proposals this recent are filled; older ones stay null. */
const LINE_COUNT_FILL_DAYS = 30;

/**
 * Stores the line counts of the listed rows that have none, and sets them on the rows. Only open proposals from the last
 * LINE_COUNT_FILL_DAYS days, at most LINE_COUNT_FILL_PER_LIST per request, and only texts below the in-process cap: a
 * large text is never diffed from a listing. Rows that already have counts cost no query. A failure leaves the rows as
 * they are, and the list still answers.
 */
async function fillLineCounts(db: Db, rows: ProposalSummaryRow[]): Promise<void> {
    const cutoff = Date.now() - LINE_COUNT_FILL_DAYS * DAY_MS;
    const wanted = rows.filter((r) => r.added_lines === null && r.status === "open" && toMs(r.created_at) >= cutoff);
    if (wanted.length === 0) return;
    try {
        // A proposal's base is the revision it was written against; a missing one counts as an empty base, as on the diff screen.
        const todo = await db.query<{ id: string; content_md: string; base_md: string | null }>(
            `SELECT pr.id, pr.content_md, rev.content_md AS base_md
               FROM proposals pr
               LEFT JOIN revisions rev ON rev.page_id = pr.page_id AND rev.version = pr.base_version
              WHERE pr.id = ANY($1::text[]) AND pr.added_lines IS NULL
                AND length(pr.content_md) < $2 AND length(COALESCE(rev.content_md, '')) < $2
              ORDER BY date_trunc('milliseconds', pr.created_at) DESC, pr.id DESC
              LIMIT $3`,
            [wanted.map((r) => r.id), IN_PROCESS_MAX_CHARS, LINE_COUNT_FILL_PER_LIST],
        );
        const byId = new Map(rows.map((r) => [r.id, r]));
        const filled: { id: string; added: number; removed: number }[] = [];
        for (const t of todo) {
            // Let other requests run between two diffs: a diff can take up to its timeout on this thread.
            await new Promise((resolve) => setImmediate(resolve));
            const counts = await countChangedLines(t.base_md ?? "", t.content_md);
            if (counts === null) continue;
            filled.push({ id: t.id, added: counts.added, removed: counts.removed });
            const row = byId.get(t.id);
            if (row) {
                row.added_lines = counts.added;
                row.removed_lines = counts.removed;
            }
        }
        if (filled.length === 0) return;
        // One statement for the whole batch; the IS NULL guard keeps a concurrent writer's numbers.
        await db.query(
            `UPDATE proposals pr SET added_lines = v.added, removed_lines = v.removed
               FROM unnest($1::text[], $2::int[], $3::int[]) AS v(id, added, removed)
              WHERE pr.id = v.id AND pr.added_lines IS NULL`,
            [filled.map((f) => f.id), filled.map((f) => f.added), filled.map((f) => f.removed)],
        );
    } catch (err) {
        console.warn(`[proposals] підрахунок рядків для списку пропущено: ${(err as Error).message}`);
    }
}

function proposalSummaryDto(r: ProposalSummaryRow): ProposalSummaryDto {
    return {
        id: r.id,
        kind: r.kind,
        spaceId: r.space_id,
        pageId: r.page_id,
        parentId: r.parent_id,
        baseVersion: r.base_version,
        currentVersion: r.kind === "edit" ? r.current_version : null,
        title: r.title,
        rationale: r.rationale,
        status: r.status,
        author: { type: r.author_type === "agent" ? "agent" : "user", id: r.author_id, name: r.author_name },
        reviewedBy: r.reviewed_by,
        reviewedAt: toIsoOrNull(r.reviewed_at),
        resultPageId: r.result_page_id,
        createdAt: toIso(r.created_at),
        targetTitle: r.target_title,
        addedLines: r.added_lines ?? null,
        removedLines: r.removed_lines ?? null,
    };
}

const PAGE_GONE_ON_ACCEPT = "Сторінку видалено: прийняти пропозицію неможливо, лише відхилити";
const MERGE_UNKNOWN_ON_ACCEPT = "Не вдалося автоматично перевірити злиття з поточною версією сторінки. Відкрийте diff і вирішіть вручну або прийміть примусово.";

/**
 * The target of an accept is gone (409 with its own code, so the screen can say so and stop offering a forced accept that
 * cannot succeed).
 */
const pageGoneOnAccept = (): AppError => new AppError(409, "page_gone", PAGE_GONE_ON_ACCEPT);

/** Row lock on the live target of an edit proposal, inside the caller's transaction. Soft-deleted or missing is a 409. */
async function lockLivePageForReview(t: Db, id: string): Promise<PageRow> {
    const row = await t.one<PageRow>(`${PAGE_SQL} WHERE p.id = $1 AND p.deleted_at IS NULL FOR UPDATE OF p`, [id]);
    if (!row) throw pageGoneOnAccept();
    return row;
}

async function proposalRowById(db: Db, id: string): Promise<ProposalRow | undefined> {
    return db.one<ProposalRow>(`${PROPOSAL_SQL} WHERE pr.id = $1`, [id]);
}

async function loadProposal(s: Scope, id: string): Promise<ProposalRow> {
    const row = await proposalRowById(s.db, id);
    if (!row || !(await canSeeProposal(s, row))) throw notFound("Пропозицію не знайдено");
    return row;
}

/**
 * The two merge fields of a proposal DTO: the three-way state, and the older boolean kept for existing clients
 * (true = clean, false = conflict, null = no verdict or not applicable).
 */
function setMergeFields(dto: ProposalDto, merge: MergeResult | null): void {
    dto.mergeState = merge?.state ?? null;
    dto.mergeable = merge === null || merge.state === "unknown" ? null : merge.state === "clean";
}

/** Proposal that is still open and that the actor may review (needs "edit" on its target). */
async function reviewableProposal(s: Scope, id: string): Promise<ProposalRow> {
    const row = await loadProposal(s, id);
    if (row.status !== "open") throw badRequest(`Пропозиція вже має статус: ${row.status}`);
    if (!atLeast(await proposalLevel(s, row), "edit")) throw forbidden();
    return row;
}

async function proposalDtoById(db: Db, actor: Actor, id: string): Promise<ProposalDto> {
    const row = await proposalRowById(db, id);
    if (!row) throw notFound("Пропозицію не знайдено");
    return proposalDto(scope(db, actor), row);
}

/** Moves an open proposal to a final status, inside the caller's transaction. */
async function closeProposal(
    t: Db,
    id: string,
    status: "accepted" | "rejected" | "withdrawn",
    reviewerId: string | null,
    note: string,
    resultPageId: string | null,
): Promise<void> {
    const cur = await t.one<{ status: string }>("SELECT status FROM proposals WHERE id = $1 FOR UPDATE", [id]);
    if (cur?.status !== "open") throw badRequest("Пропозиція вже оброблена");
    await t.query(
        `UPDATE proposals SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, result_page_id = $5
         WHERE id = $1`,
        [id, status, reviewerId, note, resultPageId],
    );
}

/**
 * Content of the page at the version the proposal was based on. Never falls back to the current text:
 * that would show a reader content they may no longer be allowed to see. Null when the base revision is gone.
 */
async function proposalBase(db: Db, r: ProposalRow): Promise<string | null> {
    const rev = await db.one<{ content_md: string }>("SELECT content_md FROM revisions WHERE page_id = $1 AND version = $2", [
        r.page_id,
        r.base_version,
    ]);
    return rev ? rev.content_md : null;
}

/**
 * The diff shown to reviewers is the proposal's own change: what the author actually changed. Null when the line diff
 * gives up on the size of the texts: the proposal still opens, and the screen says why there is no diff.
 */
async function proposalDiff(db: Db, r: ProposalRow): Promise<DiffLine[] | null> {
    // Only reached for readers of the target (loadProposal hides the rest), so the base text is readable here.
    // Base revision no longer readable: show the proposal as a full replacement without any current text.
    const base = r.kind === "create" ? "" : ((await proposalBase(db, r)) ?? "");
    // The same diff the stored counts of the list are made of (proposal-stats.ts), so both always agree.
    return proposalLines(base, r.content_md);
}

/** Merge check of an open edit proposal on top of the current page; null for every other proposal. */
async function proposalMerge(db: Db, r: ProposalRow): Promise<MergeResult | null> {
    if (r.kind !== "edit" || r.status !== "open") return null;
    const cur = await db.one<{ content_md: string }>("SELECT content_md FROM pages WHERE id = $1", [r.page_id]);
    const base = await proposalBase(db, r);
    // Without the base revision the change cannot be replayed, so there is no verdict either way.
    if (base === null) return { state: "unknown" };
    return mergeResultAsync(base, r.content_md, cur?.content_md ?? "");
}

function proposalServices(db: Db, notices: Notices): Part<
    "createProposal" | "listProposals" | "countProposals" | "getProposal" | "acceptProposal" | "rejectProposal" | "withdrawProposal"
> {
    return {
        async createProposal(a, i) {
            requireTool(a, i.kind === "edit" ? WRITE_TOOL.proposeEdit : WRITE_TOOL.proposeCreate);
            const s = scope(db, a);
            let spaceId: string;
            let pageId: string | null = null;
            let parentId: string | null = null;
            let baseVersion: number | null = null;
            let title: string;
            // An explicit title is one the author typed. An implicit one is the page's title at creation time.
            let titleExplicit = true;
            // The text the change is measured against: the base revision for an edit, nothing for a new page.
            let baseText = "";
            if (i.kind === "edit") {
                const page = await readPage(s, i.pageId, "propose");
                spaceId = page.row.space_id;
                pageId = page.row.id;
                baseVersion = checkInt(i.baseVersion, "baseVersion");
                const baseRev = await db.one<{ content_md: string }>("SELECT content_md FROM revisions WHERE page_id = $1 AND version = $2", [
                    page.row.id,
                    baseVersion,
                ]);
                if (!baseRev) throw badRequest(`Версії ${baseVersion} не існує: оновіть сторінку через read_page`);
                baseText = baseRev.content_md;
                const typed = typeof i.title === "string" ? oneLineTitle(i.title) : "";
                titleExplicit = typed !== "";
                title = typed || page.row.title;
            } else {
                title = requireTitle(i.title, "Назва");
                parentId = i.parentId ?? null;
                if (parentId) {
                    const parent = await readPage(s, parentId, "propose");
                    if (i.spaceId !== parent.row.space_id) throw badRequest("Батьківська сторінка належить іншому простору");
                    spaceId = parent.row.space_id;
                } else {
                    spaceId = i.spaceId;
                    await spaceFor(s, spaceId, "propose");
                }
            }
            const id = newId();
            const contentMd = await normalizeMarkdown(i.contentMd ?? "");
            // Counted before the transaction: a large diff runs on a worker, and no transaction should wait for it. A failed
            // count stores null and the proposal is created anyway.
            const changed = await countChangedLines(baseText, contentMd);
            await db.tx(async (t) => {
                await t.query(
                    `INSERT INTO proposals (id, kind, space_id, page_id, parent_id, base_version, title, content_md,
                                            rationale, author_type, author_id, title_explicit, added_lines, removed_lines)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
                    [
                        id,
                        i.kind,
                        spaceId,
                        pageId,
                        parentId,
                        baseVersion,
                        title,
                        contentMd,
                        i.rationale ?? "",
                        a.type,
                        a.id,
                        titleExplicit,
                        changed?.added ?? null,
                        changed?.removed ?? null,
                    ],
                );
                await audit(t, a, "proposal.create", "proposal", id, { kind: i.kind, spaceId, pageId, parentId });
            });
            return proposalDtoById(db, a, id);
        },

        async listProposals(a, i = {}) {
            const rows = await visibleProposalRows(db, a, i, { limit: pageSize(i.limit), after: decodeCursor(i.cursor, 2) });
            await fillLineCounts(db, rows);
            return rows.map(proposalSummaryDto);
        },

        async countProposals(a, i = {}) {
            return (await visibleProposalRows(db, a, i)).length;
        },

        async getProposal(a, id) {
            const s = scope(db, a);
            const row = await loadProposal(s, id);
            const dto = await proposalDto(s, row);
            // The real diff (against the base revision) and the merge check read page text: readers of the target only.
            // An author who lost read access gets their own text as a full replacement, with no base text, no current
            // text and no merge verdict.
            if (atLeast(await proposalLevel(s, row), "read")) {
                dto.diff = await proposalDiff(db, row);
                setMergeFields(dto, await proposalMerge(db, row));
            } else {
                dto.diff = await lineDiffAsync("", row.content_md);
                setMergeFields(dto, null);
            }
            return dto;
        },

        async acceptProposal(a, id, i = {}) {
            const s = scope(db, a);
            const p = await reviewableProposal(s, id);
            requireTool(a, p.kind === "edit" ? WRITE_TOOL.acceptEdit : WRITE_TOOL.acceptCreate);
            // Self-approval: the author of a proposal cannot accept it; a second reviewer must.
            if (isAuthor(a, p)) throw forbidden("Автор не може прийняти власну пропозицію");
            const force = i.force === true;
            const by = authorOf(p);
            const message = `Прийнято пропозицію ${id} (рецензент: ${a.name})`;
            await db.tx(async (t) => {
                // Lock the proposal first: a concurrent second accept stops here before touching any page.
                const locked = await t.one<{ status: string }>("SELECT status FROM proposals WHERE id = $1 FOR UPDATE", [id]);
                if (locked?.status !== "open") throw badRequest("Пропозиція вже оброблена");
                let resultPageId: string;
                if (p.kind === "edit") {
                    // Target deleted meanwhile: nothing is written to a deleted page. 409, not 404: the proposal itself is
                    // visible to the admin who can reject it, so a conflict tells them why accepting is impossible.
                    const page = await lockLivePageForReview(t, p.page_id ?? "");
                    const base = await t.one<{ content_md: string; title: string }>(
                        "SELECT content_md, title FROM revisions WHERE page_id = $1 AND version = $2",
                        [page.id, p.base_version],
                    );
                    let contentMd = p.content_md;
                    if (p.base_version !== page.version) {
                        // The page moved on: replay only the proposal's own change on top of the current text.
                        const merge: MergeResult = base
                            ? await mergeResultAsync(base.content_md, p.content_md, page.content_md)
                            : { state: "unknown" };
                        if (merge.state === "clean") contentMd = merge.text;
                        else if (!force) {
                            throw conflict(
                                merge.state === "unknown"
                                    ? MERGE_UNKNOWN_ON_ACCEPT
                                    : `Сторінку змінили після пропозиції (версія ${p.base_version} → ${page.version}), і зміни перетинаються. Відкрийте diff і вирішіть вручну або прийміть примусово.`,
                            );
                        }
                    }
                    // Title: an implicit title never changes the page's title. An explicit one applies when the
                    // author changed it; if the page's title also changed since the base, to something else, it conflicts.
                    let title = page.title;
                    if (p.title_explicit) {
                        const baseTitle = base ? base.title : null;
                        const authorChangedTitle = p.title !== baseTitle;
                        const pageChangedTitle = page.title !== baseTitle;
                        if (authorChangedTitle && pageChangedTitle && page.title !== p.title && !force) {
                            throw conflict(`Назву сторінки змінили після пропозиції (тепер «${page.title}»). Вирішіть вручну або прийміть примусово.`);
                        }
                        if (authorChangedTitle) title = p.title;
                    }
                    const next = { ...fieldsOf(page), title, contentMd };
                    await writeVersion(t, db, page, next, by, message);
                    await notices.pageChanged(t, by, pageOf(page), pageOf(page, next), a);
                    resultPageId = page.id;
                } else {
                    await lockSpaceTree(t, p.space_id);
                    // Parent deleted since the proposal: 409 like the edit case. Safe to check here because deletes take the space-tree lock.
                    if (p.parent_id && !(await t.one<{ id: string }>("SELECT id FROM pages WHERE id = $1 AND deleted_at IS NULL", [p.parent_id]))) {
                        throw pageGoneOnAccept();
                    }
                    if (p.parent_id) await lockLiveParent(t, p.space_id, p.parent_id);
                    resultPageId = newId();
                    // Owner: the human reviewer, or none. Never the proposer: an owner who is also the creator gets implicit
                    // edit (permissions.ts, creator-owner), and a human who may only propose must not gain edit this way.
                    // The proposer stays recorded as creator (insertPage below).
                    const owner = a.type === "user" ? a.id : null;
                    const created: NewPage = {
                        id: resultPageId,
                        spaceId: p.space_id,
                        parentId: p.parent_id,
                        title: p.title,
                        contentMd: p.content_md,
                        status: "published",
                        tags: [],
                        reviewIntervalDays: null,
                        ownerId: owner,
                        icon: "",
                        cover: "",
                        by,
                        message,
                    };
                    await insertPage(t, db, created);
                    await notices.pageCreated(t, by, created, a);
                }
                await closeProposal(t, id, "accepted", a.id, i.note ?? "", resultPageId);
                await audit(t, a, "proposal.accept", "proposal", id, { resultPageId, kind: p.kind, forced: force });
                await notices.proposalClosed(t, a, { id, pageId: resultPageId, author: by }, true);
            });
            return proposalDtoById(db, a, id);
        },

        async rejectProposal(a, id, i = {}) {
            const p = await reviewableProposal(scope(db, a), id);
            requireTool(a, WRITE_TOOL.rejectProposal);
            await db.tx(async (t) => {
                await closeProposal(t, p.id, "rejected", a.id, i.note ?? "", null);
                await audit(t, a, "proposal.reject", "proposal", id, { kind: p.kind });
                await notices.proposalClosed(t, a, { id, pageId: p.page_id, author: authorOf(p) }, false);
            });
            return proposalDtoById(db, a, id);
        },

        async withdrawProposal(a, id) {
            const p = await proposalRowById(db, id);
            if (!p) throw notFound("Пропозицію не знайдено");
            if (!isAuthor(a, p)) {
                await loadProposal(scope(db, a), id); // 404 unless the actor can see it at all
                throw forbidden("Відкликати може лише автор пропозиції");
            }
            // The author may withdraw even after losing read access: the answer carries no page text.
            requireTool(a, p.kind === "edit" ? WRITE_TOOL.proposeEdit : WRITE_TOOL.proposeCreate);
            await db.tx(async (t) => {
                await closeProposal(t, p.id, "withdrawn", null, "", null);
                await audit(t, a, "proposal.withdraw", "proposal", id, { kind: p.kind });
            });
            return proposalDtoById(db, a, id);
        },
    };
}

// ---------------------------------------------------------------------------
// Comments and search
// ---------------------------------------------------------------------------

const COMMENT_PAGE = 100;

async function requireCommentsOn(db: Db): Promise<void> {
    await settingsFor(db).ready;
    if (!settingsFor(db).get("content.commentsEnabled")) throw forbidden("Коментарі вимкнено адміністратором");
}

function requireCommentText(body: unknown): string {
    const text = requireText(body, "Коментар");
    if (codePointLength(text) > COMMENT_MAX_CHARS) throw badRequest(COMMENT_TOO_LONG);
    return text;
}

function commentServices(db: Db, notices: Notices): Part<"listComments" | "countComments" | "addComment" | "updateComment" | "deleteComment" | "resolveComment"> {
    return {
        async countComments(a, pageId) {
            const s = scope(db, a);
            await requireReadablePage(s, pageId);
            const row = await db.one<{ n: number }>("SELECT COUNT(*)::int AS n FROM comments WHERE page_id = $1", [pageId]);
            return Number(row?.n ?? 0);
        },

        async listComments(a, pageId, i = {}) {
            const s = scope(db, a);
            await requireReadablePage(s, pageId);
            // Oldest first; the cursor is the time and id of the last comment of the previous page (keyset on created_at, id). The
            // time, in milliseconds, serves when that comment was deleted meanwhile: none after it is then left out.
            const [at, after] = decodeCursor(i.cursor, 2) ?? [null, null];
            if (at !== null && !(/^\d{4}-[\d-]{5}T[\d:.]+Z$/.test(at) && Date.parse(at))) throw badRequest("Невірний курсор");
            const rows = await db.query<CommentRow>(
                `SELECT * FROM comments WHERE page_id = $1
                   AND ($2::text IS NULL OR (created_at, id) > (COALESCE((SELECT c.created_at FROM comments c WHERE c.id = $2::text), $4::timestamptz), $2::text))
                 ORDER BY created_at, id LIMIT $3`,
                [pageId, after, pageSize(i.limit, COMMENT_PAGE), at],
            );
            await s.names.prefetchRefs(rows.map((r) => ({ type: r.author_type, id: r.author_id })));
            const out: CommentDto[] = [];
            for (const r of rows) out.push(await commentDto(s, r));
            return out;
        },

        async addComment(a, pageId, body, anchor = null, parentId = null) {
            requireTool(a, WRITE_TOOL.addComment);
            await requireCommentsOn(db);
            const s = scope(db, a);
            await readPage(s, pageId, "comment");
            const text = requireCommentText(body);
            if (anchor && parentId !== null) throw badRequest("Відповідь не може мати власної цитати");
            const quoted = anchor ? requireAnchor(anchor) : null;
            const id = newId();
            await db.tx(async (t) => {
                const target = parentId === null ? null : await commentRow(t, parentId);
                if (target && target.page_id !== pageId) throw notFound("Коментар не знайдено");
                // The start of the thread alone is locked, so a reply and a deletion of the thread wait in one order.
                const thread = target && (await commentRow(t, target.parent_id ?? target.id, "FOR KEY SHARE"));
                // One INSERT with or without the anchor, so an anchored comment costs no extra query.
                await t.query(
                    "INSERT INTO comments (id, page_id, body, author_type, author_id, anchor_block_id, anchor_quote, parent_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
                    [id, pageId, text, a.type, a.id, quoted?.blockId ?? null, quoted?.quote ?? null, thread?.id ?? null],
                );
                // An answer to a resolved thread opens it again: among the resolved ones nobody would see it.
                if (thread?.resolved) await t.query("UPDATE comments SET resolved = FALSE WHERE id = $1", [thread.id]);
                await audit(t, a, "comment.add", "comment", id, { pageId });
                await notices.commentAdded(t, a, { id, pageId, body: text, thread: thread?.id ?? null });
            });
            return commentDto(s, await commentRow(db, id));
        },

        async updateComment(a, commentId, body) {
            requireTool(a, WRITE_TOOL.updateComment);
            await requireCommentsOn(db);
            const s = scope(db, a);
            const row = await commentRow(db, commentId);
            await readPage(s, row.page_id, "comment");
            if (!isAuthor(a, row)) throw forbidden("Змінити коментар може лише його автор");
            const text = requireCommentText(body);
            if (text !== row.body) {
                await db.tx(async (t) => {
                    await t.query("UPDATE comments SET body = $2, edited_at = now() WHERE id = $1", [commentId, text]);
                    await audit(t, a, "comment.update", "comment", commentId, { pageId: row.page_id });
                    await notices.commentChanged(t, a, { id: commentId, pageId: row.page_id, before: row.body, after: text });
                });
            }
            return commentDto(s, await commentRow(db, commentId));
        },

        async deleteComment(a, commentId) {
            requireTool(a, WRITE_TOOL.deleteComment);
            const { page_id: pageId, ...found } = await commentRow(db, commentId);
            const { level } = await readPage(scope(db, a), pageId, isAuthor(a, found) ? "read" : "admin");
            await db.tx(async (t) => {
                await commentRow(t, commentId, "FOR UPDATE");
                const replies = await t.query<CommentRow>("SELECT * FROM comments WHERE parent_id = $1", [commentId]);
                if (!atLeast(level, "admin") && replies.some((reply) => !isAuthor(a, reply))) throw conflict("На коментар уже відповіли: видалити його може лише адміністратор");
                await t.query("DELETE FROM comments WHERE id = $1", [commentId]);
                await forgetComments(t, [commentId, ...replies.map((reply) => reply.id)], pageId);
                await audit(t, a, "comment.delete", "comment", commentId, { pageId, replies: replies.length });
            });
        },

        async resolveComment(a, commentId, resolved) {
            requireTool(a, WRITE_TOOL.resolveComment);
            const s = scope(db, a);
            const row = await commentRow(db, commentId);
            await readPage(s, row.page_id, isAuthor(a, row) ? "read" : "edit");
            if (row.parent_id !== null) throw badRequest("Вирішують усе обговорення, а не окрему відповідь");
            await db.tx(async (t) => {
                await t.query("UPDATE comments SET resolved = $2 WHERE id = $1", [commentId, resolved]);
                await audit(t, a, "comment.resolve", "comment", commentId, { pageId: row.page_id, resolved });
            });
            return commentDto(scope(db, a), await commentRow(db, commentId));
        },
    };
}

function searchServices(db: Db): Part<"search" | "searchDetailed"> {
    const detailed = async (a: Actor, q: string, i: SearchOptions = {}): Promise<SearchResult> => {
        const began = Date.now();
        const s = scope(db, a);
        // Readable page ids per space, once per request. Users read the access map directly (one page load per space);
        // agents go through the access cache, which also checks that their token is still live.
        const memo = new Map<string, Promise<string[] | undefined>>();
        const readableIdsOnce = (spaceId: string): Promise<string[] | undefined> => {
            let hit = memo.get(spaceId);
            if (!hit) {
                hit = (async () => {
                    if (a.type === "agent") {
                        const view = await s.access.view(spaceId);
                        if (!view) return undefined;
                        return [...view.levels].filter(([, level]) => atLeast(level, "read")).map(([id]) => id);
                    }
                    const levels = await spaceAccessMap(db, a, spaceId);
                    return [...levels].filter(([, level]) => atLeast(level, "read")).map(([id]) => id);
                })();
                memo.set(spaceId, hit);
            }
            return hit;
        };
        const out = await runSearch(db, {
            query: typeof q === "string" ? q : "",
            mode: i.mode === "any" ? "any" : "all",
            limit: clampLimit(i.limit, 20, 50),
            spaceId: i.spaceId,
            admin: a.type === "user" && a.isAdmin,
            readableIds: (spaceId) => readableIdsOnce(spaceId),
            // All matching spaces at once: one access check instead of one per space.
            readableIdsMany: async (spaceIds) => {
                if (a.type === "agent" && !(await s.access.alive())) return new Map<string, string[]>();
                return readablePagesBatch(db, a, spaceIds);
            },
        });
        const limit = clampLimit(i.limit,20,50);
        const hits = [...out.hits];
        let extra = 0;
        if (hits.length < limit && typeof q === "string") {
            const more = await semanticHits(db,q,i.spaceId,readableIdsOnce).catch(()=>[]);
            for (const hit of more) {
                if (hits.length >= limit) break;
                if (!hits.some(h=>h.pageId===hit.pageId)) { hits.push(hit); extra++; }
            }
        }
        return { hits, suggestion: out.suggestion, total: out.total + extra, tookMs: Date.now() - began };
    };
    return {
        async search(a, q, i = {}) {
            return (await detailed(a, q, i)).hits;
        },
        searchDetailed: detailed,
    };
}

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

async function assertAdminOn(s: Scope, resourceType: "space" | "page", resourceId: string): Promise<void> {
    if (resourceType === "page") await readPage(s, resourceId, "admin");
    else await spaceFor(s, resourceId, "admin");
}

function grantServices(db: Db): Part<"listGrants" | "listPrincipalGrants" | "setGrant" | "removeGrant" | "effectiveLevel"> {
    return {
        async listPrincipalGrants(a, principalType, principalId) {
            assertWorkspaceAdmin(a);
            const s = scope(db, a);
            const rows = await db.query<GrantRow & { id: string; space_id: string | null; space_key: string | null; resource_title: string | null }>(
                `SELECT g.id, g.resource_type, g.resource_id, g.principal_type, g.principal_id, g.level,
                        COALESCE(s.id, ps.id) AS space_id, COALESCE(s.key, ps.key) AS space_key,
                        COALESCE(s.name, p.title) AS resource_title
                 FROM grants g
                 LEFT JOIN spaces s ON g.resource_type = 'space' AND s.id = g.resource_id
                 LEFT JOIN pages p ON g.resource_type = 'page' AND p.id = g.resource_id
                 LEFT JOIN spaces ps ON ps.id = p.space_id
                 WHERE g.principal_type = $1 AND g.principal_id = $2
                 ORDER BY g.created_at, g.id`,
                [principalType, principalId],
            );
            const principalName = await s.names.name(principalType, principalId);
            return rows.map((r) => ({
                id: r.id,
                resourceType: r.resource_type,
                resourceId: r.resource_id,
                principalType: r.principal_type,
                principalId: r.principal_id,
                principalName,
                level: r.level,
                spaceId: r.space_id,
                spaceKey: r.space_key,
                resourceTitle: r.resource_title,
            }));
        },

        async listGrants(a, resourceType, resourceId) {
            const s = scope(db, a);
            await assertAdminOn(s, resourceType, resourceId);
            const rows = await db.query<GrantRow>(
                "SELECT * FROM grants WHERE resource_type = $1 AND resource_id = $2 ORDER BY created_at",
                [resourceType, resourceId],
            );
            const out: GrantDto[] = [];
            for (const r of rows) out.push(await grantDto(s, r));
            return out;
        },

        async setGrant(a, i) {
            const s = scope(db, a);
            await assertAdminOn(s, i.resourceType, i.resourceId);
            if (!isLevel(i.level)) throw badRequest("Невідомий рівень доступу");
            if (!(await principalExists(db, i.principalType, i.principalId))) throw badRequest("Невідомий суб'єкт доступу");
            const grant = await db.tx(async (t) => {
                const row = (await t.one<GrantRow>(
                    `INSERT INTO grants (id, resource_type, resource_id, principal_type, principal_id, level)
                     VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (resource_type, resource_id, principal_type, principal_id)
                     DO UPDATE SET level = EXCLUDED.level
                     RETURNING *`,
                    [newId(), i.resourceType, i.resourceId, i.principalType, i.principalId, i.level],
                )) as GrantRow;
                await audit(t, a, "grant.set", i.resourceType, i.resourceId, {
                    principalType: i.principalType,
                    principalId: i.principalId,
                    level: i.level,
                });
                return row;
            });
            return grantDto(s, grant);
        },

        async removeGrant(a, grantId) {
            const s = scope(db, a);
            const row = await db.one<GrantRow>("SELECT * FROM grants WHERE id = $1", [grantId]);
            if (!row) throw notFound("Доступ не знайдено");
            // A workspace admin may always clean up a grant, even one left on a soft-deleted page or archived space.
            if (!(a.type === "user" && a.isAdmin)) await assertAdminOn(s, row.resource_type, row.resource_id);
            await db.tx(async (t) => {
                await t.query("DELETE FROM grants WHERE id = $1", [grantId]);
                await audit(t, a, "grant.remove", row.resource_type, row.resource_id, {
                    principalType: row.principal_type,
                    principalId: row.principal_id,
                    level: row.level,
                });
            });
        },

        async effectiveLevel(a, i) {
            await assertAdminOn(scope(db, a), i.resourceType, i.resourceId);
            return { level: await effectiveFor(db, i.principalType, i.principalId, i.resourceType, i.resourceId) };
        },
    };
}

// ---------------------------------------------------------------------------
// Admin (workspace admins only, humans only) and directory
// ---------------------------------------------------------------------------

function adminServices(db: Db): Part<
    | "listUsers"
    | "createUser"
    | "updateUser"
    | "changePassword"
    | "listGroups"
    | "createGroup"
    | "setGroupMembers"
    | "listAgents"
    | "createAgent"
    | "updateAgent"
    | "listTokens"
    | "createToken"
    | "revokeToken"
    | "listAudit"
    | "directory"
> {
    return {
        async listUsers(a) {
            assertWorkspaceAdmin(a);
            const rows = await db.query<UserRow>("SELECT * FROM users ORDER BY created_at, email");
            return rows.map(userDto);
        },

        async createUser(a, i) {
            assertWorkspaceAdmin(a);
            const email = normalizeEmail(i.email);
            if (!isPlausibleEmail(email)) throw badRequest("Некоректна електронна пошта");
            // security.allowedEmailDomains applies to new accounts only: an existing address is never re-checked.
            const domains = settingsFor(db).get("security.allowedEmailDomains").map((d) => d.toLowerCase());
            if (domains.length && !domains.includes(email.slice(email.lastIndexOf("@") + 1))) {
                throw badRequest(`Пошта має бути в одному з дозволених доменів: ${domains.join(", ")}`);
            }
            const name = requireText(i.name, "Ім'я");
            // An imported hash is not checked against the password rules: they apply when its owner next changes it.
            if ("passwordHash" in i) {
                if (!isPasswordHash(i.passwordHash)) throw badRequest("Невідомий формат хешу пароля");
            } else checkPassword(db, i.password);
            const duplicate = "Користувач з такою поштою вже існує";
            if (await db.one("SELECT id FROM users WHERE email = $1", [email])) throw conflict(duplicate);
            const id = newId();
            const hash = "passwordHash" in i ? i.passwordHash : await hashPassword(i.password);
            const isAdmin = i.isAdmin === true;
            const disabled = i.disabled === true;
            await onDuplicate(duplicate, () =>
                db.tx(async (t) => {
                    await t.query(
                        "INSERT INTO users (id, email, name, password_hash, is_admin, disabled) VALUES ($1, $2, $3, $4, $5, $6)",
                        [id, email, name, hash, isAdmin, disabled],
                    );
                    await audit(t, a, "user.create", "user", id, { email, isAdmin });
                }),
            );
            return userDto(await userRow(db, id));
        },

        async updateUser(a, id, i) {
            assertWorkspaceAdmin(a);
            await userRow(db, id);
            if (id === a.id && (i.isAdmin === false || i.disabled === true)) {
                throw badRequest("Не можна позбавити себе прав адміністратора або вимкнути власний обліковий запис");
            }
            const name = i.name === undefined ? undefined : requireText(i.name, "Ім'я");
            if (i.password !== undefined) checkPassword(db, i.password);
            const hash = i.password !== undefined ? await hashPassword(i.password) : undefined;
            await db.tx(async (t) => {
                // Read under the row lock and every column computed from it: a concurrent change to this user (a disable,
                // a password reset) is kept, never written back over from a copy read before this transaction.
                const row = await t.one<UserRow>("SELECT * FROM users WHERE id = $1 FOR UPDATE", [id]);
                if (!row) throw notFound("Користувача не знайдено");
                const isAdmin = i.isAdmin ?? row.is_admin;
                const disabled = i.disabled ?? row.disabled;
                await t.query(
                    "UPDATE users SET name = $2, is_admin = $3, disabled = $4, password_hash = $5 WHERE id = $1",
                    [id, name ?? row.name, isAdmin, disabled, hash ?? row.password_hash],
                );
                // A new password, or switching the account off, ends every session the user already has, in the same
                // transaction. Sessions are deleted rather than hidden, so enabling the account again cannot revive them.
                if (i.password !== undefined || disabled) await t.query("DELETE FROM sessions WHERE user_id = $1", [id]);
                await audit(t, a, "user.update", "user", id, { changed: changedKeys(i) });
            });
            // After the commit, so no request can re-cache the old state in between.
            forgetUser(db, id);
            return userDto(await userRow(db, id));
        },

        async changePassword(a, i) {
            if (a.type !== "user") throw forbidden("Потрібен обліковий запис людини");
            const hash = await hashPassword(checkPassword(db, i.password));
            await db.tx(async (t) => {
                const changed = await t.one("UPDATE users SET password_hash = $3 WHERE id = $1 AND password_hash = $2 RETURNING id", [a.id, i.verifiedHash, hash]);
                if (!changed) throw conflict("Пароль щойно змінили. Увійдіть ще раз");
                await t.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2::text", [a.id, i.keepSession ? sha256(i.keepSession) : null]);
                await audit(t, a, "user.update", "user", a.id, { changed: ["password"] });
            });
            forgetUser(db, a.id);
        },

        async listGroups(a) {
            assertWorkspaceAdmin(a);
            return loadGroups(db, new Names(db));
        },

        async createGroup(a, i) {
            assertWorkspaceAdmin(a);
            const name = normalizeName(requireText(i.name, "Назва групи"));
            const duplicate = `Група «${name}» вже існує`;
            if (await db.one("SELECT id FROM groups WHERE lower(name) = lower($1)", [name])) throw conflict(duplicate);
            const id = newId();
            await onDuplicate(duplicate, () =>
                db.tx(async (t) => {
                    await t.query("INSERT INTO groups (id, name, description) VALUES ($1, $2, $3)", [id, name, i.description ?? ""]);
                    await audit(t, a, "group.create", "group", id, { name });
                }),
            );
            return (await loadGroups(db, new Names(db), id))[0];
        },

        async setGroupMembers(a, groupId, members, expected) {
            assertWorkspaceAdmin(a);
            const group = await db.one<GroupRow>("SELECT * FROM groups WHERE id = $1", [groupId]);
            if (!group) throw notFound("Групу не знайдено");
            if (group.is_everyone || group.id === EVERYONE) throw badRequest("Склад групи «Всі» визначається автоматично");
            const current = new Set(
                (await db.query<{ member_type: string; member_id: string }>("SELECT member_type, member_id FROM group_members WHERE group_id = $1", [groupId])).map(
                    (r) => `${r.member_type}:${r.member_id}`,
                ),
            );
            const unique = new Map<string, { type: "user" | "agent"; id: string }>();
            for (const m of members) {
                if (m.type !== "user" && m.type !== "agent") throw badRequest("Невідомий тип учасника");
                const principal = await db.one<{ disabled: boolean }>(`SELECT disabled FROM ${PRINCIPAL_TABLE[m.type]} WHERE id = $1`, [m.id]);
                if (!principal) throw badRequest("Учасника не знайдено");
                // A disabled account is hidden from the directory, so it cannot be newly added. Keeping an existing
                // membership unchanged is allowed, so a group is not rewritten around an account that was switched off.
                if (principal.disabled && !current.has(`${m.type}:${m.id}`)) {
                    throw badRequest("Вимкнений обліковий запис не можна додати до групи");
                }
                unique.set(`${m.type}:${m.id}`, { type: m.type, id: m.id });
            }
            await db.tx(async (t) => {
                // The group is locked first, so two saves of one group run one after the other, each on the other's result.
                await t.one("SELECT id FROM groups WHERE id = $1 FOR UPDATE", [groupId]);
                // The editor's snapshot must still be the membership: a change made since it was loaded is refused (409),
                // not silently replaced by this list.
                if (expected) {
                    const now = new Set(
                        (await t.query<{ member_type: string; member_id: string }>("SELECT member_type, member_id FROM group_members WHERE group_id = $1", [groupId])).map(
                            (r) => `${r.member_type}:${r.member_id}`,
                        ),
                    );
                    const seen = new Set(expected.map((m) => `${m.type}:${m.id}`));
                    const unchanged = now.size === seen.size && [...seen].every((key) => now.has(key));
                    if (!unchanged) throw conflict("Склад групи змінили після того, як її відкрили. Оновіть список і внесіть зміни знову");
                }
                await t.query("DELETE FROM group_members WHERE group_id = $1", [groupId]);
                for (const m of unique.values()) {
                    await t.query("INSERT INTO group_members (group_id, member_type, member_id) VALUES ($1, $2, $3)", [groupId, m.type, m.id]);
                }
                await audit(t, a, "group.members", "group", groupId, { count: unique.size });
            });
            return (await loadGroups(db, new Names(db), groupId))[0];
        },

        async listAgents(a) {
            assertWorkspaceAdmin(a);
            const rows = await db.query<AgentRow>("SELECT * FROM agents ORDER BY name");
            return rows.map(agentDto);
        },

        async createAgent(a, i) {
            assertWorkspaceAdmin(a);
            const name = normalizeName(requireText(i.name, "Назва агента"));
            const duplicate = `Агент «${name}» вже існує`;
            if (await db.one("SELECT id FROM agents WHERE lower(name) = lower($1)", [name])) throw conflict(duplicate);
            const id = newId();
            await onDuplicate(duplicate, () =>
                db.tx(async (t) => {
                    await t.query("INSERT INTO agents (id, name, description, created_by) VALUES ($1, $2, $3, $4)", [id, name, i.description ?? "", a.id]);
                    await audit(t, a, "agent.create", "agent", id, { name });
                }),
            );
            return agentDto(await agentRow(db, id));
        },

        async updateAgent(a, id, i) {
            assertWorkspaceAdmin(a);
            const current = await agentRow(db, id);
            const requested = i.name === undefined ? undefined : normalizeName(requireText(i.name, "Назва агента"));
            const duplicate = `Агент «${requested ?? current.name}» вже існує`;
            if (requested !== undefined && requested !== current.name && (await db.one("SELECT id FROM agents WHERE lower(name) = lower($1) AND id <> $2", [requested, id]))) {
                throw conflict(duplicate);
            }
            await onDuplicate(duplicate, () =>
                db.tx(async (t) => {
                    // Read under the row lock and every column computed from it, so a concurrent disable is not undone by this
                    // rename (and the other way round).
                    const row = await t.one<AgentRow>("SELECT * FROM agents WHERE id = $1 FOR UPDATE", [id]);
                    if (!row) throw notFound("Агента не знайдено");
                    const name = requested ?? row.name;
                    const description = i.description ?? row.description;
                    const disabled = i.disabled ?? row.disabled;
                    await t.query("UPDATE agents SET name = $2, description = $3, disabled = $4 WHERE id = $1", [id, name, description, disabled]);
                    await audit(t, a, "agent.update", "agent", id, { changed: changedKeys(i) });
                }),
            );
            forgetAgent(db, id);
            return agentDto(await agentRow(db, id));
        },

        async listTokens(a, agentId) {
            assertWorkspaceAdmin(a);
            await agentRow(db, agentId);
            const rows = await db.query<TokenRow>("SELECT * FROM agent_tokens WHERE agent_id = $1 ORDER BY created_at DESC", [agentId]);
            return rows.map(tokenDto);
        },

        async createToken(a, agentId, i) {
            assertWorkspaceAdmin(a);
            await agentRow(db, agentId);
            const name = requireText(i.name, "Назва токена");
            if (!TOKEN_LEVELS.includes(i.maxLevel)) throw badRequest("Максимальний рівень: читання, коментування, пропозиції або редагування");
            const expiresAt = tokenExpiry(db, i.expiresAt ?? null);
            const spaceIds = i.spaceIds ?? null;
            const pageIds = i.pageIds ?? null;
            const tools = i.tools ?? null;
            if (tools !== null && !Array.isArray(tools)) throw badRequest("Інструменти мають бути списком назв");
            const unknownTools = (tools ?? []).filter((n) => !MCP_TOOLS.some((tool) => tool.name === n) && !STUDIO_TOKEN_TOOLS.has(n));
            if (unknownTools.length) throw badRequest(`Невідомі інструменти: ${unknownTools.join(", ")}`);
            const created = await db.tx(async (t) => {
                const out = await createAgentToken(t, {
                    agentId,
                    name,
                    spaceIds,
                    pageIds,
                    maxLevel: i.maxLevel,
                    tools,
                    expiresAt,
                    createdBy: a.id,
                });
                await audit(t, a, "token.create", "token", out.id, {
                    agentId,
                    name,
                    maxLevel: i.maxLevel,
                    spaceIds,
                    pageIds,
                    tools,
                    expiresAt,
                });
                return out;
            });
            return { token: created.token, info: tokenDto(await tokenRow(db, created.id)) };
        },

        async revokeToken(a, tokenId) {
            assertWorkspaceAdmin(a);
            const row = await tokenRow(db, tokenId);
            await db.tx(async (t) => {
                await t.query("UPDATE agent_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1", [tokenId]);
                await audit(t, a, "token.revoke", "token", tokenId, { agentId: row.agent_id });
            });
            forgetToken(db, tokenId);
        },

        async listAudit(a, i = {}) {
            assertWorkspaceAdmin(a);
            const s = scope(db, a);
            const limit = clampLimit(i.limit, 100, 500);
            const w = new Where();
            if (i.before !== undefined) w.add("id < ?", i.before);
            if (i.actorType) w.add("actor_type = ?", i.actorType);
            if (i.actorId) w.add("actor_id = ?", i.actorId);
            if (i.resourceId) w.add("resource_id = ?", i.resourceId);
            w.params.push(limit);
            const rows = await db.query<AuditRow>(
                `SELECT * FROM audit_log ${w.sql} ORDER BY id DESC LIMIT $${w.params.length}`,
                w.params,
            );
            await s.names.prefetchRefs(rows.map((r) => ({ type: r.actor_type, id: r.actor_id })));
            const out: AuditDto[] = [];
            for (const r of rows) out.push(await auditDto(s, r));
            return out;
        },

        async directory(a) {
            if (a.type !== "user") throw forbidden();
            return {
                users: await db.query<{ id: string; name: string }>("SELECT id, name FROM users WHERE NOT disabled ORDER BY name"),
                agents: await db.query<{ id: string; name: string }>("SELECT id, name FROM agents WHERE NOT disabled ORDER BY name"),
                groups: await db.query<{ id: string; name: string }>("SELECT id, name FROM groups ORDER BY name"),
            };
        },
    };
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

const ATTACHMENT_META = "sha256, id, page_id, file_name, mime_type, size_bytes, uploaded_by_type, uploaded_by_id, created_at";

interface AttachmentRow {
    sha256: string;
    id: string;
    page_id: string;
    file_name: string;
    mime_type: string;
    size_bytes: number | string;
    uploaded_by_type: string;
    uploaded_by_id: string | null;
    created_at: DbDate;
}

async function attachmentDto(s: Scope, r: AttachmentRow): Promise<AttachmentDto> {
    return {
        id: r.id,
        pageId: r.page_id,
        fileName: r.file_name,
        mimeType: r.mime_type,
        sizeBytes: Number(r.size_bytes),
        uploadedBy: await s.names.ref(r.uploaded_by_type, r.uploaded_by_id),
        createdAt: toIso(r.created_at),
        url: `/api/attachments/${r.id}`,
    };
}

/** Metadata of a live attachment (soft-deleted rows count as missing). Does not check permissions. */
async function attachmentMeta(db: Db, id: string): Promise<AttachmentRow> {
    const row = plausibleId(id)
        ? await db.one<AttachmentRow>(`SELECT ${ATTACHMENT_META} FROM attachments WHERE id = $1 AND deleted_at IS NULL`, [id])
        : undefined;
    if (!row) throw notFound("Вкладення не знайдено");
    return row;
}

function attachmentServices(db: Db): Part<"uploadAttachment" | "listAttachments" | "getAttachment" | "openAttachment" | "deleteAttachment"> {
    const openAttachment: Services["openAttachment"] = async (a, id) => {
        const s = scope(db, a);
        const meta = await attachmentMeta(db, id);
        // An unreadable page answers exactly like a missing attachment, so the reply never shows that the page exists.
        await readPage(s, meta.page_id).catch(() => {
            throw notFound("Вкладення не знайдено");
        });
        return { ...(await attachmentDto(s, meta)), content: await storedFile(db, meta.sha256) };
    };

    return {
        openAttachment,

        async uploadAttachment(a, pageId, i) {
            requireTool(a, WRITE_TOOL.uploadAttachment);
            await settingsFor(db).ready;
            if (!settingsFor(db).get("content.attachmentsEnabled")) throw forbidden("Вкладення вимкнено адміністратором");
            const s = scope(db, a);
            await readPage(s, pageId, "edit");
            const file = checkUpload(i);
            await scanFile(file.data);
            const id = newId();
            await db.tx(async (t) => {
                const hash=sha256Hex(file.data);
                await storeBlob(t,pageId,hash,file.data);
                await t.query(
                    `INSERT INTO attachments (id, page_id, file_name, mime_type, size_bytes, sha256, data, uploaded_by_type, uploaded_by_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
                    [id, pageId, file.fileName, file.mimeType, file.data.length, hash, Buffer.alloc(0), a.type, a.id],
                );
                // The file name is part of the page's search text. Clearing the index stamp makes the page stale in this same
                // commit, so the sweep re-indexes it even if the queued run below is lost (a crash after the commit).
                await t.query("UPDATE pages SET search_indexed_at = NULL WHERE id = $1", [pageId]);
                await audit(t, a, "attachment.upload", "attachment", id, {
                    pageId,
                    fileName: file.fileName,
                    mimeType: file.mimeType,
                    sizeBytes: file.data.length,
                });
            });
            scheduleIndex(db, pageId);
            return attachmentDto(s, await attachmentMeta(db, id));
        },

        async listAttachments(a, pageId) {
            const s = scope(db, a);
            await requireReadablePage(s, pageId);
            const rows = await db.query<AttachmentRow>(
                `SELECT ${ATTACHMENT_META} FROM attachments WHERE page_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`,
                [pageId],
            );
            await s.names.prefetchRefs(rows.map((r) => ({ type: r.uploaded_by_type, id: r.uploaded_by_id })));
            const out: AttachmentDto[] = [];
            for (const r of rows) out.push(await attachmentDto(s, r));
            return out;
        },

        async getAttachment(a, id) {
            const { content, ...file } = await openAttachment(a, id);
            return { ...file, data: "data" in content ? content.data : await readFile(content.path) };
        },

        async deleteAttachment(a, id) {
            requireTool(a, WRITE_TOOL.deleteAttachment);
            const s = scope(db, a);
            const meta = await attachmentMeta(db, id);
            await readPage(s, meta.page_id, "edit").catch((err: unknown) => {
                // Hidden page: the same answer as a missing attachment. A page the actor can see but may not edit keeps its 403.
                if (err instanceof AppError && err.status === 403) throw err;
                throw notFound("Вкладення не знайдено");
            });
            await db.tx(async (t) => {
                await t.query("UPDATE attachments SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL", [id]);
                await collectBlobs(t,meta.sha256);
                // Same freshness mark as an upload: the page's stems drop the file name in the sweep even if the run below is lost.
                await t.query("UPDATE pages SET search_indexed_at = NULL WHERE id = $1", [meta.page_id]);
                await audit(t, a, "attachment.delete", "attachment", id, { pageId: meta.page_id, fileName: meta.file_name });
            });
            // After the commit: an indexer run must not read the page while the deletion is still uncommitted.
            scheduleIndex(db, meta.page_id);
        },
    };
}

// ---------------------------------------------------------------------------
// Outgoing webhooks (workspace admin only)
// ---------------------------------------------------------------------------

function webhookDto(r: WebhookRow): WebhookDto {
    return {
        id: r.id,
        url: r.url,
        events: asStringList(r.events),
        spaceIds: asNullableList(r.space_ids),
        active: r.active,
        createdAt: toIso(r.created_at),
        lastStatus: r.last_status === null || r.last_status === undefined ? null : Number(r.last_status),
        lastError: r.last_error ?? null,
        lastAt: toIsoOrNull(r.last_at),
    };
}

async function webhookRow(db: Db, id: string): Promise<WebhookRow> {
    const row = await db.one<WebhookRow>("SELECT * FROM webhooks WHERE id = $1", [id]);
    if (!row) throw notFound("Вебхук не знайдено");
    return row;
}

/** null = all spaces. An explicit list must name existing spaces; an empty list is refused (it would match nothing). */
async function normalizeSpaceIds(db: Db, v: unknown): Promise<string[] | null> {
    if (v === undefined || v === null) return null;
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || !x)) {
        throw badRequest("Простори: оберіть хоча б один або залиште порожнім (усі простори)");
    }
    const ids = [...new Set(v as string[])];
    for (const id of ids) {
        if (!(await db.one("SELECT id FROM spaces WHERE id = $1", [id]))) throw badRequest(`Простір не знайдено: ${id}`);
    }
    return ids;
}

function webhookServices(db: Db): Part<"listWebhooks" | "createWebhook" | "updateWebhook" | "deleteWebhook" | "testWebhook"> {
    return {
        async listWebhooks(a) {
            assertWorkspaceAdmin(a);
            const rows = await db.query<WebhookRow>("SELECT * FROM webhooks ORDER BY created_at, id");
            return rows.map(webhookDto);
        },

        async createWebhook(a, i) {
            assertWorkspaceAdmin(a);
            const url = parseWebhookUrl(i.url);
            const events = normalizeEvents(i.events);
            const spaceIds = await normalizeSpaceIds(db, i.spaceIds);
            await checkWebhookTarget(url);
            const id = newId();
            const secret = newWebhookSecret();
            await db.tx(async (t) => {
                await t.query(
                    `INSERT INTO webhooks (id, url, secret, events, space_ids, active)
                     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
                    [id, url.toString(), await settingsFor(db).sealWebhook(t, id, secret), JSON.stringify(events), spaceIds === null ? null : JSON.stringify(spaceIds), i.active ?? true],
                );
                // The audit row keeps the host only: a URL may carry tokens in its path or query.
                await audit(t, a, "webhook.create", "webhook", id, { host: url.host, events, spaceIds });
            });
            return { ...webhookDto(await webhookRow(db, id)), secret };
        },

        async updateWebhook(a, id, i) {
            assertWorkspaceAdmin(a);
            await webhookRow(db, id);
            const url = i.url === undefined ? null : parseWebhookUrl(i.url);
            const events = i.events === undefined ? undefined : normalizeEvents(i.events);
            const spaceIds = i.spaceIds === undefined ? undefined : await normalizeSpaceIds(db, i.spaceIds);
            if (url) await checkWebhookTarget(url);
            const secret = i.rotateSecret === true ? newWebhookSecret() : null;
            await db.tx(async (t) => {
                // Read under the row lock: a field this call does not send keeps its current value, so a concurrent secret
                // rotation or toggle is not written back over.
                const row = await t.one<WebhookRow>("SELECT * FROM webhooks WHERE id = $1 FOR UPDATE", [id]);
                if (!row) throw notFound("Вебхук не знайдено");
                const nextSpaceIds = spaceIds === undefined ? asNullableList(row.space_ids) : spaceIds;
                await t.query(
                    `UPDATE webhooks SET url = $2, events = $3::jsonb, space_ids = $4::jsonb, active = $5, secret = $6 WHERE id = $1`,
                    [
                        id,
                        url ? url.toString() : row.url,
                        JSON.stringify(events ?? asStringList(row.events)),
                        nextSpaceIds === null ? null : JSON.stringify(nextSpaceIds),
                        i.active ?? row.active,
                        secret ? await settingsFor(db).sealWebhook(t, id, secret) : row.secret,
                    ],
                );
                await audit(t, a, "webhook.update", "webhook", id, {
                    changed: changedKeys(i).filter((k) => k !== "rotateSecret"),
                    host: url ? url.host : undefined,
                    secretRotated: secret !== null,
                });
            });
            return { ...webhookDto(await webhookRow(db, id)), ...(secret ? { secret } : {}) };
        },

        async deleteWebhook(a, id) {
            assertWorkspaceAdmin(a);
            const row = await webhookRow(db, id);
            await db.tx(async (t) => {
                await t.query("DELETE FROM webhooks WHERE id = $1", [id]);
                await audit(t, a, "webhook.delete", "webhook", id, { host: new URL(row.url).host });
            });
        },

        async testWebhook(a, id): Promise<WebhookTestResult> {
            assertWorkspaceAdmin(a);
            const row = await webhookRow(db, id);
            return deliverTest(db, row, { id: a.id, name: a.name });
        },
    };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** `notices` tells people what happens in the wiki; an import passes NO_NOTICES. */
export function createServices(db: Db, notices: Notices = wikiNotices): Services {
    // Search indexing runs in the background for this database (search/indexer.ts); the sweep catches up after a restart.
    startSearchIndexer(db);
    return {
        ...spaceServices(db),
        ...pageServices(db, notices),
        ...templateServices(db),
        ...revisionServices(db, notices),
        ...proposalServices(db, notices),
        ...commentServices(db, notices),
        ...attachmentServices(db),
        ...searchServices(db),
        ...grantServices(db),
        ...adminServices(db),
        ...webhookServices(db),
    };
}
