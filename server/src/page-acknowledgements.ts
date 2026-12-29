/**
 * Acknowledgement of a page: the people who look after it ask readers to confirm they have read it and see who has
 * (web/src/components/page/AcknowledgementBar.tsx). A person confirms once: a later edit does not ask again, and the
 * version they read is kept with the mark. Marks carried over from another wiki keep their date and the text they were
 * given under, and one person may have several of them. Humans only: an agent reads the state, never acknowledges.
 */
import { acknowledgementsOn, askedBy } from "./acknowledgement-audience.js";
import { type Db, newId } from "./db.js";
import { askToAcknowledge, markAcknowledged } from "./notifications.js";
import { looksAfter, readablePage } from "./page-feedback.js";
import { audit } from "./services.js";
import { type Actor, badRequest, conflict, forbidden } from "./types.js";

/** The text shown with the button is at most this many characters (code points). */
export const ACK_STATEMENT_CHARS = 300;
/** People and groups one page can ask. */
export const ACK_AUDIENCE_MAX = 500;
/** A person asked or reminded less than this many minutes ago is not reminded again. */
export const REMIND_AGAIN_MIN = 60;

const HUMANS_ONLY = "Підтверджувати ознайомлення можуть лише люди";
const SWITCHED_OFF = "Ознайомлення вимкнено адміністратором";
const NOT_ASKED = "На цій сторінці ознайомлення не ввімкнено";
const UNKNOWN_AUDIENCE = "Серед адресатів є невідомі люди чи групи";
const NO_SUCH_VERSION = "Такої версії сторінки немає";

/** Audit actions of the setup: the importer leaves a page with either alone, as the wiki has decided for it. */
const REQUIRED = "acknowledgement.require";
const STOPPED = "acknowledgement.stop";

export interface AcknowledgementMark {
    at: string;
    /** The page version read; null for a mark carried over from another wiki. */
    pageVersion: number | null;
    imported: boolean;
    /** The text the mark was given under in the other wiki; "" for marks given here. */
    statement: string;
}

export interface AudienceRef {
    type: "user" | "group";
    id: string;
}

export interface AudienceEntry extends AudienceRef {
    name: string;
}

export interface AcknowledgementPerson {
    userId: string;
    name: string;
    /** In the audience; false for someone who acknowledged without being asked. */
    asked: boolean;
    /** Newest first; empty while the person has not acknowledged. */
    marks: AcknowledgementMark[];
}

export interface AcknowledgementReport {
    audience: AudienceEntry[];
    /** Everyone asked, and anyone else who acknowledged, by name. */
    people: AcknowledgementPerson[];
}

export interface PageAcknowledgement {
    enabled: boolean;
    statement: string;
    /** The actor's newest mark; null for agents and for people who have not acknowledged. */
    mine: AcknowledgementMark | null;
    /** For the people who look after the page, while acknowledgement is on: who is asked and who has acknowledged. */
    report: AcknowledgementReport | null;
}

export interface AcknowledgementSetup {
    statement?: string;
    audience: AudienceRef[];
}

/** A mark carried over from another wiki, as the importer records it. */
export interface ImportedMark {
    userId: string;
    at: string;
    statement: string;
}

/** A page's acknowledgement carried over from another wiki. */
export interface ImportedAcknowledgement {
    pageId: string;
    statement: string;
    audience: AudienceRef[];
    marks: ImportedMark[];
}

interface MarkRow {
    acknowledged_at: Date | string;
    page_version: number | null;
    imported: boolean;
    statement: string;
}

const OFF: PageAcknowledgement = { enabled: false, statement: "", mine: null, report: null };

const markOf = (row: MarkRow): AcknowledgementMark => ({
    at: new Date(row.acknowledged_at).toISOString(),
    pageVersion: row.page_version === null ? null : Number(row.page_version),
    imported: row.imported,
    statement: row.statement,
});

/** One line, outer white space trimmed, cut to ACK_STATEMENT_CHARS code points. */
export const cleanStatement = (raw: string): string => [...raw.replace(/\s+/g, " ").trim()].slice(0, ACK_STATEMENT_CHARS).join("").trimEnd();

async function myMark(db: Db, userId: string, pageId: string): Promise<AcknowledgementMark | null> {
    const row = await db.one<MarkRow>(
        `SELECT acknowledged_at, page_version, imported, statement FROM page_acknowledgements
         WHERE page_id = $1 AND user_id = $2 ORDER BY acknowledged_at DESC LIMIT 1`,
        [pageId, userId],
    );
    return row ? markOf(row) : null;
}

/** Active people the page asks who have not acknowledged it. */
async function waitingFor(db: Db, pageId: string): Promise<string[]> {
    const rows = await db.query<{ id: string }>(
        `SELECT u.id FROM (${askedBy("$1")}) asked JOIN users u ON u.id = asked.user_id
         WHERE NOT u.disabled AND NOT EXISTS (SELECT 1 FROM page_acknowledgements k WHERE k.page_id = $1 AND k.user_id = u.id)`,
        [pageId],
    );
    return rows.map((row) => row.id);
}

async function reportOf(db: Db, pageId: string): Promise<AcknowledgementReport> {
    const audience = await db.query<{ type: "user" | "group"; id: string; name: string }>(
        `SELECT a.principal_type AS type, a.principal_id AS id, COALESCE(u.name, g.name) AS name
         FROM acknowledgement_audience a
         LEFT JOIN users u ON a.principal_type = 'user' AND u.id = a.principal_id
         LEFT JOIN groups g ON a.principal_type = 'group' AND g.id = a.principal_id
         WHERE a.page_id = $1 AND COALESCE(u.id, g.id) IS NOT NULL
         ORDER BY a.principal_type DESC, 3`,
        [pageId],
    );
    const rows = await db.query<MarkRow & { user_id: string; name: string; asked: boolean; acknowledged_at: Date | string | null }>(
        `WITH asked AS (${askedBy("$1")})
         SELECT u.id AS user_id, u.name, (u.id IN (SELECT user_id FROM asked) AND NOT u.disabled) AS asked,
                k.acknowledged_at, k.page_version, k.imported, k.statement
         FROM users u LEFT JOIN page_acknowledgements k ON k.page_id = $1 AND k.user_id = u.id
         WHERE (u.id IN (SELECT user_id FROM asked) AND NOT u.disabled) OR k.user_id IS NOT NULL
         ORDER BY u.name, u.id, k.acknowledged_at DESC`,
        [pageId],
    );
    const people = new Map<string, AcknowledgementPerson>();
    for (const row of rows) {
        const person = people.get(row.user_id) ?? { userId: row.user_id, name: row.name, asked: row.asked, marks: [] };
        people.set(row.user_id, person);
        if (row.acknowledged_at !== null) person.marks.push(markOf(row as MarkRow));
    }
    return { audience, people: [...people.values()] };
}

/** The page's acknowledgement as the actor sees it. Readable pages only. */
export async function getAcknowledgement(db: Db, actor: Actor, pageId: string): Promise<PageAcknowledgement> {
    const { page, level } = await readablePage(db, actor, pageId);
    if (!(await acknowledgementsOn(db))) return OFF;
    const request = await db.one<{ statement: string }>("SELECT statement FROM acknowledgement_requests WHERE page_id = $1", [page.id]);
    const mine = actor.type === "user" ? await myMark(db, actor.id, page.id) : null;
    if (!request) return { ...OFF, mine };
    const report = looksAfter(actor, level, page) ? await reportOf(db, page.id) : null;
    return { enabled: true, statement: request.statement, mine, report };
}

/** Taken first by every change of a page's acknowledgement: they take turns, and take their locks in one order. */
const lockPage = (t: Db, pageId: string) => t.one("SELECT id FROM pages WHERE id = $1 FOR UPDATE", [pageId]);

/** The page as one the actor may set acknowledgement up on: a person who looks after it, with the feature on. */
async function managedPage(db: Db, actor: Actor, pageId: string) {
    if (actor.type !== "user") throw forbidden(HUMANS_ONLY);
    const { page, level } = await readablePage(db, actor, pageId);
    if (!looksAfter(actor, level, page)) throw forbidden("Ознайомлення налаштовують редактори сторінки");
    if (!(await acknowledgementsOn(db))) throw forbidden(SWITCHED_OFF);
    return page;
}

/** Turns acknowledgement on, or changes its text and audience. Marks already given stay. People not asked before are notified. */
export async function setAcknowledgement(db: Db, actor: Actor, pageId: string, input: AcknowledgementSetup): Promise<PageAcknowledgement> {
    const page = await managedPage(db, actor, pageId);
    const audience = [...new Map(input.audience.map((a) => [`${a.type}:${a.id}`, a])).values()];
    if (audience.length > ACK_AUDIENCE_MAX) throw badRequest(`Не більше ${ACK_AUDIENCE_MAX} адресатів`);
    const known = await db.one<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM unnest($1::text[], $2::text[]) AS a(type, id)
         WHERE (a.type = 'user' AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.id))
            OR (a.type = 'group' AND EXISTS (SELECT 1 FROM groups g WHERE g.id = a.id))`,
        [audience.map((a) => a.type), audience.map((a) => a.id)],
    );
    if (Number(known?.n ?? 0) !== audience.length) throw badRequest(UNKNOWN_AUDIENCE);
    await db.tx(async (t) => {
        await lockPage(t, page.id);
        await t.query(
            `INSERT INTO acknowledgement_requests (page_id, statement, enabled_by) VALUES ($1, $2, $3)
             ON CONFLICT (page_id) DO UPDATE SET statement = EXCLUDED.statement`,
            [page.id, cleanStatement(input.statement ?? ""), actor.id],
        );
        const askedBefore = new Set(await waitingFor(t, page.id));
        await t.query("DELETE FROM acknowledgement_audience WHERE page_id = $1", [page.id]);
        await t.query(
            `INSERT INTO acknowledgement_audience (page_id, principal_type, principal_id)
             SELECT $1, type, id FROM unnest($2::text[], $3::text[]) AS a(type, id)`,
            [page.id, audience.map((a) => a.type), audience.map((a) => a.id)],
        );
        await audit(t, actor, REQUIRED, "page", page.id, { pageId: page.id, audience: audience.length });
        const asked = await waitingFor(t, page.id);
        await askToAcknowledge(t, actor, page.id, asked.filter((id) => !askedBefore.has(id)));
    });
    return getAcknowledgement(db, actor, page.id);
}

/** Asks again those who have not acknowledged, except the ones asked just now. Returns how many people were reminded. */
export async function remindToAcknowledge(db: Db, actor: Actor, pageId: string): Promise<{ reminded: number }> {
    const page = await managedPage(db, actor, pageId);
    return db.tx(async (t) => {
        // Of two reminders at once the second finds everyone just reminded.
        await lockPage(t, page.id);
        if (!(await t.one("SELECT 1 FROM acknowledgement_requests WHERE page_id = $1", [page.id]))) throw conflict(NOT_ASKED);
        const recent = await t.query<{ id: string }>(
            `SELECT user_id AS id FROM notifications WHERE page_id = $1 AND kind = 'acknowledgement' AND updated_at > now() - $2::int * interval '1 minute'`,
            [page.id, REMIND_AGAIN_MIN],
        );
        const skipped = new Set([actor.id, ...recent.map((row) => row.id)]);
        const people = (await waitingFor(t, page.id)).filter((id) => !skipped.has(id));
        if (people.length > 0) {
            await askToAcknowledge(t, actor, page.id, people);
            await audit(t, actor, "acknowledgement.remind", "page", page.id, { pageId: page.id, people: people.length });
        }
        return { reminded: people.length };
    });
}

/** Turns acknowledgement off. The marks given stay, and come back with it. Idempotent. */
export async function removeAcknowledgement(db: Db, actor: Actor, pageId: string): Promise<void> {
    const page = await managedPage(db, actor, pageId);
    await db.tx(async (t) => {
        await lockPage(t, page.id);
        const removed = await t.query("DELETE FROM acknowledgement_requests WHERE page_id = $1 RETURNING page_id", [page.id]);
        if (!removed.length) return;
        await t.query("INSERT INTO acknowledgement_opt_outs (page_id) VALUES ($1) ON CONFLICT DO NOTHING", [page.id]);
        await audit(t, actor, STOPPED, "page", page.id, { pageId: page.id });
    });
}

/**
 * The actor confirms they have read the page, at `version` (the one they had open). Once:
 * a person with a mark already keeps it, and nothing is added.
 */
export async function acknowledge(db: Db, actor: Actor, pageId: string, version: number): Promise<PageAcknowledgement> {
    if (actor.type !== "user") throw forbidden(HUMANS_ONLY);
    const { page } = await readablePage(db, actor, pageId);
    const read = version;
    if (read < 1 || read > Number(page.version)) throw badRequest(NO_SUCH_VERSION);
    if (!(await acknowledgementsOn(db))) throw forbidden(SWITCHED_OFF);
    if (!(await db.one("SELECT 1 FROM acknowledgement_requests WHERE page_id = $1", [page.id]))) throw conflict(NOT_ASKED);
    if (!(await myMark(db, actor.id, page.id))) {
        const added = await db.query(
            `INSERT INTO page_acknowledgements (id, page_id, user_id, page_version) VALUES ($1, $2, $3, $4)
             ON CONFLICT (page_id, user_id) WHERE NOT imported DO NOTHING RETURNING id`,
            [newId(), page.id, actor.id, read],
        );
        if (added.length) await audit(db, actor, "page.acknowledge", "page", page.id, { pageId: page.id, version: read });
    }
    await markAcknowledged(db, actor.id, page.id);
    return getAcknowledgement(db, actor, page.id);
}

/**
 * Records marks carried over from another wiki, for the importer: no access checks, no audit. A page the wiki has not
 * set acknowledgement up for gets it turned on with the audience; one set up or turned off here is left as it is. A mark
 * already recorded (same person, time and text) is not added again: a repeat import adds only new ones. Returns the
 * number of marks added.
 */
export async function importAcknowledgements(db: Db, pages: ImportedAcknowledgement[], by: string): Promise<number> {
    const decided = await db.query<{ id: string }>(
        `SELECT DISTINCT resource_id AS id FROM audit_log WHERE resource_type = 'page' AND resource_id = ANY($1::text[]) AND action = ANY($2::text[])`,
        [pages.map((p) => p.pageId), [REQUIRED, STOPPED]],
    );
    const setUpHere = new Set(decided.map((row) => row.id));
    let added = 0;
    for (const page of pages) {
        added += await db.tx(async (t) => {
            await t.one("SELECT id FROM pages WHERE id = $1 FOR UPDATE", [page.pageId]);
            if (!setUpHere.has(page.pageId) && !(await t.one("SELECT 1 FROM acknowledgement_opt_outs WHERE page_id = $1", [page.pageId]))) {
                const created = await t.query(
                    "INSERT INTO acknowledgement_requests (page_id, statement, enabled_by) VALUES ($1, $2, $3) ON CONFLICT (page_id) DO NOTHING RETURNING page_id",
                    [page.pageId, cleanStatement(page.statement), by],
                );
                if (created.length)
                    await t.query(
                        `INSERT INTO acknowledgement_audience (page_id, principal_type, principal_id)
                         SELECT $1, type, id FROM unnest($2::text[], $3::text[]) AS a(type, id)`,
                        [page.pageId, page.audience.map((a) => a.type), page.audience.map((a) => a.id)],
                    );
            }
            const marks = await t.query(
                `INSERT INTO page_acknowledgements (id, page_id, user_id, acknowledged_at, imported, statement)
                 SELECT m.id, $1, m.user_id, m.at, TRUE, m.statement
                 FROM unnest($2::text[], $3::text[], $4::timestamptz[], $5::text[]) AS m(id, user_id, at, statement)
                 WHERE NOT EXISTS (SELECT 1 FROM page_acknowledgements k WHERE k.page_id = $1 AND k.user_id = m.user_id
                     AND k.imported AND k.acknowledged_at = m.at AND k.statement = m.statement)
                 RETURNING id`,
                [page.pageId, page.marks.map(() => newId()), page.marks.map((m) => m.userId), page.marks.map((m) => m.at), page.marks.map((m) => cleanStatement(m.statement))],
            );
            return marks.length;
        });
    }
    return added;
}
