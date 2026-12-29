/**
 * Query counts and payload sizes for the service layer on large spaces (2000 pages, depths up to 50, some pages granted
 * to a group). Every Db call goes through a meter that counts round trips and the serialized size of the rows returned.
 * The calls match perf-scale.test.ts, which checks their wall-clock budgets. Fixtures come from test/helpers/scale-fixture.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeCursor } from "../src/cursor.js";
import { newId } from "../src/db.js";
import {
    addComments,
    addGroups,
    DAY_MS,
    insertRows,
    measure,
    openScaleWorld,
    type ScaleWorld,
    seedCrowdedMoveSpace,
    uid,
} from "./helpers/scale-fixture.js";

const LONG = { timeout: 180_000 };

let w: ScaleWorld;

beforeAll(async () => {
    w = await openScaleWorld();
}, 300_000);

afterAll(async () => {
    await w?.base.close();
});

describe("A. 2000-page space: query counts stay constant, bytes stay bounded", () => {
    it("getTree: query count does not depend on page count; the reader sees the granted subtrees", LONG, async () => {
        // Steady state: each space is read once before it is measured, so the access cache for the current version is warm.
        await w.readerSvc.getTree(w.reader, w.small.spaceId);
        await w.readerSvc.getTree(w.reader, w.big.spaceId);
        const sm = await measure(w.rMeter, () => w.readerSvc.getTree(w.reader, w.small.spaceId));
        const bg = await measure(w.rMeter, () => w.readerSvc.getTree(w.reader, w.big.spaceId));
        expect(bg.value.length, "reader sees the granted subtrees").toBeGreaterThan(100);
        expect(bg.queries, `getTree queries: small=${sm.queries}, big=${bg.queries}`).toBe(sm.queries);
    });

    it("getPage of a granted page: constant queries, and bytes read stay near the size of one page", LONG, async () => {
        const sm = await measure(w.rMeter, () => w.readerSvc.getPage(w.reader, w.small.grantedRoots[0]));
        const bg = await measure(w.rMeter, () => w.readerSvc.getPage(w.reader, w.big.grantedRoots[0]));
        expect(bg.queries, `getPage queries: small=${sm.queries}, big=${bg.queries}`).toBe(sm.queries);
        // One page is about 1 KB of body. The access load reads every page of the space, bodies included.
        expect(bg.rowBytes, `getPage read ${bg.rowBytes} bytes of rows to serve one page`).toBeLessThan(200_000);
    });

    it("getPage of a page at depth 49 (admin): same query count as the 50-page space", LONG, async () => {
        const sm = await measure(w.aMeter, () => w.adminSvc.getPage(w.admin, w.small.deepestId));
        const bg = await measure(w.aMeter, () => w.adminSvc.getPage(w.admin, w.big.deepestId));
        expect(bg.queries, `getPage queries: small=${sm.queries}, big=${bg.queries}`).toBe(sm.queries);
        expect(bg.value.breadcrumbs.length, "a depth-49 page has 49 breadcrumbs").toBe(49);
    });

    it("listSpaces: a list of spaces must not pull page bodies it never shows", LONG, async () => {
        const res = await measure(w.rMeter, () => w.readerSvc.listSpaces(w.reader));
        expect(res.value.length).toBeGreaterThanOrEqual(1);
        expect(res.rowBytes, `listSpaces read ${res.rowBytes} bytes of rows for a list of spaces`).toBeLessThan(200_000);
    });

    it("exportSpace of 2000 pages: query count constant", LONG, async () => {
        const sm = await measure(w.rMeter, () => w.readerSvc.exportSpace(w.reader, w.small.spaceId));
        const bg = await measure(w.rMeter, () => w.readerSvc.exportSpace(w.reader, w.big.spaceId));
        expect(bg.value.length).toBeGreaterThan(100);
        expect(bg.queries, `exportSpace queries: small=${sm.queries}, big=${bg.queries}`).toBe(sm.queries);
    });

    it("listStale (400 overdue pages in the big space): query count constant", LONG, async () => {
        const sm = await measure(w.rMeter, () => w.readerSvc.listStale(w.reader, { spaceId: w.small.spaceId, limit: 50 }));
        const bg = await measure(w.rMeter, () => w.readerSvc.listStale(w.reader, { spaceId: w.big.spaceId, limit: 50 }));
        expect(bg.value.length).toBe(50);
        expect(bg.queries, `listStale queries: small=${sm.queries}, big=${bg.queries}`).toBe(sm.queries);
    });

    it("search: a term found in thousands of pages returns the limit; queries are about 7 per matched space", LONG, async () => {
        // Two spaces match ("навантаження" is in BIG and SML). Loading one space's access view costs about 7 queries.
        const res = await measure(w.rMeter, () => w.readerSvc.search(w.reader, "навантаження", { limit: 20 }));
        expect(res.value.length).toBe(20);
        expect(res.queries, `search issued ${res.queries} queries for two matched spaces`).toBeLessThanOrEqual(20);
    });

    it("search: 2000 matches the reader cannot see are paged in batches, so queries grow with the match count", LONG, async () => {
        // Every batch re-ranks all matches and returns 100 rows; none are readable, so the loop walks all 2000.
        const res = await measure(w.rMeter, () => w.readerSvc.search(w.reader, "прихованийтермін", { limit: 20 }));
        expect(res.value).toEqual([]);
        expect(res.queries, `search for 2000 hidden matches issued ${res.queries} queries (one space: about 7 + one per batch)`).toBeLessThanOrEqual(12);
    });

    it("admin getTree over the big space returns every page", LONG, async () => {
        const a = await measure(w.aMeter, () => w.adminSvc.getTree(w.admin, w.big.spaceId));
        expect(a.value.length).toBe(2000);
    });
});

describe("B. N+1 lookups: one query per distinct principal, not one per row", () => {
    it("listStale: 50 pages written by 50 distinct users issue a constant number of queries", LONG, async () => {
        const sp = newId();
        await w.base.query("INSERT INTO spaces (id, key, name, created_by) VALUES ($1, $2, 'N+1', $3)", [sp, uid("NP"), w.adminId]);
        const now = Date.now();
        const rows: unknown[][] = [];
        for (let i = 0; i < 200; i++) {
            const author = newId();
            rows.push([newId(), sp, `Застаріла ${i}`, "тіло", 30, "user", author, "user", author, new Date(now - 90 * DAY_MS), new Date(now - 90 * DAY_MS)]);
        }
        await insertRows(w.base, "pages", ["id", "space_id", "title", "content_md", "review_interval_days", "created_by_type", "created_by_id", "updated_by_type", "updated_by_id", "created_at", "updated_at"], rows);
        const res = await measure(w.aMeter, () => w.adminSvc.listStale(w.admin, { spaceId: sp, limit: 50 }));
        expect(res.value.length).toBe(50);
        expect(res.queries, `listStale(limit 50) issued ${res.queries} queries for 50 pages with distinct authors`).toBeLessThanOrEqual(12);
    });

    it("listComments: 1000 comments by 1000 distinct authors issue a constant number of queries", LONG, async () => {
        const pageId = w.big.ids[0];
        await addComments(w.base, pageId, 1000);
        // Comments are paged (200 per call at most): one page of 200 authors costs a constant number of queries, and the
        // pages together hold all 1000 comments.
        const res = await measure(w.aMeter, () => w.adminSvc.listComments(w.admin, pageId, { limit: 200 }));
        expect(res.value.length).toBe(200);
        expect(res.queries, `listComments issued ${res.queries} queries for ${res.value.length} comments`).toBeLessThanOrEqual(10);
        let total = 0;
        let after: string | undefined;
        for (let guard = 0; guard < 20; guard++) {
            const page = await w.adminSvc.listComments(w.admin, pageId, { limit: 200, cursor: after });
            if (page.length === 0) break;
            total += page.length;
            after = encodeCursor([page.at(-1)!.createdAt, page.at(-1)!.id]);
            if (page.length < 200) break;
        }
        expect(total).toBeGreaterThanOrEqual(1000);
    });

    it("listGroups: 300 groups with 5 members each issue a constant number of queries", LONG, async () => {
        await addGroups(w.base, 300, 5);
        const res = await measure(w.aMeter, () => w.adminSvc.listGroups(w.admin));
        expect(res.value.length).toBeGreaterThanOrEqual(300);
        expect(res.queries, `listGroups issued ${res.queries} queries`).toBeLessThanOrEqual(10);
    });

    it("listAudit: 500 rows from 500 distinct actors issue a constant number of queries", LONG, async () => {
        const rows: unknown[][] = [];
        for (let i = 0; i < 500; i++) rows.push(["user", newId(), "test.event", "page", w.big.ids[i % w.big.ids.length], "{}"]);
        await insertRows(w.base, "audit_log", ["actor_type", "actor_id", "action", "resource_type", "resource_id", "detail"], rows);
        const res = await measure(w.aMeter, () => w.adminSvc.listAudit(w.admin, { limit: 500 }));
        expect(res.value.length).toBe(500);
        expect(res.queries, `listAudit issued ${res.queries} queries`).toBeLessThanOrEqual(10);
    });
});

describe("C. tree writes on a crowded space", () => {
    it("movePage with 300 principals granted on the space: queries stay bounded and the page moves", { timeout: 240_000 }, async () => {
        const { movable, target } = await seedCrowdedMoveSpace(w.base, w.adminId);
        const res = await measure(w.aMeter, () => w.adminSvc.movePage(w.admin, movable, { parentId: target }));
        expect(res.value.parentId).toBe(target);
        expect(res.queries, `movePage issued ${res.queries} queries with 300 granted principals`).toBeLessThanOrEqual(30);
    });
});
