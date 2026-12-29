/**
 * Confluence → WikiRazom import (docs/import-confluence.md): the selection, the target spaces, then passes over the page
 * tree: permissions planned (with --permissions), structure with each page's grants, files, text. Every write goes through the services layer as a workspace admin, so validation, permission checks, the upload
 * rules, antivirus and audit apply as for any other change.
 */
import { maxUploadBytes, pixelSize } from "../../attachments.js";
import type { Services, SpaceDto, WatchTarget } from "../../contract.js";
import type { Db } from "../../db.js";
import { addFavorite } from "../../discovery.js";
import { importWatches, NO_NOTICES } from "../../notifications.js";
import { type ImportedAcknowledgement, importAcknowledgements, type ImportedMark } from "../../page-acknowledgements.js";
import { ANCHOR_QUOTE_MAX, cleanAnchorQuote, createServices, MAX_PINNED, MAX_TAG_CHARS } from "../../services.js";
import { settingsFor } from "../../settings/store.js";
import { type Actor, AppError, COMMENT_MAX_CHARS, codePointLength, type Level, maxLevel, SPACE_DESCRIPTION_MAX_CHARS, SPACE_NAME_MAX_CHARS } from "../../types.js";
import { attributeComment, attributePage, joinThread, resolveThread } from "../attribution.js";
import { ImportSources, type SourceKind, type SourceRecord } from "../sources.js";
import { type CfAttachment, type CfComment, type CfPage, type CfPageRestrictions, type CfPageSummary, type CfSpacePermissionSet, type CfUser, type ConfluenceSource, ConfluenceError, collect, groupBy } from "./client.js";
import { IMPORT_LABELS, type ImportLabels, importLocale } from "./labels.js";
import type { MacroRegistry } from "./macros.js";
import { type Context, groupPrincipal, type PageContexts, type PageRestrictions, pageContexts, principalOf, type Restriction, sameContext, spacePermissionLevel, userPrincipal } from "./permissions.js";
import type { ConfluenceDirectory } from "./directory.js";
import { isAllUsersGroup, Principals, type UserPolicy } from "./principals.js";
import { signedAt } from "./signatures.js";
import { type AttachmentRef, imagesSizedByHeight, type ImportWarning, type PageRef, type PixelSize, type StorageContext, storageToMarkdown, type UserRef } from "./storage.js";

/** Pages to import: whole spaces, listed page ids and the result of a CQL query, each with its ancestors. */
export interface ImportSelection {
    spaces?: readonly string[];
    pageIds?: readonly string[];
    cql?: string;
}

export interface ConfluenceImportOptions {
    client: ConfluenceSource;
    db: Db;
    /** Made here unless given; what an import writes is not news, so its services tell nobody. */
    services?: Services;
    actor: Actor;
    select: ImportSelection;
    targets?: Readonly<Record<string, string>>;
    dryRun?: boolean;
    sourceNote?: boolean;
    recreateDeleted?: boolean;
    /** Convert again the pages unchanged in Confluence and not edited in WikiRazom, after the conversion improved. */
    reconvert?: boolean;
    /** Try again the files the wiki refused before, for instance after a type was allowed. */
    retryRefused?: boolean;
    /** Import space permissions and page restrictions as grants. */
    permissions?: boolean;
    /** With permissions: people without an account are reported (existing) or get one (create). */
    users?: UserPolicy;
    /** Confluence user name or user key → email, for sites that do not show emails. */
    userMap?: ReadonlyMap<string, string>;
    /** People, groups and permissions exported from Confluence's database: every person gets an account, before any page. */
    directory?: ConfluenceDirectory;
    /** IANA zone of the Confluence server, for the signing times the Digital Signature app writes with a zone name; UTC by default. */
    timeZone?: string;
    labels?: ImportLabels;
    macros?: MacroRegistry;
    prefetch?: number;
    onPage?(report: PageReport): void | Promise<void>;
    onPreview?(preview: PagePreview): void | Promise<void>;
}

/**
 * created, updated, skipped (unchanged since the last import), conflict (edited in WikiRazom: a proposal was made), failed,
 * deleted-here (imported before and deleted in WikiRazom: left deleted), removed-at-source (gone from an imported space).
 */
export type PageAction = "created" | "updated" | "skipped" | "conflict" | "failed" | "deleted-here" | "removed-at-source";

export interface RefusedFile {
    fileName: string;
    reason: string;
}

export interface PageReport {
    sourceId: string;
    url: string;
    title: string;
    space: string;
    targetId: string | null;
    action: PageAction;
    /** Moved to follow a new parent in Confluence. */
    moved?: boolean;
    attachments: { imported: number; refused: RefusedFile[] };
    warnings: ImportWarning[];
    /** With permissions: the grants the page holds because of its Confluence restrictions (or a parent's edit restriction). */
    grants?: { principal: string; level: Level }[];
    /** Confluence comments added to the page by this run. */
    comments?: number;
    error?: string;
}

export interface PagePreview {
    sourceId: string;
    space: string;
    /** Titles from the space root down to the page. */
    path: string[];
    markdown: string;
}

export interface ImportSummary {
    pages: Record<PageAction, number>;
    warnings: Record<string, number>;
    refusedFiles: Record<string, number>;
    unknownUsers: string[];
    /** With a directory: accounts created, kept, made admin, refused. */
    accounts?: Record<string, number>;
    comments: number;
    /** With a directory: Confluence favourites of the imported pages that are in the wiki. */
    favourites?: number;
    /** With a directory: Confluence watches of the imported pages and spaces, added as people's own. */
    watches?: number;
    /** With a directory: signatures of the imported pages' signature blocks, added as acknowledgements. */
    acknowledgements?: number;
}

/** Records key: the importer and the base URL without a trailing slash, so each Confluence instance has its own. */
export function confluenceSource(baseUrl: string): string {
    const url = new URL(baseUrl);
    return `confluence:${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** A Confluence space key as a WikiRazom one: 1–32 latin letters, digits, "-" or "_" (personal spaces start with "~"). */
export function safeSpaceKey(key: string): string {
    return key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "confluence";
}

export function importConfluence(options: ConfluenceImportOptions): Promise<ImportSummary> {
    return new ConfluenceImport(options).run();
}

/** What happens to a page in passes 2 and 3. */
type Mode = "create" | "update" | "conflict" | "skip" | "deleted-here" | "failed";

interface TargetRow {
    id: string;
    title: string;
    version: number;
    parentId: string | null;
    spaceId: string;
    deleted: boolean;
}

interface Item {
    page: CfPageSummary;
    space: string;
    url: string;
    record?: SourceRecord;
    target?: TargetRow;
    /** The WikiRazom page, once it exists and is not deleted, and the space it lives in. */
    targetId?: string;
    spaceId?: string;
    /** Its version before pass 3 writes the text. */
    baseVersion?: number;
    /** The version pass 3 wrote. */
    written?: number;
    proposed?: boolean;
    /** Changed in WikiRazom since the last import: Confluence changes become a proposal. */
    editedHere?: boolean;
    /** Unchanged in Confluence and converted again for --reconvert. */
    reconverted?: boolean;
    /** Wiki files replaced by a new version, removed once the page text no longer points at them. */
    replaced: string[];
    /** Files this run uploaded, with the record each replaced: undone when the page fails before its text. */
    uploaded: { id: string; previous?: SourceRecord }[];
    mode: Mode;
    report: PageReport;
}

const ACTION: Record<Mode, PageAction> = {
    create: "created",
    update: "updated",
    conflict: "conflict",
    skip: "skipped",
    "deleted-here": "deleted-here",
    failed: "failed",
};

const NEEDS_CONTENT: ReadonlySet<Mode> = new Set(["create", "update", "conflict"]);
const DRY_RUN_ID = "dry-run:";
/** Target of a file the wiki refused: tried again only when the file changes or its page is written anyway. */
const REFUSED = "";
const ATTACHMENTS = "/api/attachments/";
const attachmentHref = (id: string): string => `${ATTACHMENTS}${id}`;
/** For a read whose target may be absent: undefined for "not found", any other error as it is. */
const undefinedIfMissing = (error: unknown): undefined => {
    if (error instanceof AppError && error.status === 404) return undefined;
    throw error;
};
/** Reason reported for a file Confluence lists but cannot serve. */
const FILE_MISSING = "Файлу немає в Confluence";
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const clip = (text: string, max: number): string => (codePointLength(text) > max ? Array.from(text).slice(0, max).join("") : text);
const depth = (page: CfPageSummary): number => page.ancestors?.length ?? 0;
/** Manual sibling order; Server reports "none" for pages never reordered, which then sort by title after the ordered ones. */
const position = (page: CfPageSummary): number => {
    const value = Number(page.extensions?.position);
    return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
};

class ConfluenceImport {
    private readonly client: ConfluenceSource;
    private readonly services: Services;
    private readonly actor: Actor;
    private readonly sources: ImportSources;
    private readonly dryRun: boolean;
    private readonly prefetch: number;
    private labels!: ImportLabels;
    /** The comments imported before that are still in the wiki. */
    private readonly commentsHere = new Map<string, { page_id: string; resolved: boolean }>();
    private records = new Map<SourceKind, Map<string, SourceRecord>>();
    /** Selected pages by Confluence id, in tree order: parents before children, siblings in Confluence order. */
    private readonly items = new Map<string, Item>();
    private readonly byTitle = new Map<string, Item>();
    private readonly spaces = new Map<string, { id: string; homepageId?: string }>();
    /** Files of each page by Confluence page id: file name → address. */
    private readonly files = new Map<string, Map<string, string>>();
    /** Pixel sizes of attached images by address; undefined for a file that does not tell its size. */
    private readonly imageSizes = new Map<string, PixelSize | undefined>();
    /** Display names by user reference; undefined for users Confluence does not know. */
    private readonly users = new Map<string, CfUser | undefined>();
    /** With --permissions: what pass 0 worked out, used as each page is created or kept. */
    private access?: Access;
    /** Confluence people and groups in the wiki, with --permissions or a directory. */
    private people?: Principals;
    private readonly summary: ImportSummary = {
        pages: { created: 0, updated: 0, skipped: 0, conflict: 0, failed: 0, "deleted-here": 0, "removed-at-source": 0 },
        warnings: {},
        refusedFiles: {},
        unknownUsers: [],
        comments: 0,
    };

    constructor(private readonly options: ConfluenceImportOptions) {
        this.client = options.client;
        this.services = options.services ?? createServices(options.db, NO_NOTICES);
        this.actor = options.actor;
        this.sources = new ImportSources(options.db, confluenceSource(this.client.url("/").href));
        this.dryRun = options.dryRun ?? false;
        this.prefetch = Math.max(1, options.prefetch ?? 4);
    }

    async run(): Promise<ImportSummary> {
        this.labels = this.options.labels ?? (await this.workspaceLabels());
        for (const kind of ["space", "page", "attachment", "comment"] as const) this.records.set(kind, await this.sources.all(kind));
        if (!this.dryRun && this.records.get("comment")!.size) {
            const rows = await this.options.db.query<{ id: string; page_id: string; resolved: boolean }>(
                "SELECT id, page_id, resolved FROM comments WHERE id = ANY($1::text[])",
                [[...this.records.get("comment")!.values()].map((record) => record.targetId)],
            );
            for (const row of rows) this.commentsHere.set(row.id, row);
        }
        await this.select();
        await this.prepareSpaces();
        await this.loadPeople();
        await this.planAccess();
        const targets = await this.loadTargets();
        await this.structure(targets);
        await this.pinHomePages();
        await this.uploadFiles();
        await this.writeContent();
        await this.writeFavourites();
        await this.writeWatches();
        await this.writeAcknowledgements();
        await this.reportRemoved(targets);
        const unknown = [...this.users].filter(([, user]) => user === undefined).map(([key]) => key);
        this.summary.unknownUsers = [...new Set([...unknown, ...(this.people?.unknown ?? [])])];
        return this.summary;
    }

    private async workspaceLabels(): Promise<ImportLabels> {
        const settings = settingsFor(this.options.db);
        await settings.ready;
        return IMPORT_LABELS[importLocale(settings.get("general.language"))];
    }

    // ---- selection

    private async select(): Promise<void> {
        const found = new Map<string, CfPageSummary>();
        const add = (page: CfPageSummary): void => {
            if (page.type === "page" && page.status === "current") found.set(page.id, page);
        };
        // A page that cannot be read is reported and the rest goes on; under an unreadable ancestor, children move up.
        const read = async (id: string, title = id): Promise<void> => {
            try {
                add(await this.client.page(id));
            } catch (error) {
                await this.emit({ ...newReport(id, title, ""), action: "failed", error: errorText(error) });
            }
        };
        const { spaces = [], pageIds = [], cql } = this.options.select;
        for (const key of spaces) for await (const page of this.client.spacePages(key)) add(page);
        await Promise.all(pageIds.map((id) => read(id)));
        if (cql) for await (const page of this.client.search(cql)) add(page);
        // Ancestors keep the tree whole; each listing carries the full chain, so one round finds them all.
        const missing = new Map([...found.values()].flatMap((page) => (page.ancestors ?? []).map((a): [string, string] => [a.id, a.title])).filter(([id]) => !found.has(id)));
        await Promise.all([...missing].map(([id, title]) => read(id, title)));

        const ordered = [...found.values()].sort((a, b) => depth(a) - depth(b) || position(a) - position(b) || a.title.localeCompare(b.title));
        const pages = this.records.get("page")!;
        for (const page of ordered) {
            const space = page.space?.key ?? "";
            const url = this.client.webUrl(page._links?.webui);
            const item: Item = { page, space, url, record: pages.get(page.id), replaced: [], uploaded: [], mode: "skip", report: newReport(page.id, page.title, space, url) };
            this.items.set(page.id, item);
            this.byTitle.set(titleKey(space, page.title), item);
        }
    }

    // ---- spaces

    private async prepareSpaces(): Promise<void> {
        for (const key of new Set([...this.items.values()].map((item) => item.space))) {
            try {
                await this.prepareSpace(key);
            } catch (error) {
                // A space key taken by an archived space cannot be reused: the pages of this space fail, the others go on.
                const reason = error instanceof AppError && error.status === 409 ? `${errorText(error)}. Оберіть інший ключ простору (--target)` : errorText(error);
                for (const item of this.items.values()) if (item.space === key) this.fail(item, reason);
            }
        }
    }

    private async prepareSpace(key: string): Promise<void> {
        const source = await this.client.space(key);
        const record = this.records.get("space")!.get(key);
        const wanted = this.options.targets?.[key] ?? safeSpaceKey(key);
        let target = record && (await this.existingSpace(record.targetId));
        if (!target) {
            target = await this.existingSpace(wanted);
            if (target) await this.assertSameSource(target.id);
        }
        target ??= await this.createSpace(wanted, source.name, source.description?.plain?.value ?? "");
        if (!this.dryRun) await this.sources.save({ kind: "space", sourceId: key, targetId: target.id, sourceVersion: null, targetVersion: null, sourceUrl: this.client.webUrl(`/display/${encodeURIComponent(key)}`) });
        this.spaces.set(key, { id: target.id, homepageId: source.homepage?.id });
    }

    /** The same Confluence under another address (http/https, an alias, a new domain) would get a second copy of every page. */
    private async assertSameSource(spaceId: string): Promise<void> {
        const other = await this.options.db.one<{ source: string }>(
            `SELECT s.source FROM import_sources s JOIN pages p ON p.id = s.target_id
             WHERE s.kind = 'page' AND p.space_id = $1 AND s.source <> $2 LIMIT 1`,
            [spaceId, this.sources.source],
        );
        if (other) throw new Error(`Простір уже імпортовано з ${other.source.replace(/^confluence:/, "")}: запустіть імпорт з тією самою адресою Confluence`);
    }

    private existingSpace(idOrKey: string): Promise<Pick<SpaceDto, "id"> | undefined> {
        return this.services.getSpace(this.actor, idOrKey).catch(undefinedIfMissing);
    }

    private async createSpace(key: string, name: string, description: string): Promise<Pick<SpaceDto, "id">> {
        if (this.dryRun) return { id: `${DRY_RUN_ID}${key}` };
        return this.services.createSpace(this.actor, { key, name: clip(name.trim() || key, SPACE_NAME_MAX_CHARS), description: clip(description, SPACE_DESCRIPTION_MAX_CHARS) });
    }

    /** WikiRazom pages recorded by earlier runs of this source, deleted ones included. */
    private async loadTargets(): Promise<Map<string, TargetRow>> {
        const ids = [...this.records.get("page")!.values()].map((record) => record.targetId);
        const rows = await this.options.db.query<TargetRow>(
            `SELECT id, title, version, parent_id AS "parentId", space_id AS "spaceId", deleted_at IS NOT NULL AS deleted
             FROM pages WHERE id = ANY($1::text[])`,
            [ids],
        );
        return new Map(rows.map((row) => [row.id, row]));
    }

    // ---- pass 0: people (with a directory or --permissions) and permissions (with --permissions)

    /** People are always matched: authors, commenters and permissions find their accounts. */
    private async loadPeople(): Promise<void> {
        const { db, users = "existing", userMap = new Map(), directory } = this.options;
        this.people = await Principals.load({ db, services: this.services, actor: this.actor, client: this.client, users, userMap, directory, dryRun: this.dryRun });
        if (directory) this.summary.accounts = await this.people.addDirectory(directory);
    }

    /**
     * Space permissions are written, then every selected page's restrictions are read and turned into the access it
     * must have (permissions.ts), before any page is created. A page whose restrictions cannot be read is not created,
     * nor is anything below it: nothing Confluence hides is shown, not even a title. It is done on a later run.
     */
    private async planAccess(): Promise<void> {
        if (!this.options.permissions) return;
        const people = this.people!;
        const access: Access = { base: new Map(), contexts: new Map(), applied: new Map() };
        this.access = access;
        for (const [key, space] of this.spaces) {
            const base = await this.spaceContext(key, space.id);
            // Without grants on the space only admins see it; restrictions are applied once it has some (a later run).
            if (!base.size) {
                this.count("permissions-no-space-grants");
                continue;
            }
            access.base.set(key, base);
            const unread = new Set<string>();
            const items = [...this.items.values()].filter((item) => item.space === key && item.mode !== "failed");
            for await (const [item, answer] of ahead(items, this.prefetch, (i) => this.client.restrictions(i.page.id))) {
                try {
                    if ((item.page.ancestors ?? []).some((a) => unread.has(a.id))) throw new Error("Обмеження сторінки вище не вдалося прочитати");
                    if (answer.status === "rejected") throw answer.reason;
                    const parent = nearest(item, access.contexts);
                    const restrictions = await this.restrictionsOf(answer.value, item);
                    access.contexts.set(item.page.id, pageContexts(parent ? access.contexts.get(parent)!.inherited : base, restrictions, people.groupsOf));
                } catch (error) {
                    unread.add(item.page.id);
                    this.fail(item, error);
                }
            }
        }
    }

    /** The space's grants with its Confluence permissions added; the wiki's own when Confluence does not show them. */
    private async spaceContext(key: string, spaceId: string): Promise<Context> {
        const held = await this.grantsOn("space", spaceId);
        let sets: CfSpacePermissionSet[];
        try {
            sets = this.options.directory?.spacePermissions(key) ?? (await this.client.spacePermissions(key));
        } catch (error) {
            // Refused (no space admin), absent (Cloud has no JSON-RPC), a login page or a failing server: the space keeps its grants.
            if (!(error instanceof ConfluenceError)) throw error;
            this.count("space-permissions-unreadable");
            return held;
        }
        const people = this.people!;
        const wanted = new Map<string, Level>();
        let anonymous = false;
        for (const set of sets) {
            const level = spacePermissionLevel(set.type);
            if (!level) continue;
            for (const holder of set.spacePermissions) {
                anonymous ||= !holder.groupName && !holder.userName;
                try {
                    const user = holder.userName ? await people.user({ username: holder.userName }) : undefined;
                    const principal = holder.groupName ? await people.group(holder.groupName) : user && userPrincipal(user);
                    if (principal) wanted.set(principal, maxLevel(wanted.get(principal) ?? level, level));
                } catch {
                    // A group whose members Confluence does not list, or one the wiki refuses: left out, so nobody gains access.
                    this.count("permission-holder-skipped");
                }
            }
        }
        if (anonymous) this.count("anonymous-access-dropped");
        // Confluence adds a person's own permissions to their groups'; in the wiki their own grant hides the groups' ones.
        const context = new Map([...held, ...wanted]);
        for (const [key, level] of wanted) {
            const { principalType, principalId } = principalOf(key);
            if (principalType !== "user") continue;
            wanted.set(key, [...people.groupsOf(principalId)].reduce<Level>((best, group) => maxLevel(best, context.get(groupPrincipal(group)) ?? best), level));
        }
        if (await this.setGrants("space", spaceId, wanted, held)) this.count("grant-not-in-confluence");
        return new Map([...held, ...wanted]);
    }

    /**
     * Grants on a page that has just been created or kept, where its access differs from what reaches it from above.
     * Access is worked out on the Confluence tree, so a page below one whose grants failed still gets its own.
     */
    private async grantPage(item: Item): Promise<void> {
        const page = this.access?.contexts.get(item.page.id);
        if (!this.access || !page) return;
        const { applied, base } = this.access;
        const above = applied.get(nearest(item, applied) ?? "") ?? base.get(item.space)!;
        if (sameContext(page.own, above)) {
            applied.set(item.page.id, above);
            if (!this.dryRun && (await this.grantsOn("page", item.targetId!)).size) item.report.warnings.push({ code: "grant-not-in-confluence" });
            return;
        }
        item.report.grants = [...page.own].map(([key, level]) => ({ principal: this.people!.nameOf(key), level }));
        try {
            if (await this.setGrants("page", item.targetId!, page.own)) item.report.warnings.push({ code: "grant-not-in-confluence" });
        } catch (error) {
            // The page exists already: shut to everyone rather than left open under its parent; the next run sets it right.
            await this.services.setGrant(this.actor, { resourceType: "page", resourceId: item.targetId!, principalType: "group", principalId: "everyone", level: "none" }).catch(() => undefined);
            throw error;
        }
        applied.set(item.page.id, page.own);
    }

    /** A page's Confluence restrictions as WikiRazom users; a group stands for the people in it now. */
    private async restrictionsOf(answer: CfPageRestrictions, item: Item): Promise<PageRestrictions> {
        const people = this.people!;
        const one = async (operation: string): Promise<Restriction | undefined> => {
            const list = answer[operation]?.restrictions;
            // Lists Confluence left out would read as "no restriction": the page is not imported instead.
            if (!Array.isArray(list?.user?.results) || !Array.isArray(list?.group?.results)) throw new Error(`Confluence не віддав обмеження сторінки (${operation})`);
            const users = list.user.results;
            const groups = list.group.results;
            if (!users.length && !groups.length) return undefined;
            if (groups.some((group) => isAllUsersGroup(group.name))) return { users: [], everyone: true };
            // A cut-off list only leaves people out, so the page stays closed to them: reported, not refused.
            for (const part of [list.user, list.group]) {
                if (part.limit && (part.size ?? part.results.length) >= part.limit) item.report.warnings.push({ code: "restriction-truncated" });
            }
            const ids = [...(await Promise.all(users.map((user) => people.user(user)))), ...(await Promise.all(groups.map((group) => people.groupUsers(group.name)))).flat()];
            return { users: [...new Set(ids.filter((id): id is string => id !== undefined))], everyone: false };
        };
        return { read: await one("read"), update: await one("update") };
    }

    // ---- pass 1: structure

    private async structure(targets: Map<string, TargetRow>): Promise<void> {
        for (const item of this.items.values()) {
            if (item.mode === "failed") continue;
            try {
                const target = item.record && targets.get(item.record.targetId);
                const spaceId = this.spaces.get(item.space)!.id;
                const parentId = this.parentOf(item, spaceId);
                if (target && !target.deleted) await this.keep(item, target, parentId, spaceId);
                else if (item.record && !this.options.recreateDeleted) item.mode = "deleted-here";
                else await this.create(item, parentId, spaceId);
                // Right after the page exists and before any file or text: it is never open wider than in Confluence.
                if (item.mode !== "deleted-here") await this.grantPage(item);
            } catch (error) {
                this.fail(item, error);
            }
        }
    }

    private async keep(item: Item, target: TargetRow, parentId: string | null, spaceId: string): Promise<void> {
        const record = item.record!;
        item.target = target;
        item.targetId = target.id;
        item.spaceId = target.spaceId;
        item.baseVersion = target.version;
        item.editedHere = target.version !== record.targetVersion;
        item.reconverted = record.sourceVersion === item.page.version?.number && !item.editedHere && this.options.reconvert === true;
        item.mode = record.sourceVersion !== item.page.version?.number ? (item.editedHere ? "conflict" : "update") : item.reconverted ? "update" : "skip";
        // A page edited in WikiRazom keeps its place too: the people who changed it decide where it lives.
        if (target.parentId !== parentId && target.spaceId === spaceId && !item.editedHere) {
            if (!this.dryRun) await this.services.movePage(this.actor, target.id, { parentId });
            item.report.moved = true;
        }
    }

    private async create(item: Item, parentId: string | null, spaceId: string): Promise<void> {
        item.mode = "create";
        item.spaceId = spaceId;
        if (this.dryRun) {
            item.targetId = `${DRY_RUN_ID}${item.page.id}`;
            return;
        }
        const page = await this.services.createPage(this.actor, { spaceId, parentId, title: item.page.title, message: this.labels.revisionMessage });
        item.targetId = page.id;
        item.baseVersion = page.version;
        await this.sources.save({ kind: "page", sourceId: item.page.id, targetId: page.id, sourceVersion: null, targetVersion: page.version, sourceUrl: item.url });
    }

    /** The nearest imported ancestor that exists in this WikiRazom space, or the space root. */
    private parentOf(item: Item, spaceId: string): string | null {
        const ancestors = item.page.ancestors ?? [];
        for (let i = ancestors.length - 1; i >= 0; i--) {
            const parent = this.items.get(ancestors[i].id);
            if (parent?.targetId && parent.spaceId === spaceId) return parent.targetId;
        }
        return null;
    }

    /** A space home page created now is pinned, while the space has room; a later unpin by a person is kept. */
    private async pinHomePages(): Promise<void> {
        if (this.dryRun) return;
        for (const space of this.spaces.values()) {
            const home = space.homepageId ? this.items.get(space.homepageId) : undefined;
            if (home?.mode !== "create" || !home.targetId) continue;
            try {
                const pinned = (await this.services.getSpace(this.actor, space.id)).pinnedPageIds ?? [];
                if (pinned.length >= MAX_PINNED || pinned.includes(home.targetId)) continue;
                await this.services.updateSpace(this.actor, space.id, { pinnedPageIds: [...pinned, home.targetId], expectedPinnedPageIds: pinned });
            } catch (error) {
                // Someone changing the pins at the same moment must not stop the import.
                home.report.warnings.push({ code: "home-not-pinned", detail: errorText(error) });
            }
        }
    }

    // ---- pass 2: attachments

    /** Every live page's files are compared with Confluence: a new file version does not change the page version there. */
    private async uploadFiles(): Promise<void> {
        const stored = await this.storedAttachments();
        for (const item of this.items.values()) {
            if (!item.targetId || !(NEEDS_CONTENT.has(item.mode) || item.mode === "skip")) continue;
            try {
                await this.uploadPageFiles(item, stored);
            } catch (error) {
                await this.failBeforeText(item, error);
            }
        }
    }

    private async uploadPageFiles(item: Item, stored: ReadonlyMap<string, string>): Promise<void> {
        const files = new Map<string, string>();
        this.files.set(item.page.id, files);
        const records = this.records.get("attachment")!;
        const rewrite = NEEDS_CONTENT.has(item.mode);
        const pending: CfAttachment[] = [];
        for await (const file of this.client.attachments(item.page.id)) {
            const record = records.get(file.id);
            const same = record?.sourceVersion === (file.version?.number ?? null);
            if (record && same && stored.get(record.targetId) === item.targetId) files.set(file.title, attachmentHref(record.targetId));
            else if (record && same && record.targetId === REFUSED && !rewrite && !this.options.retryRefused) files.set(file.title, this.client.webUrl(file._links?.download));
            else pending.push(file);
        }
        if (!pending.length) return;
        // A new or changed file changes the page, even though Confluence kept the page version.
        if (item.mode === "skip") item.mode = item.editedHere ? "conflict" : "update";
        if (this.dryRun) {
            for (const file of pending) files.set(file.title, this.client.webUrl(file._links?.download));
            return;
        }
        // A stopped process cannot run failBeforeText. Mark the page pending before publishing file mappings.
        if (item.record && item.record.targetId === item.targetId) await this.sources.save({ ...item.record, sourceVersion: null });
        const limit = maxUploadBytes();
        for await (const [file, download] of ahead(pending, this.prefetch, (f) => this.client.download(f, limit))) {
            let uploaded;
            try {
                if (download.status === "rejected") throw download.reason;
                uploaded = await this.services.uploadAttachment(this.actor, item.targetId!, { fileName: file.title, mimeType: mediaType(file), data: download.value });
            } catch (error) {
                const missing = error instanceof ConfluenceError && error.status === 404;
                // A refused file stays reachable: the page links to the original.
                item.report.attachments.refused.push({ fileName: file.title, reason: missing ? FILE_MISSING : errorText(error) });
                files.set(file.title, this.client.webUrl(file._links?.download));
                // A refusal by the wiki (type, size, antivirus) or a file Confluence lost is remembered; a network failure or a full disk is tried again next run.
                if ((error instanceof AppError && error.status < 500) || missing) await this.sources.save({ kind: "attachment", sourceId: file.id, targetId: REFUSED, sourceVersion: file.version?.number ?? null, targetVersion: null, sourceUrl: this.client.webUrl(file._links?.download) });
                continue;
            }
            // A database failure is not a file refusal. Roll back the unfinished page instead of publishing a fallback link.
            const previous = records.get(file.id);
            item.uploaded.push({ id: uploaded.id, previous });
            if (previous && stored.get(previous.targetId) === item.targetId) item.replaced.push(previous.targetId);
            await this.sources.save({ kind: "attachment", sourceId: file.id, targetId: uploaded.id, sourceVersion: file.version?.number ?? null, targetVersion: null, sourceUrl: this.client.webUrl(file._links?.download) });
            files.set(file.title, uploaded.url);
            item.report.attachments.imported++;
        }
    }

    /**
     * Recorded files still in the wiki, with the page that holds them. A file is reused only on that same page, so the
     * files of a deleted page never end up linked from the page recreated in its place.
     */
    private async storedAttachments(): Promise<Map<string, string>> {
        const ids = [...this.records.get("attachment")!.values()].map((record) => record.targetId);
        const rows = await this.options.db.query<{ id: string; pageId: string }>(
            `SELECT id, page_id AS "pageId" FROM attachments WHERE id = ANY($1::text[]) AND deleted_at IS NULL`,
            [ids],
        );
        return new Map(rows.map((row) => [row.id, row.pageId]));
    }

    private async fileInUse(id: string): Promise<boolean> {
        const linked = await this.options.db.one(
            `SELECT 1 FROM pages WHERE position($1 IN content_md) > 0
             UNION ALL SELECT 1 FROM proposals WHERE status = 'open' AND position($1 IN content_md) > 0 LIMIT 1`,
            [attachmentHref(id)],
        );
        return Boolean(linked);
    }

    /** Old versions of replaced files, once no page links to them: one that was not rewritten, or is in the trash, may still do. */
    private async dropReplaced(item: Item): Promise<void> {
        for (const id of item.replaced) {
            try {
                if (!(await this.fileInUse(id))) await this.services.deleteAttachment(this.actor, id);
            } catch (error) {
                item.report.warnings.push({ code: "file-not-removed", detail: errorText(error) });
            }
        }
    }

    /**
     * Sets the grants of `wanted` that differ from what the space or page holds. Its other grants stay (an admin may have
     * set them, or Confluence lifted them since): true when there are any, so the report names them for review.
     */
    private async setGrants(resourceType: "space" | "page", resourceId: string, wanted: Context, held?: Context): Promise<boolean> {
        if (this.dryRun) return false;
        const current = held ?? (await this.grantsOn(resourceType, resourceId));
        for (const [key, level] of wanted) {
            if (current.get(key) !== level) await this.services.setGrant(this.actor, { resourceType, resourceId, ...principalOf(key), level });
        }
        return [...current.keys()].some((key) => !wanted.has(key));
    }

    private async grantsOn(resourceType: "space" | "page", resourceId: string): Promise<Map<string, Level>> {
        if (resourceId.startsWith(DRY_RUN_ID)) return new Map();
        const grants = await this.services.listGrants(this.actor, resourceType, resourceId);
        return new Map(grants.map((g) => [`${g.principalType}:${g.principalId}`, g.level]));
    }

    private count(code: string): void {
        this.summary.warnings[code] = (this.summary.warnings[code] ?? 0) + 1;
    }

    // ---- pass 3: text

    private async writeContent(): Promise<void> {
        const work = [...this.items.values()].filter((item) => NEEDS_CONTENT.has(item.mode));
        const fetched = ahead(work, this.prefetch, (item) => this.client.page(item.page.id))[Symbol.asyncIterator]();
        // Comments are read for every live page: a new comment does not change the page's version.
        const discussed = this.dryRun ? [] : [...this.items.values()].filter((item) => this.live(item));
        const comments = ahead(discussed, this.prefetch, (item) => collect(this.client.comments(item.page.id)))[Symbol.asyncIterator]();
        for (const item of this.items.values()) {
            const thread = this.dryRun || !this.live(item) ? undefined : ((await comments.next()).value as [Item, PromiseSettledResult<CfComment[]>])[1];
            if (NEEDS_CONTENT.has(item.mode)) {
                const next = await fetched.next();
                const [, page] = next.value as [Item, PromiseSettledResult<CfPage>];
                try {
                    if (page.status === "rejected") throw page.reason;
                    await this.writePage(item, page.value);
                } catch (error) {
                    await this.failBeforeText(item, error);
                }
            }
            if (thread && this.live(item)) {
                try {
                    await this.attribute(item);
                    if (thread.status === "rejected") throw thread.reason;
                    await this.writeComments(item, thread.value);
                } catch (error) {
                    this.fail(item, error);
                }
            }
            item.report.action = ACTION[item.mode];
            item.report.targetId = item.targetId ?? item.record?.targetId ?? null;
            await this.emit(item.report);
        }
    }

    private async writePage(item: Item, page: CfPage): Promise<void> {
        const storage = page.body?.storage?.value ?? "";
        const context = this.context(item);
        await this.resolveUsers(page);
        await this.measureImages(imagesSizedByHeight(storage).map(context.attachmentHref));
        const converted = storageToMarkdown(storage, context);
        item.report.warnings.push(...converted.warnings);
        const contentMd = this.options.sourceNote ? `${this.sourceNote(item.url)}\n\n${converted.markdown}` : converted.markdown;
        const tags = this.tags(page, item);
        if (this.dryRun) {
            await this.options.onPreview?.({ sourceId: item.page.id, space: item.space, path: [...(page.ancestors ?? []).map((a) => a.title), page.title], markdown: contentMd });
            return;
        }
        const record: SourceRecord = {
            kind: "page",
            sourceId: item.page.id,
            targetId: item.targetId!,
            sourceVersion: page.version?.number ?? null,
            targetVersion: item.record?.targetVersion ?? item.baseVersion ?? null,
            sourceUrl: item.url,
            sourceAuthor: page.history?.createdBy?.displayName ?? "",
            sourceCreatedAt: page.history?.createdDate ?? null,
            sourceUpdatedAt: page.version?.when ?? null,
        };
        // Converted again to the same text: nothing to write.
        if (item.reconverted && (await this.services.getPage(this.actor, item.targetId!)).contentMd === contentMd) {
            if (item.record) await this.sources.save(item.record);
            item.mode = "skip";
            return;
        }
        if (item.mode === "conflict") {
            await this.services.createProposal(this.actor, { kind: "edit", pageId: item.targetId!, baseVersion: item.baseVersion!, title: page.title, contentMd, rationale: `${this.labels.revisionMessage}: ${item.url}` });
            // No revision of the page is this Confluence version, so none takes its author and date.
            item.proposed = true;
            record.targetVersion = null;
        } else {
            const written = await this.services.updatePage(this.actor, item.targetId!, { baseVersion: item.baseVersion, title: page.title, contentMd, tags, message: this.labels.revisionMessage });
            record.targetVersion = written.version;
            item.written = written.version;
        }
        await this.sources.save(record);
        // A page in conflict keeps its text, which may still point at the old files.
        if (item.mode !== "conflict") await this.dropReplaced(item);
    }

    /** A wiki page this run keeps in step with Confluence. */
    private live(item: Item): boolean {
        return item.targetId !== undefined && !item.targetId.startsWith(DRY_RUN_ID) && item.mode !== "failed" && item.mode !== "deleted-here";
    }

    /** The Confluence creator and last editor, with their dates, on the page and on the revisions the import wrote. */
    private async attribute(item: Item): Promise<void> {
        const { history, version } = item.page;
        const person = async (user: CfUser | undefined) => (user ? await this.people!.user(user) : undefined);
        const created = { by: await person(history?.createdBy), at: history?.createdDate };
        const updated = { by: await person(version?.by), at: version?.when };
        // The revision this Confluence version became; a conflict became a proposal instead.
        const imported = item.mode === "conflict" ? undefined : (item.written ?? item.record?.targetVersion ?? undefined);
        await attributePage(this.options.db, item.targetId!, created, updated, imported);
    }

    /**
     * The page's Confluence comments not imported before, oldest first, by their authors and at their times. A reply joins
     * the thread of the comment it answers, also one imported before the wiki had threads.
     */
    private async writeComments(item: Item, comments: CfComment[]): Promise<void> {
        // A page recreated in place of a deleted one gets every comment again: those imported before stay on the deleted page.
        const done = this.records.get("comment")!;
        /** The wiki comment that starts the thread of each Confluence comment. */
        const threads = new Map<string, string>();
        const resolved = new Set<string>();
        for (const comment of [...comments].sort((a, b) => (a.history?.createdDate ?? "").localeCompare(b.history?.createdDate ?? ""))) {
            const answered = [...(comment.ancestors ?? [])].reverse().find((a) => threads.has(a.id))?.id;
            const thread = answered === undefined ? null : threads.get(answered)!;
            const previous = done.get(comment.id);
            const known = previous && this.commentsHere.get(previous.targetId);
            if (previous && known && known.page_id === item.targetId) {
                threads.set(comment.id, thread ?? previous.targetId);
                if (known.resolved) resolved.add(previous.targetId);
                if (thread) await joinThread(this.options.db, previous.targetId, thread);
                continue;
            }
            // Deleted from this page in the wiki (forgetComments): it stays deleted.
            if (previous?.targetId === item.targetId) continue;
            const quote = cleanAnchorQuote(comment.extensions?.inlineProperties?.originalSelection ?? "");
            const anchor = quote && !thread ? { blockId: null, quote: clip(quote, ANCHOR_QUOTE_MAX) } : null;
            await this.resolveUsers(comment);
            const markdown = storageToMarkdown(comment.body?.storage?.value ?? "", { ...this.context(item), withoutHtml: true }).markdown.trim();
            if (!markdown) continue;
            const author = comment.history?.createdBy;
            const by = author ? await this.people!.user(author) : undefined;
            const signed = author && !by ? `${this.labels.commentBy(author.displayName ?? author.username ?? "")}\n\n${markdown}` : markdown;
            try {
                const added = await this.services.addComment(this.actor, item.targetId!, clip(signed, COMMENT_MAX_CHARS), anchor, thread);
                threads.set(comment.id, thread ?? added.id);
                if (!thread && comment.extensions?.resolution?.status === "resolved") resolved.add(added.id);
                await attributeComment(this.options.db, added.id, { by, at: comment.history?.createdDate });
                // An imported reply does not open its thread, as one written in the wiki does.
                if (resolved.has(thread ?? added.id)) await resolveThread(this.options.db, thread ?? added.id);
                await this.sources.save({ kind: "comment", sourceId: comment.id, targetId: added.id, sourceVersion: comment.version?.number ?? null, targetVersion: null, sourceUrl: item.url });
                item.report.comments = (item.report.comments ?? 0) + 1;
                this.summary.comments++;
            } catch (error) {
                // Refused by the wiki (comments switched off, say): reported, and tried again next run.
                if (!(error instanceof AppError)) throw error;
                item.report.warnings.push({ code: "comment-skipped", detail: errorText(error) });
            }
        }
    }

    /** With a directory: the Confluence favourites of the imported pages, each as its person's own, where they can read it. */
    private async writeFavourites(): Promise<void> {
        const { directory, db } = this.options;
        if (!directory || this.dryRun) return;
        let added = 0;
        for (const { username, pageId } of directory.favourites) {
            const item = this.items.get(pageId);
            const userId = item && this.live(item) ? await this.people!.user({ username }) : undefined;
            if (!item || !userId) continue;
            try {
                await addFavorite(db, this.people!.actorOf(userId), item.targetId!);
                added++;
            } catch (error) {
                if (!(error instanceof AppError)) throw error;
            }
        }
        this.summary.favourites = added;
    }

    /** With a directory: who watches the imported pages and spaces. Access is checked when they are notified. */
    private async writeWatches(): Promise<void> {
        const { directory, db } = this.options;
        if (!directory || this.dryRun) return;
        const watches: { userId: string; target: WatchTarget }[] = [];
        for (const watch of directory.watches) {
            const target = this.watched(watch);
            const userId = target && (await this.people!.user({ username: watch.username }));
            if (userId) watches.push({ userId, target });
        }
        this.summary.watches = await importWatches(db, watches);
    }

    /** What a Confluence watch follows in the wiki; undefined for a page or space this run does not import. */
    private watched({ pageId, space }: { pageId: string | null; space: string | null }): WatchTarget | undefined {
        if (pageId === null) {
            const id = space === null ? undefined : this.spaces.get(space)?.id;
            return id === undefined ? undefined : { type: "space", id };
        }
        const item = this.items.get(pageId);
        return item && this.live(item) ? { type: "page", id: item.targetId! } : undefined;
    }

    /**
     * With a directory: each imported page's signature blocks as its acknowledgement. Everyone a block asked is asked,
     * each signature is a mark with its time and the text signed, and the request reads like the latest signed block.
     */
    private async writeAcknowledgements(): Promise<void> {
        const { directory, db } = this.options;
        if (!directory || this.dryRun) return;
        if (directory.unreadableSignatures) this.summary.warnings["signature-unreadable"] = directory.unreadableSignatures;
        const timeZone = this.options.timeZone ?? "UTC";
        const pages: ImportedAcknowledgement[] = [];
        for (const [pageId, blocks] of groupBy(directory.signatures, (block) => block.pageId)) {
            const item = this.items.get(pageId);
            if (!item || !this.live(item)) continue;
            const marks: ImportedMark[] = [];
            const asked = new Set<string>();
            for (const block of blocks) {
                const signed = new Map(block.signatures);
                for (const username of new Set([...signed.keys(), ...block.missing])) {
                    const userId = await this.people!.user({ username });
                    if (!userId) continue;
                    asked.add(userId);
                    const raw = signed.get(username);
                    if (raw) marks.push({ userId, at: signedAt(raw, timeZone), statement: block.statement });
                }
            }
            const latest = marks.reduce<ImportedMark | undefined>((a, b) => (!a || b.at > a.at ? b : a), undefined);
            pages.push({ pageId: item.targetId!, statement: latest?.statement ?? blocks.at(-1)!.statement, audience: [...asked].map((id) => ({ type: "user", id })), marks });
        }
        this.summary.acknowledgements = await importAcknowledgements(db, pages, this.actor.id);
    }

    private context(item: Item): StorageContext {
        const lookup = (ref: PageRef): Item | undefined => this.byTitle.get(titleKey(ref.spaceKey ?? item.space, ref.title));
        const own = this.files.get(item.page.id) ?? new Map<string, string>();
        const attachmentHref = (ref: AttachmentRef): string | undefined => (ref.page ? this.files.get(lookup(ref.page)?.page.id ?? "") : own)?.get(ref.fileName);
        return {
            pageHref: (ref) => {
                const target = lookup(ref)?.targetId;
                return target ? `/p/${target}` : undefined;
            },
            sourcePageHref: (ref) => this.client.webUrl(`/display/${encodeURIComponent(ref.spaceKey ?? item.space)}/${encodeURIComponent(ref.title)}`),
            attachmentHref,
            imageSize: (ref) => this.imageSizes.get(attachmentHref(ref) ?? ""),
            userName: (ref) => this.users.get(userKey(ref))?.displayName,
            userId: (ref) => {
                const user = this.users.get(userKey(ref));
                return user && this.people?.known(user);
            },
            attachments: [...own].map(([fileName, href]) => ({ fileName, href })),
            sourceUrl: item.url,
            labels: this.labels,
            macros: this.options.macros,
        };
    }

    private sourceNote(url: string): string {
        return `> [!NOTE]\n> ${this.labels.sourceNote}: [${this.labels.original}](${url})`;
    }

    /** Labels as tags; one too long for a tag is reported instead of refusing the whole page. */
    private tags(page: CfPage, item: Item): string[] {
        const names = (page.metadata?.labels?.results ?? []).map((label) => label.name);
        for (const name of names.filter((n) => codePointLength(n) > MAX_TAG_CHARS)) item.report.warnings.push({ code: "label-dropped", detail: name });
        return names.filter((n) => codePointLength(n) <= MAX_TAG_CHARS);
    }

    /** Reads the pixel sizes of images by address, once per file. A file that stayed in Confluence is not measured. */
    private async measureImages(hrefs: readonly (string | undefined)[]): Promise<void> {
        for (const href of hrefs) {
            if (!href?.startsWith(ATTACHMENTS) || this.imageSizes.has(href)) continue;
            const file = await this.services.getAttachment(this.actor, href.slice(ATTACHMENTS.length)).catch(undefinedIfMissing);
            this.imageSizes.set(href, file && pixelSize(file.data));
        }
    }

    /** The people the page mentions, asked from Confluence once per person for the whole run. */
    private async resolveUsers(page: Pick<CfPage, "body" | "version" | "history">): Promise<void> {
        for (const user of [page.version?.by, page.history?.createdBy]) if (user) this.remember(user);
        const mentioned = new Map([...(page.body?.storage?.value ?? "").matchAll(/<ri:user\b([^>]*)>/g)].map((m) => attrsOf(m[1])).map((ref) => [userKey(ref), ref]));
        await Promise.all(
            [...mentioned].map(async ([key, ref]) => {
                if (!this.users.has(key)) {
                    const user = await this.client.user(ref).catch(() => undefined);
                    if (user) this.remember(user);
                    if (!this.users.has(key)) this.users.set(key, undefined);
                }
                // Before the text is converted: a mention needs the account.
                const known = this.users.get(key);
                if (known && this.options.users === "create") await this.people?.user(known);
            }),
        );
    }

    private remember(user: CfUser): void {
        const { displayName, accountId, userKey: key, username } = user;
        if (!displayName) return;
        for (const ref of [{ accountId }, { userKey: key }, { username }]) if (Object.values(ref)[0]) this.users.set(userKey(ref), user);
    }

    // ---- report

    /** Pages recorded from an imported space that Confluence no longer lists. They stay in WikiRazom. */
    private async reportRemoved(targets: Map<string, TargetRow>): Promise<void> {
        if (!this.options.select.spaces?.length) return;
        const spaceIds = new Set(this.options.select.spaces.map((key) => this.spaces.get(key)?.id));
        for (const record of this.records.get("page")!.values()) {
            const target = targets.get(record.targetId);
            if (this.items.has(record.sourceId) || !target || target.deleted || !spaceIds.has(target.spaceId)) continue;
            const space = [...this.spaces].find(([, s]) => s.id === target.spaceId)![0];
            await this.emit({ ...newReport(record.sourceId, target.title, space, record.sourceUrl), targetId: target.id, action: "removed-at-source" });
        }
    }

    private fail(item: Item, error: unknown): void {
        item.mode = "failed";
        item.report.error = errorText(error);
    }

    /**
     * A page that failed before its text was written: the files this run uploaded for it are removed and their records put
     * back, and the next run writes the page again even when Confluence kept its version.
     */
    private async failBeforeText(item: Item, error: unknown): Promise<void> {
        this.fail(item, error);
        if (this.dryRun || item.written !== undefined || item.proposed) return;
        this.files.delete(item.page.id);
        for (const { id, previous } of item.uploaded) {
            try {
                // An earlier page in this batch may already reference this file.
                if (await this.fileInUse(id)) continue;
                await this.services.deleteAttachment(this.actor, id);
                if (previous) await this.sources.save(previous);
            } catch (undo) {
                item.report.warnings.push({ code: "file-not-removed", detail: errorText(undo) });
            }
        }
        if (item.record && item.record.targetId === item.targetId) await this.sources.save({ ...item.record, sourceVersion: null });
    }

    private async emit(report: PageReport): Promise<void> {
        this.summary.pages[report.action]++;
        for (const warning of report.warnings) this.summary.warnings[warning.code] = (this.summary.warnings[warning.code] ?? 0) + 1;
        for (const file of report.attachments.refused) this.summary.refusedFiles[file.reason] = (this.summary.refusedFiles[file.reason] ?? 0) + 1;
        await this.options.onPage?.(report);
    }
}

const titleKey = (space: string, title: string): string => `${space}\n${title}`;

/** What pass 0 worked out for --permissions. */
interface Access {
    /** The grants of each space that has some, by Confluence key. */
    base: Map<string, Context>;
    /** Each readable page's access, by Confluence id. */
    contexts: Map<string, PageContexts>;
    /** What the permission engine applies at each page in the wiki: its own grants, or those of the nearest page above. */
    applied: Map<string, Context>;
}

/** The nearest Confluence ancestor of a page that is a key of `among`. */
const nearest = (item: { page: CfPageSummary }, among: ReadonlyMap<string, unknown>): string | undefined =>
    [...(item.page.ancestors ?? [])].reverse().find((a) => among.has(a.id))?.id;

const newReport = (sourceId: string, title: string, space: string, url = ""): PageReport => ({
    sourceId,
    url,
    title,
    space,
    targetId: null,
    action: "skipped",
    attachments: { imported: 0, refused: [] },
    warnings: [],
});

/** One key per person: Cloud account id, Server user key, or user name, in that order. */
const userKey = (ref: UserRef): string =>
    ref.accountId ? `accountId:${ref.accountId}` : ref.userKey ? `userKey:${ref.userKey}` : `username:${ref.username ?? ""}`;

function attrsOf(source: string): UserRef {
    const attr = (name: string): string | undefined => new RegExp(`\\bri:${name}="([^"]*)"`).exec(source)?.[1];
    return { accountId: attr("account-id"), userKey: attr("userkey"), username: attr("username") };
}

const mediaType = (file: CfAttachment): string => file.metadata?.mediaType ?? file.extensions?.mediaType ?? "application/octet-stream";

/**
 * Results of `load` in the order of `items`, at most `size` loads running ahead of the consumer. A failed load is
 * yielded as a rejected result, so one bad item does not stop the others.
 */
async function* ahead<T, R>(items: readonly T[], size: number, load: (item: T) => Promise<R>): AsyncGenerator<[T, PromiseSettledResult<R>]> {
    const settle = (item: T): Promise<PromiseSettledResult<R>> =>
        load(item).then(
            (value) => ({ status: "fulfilled", value }),
            (reason: unknown) => ({ status: "rejected", reason }),
        );
    const queue: Promise<PromiseSettledResult<R>>[] = [];
    let next = 0;
    for (const item of items) {
        while (next < items.length && queue.length < size) queue.push(settle(items[next++]));
        yield [item, await queue.shift()!];
    }
}
