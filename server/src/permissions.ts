/**
 * Permission engine.
 *
 * Resolution for an actor on a page (most specific rule wins):
 *  0. An archived space grants nothing to anyone, admins included (as Access.load in services.ts).
 *  1. Workspace admins (humans) get "admin" everywhere. Agents can never be workspace admins.
 *  2. Walk from the page up through its ancestors, then the space. At the first node that has any
 *     grant matching the actor, that node decides:
 *       - a direct grant (user/agent) beats group grants on the same node;
 *       - among group grants on the same node a "none" is a deny that wins over every other group grant;
 *         otherwise the highest level wins;
 *       - "none" is an explicit deny for the whole subtree below that node.
 *  3. No matching grant anywhere = "none" (deny by default).
 *  4. Creator keeps edit on their own page: implicit edit applies only when the page owner is ALSO the
 *     user who created the page, and only unless a deny decided step 2. An owner assigned later by someone
 *     else gets no edit, because ownership alone never grants access (otherwise an editor could escalate
 *     a reader by naming them owner).
 *  5. Agent token cap: outside the token's spaces/pages = "none"; otherwise min(level, token.maxLevel).
 */
import type { Db } from "./db.js";
import { type Actor, LEVELS, type Level, isLevel, maxLevel, minLevel, rank } from "./types.js";

export interface GrantRow {
    resource_type: "space" | "page";
    resource_id: string;
    principal_type: "user" | "agent" | "group";
    principal_id: string;
    level: Level;
}
export interface PageNode {
    id: string;
    parent_id: string | null;
    owner_id?: string | null;
    created_by_type?: string | null;
    created_by_id?: string | null;
}

export interface Principals {
    direct: { type: "user" | "agent"; id: string };
    groups: Set<string>;
}

/** ACL inputs of one space: whether it is archived, its live pages and every grant on it or on its pages. No bodies. */
export interface SpaceAcl {
    archived: boolean;
    pages: PageNode[];
    grants: GrantRow[];
}

/**
 * Access cache: one object per database handle. `version` is the global access version (group membership, users,
 * agents, tokens); a change to it replaces the whole object. Each space's ACL is tagged with that space's own version
 * (acl_spaces), so a change in one space rebuilds only that space.
 */
export interface AccessCache {
    version: number;
    loadedAt: number;
    /** Per-space versions as read by the latest accessCache call. A tag is read before its data is loaded, so it never
     * claims a newer state than the data has. */
    spaceVersions: Map<string, number>;
    /** Індекс розташування, без прав користувача. Чинний тільки для відповідної версії дерева. */
    pageSpaces?: Map<string, { space_id: string; version: number }>;
    spaces: Map<string, { version: number; load: Promise<SpaceAcl> }>;
    principals: Map<string, Promise<Set<string>>>;
}

/** Longest a cached space ACL or principal may live without being rebuilt; the versions are still checked per request. */
export const ACL_TTL_MS = 60_000;

const caches = new WeakMap<Db, AccessCache>();

/** The global access version. One primary-key read; bumped by the triggers in schema.sql. */
export async function aclVersion(db: Db): Promise<number> {
    const row = await db.one<{ version: string | number }>("SELECT version FROM acl_state WHERE id = 1");
    return Number(row?.version ?? 0);
}

/**
 * The cache for the current versions, or undefined inside a transaction. A transaction may hold uncommitted grants or
 * page moves: its reads go straight to the database and never reach the shared cache. One query reads the global
 * version and every space's version.
 */
// Об’єднуємо тільки запити, що надійшли ДО читання версій. Після початку
// SELECT новий читач завжди отримає окрему перевірку, навіть поки SQL виконується.
const scheduledChecks = new WeakMap<Db, Promise<AccessCache>>();
export async function accessCache(db: Db): Promise<AccessCache | undefined> {
    if (db.inTx) return undefined;
    if (!db.pooled) return readAccessVersions(db);
    const pending = scheduledChecks.get(db);
    if (pending) return pending;
    const check = new Promise<AccessCache>((resolve, reject) => {
        setImmediate(() => {
            scheduledChecks.delete(db);
            readAccessVersions(db).then(resolve, reject);
        });
    });
    scheduledChecks.set(db, check);
    return check;
}

async function readAccessVersions(db: Db): Promise<AccessCache> {
    const rows = await db.query<{ k: string; v: string | number; sid: string | null }>(
        `SELECT 'g' AS k, version AS v, NULL::text AS sid FROM acl_state WHERE id = 1
         UNION ALL SELECT 's', version, space_id FROM acl_spaces`,
    );
    let version = 0;
    const spaceVersions = new Map<string, number>();
    for (const r of rows) {
        if (r.k === "g") version = Number(r.v);
        else if (r.sid !== null) spaceVersions.set(r.sid, Number(r.v));
    }
    const now = Date.now();
    let c = caches.get(db);
    if (!c || c.version !== version || now - c.loadedAt > ACL_TTL_MS) {
        c = { version, loadedAt: now, spaceVersions, spaces: new Map(), principals: new Map() };
        caches.set(db, c);
    } else {
        c.spaceVersions = spaceVersions;
    }
    return c;
}

function remember<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
    let hit = map.get(key);
    if (!hit) {
        hit = load();
        map.set(key, hit);
        // A failed load is not cached: the next request tries again.
        hit.catch(() => {
            if (map.get(key) === hit) map.delete(key);
        });
    }
    return hit;
}

async function loadSpaceAcl(db: Db, spaceId: string, withTrash = false): Promise<SpaceAcl> {
    const archived = await db.one<{ archived: boolean }>("SELECT archived_at IS NOT NULL AS archived FROM spaces WHERE id = $1", [spaceId]);
    const pages = await db.query<PageNode>(
        `SELECT id, parent_id, owner_id, created_by_type, created_by_id FROM pages WHERE space_id = $1${withTrash ? "" : " AND deleted_at IS NULL"}`,
        [spaceId],
    );
    const grants = await db.query<GrantRow>(
        `SELECT g.resource_type, g.resource_id, g.principal_type, g.principal_id, g.level FROM grants g
         WHERE (g.resource_type = 'space' AND g.resource_id = $1)
            OR (g.resource_type = 'page' AND g.resource_id IN (SELECT id FROM pages WHERE space_id = $1))`,
        [spaceId],
    );
    return { archived: archived?.archived === true, pages, grants };
}

/**
 * A space's ACL inputs. Cached under the space's own version: while acl_spaces says the space has not changed, the
 * cached copy is served, whatever happened in other spaces. A failed load is not cached.
 */
async function spaceAclOf(db: Db, c: AccessCache | undefined, spaceId: string): Promise<SpaceAcl> {
    if (!c) return loadSpaceAcl(db, spaceId);
    const version = c.spaceVersions.get(spaceId) ?? 0;
    const hit = c.spaces.get(spaceId);
    if (hit && hit.version === version) return hit.load;
    const load = loadSpaceAcl(db, spaceId);
    c.spaces.set(spaceId, { version, load });
    load.catch(() => {
        if (c.spaces.get(spaceId)?.load === load) c.spaces.delete(spaceId);
    });
    return load;
}

/**
 * What a space-root decision needs: the archive flag and the grants on the space itself. Inside a transaction this is
 * two small reads; the page rows are never loaded for it.
 */
async function rootAclOf(db: Db, c: AccessCache | undefined, spaceId: string): Promise<{ archived: boolean; grants: GrantRow[] }> {
    if (c) {
        const acl = await spaceAclOf(db, c, spaceId);
        return { archived: acl.archived, grants: acl.grants };
    }
    const archived = await db.one<{ archived: boolean }>("SELECT archived_at IS NOT NULL AS archived FROM spaces WHERE id = $1", [spaceId]);
    const grants = await db.query<GrantRow>(
        "SELECT resource_type, resource_id, principal_type, principal_id, level FROM grants WHERE resource_type = 'space' AND resource_id = $1",
        [spaceId],
    );
    return { archived: archived?.archived === true, grants };
}

/** Grants on the chain's pages plus the space's own, and the archive flag: the inputs of pageChainLevels. */
async function chainAclOf(db: Db, c: AccessCache | undefined, spaceId: string, chainIds: string[]): Promise<{ archived: boolean; grants: GrantRow[] }> {
    if (c) return spaceAclOf(db, c, spaceId);
    const archived = await db.one<{ archived: boolean }>("SELECT archived_at IS NOT NULL AS archived FROM spaces WHERE id = $1", [spaceId]);
    const grants = await db.query<GrantRow>(
        `SELECT resource_type, resource_id, principal_type, principal_id, level FROM grants
         WHERE (resource_type = 'space' AND resource_id = $1) OR (resource_type = 'page' AND resource_id = ANY($2::text[]))`,
        [spaceId, chainIds],
    );
    return { archived: archived?.archived === true, grants };
}

/** Root level of a space: the archive flag, admin, the token's space and page scope, then the space's own grants. */
function rootLevelOf(actor: Actor, spaceId: string, archived: boolean, grants: GrantRow[], p: Principals): Level {
    // An archived space grants nothing to anyone, admins included.
    if (archived) return "none";
    if (actor.type === "user" && actor.isAdmin) return "admin";
    if (!tokenAllowsSpace(actor, spaceId)) return "none";
    // Page-scoped tokens cannot act on the space root.
    if (actor.type === "agent" && actor.token?.pageIds) return "none";
    const spaceGrants = grants.filter((g) => g.resource_type === "space" && g.resource_id === spaceId);
    return applyTokenCap(actor, decide(spaceGrants, p) ?? "none");
}

async function groupsOf(db: Db, c: AccessCache | undefined, actor: Actor): Promise<Set<string>> {
    const load = async (): Promise<Set<string>> => {
        const rows = await db.query<{ group_id: string }>(
            "SELECT group_id FROM group_members WHERE member_type = $1 AND member_id = $2",
            [actor.type, actor.id],
        );
        const groups = new Set(rows.map((r) => r.group_id));
        if (actor.type === "user") groups.add("everyone");
        return groups;
    };
    if (!c) return load();
    return remember(c.principals, `${actor.type}:${actor.id}`, load);
}

async function principalsOf(db: Db, c: AccessCache | undefined, actor: Actor): Promise<Principals> {
    return { direct: { type: actor.type, id: actor.id }, groups: await groupsOf(db, c, actor) };
}

export async function loadPrincipals(db: Db, actor: Actor): Promise<Principals> {
    return principalsOf(db, await accessCache(db), actor);
}

/** Перше явне правило на шляху від сторінки до простору. */
export function explicitLevel(path: readonly string[], byResource: ReadonlyMap<string, GrantRow[]>, p: Principals): Level | undefined {
    for (const id of path) {
        const level = decide(byResource.get(id), p);
        if (level !== undefined) return level;
    }
    return undefined;
}

/** Decide a node from its grants; undefined = no grant matches, keep walking up. */
function decide(grants: GrantRow[] | undefined, p: Principals): Level | undefined {
    if (!grants?.length) return undefined;
    const direct = grants.find((g) => g.principal_type === p.direct.type && g.principal_id === p.direct.id);
    if (direct) return direct.level;
    let best: Level | undefined;
    let denied = false;
    for (const g of grants) {
        if (g.principal_type === "group" && p.groups.has(g.principal_id)) {
            if (g.level === "none") denied = true;
            best = best === undefined ? g.level : maxLevel(best, g.level);
        }
    }
    // A deny from any matching group wins over the other groups' grants on the same node.
    return denied ? "none" : best;
}

function tokenAllowsSpace(actor: Actor, spaceId: string): boolean {
    if (actor.type !== "agent" || !actor.token) return true;
    return actor.token.spaceIds === null || actor.token.spaceIds.includes(spaceId);
}

function applyTokenCap(actor: Actor, level: Level): Level {
    if (actor.type !== "agent" || !actor.token) return level;
    return minLevel(level, actor.token.maxLevel);
}

/** Access of one actor on one space: the root level and every live page's level. */
export interface SpaceAccess {
    archived: boolean;
    /** Level on the space root (spaceLevel). */
    level: Level;
    /** Level per live page of the space (spaceAccessMap). */
    levels: Map<string, Level>;
}

async function spaceAccessWith(db: Db, c: AccessCache | undefined, actor: Actor, spaceId: string, p?: Principals): Promise<SpaceAccess> {
    return accessFrom(db, c, await spaceAclOf(db, c, spaceId), actor, spaceId, p);
}

async function accessFrom(db: Db, c: AccessCache | undefined, acl: SpaceAcl, actor: Actor, spaceId: string, p?: Principals): Promise<SpaceAccess> {
    const levels = new Map<string, Level>();
    // An archived space grants nothing to anyone, admins included.
    if (acl.archived) {
        for (const pg of acl.pages) levels.set(pg.id, "none");
        return { archived: true, level: "none", levels };
    }
    if (actor.type === "user" && actor.isAdmin) {
        for (const pg of acl.pages) levels.set(pg.id, "admin");
        return { archived: false, level: "admin", levels };
    }
    if (!tokenAllowsSpace(actor, spaceId)) {
        for (const pg of acl.pages) levels.set(pg.id, "none");
        return { archived: false, level: "none", levels };
    }
    const principals = p ?? (await principalsOf(db, c, actor));
    const level = rootLevelOf(actor, spaceId, false, acl.grants, principals);
    return { archived: false, level, levels: computeLevels(actor, acl.pages, acl.grants, principals, spaceId) };
}

/** Access of one actor on one space, with one access-version check. */
export async function spaceAccess(db: Db, actor: Actor, spaceId: string): Promise<SpaceAccess> {
    return spaceAccessWith(db, await accessCache(db), actor, spaceId);
}

/**
 * spaceAccess that also covers the pages in the trash. A deleted page keeps its parent and its grants, so its level is
 * the one it would have if it came back now. Read without the cache: only the trash asks for it.
 */
export async function spaceAccessWithTrash(db: Db, actor: Actor, spaceId: string): Promise<SpaceAccess> {
    return accessFrom(db, await accessCache(db), await loadSpaceAcl(db, spaceId, true), actor, spaceId);
}

/** Level on a space itself (governs creating top-level pages, managing the space). Reads no page rows. */
export async function spaceLevel(db: Db, actor: Actor, spaceId: string, principals?: Principals): Promise<Level> {
    const c = await accessCache(db);
    const root = await rootAclOf(db, c, spaceId);
    return rootLevelOf(actor, spaceId, root.archived, root.grants, principals ?? (await principalsOf(db, c, actor)));
}

/**
 * Root level and archive flag of several spaces for one actor: the batched form of spaceLevel. One access-version check
 * and one principal lookup serve every space, so the cost does not grow with the number of spaces (the per-space
 * spaceLevel call repeats the version read each time). Reads no page rows beyond a cache miss.
 */
export async function spaceLevels(db: Db, actor: Actor, spaceIds: string[]): Promise<Map<string, { level: Level; archived: boolean }>> {
    const out = new Map<string, { level: Level; archived: boolean }>();
    const ids = [...new Set(spaceIds)];
    if (ids.length === 0) return out;
    const c = await accessCache(db);
    const p = await principalsOf(db, c, actor);
    for (const id of ids) {
        const root = await rootAclOf(db, c, id);
        out.set(id, { level: rootLevelOf(actor, id, root.archived, root.grants, p), archived: root.archived });
    }
    return out;
}

function hasPageDeny(acl: SpaceAcl, p: Principals): boolean {
    return acl.grants.some(g => g.resource_type === "page" && g.level === "none" &&
        (g.principal_type === "group" ? p.groups.has(g.principal_id)
            : g.principal_type === p.direct.type && g.principal_id === p.direct.id));
}

// Явна заборона кореня перекриває навіть право автора. Виняток можливий
// лише за окремим дозволом на сторінку. Відсутність правила не є забороною.
function deniedEntireSpace(acl: SpaceAcl, spaceId: string, p: Principals): boolean {
    const root = acl.grants.filter(g => g.resource_type === "space" && g.resource_id === spaceId);
    return decide(root, p) === "none" && !acl.grants.some(g => g.resource_type === "page" && g.level !== "none" &&
        (g.principal_type === "group" ? p.groups.has(g.principal_id)
            : g.principal_type === p.direct.type && g.principal_id === p.direct.id));
}

// Для пошуку потрібен тільки перелік дозволених id. Не будуємо карту всіх
// рівнів, коли корінь дає читання і жодна сторінка не може його звузити.
export async function readablePagesBatch(db: Db, actor: Actor, ids: string[]) {
    const c = await accessCache(db);
    const p = await principalsOf(db, c, actor);
    const out = new Map<string, string[]>();
    for (const id of new Set(ids)) {
        if (!tokenAllowsSpace(actor, id)) continue;
        const acl = await spaceAclOf(db, c, id);
        if (acl.archived) continue;
        const level = rootLevelOf(actor, id, false, acl.grants, p);
        if (level === "none" && deniedEntireSpace(acl, id, p)) {
            out.set(id, []);
            continue;
        }
        if (level !== "none" && !hasPageDeny(acl, p)) {
            out.set(id, acl.pages.map(page => page.id));
            continue;
        }
        const visible: string[] = [];
        const levels = actor.type === "user" && actor.isAdmin ? null : computeLevels(actor, acl.pages, acl.grants, p, id);
        for (const page of acl.pages) {
            if (!levels || (levels.get(page.id) ?? "none") !== "none") visible.push(page.id);
        }
        out.set(id, visible);
    }
    return out;
}

/** Access of several spaces for one actor, with one access-version check and one principal lookup. */
export async function spacesAccessBatch(db: Db, actor: Actor, spaceIds: string[]): Promise<Map<string, SpaceAccess>> {
    const c = await accessCache(db);
    const p = await principalsOf(db, c, actor);
    const out = new Map<string, SpaceAccess>();
    for (const id of new Set(spaceIds)) {
        const acc = await spaceAccessWith(db, c, actor, id, p);
        out.set(id, acc);
    }
    return out;
}

/**
 * Levels for every (non-deleted) page of a space in one pass.
 * Use this for trees, search filtering and listings.
 */
export async function spaceAccessMap(db: Db, actor: Actor, spaceId: string): Promise<Map<string, Level>> {
    return (await spaceAccess(db, actor, spaceId)).levels;
}

/**
 * Walks from `start` up the parent chain and returns the value of the first node that decides (own), or the
 * root value (atRoot) when the chain ends, or `cycle` when a parent loop is met. Every node on the walk gets the same
 * memoized value, so a whole space costs O(pages) however deep the tree is: there is no depth cap.
 */
function resolveUp<T>(
    start: string,
    memo: Map<string, T>,
    own: (id: string) => T | undefined,
    parentOf: (id: string) => string | undefined,
    atRoot: T,
    cycle: T,
): T {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur: string | undefined = start;
    let result: T;
    for (;;) {
        const hit = memo.get(cur);
        if (hit !== undefined) {
            result = hit;
            break;
        }
        if (seen.has(cur)) {
            result = cycle;
            break;
        }
        seen.add(cur);
        chain.push(cur);
        const decided = own(cur);
        if (decided !== undefined) {
            result = decided;
            break;
        }
        const next = parentOf(cur);
        if (next === undefined) {
            result = atRoot;
            break;
        }
        cur = next;
    }
    for (const id of chain) memo.set(id, result);
    return result;
}

export function computeLevels(
    actor: Actor,
    pages: PageNode[],
    grants: GrantRow[],
    p: Principals,
    spaceId: string,
): Map<string, Level> {
    const byPage = new Map<string, GrantRow[]>();
    const spaceGrants: GrantRow[] = [];
    for (const g of grants) {
        if (!isLevel(g.level)) continue;
        if (g.resource_type === "space") {
            if (g.resource_id === spaceId) spaceGrants.push(g);
        } else {
            // Чужі правила не впливають на успадкування цього користувача.
            if (g.principal_type === "group" ? !p.groups.has(g.principal_id)
                : g.principal_type !== p.direct.type || g.principal_id !== p.direct.id) continue;
            const list = byPage.get(g.resource_id) ?? [];
            list.push(g);
            byPage.set(g.resource_id, list);
        }
    }
    const nodes = byPage.size || (actor.type === "agent" && actor.token?.pageIds) ? new Map(pages.map((pg) => [pg.id, pg])) : new Map<string, PageNode>();
    const spaceDecision = decide(spaceGrants, p);
    type Res = { level: Level; decided: boolean };
    const atRootRes: Res = { level: spaceDecision ?? "none", decided: spaceDecision !== undefined };
    // A loop in the parent links holds no grant (a node with a grant would have decided the walk), so the walk
    // reaches the same answer as a root: the space's decision. Parent loops cannot be created through the API.
    const cycleRes = atRootRes;
    const parentOf = (id: string): string | undefined => {
        const pid = nodes.get(id)?.parent_id;
        return pid && nodes.has(pid) ? pid : undefined;
    };
    const memo = new Map<string, Res>();
    const ownRes = (id: string): Res | undefined => {
        const own = decide(byPage.get(id), p);
        return own === undefined ? undefined : { level: own, decided: true };
    };

    const tokenPages = actor.type === "agent" && actor.token?.pageIds ? new Set(actor.token.pageIds) : null;
    const tokenMemo = new Map<string, boolean>();
    const inTokenSubtree = (id: string): boolean => {
        if (!tokenPages) return true;
        return resolveUp<boolean>(
            id,
            tokenMemo,
            (cur) => (tokenPages.has(cur) ? true : undefined),
            parentOf,
            false,
            false,
        );
    };

    const out = new Map<string, Level>();
    for (const pg of pages) {
        const r = byPage.size ? resolveUp<Res>(pg.id, memo, ownRes, parentOf, atRootRes, cycleRes) : atRootRes;
        let level = r.level;
        const denied = r.decided && level === "none";
        // Creator-owner keeps edit; an owner who did not create the page gets nothing from ownership.
        const creatorOwner =
            actor.type === "user" && pg.owner_id === actor.id && pg.created_by_type === "user" && pg.created_by_id === actor.id;
        if (!denied && creatorOwner) level = maxLevel(level, "edit");
        if (!inTokenSubtree(pg.id)) level = "none";
        out.set(pg.id, applyTokenCap(actor, level));
    }
    return out;
}

export interface ChainNode extends PageNode {
    title: string;
    space_id: string;
}

/** The chain of a live page up to its root, read by one recursive query (inside a transaction). */
async function recursiveChain(db: Db, pageId: string): Promise<ChainNode[]> {
    return db.query<ChainNode>(
        `WITH RECURSIVE up(id, space_id, parent_id, title, owner_id, created_by_type, created_by_id) AS (
             SELECT p.id, p.space_id, p.parent_id, p.title, p.owner_id, p.created_by_type, p.created_by_id
             FROM pages p WHERE p.id = $1 AND p.deleted_at IS NULL
             UNION
             SELECT p.id, p.space_id, p.parent_id, p.title, p.owner_id, p.created_by_type, p.created_by_id
             FROM pages p JOIN up ON p.id = up.parent_id
             WHERE p.deleted_at IS NULL AND p.space_id = up.space_id
         )
         SELECT * FROM up`,
        [pageId],
    );
}

/**
 * The same chain from the cached page list of the page's space (ids and parents, no titles): a walk in memory, then one
 * query for the titles. Titles are not cached because an edit changes them without changing access.
 */
const nodeIndexes = new WeakMap<SpaceAcl, Map<string, PageNode>>();
async function cachedChain(db: Db, c: AccessCache, pageId: string, spaceHint?: string, titlesNeeded = true): Promise<ChainNode[] | undefined> {
    // The caller usually holds the page row already and passes its space; the page is still re-checked below.
    const known = c.pageSpaces?.get(pageId);
    const at = spaceHint ? { space_id: spaceHint }
        : known && c.spaceVersions.get(known.space_id) === known.version ? known
        : await db.one<{ space_id: string }>("SELECT space_id FROM pages WHERE id = $1 AND deleted_at IS NULL", [pageId]);
    if (!at) return undefined;
    const version = c.spaceVersions.get(at.space_id);
    const acl = await spaceAclOf(db, c, at.space_id);
    let byId = nodeIndexes.get(acl);
    if (!byId) {
        byId = new Map();
        // Запам’ятовуємо лише розташування, щоб коментарі та вкладення не повторювали SQL.
        // Перенесення, видалення і відновлення сторінки змінюють версію її простору.
        const location = version === undefined ? undefined : { space_id: at.space_id, version };
        const index = c.pageSpaces ??= new Map();
        for (const page of acl.pages) {
            byId.set(page.id, page);
            if (location) index.set(page.id, location);
        }
        nodeIndexes.set(acl, byId);
    }
    const chain: PageNode[] = [];
    const seen = new Set<string>();
    let cur: string | null | undefined = pageId;
    while (cur && !seen.has(cur)) {
        const node = byId.get(cur);
        if (!node) break;
        seen.add(cur);
        chain.push(node);
        cur = node.parent_id;
    }
    if (chain.length === 0) return undefined;
    const titles = !titlesNeeded ? [] : await db.query<{ id: string; title: string }>("SELECT id, title FROM pages WHERE id = ANY($1::text[])", [chain.map((n) => n.id)]);
    const title = new Map(titles.map((t) => [t.id, t.title] as const));
    return chain.map((n) => ({
        id: n.id,
        parent_id: n.parent_id,
        owner_id: n.owner_id ?? null,
        created_by_type: n.created_by_type ?? null,
        created_by_id: n.created_by_id ?? null,
        space_id: at.space_id,
        title: title.get(n.id) ?? "",
    }));
}

/**
 * Levels for one page and its ancestors only (the chain up to the root), without loading the rest of the space.
 * The result equals the page's entry in spaceAccessMap: the walk stops at a deleted or foreign-space parent exactly
 * as computeLevels does. Returns undefined when the page does not exist, is deleted, or its space is archived.
 */
export async function pageChainLevels(
    db: Db,
    actor: Actor,
    pageId: string,
    spaceHint?: string,
    titlesNeeded = true,
): Promise<{ spaceId: string; nodes: ChainNode[]; levels: Map<string, Level> } | undefined> {
    const c = await accessCache(db);
    // With the cache, the chain is walked in memory over the cached page list; inside a transaction it is read with
    // one recursive query (the cache must not be used there).
    const nodes = c ? await cachedChain(db, c, pageId, spaceHint, titlesNeeded) : await recursiveChain(db, pageId);
    const start = nodes?.find((n) => n.id === pageId);
    if (!nodes || !start) return undefined;
    const spaceId = start.space_id;
    // Grants and the archive flag come from the access cache, restricted to the chain when not cached.
    const acl = await chainAclOf(db, c, spaceId, nodes.map((n) => n.id));
    if (acl.archived) return undefined;
    const levels = new Map<string, Level>();
    if (actor.type === "user" && actor.isAdmin) {
        for (const n of nodes) levels.set(n.id, "admin");
    } else if (!tokenAllowsSpace(actor, spaceId)) {
        for (const n of nodes) levels.set(n.id, "none");
    } else {
        const p = await principalsOf(db, c, actor);
        for (const [id, level] of computeLevels(actor, nodes, acl.grants, p, spaceId)) levels.set(id, level);
    }
    return { spaceId, nodes, levels };
}

/** Level on a single page. */
export async function pageLevel(db: Db, actor: Actor, pageId: string): Promise<{ level: Level; spaceId: string } | undefined> {
    const page = await db.one<{ space_id: string }>(
        `SELECT p.space_id FROM pages p JOIN spaces s ON s.id = p.space_id
         WHERE p.id = $1 AND p.deleted_at IS NULL AND s.archived_at IS NULL`,
        [pageId],
    );
    if (!page) return undefined;
    const map = await spaceAccessMap(db, actor, page.space_id);
    return { level: map.get(pageId) ?? "none", spaceId: page.space_id };
}

/**
 * Root level and readable-page count of each space, in one SQL statement that reads no page bodies. It is the set-based
 * form of spaceAccess (decide, creator-owner, token subtree, token cap, archive and admin rules); the differential test in
 * test/dbperf-sql.test.ts checks that the two agree on random trees and grants. Spaces the token may not see, and archived
 * or missing spaces, are left out of the result.
 */
export async function spaceCounts(db: Db, actor: Actor, spaceIds: string[]): Promise<Map<string, { level: Level; readable: number }>> {
    const out = new Map<string, { level: Level; readable: number }>();
    let ids = [...new Set(spaceIds)].filter((id) => tokenAllowsSpace(actor, id));
    if (ids.length === 0) return out;
    const c = await accessCache(db);
    const p = await principalsOf(db, c, actor);
    const isAdmin = actor.type === "user" && actor.isAdmin === true;
    const agentPages = actor.type === "agent" ? actor.token?.pageIds ?? null : null;
    const cap = actor.type === "agent" && actor.token ? rank(actor.token.maxLevel) : rank("admin");
    // Коли дерево вже завантажене, рахуємо дозволені сторінки без повторного
    // рекурсивного SQL. Версія перевіряється заново. Результати між людьми не ділимо.
    if (db.pooled && c) {
        const missing: string[] = [];
        for (const id of ids) {
            const hit = c.spaces.get(id);
            if (!hit || hit.version !== c.spaceVersions.get(id)) {
                missing.push(id);
                continue;
            }
            const acl = await hit.load;
            if (acl.archived) continue;
            const level = rootLevelOf(actor, id, false, acl.grants, p);
            if (isAdmin || (level !== "none" && !hasPageDeny(acl, p))) {
                out.set(id, { level, readable: acl.pages.length });
            } else if (level === "none" && deniedEntireSpace(acl, id, p)) {
                out.set(id, { level, readable: 0 });
            } else {
                // Обмежений доступ і піддерева токена рахуються за тими самими
                // правилами, що й саме дерево. Версія ACL вже перевірена вище.
                const levels = computeLevels(actor, acl.pages, acl.grants, p, id);
                let readable = 0;
                for (const value of levels.values()) if (value !== "none") readable++;
                out.set(id, { level, readable });
            }
        }
        ids = missing;
        if (!ids.length) return out;
    }
    const rows = await db.query<{ space_id: string; root_level: number; readable: number }>(
        `WITH RECURSIVE
         ranked AS (
            SELECT g.resource_type, g.resource_id, g.principal_type, g.principal_id,
                   CASE g.level WHEN 'none' THEN 0 WHEN 'read' THEN 1 WHEN 'comment' THEN 2 WHEN 'propose' THEN 3 WHEN 'edit' THEN 4 ELSE 5 END AS r
            FROM grants g
            WHERE (g.principal_type = $1::text AND g.principal_id = $2::text)
               OR (g.principal_type = 'group' AND g.principal_id = ANY($3::text[]))
         ),
         own AS (
            SELECT resource_type, resource_id,
                   CASE WHEN MAX(CASE WHEN principal_type = $1::text AND principal_id = $2::text THEN r END) IS NOT NULL
                        THEN MAX(CASE WHEN principal_type = $1::text AND principal_id = $2::text THEN r END)
                        WHEN BOOL_OR(principal_type = 'group' AND r = 0) THEN 0
                        ELSE MAX(CASE WHEN principal_type = 'group' THEN r END)
                   END AS lvl
            FROM ranked GROUP BY resource_type, resource_id
         ),
         base AS (
            SELECT s.id FROM spaces s WHERE s.id = ANY($4::text[]) AND s.archived_at IS NULL
         ),
         live AS (
            SELECT p.id, p.space_id, p.parent_id, p.owner_id, p.created_by_type, p.created_by_id
            FROM pages p JOIN base b ON b.id = p.space_id WHERE p.deleted_at IS NULL
         ),
         roots AS (
            SELECT l.* FROM live l
            WHERE l.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM live q WHERE q.id = l.parent_id AND q.space_id = l.space_id)
         ),
         tree AS (
            SELECT r.id, r.space_id, r.owner_id, r.created_by_type, r.created_by_id,
                   COALESCE(po.lvl, so.lvl) AS eff,
                   (NOT $5::boolean OR r.id = ANY($6::text[])) AS in_sub
            FROM roots r
            LEFT JOIN own po ON po.resource_type = 'page' AND po.resource_id = r.id
            LEFT JOIN own so ON so.resource_type = 'space' AND so.resource_id = r.space_id
            UNION ALL
            SELECT c.id, c.space_id, c.owner_id, c.created_by_type, c.created_by_id,
                   COALESCE(co.lvl, t.eff),
                   (NOT $5::boolean OR c.id = ANY($6::text[]) OR t.in_sub)
            FROM tree t
            JOIN live c ON c.parent_id = t.id AND c.space_id = t.space_id
            LEFT JOIN own co ON co.resource_type = 'page' AND co.resource_id = c.id
         ),
         final AS (
            SELECT t.space_id,
                   CASE WHEN $7::boolean THEN 5
                        ELSE LEAST(
                            CASE WHEN t.in_sub THEN
                                CASE WHEN $8::boolean AND t.owner_id = $2::text AND t.created_by_type = 'user' AND t.created_by_id = $2::text
                                          AND (t.eff IS NULL OR t.eff > 0)
                                     THEN GREATEST(COALESCE(t.eff, 0), 4)
                                     ELSE COALESCE(t.eff, 0)
                                END
                            ELSE 0 END,
                            $9::int)
                   END AS lvl
            FROM tree t
         )
         SELECT b.id AS space_id,
                LEAST(CASE WHEN $7::boolean THEN 5 WHEN $10::boolean THEN 0 ELSE COALESCE(so.lvl, 0) END, $9::int) AS root_level,
                (SELECT COUNT(*)::int FROM final f WHERE f.space_id = b.id AND f.lvl >= 1) AS readable
         FROM base b
         LEFT JOIN own so ON so.resource_type = 'space' AND so.resource_id = b.id`,
        [
            actor.type,
            actor.id,
            [...p.groups],
            ids,
            agentPages !== null,
            agentPages ?? [],
            isAdmin,
            actor.type === "user",
            cap,
            agentPages !== null,
        ],
    );
    for (const r of rows) out.set(r.space_id, { level: LEVELS[Number(r.root_level)] ?? "none", readable: Number(r.readable) });
    return out;
}

/** MCP tool gate for agent tokens: allowlist (if any). Level checks happen in services. */
export function toolAllowed(actor: Actor, tool: string): boolean {
    if (actor.type !== "agent" || !actor.token || actor.token.tools === null) return true;
    return actor.token.tools.includes(tool);
}
