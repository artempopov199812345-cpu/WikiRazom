/**
 * Notifications (docs/notifications.md). People follow pages and spaces; what happens there, or to them, is written for each
 * of them in the transaction of the action itself, so a notification exists exactly when its action does. Access is checked
 * when a notification is shown or mailed (notification-mail.ts), not when it is written. Humans only: an agent is told
 * nothing, and what it does is told to people.
 */
import { pagesAsking } from "./acknowledgement-audience.js";
import { mentionedIn } from "./content/mentions.js";
import type { NoticeKind } from "./content/notice-text.js";
import type { MailMode, NotificationDto, WatchTarget } from "./contract.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import { type Db, newId } from "./db.js";
import { excerptOf, readableSetsOf } from "./discovery.js";
import { type Actor, badRequest, forbidden } from "./types.js";

/** Kinds addressed to the person: mailed unless they turned mail off. */
export const PERSONAL_KINDS: readonly NoticeKind[] = ["mention", "reply", "acknowledgement"];
/** Unread ones of the same page are gathered in one row (index notifications_gathered_idx). */
const GATHERED = "kind IN ('update', 'acknowledgement')";
/** Minutes before the mail: time to read it here first, and for a page edited several times to settle. */
const MAIL_DELAY_MIN = 2;
const UPDATE_MAIL_DELAY_MIN = 10;

/** The counter looks at this many newest unread notifications; more are shown as "99+". */
export const UNREAD_MAX = 100;
export const NOTICES_DEFAULT = 20;
export const NOTICES_MAX = 50;
const HUMANS_ONLY = "Сповіщення є лише в людей";

/** Who did something: a person or an agent. */
interface Doer {
    type: "user" | "agent";
    id: string;
}

export interface NoticePage {
    id: string;
    spaceId: string;
    status: "draft" | "published";
    title: string;
    contentMd: string;
}

interface Subject {
    pageId?: string | null;
    commentId?: string;
    proposalId?: string;
}

// ---------------------------------------------------------------------------
// Following
// ---------------------------------------------------------------------------

const WATCH_COLUMN = { page: "page_id", space: "space_id" } as const;

async function followersOf(db: Db, target: WatchTarget): Promise<string[]> {
    const rows = await db.query<{ user_id: string }>(`SELECT user_id FROM watches WHERE ${WATCH_COLUMN[target.type]} = $1 AND active`, [target.id]);
    return rows.map((row) => row.user_id);
}

/** Taking part in a page follows it, unless the person has stopped following it before. */
async function followByTakingPart(t: Db, by: Doer, pageIds: string[]): Promise<void> {
    if (by.type !== "user") return;
    await t.query(
        `INSERT INTO watches (user_id, page_id) SELECT u.id, p.id FROM users u CROSS JOIN unnest($2::text[]) AS p(id) WHERE u.id = $1
         ON CONFLICT (page_id, user_id) DO NOTHING`,
        [by.id, pageIds],
    );
}

export async function isWatching(db: Db, actor: Actor, target: WatchTarget): Promise<boolean> {
    if (actor.type !== "user") return false;
    return (await db.one(`SELECT 1 FROM watches WHERE user_id = $1 AND ${WATCH_COLUMN[target.type]} = $2 AND active`, [actor.id, target.id])) !== undefined;
}

/** The person's own choice, which taking part does not change afterwards. */
export async function setWatching(db: Db, actor: Actor, target: WatchTarget, on: boolean): Promise<void> {
    if (actor.type !== "user") throw forbidden(HUMANS_ONLY);
    const column = WATCH_COLUMN[target.type];
    await db.query(
        `INSERT INTO watches (user_id, ${column}, active) VALUES ($1, $2, $3) ON CONFLICT (${column}, user_id) DO UPDATE SET active = EXCLUDED.active`,
        [actor.id, target.id, on],
    );
}

/** Follows carried over from another wiki, for the importer. A choice already made here stays, and so does a disabled account's silence. */
export async function importWatches(db: Db, watches: { userId: string; target: WatchTarget }[]): Promise<number> {
    const of = (type: WatchTarget["type"]): (string | null)[] => watches.map(({ target }) => (target.type === type ? target.id : null));
    const added = await db.query(
        `INSERT INTO watches (user_id, page_id, space_id)
         SELECT DISTINCT w.user_id, w.page_id, w.space_id FROM unnest($1::text[], $2::text[], $3::text[]) AS w(user_id, page_id, space_id)
         JOIN users u ON u.id = w.user_id AND NOT u.disabled
         ON CONFLICT DO NOTHING RETURNING user_id`,
        [watches.map((watch) => watch.userId), of("page"), of("space")],
    );
    return added.length;
}

// ---------------------------------------------------------------------------
// Writing (inside the transaction of the action)
// ---------------------------------------------------------------------------

/** Writes one notification for each person not told yet: a person hears of an action once, for the nearest reason. */
async function tell(t: Db, kind: NoticeKind, subject: Subject, by: Doer, people: Iterable<string>, told: Set<string>): Promise<void> {
    const ids = [...new Set(people)].filter((id) => !told.has(id));
    if (ids.length === 0) return;
    for (const id of ids) told.add(id);
    await t.query(
        `INSERT INTO notifications (id, user_id, kind, page_id, comment_id, proposal_id, actor_type, actor_id, mail_at)
         SELECT n.id, u.id, $3, $4, $5, $6, $7, $8, now() + $9::int * interval '1 minute'
         FROM unnest($1::text[], $2::text[]) AS n(id, user_id) JOIN users u ON u.id = n.user_id AND NOT u.disabled
         ORDER BY u.id
         ON CONFLICT (user_id, page_id, kind) WHERE read_at IS NULL AND ${GATHERED}
         DO UPDATE SET actor_type = EXCLUDED.actor_type, actor_id = EXCLUDED.actor_id, changes = notifications.changes + 1,
             updated_at = now(), mail_at = COALESCE(notifications.mail_at, EXCLUDED.mail_at),
             mail_attempts = CASE WHEN notifications.mail_at IS NULL THEN 0 ELSE notifications.mail_attempts END`,
        [
            ids.map(() => newId()),
            ids,
            kind,
            subject.pageId ?? null,
            subject.commentId ?? null,
            subject.proposalId ?? null,
            by.type,
            by.id,
            kind === "update" ? UPDATE_MAIL_DELAY_MIN : MAIL_DELAY_MIN,
        ],
    );
}

/** People who are not told of an action: the one who did it and, for an accepted proposal, its reviewer. */
const doers = (...by: (Doer | undefined)[]): Set<string> => new Set(by.flatMap((one) => (one?.type === "user" ? [one.id] : [])));

const added = (before: ReadonlySet<string>, after: ReadonlySet<string>): string[] => [...after].filter((id) => !before.has(id));

type PageText = Pick<NoticePage, "title" | "contentMd">;

const isRewritten = (before: PageText, after: PageText): boolean => before.title !== after.title || before.contentMd !== after.contentMd;

/** The text a draft had while it was published, from the audit row of the change that made it a draft; undefined when it never was. */
async function lastPublished(t: Db, pageId: string): Promise<PageText | undefined> {
    const row = await t.one<{ title: string; content_md: string }>(
        `SELECT r.title, r.content_md FROM audit_log a JOIN revisions r ON r.page_id = a.resource_id AND r.version = (a.detail->>'fromVersion')::int
         WHERE a.resource_type = 'page' AND a.resource_id = $1 AND a.action = 'page.update' AND a.detail->>'status' = 'draft'
         ORDER BY a.id DESC LIMIT 1`,
        [pageId],
    );
    return row && { title: row.title, contentMd: row.content_md };
}

/** Called by the services for each action that concerns people. `t` is the transaction of the action. */
export interface Notices {
    /** A new page. A draft is announced when it is published. */
    pageCreated(t: Db, by: Doer, page: NoticePage, reviewer?: Doer): Promise<void>;
    /** Copies: `page` is the first, `ids` all of them. Its text is not new, so the people it mentions are not told. */
    pageCopied(t: Db, by: Doer, page: NoticePage, ids: string[]): Promise<void>;
    pageChanged(t: Db, by: Doer, before: NoticePage, after: NoticePage, reviewer?: Doer): Promise<void>;
    /** `thread` is the comment that starts the thread a reply joins. */
    commentAdded(t: Db, by: Doer, comment: { id: string; pageId: string; body: string; thread: string | null }): Promise<void>;
    commentChanged(t: Db, by: Doer, comment: { id: string; pageId: string; before: string; after: string }): Promise<void>;
    proposalClosed(t: Db, by: Doer, proposal: { id: string; pageId: string | null; author: Doer }, accepted: boolean): Promise<void>;
}

export const wikiNotices: Notices = {
    async pageCreated(t, by, page, reviewer) {
        await followByTakingPart(t, by, [page.id]);
        if (page.status !== "published") return;
        const told = doers(by, reviewer);
        await tell(t, "mention", { pageId: page.id }, by, mentionedIn(page.contentMd), told);
        await tell(t, "new_page", { pageId: page.id }, by, await followersOf(t, { type: "space", id: page.spaceId }), told);
    },

    async pageCopied(t, by, page, ids) {
        await followByTakingPart(t, by, ids);
        if (page.status === "published") await tell(t, "new_page", { pageId: page.id }, by, await followersOf(t, { type: "space", id: page.spaceId }), doers(by));
    },

    async pageChanged(t, by, before, after, reviewer) {
        if (isRewritten(before, after)) await followByTakingPart(t, by, [after.id]);
        if (after.status !== "published") return;
        // What readers saw last. Nobody has heard of a draft that never was published: it is announced, with everyone it mentions.
        const seen = before.status === "published" ? before : await lastPublished(t, after.id);
        if (seen && !isRewritten(seen, after)) return;
        const told = doers(by, reviewer);
        const subject = { pageId: after.id };
        await tell(t, "mention", subject, by, added(mentionedIn(seen?.contentMd ?? ""), mentionedIn(after.contentMd)), told);
        if (!seen) await tell(t, "new_page", subject, by, await followersOf(t, { type: "space", id: after.spaceId }), told);
        await tell(t, "update", subject, by, await followersOf(t, { type: "page", id: after.id }), told);
    },

    async commentAdded(t, by, { id, pageId, body, thread }) {
        await followByTakingPart(t, by, [pageId]);
        const told = doers(by);
        const subject = { pageId, commentId: id };
        await tell(t, "mention", subject, by, mentionedIn(body), told);
        if (thread) {
            const talking = await t.query<{ id: string }>("SELECT DISTINCT author_id AS id FROM comments WHERE (id = $1 OR parent_id = $1) AND author_type = 'user' AND author_id IS NOT NULL", [thread]);
            await tell(t, "reply", subject, by, talking.map((one) => one.id), told);
        }
        await tell(t, "comment", subject, by, await followersOf(t, { type: "page", id: pageId }), told);
    },

    async commentChanged(t, by, { id, pageId, before, after }) {
        await tell(t, "mention", { pageId, commentId: id }, by, added(mentionedIn(before), mentionedIn(after)), doers(by));
    },

    async proposalClosed(t, by, { id, pageId, author }, accepted) {
        if (author.type === "user") await tell(t, accepted ? "proposal_accepted" : "proposal_rejected", { proposalId: id, pageId }, by, [author.id], doers(by));
    },
};

/** For writes that are not news: an import from another wiki tells nobody and makes nobody follow a page. */
export const NO_NOTICES: Notices = {
    pageCreated: async () => undefined,
    pageCopied: async () => undefined,
    pageChanged: async () => undefined,
    commentAdded: async () => undefined,
    commentChanged: async () => undefined,
    proposalClosed: async () => undefined,
};

/** Asks people to acknowledge a page; one with an unread request gets it again as new. */
export const askToAcknowledge = (t: Db, by: Doer, pageId: string, people: string[]): Promise<void> => tell(t, "acknowledgement", { pageId }, by, people, doers(by));

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface NoticeRow {
    id: string;
    kind: NoticeKind;
    page_id: string | null;
    comment_id: string | null;
    proposal_id: string | null;
    actor_type: "user" | "agent";
    actor_id: string;
    actor_name: string | null;
    changes: number | string;
    updated_at: Date | string;
    /** updated_at to the microsecond, for the cursor. */
    updated_key: string;
    read_at: Date | string | null;
    page_title: string | null;
    page_icon: string | null;
    space_id: string | null;
    space_name: string | null;
    proposal_title: string | null;
    body: string | null;
}

const NOTICE_SQL = `SELECT n.id, n.kind, n.page_id, n.comment_id, n.proposal_id, n.actor_type, n.actor_id, COALESCE(au.name, ag.name) AS actor_name,
        n.changes, n.updated_at, to_char(n.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_key, n.read_at, p.title AS page_title, p.icon AS page_icon, p.space_id, s.name AS space_name,
        r.title AS proposal_title, c.body
    FROM notifications n
    LEFT JOIN users au ON n.actor_type = 'user' AND au.id = n.actor_id
    LEFT JOIN agents ag ON n.actor_type = 'agent' AND ag.id = n.actor_id
    LEFT JOIN pages p ON p.id = n.page_id
    LEFT JOIN spaces s ON s.id = p.space_id
    LEFT JOIN proposals r ON r.id = n.proposal_id
    LEFT JOIN comments c ON c.id = n.comment_id`;

type PlacedRow = Pick<NoticeRow, "kind" | "page_id" | "space_id" | "proposal_id" | "read_at">;

/**
 * What the person may see now: `opens` tells whether they can open the notification's page, `shows` whether they are told of
 * it. An unread request to acknowledge a page is told only while the page still asks them.
 */
async function sightOf(db: Db, actor: Actor, rows: PlacedRow[]): Promise<{ opens(row: PlacedRow): boolean; shows(row: PlacedRow): boolean }> {
    const isOpenRequest = (row: PlacedRow): boolean => row.kind === "acknowledgement" && row.read_at === null;
    const readable = await readableSetsOf(db, actor, rows.flatMap((row) => row.space_id ?? []));
    const asking = await pagesAsking(db, actor.id, rows.flatMap((row) => (isOpenRequest(row) ? (row.page_id ?? []) : [])));
    const opens = (row: PlacedRow): boolean => row.page_id !== null && row.space_id !== null && (readable.get(row.space_id)?.has(row.page_id) ?? false);
    return { opens, shows: (row) => row.proposal_id !== null || (opens(row) && (!isOpenRequest(row) || asking.has(row.page_id!))) };
}

/** The person's notifications that they may see now, and the body of the comment each is about. */
async function shown(db: Db, actor: Actor, rows: NoticeRow[]): Promise<{ notice: NotificationDto; body: string }[]> {
    const { opens, shows } = await sightOf(db, actor, rows);
    return rows.filter(shows).map((row) => {
        const canOpen = opens(row);
        const body = row.body ?? "";
        const notice: NotificationDto = {
            id: row.id,
            kind: row.kind,
            at: new Date(row.updated_at).toISOString(),
            read: row.read_at !== null,
            changes: Number(row.changes),
            actor: row.actor_name === null ? null : { type: row.actor_type, id: row.actor_id, name: row.actor_name },
            title: (row.proposal_id === null ? row.page_title : row.proposal_title) ?? "",
            icon: canOpen ? (row.page_icon ?? "") : "",
            pageId: canOpen ? row.page_id : null,
            spaceName: canOpen ? row.space_name : null,
            commentId: row.comment_id,
            proposalId: row.proposal_id,
            excerpt: excerptOf(body),
        };
        return { notice, body };
    });
}

const ownId = (actor: Actor): string => {
    if (actor.type !== "user") throw forbidden(HUMANS_ONLY);
    return actor.id;
};

/** Newest first. `next` is the cursor of the next page, or null after the last one. */
export async function listNotifications(db: Db, actor: Actor, i: { limit?: number; cursor?: string } = {}): Promise<{ items: NotificationDto[]; next: string | null }> {
    const userId = ownId(actor);
    const limit = Math.min(NOTICES_MAX, Math.max(1, i.limit ?? NOTICES_DEFAULT));
    let after = decodeCursor(i.cursor, 2);
    if (after && !(/^\d{4}-[\d-]{5}T[\d:.]+Z$/.test(after[0]) && Date.parse(after[0]))) throw badRequest("Невірний курсор");
    const items: NotificationDto[] = [];
    // Some rows may be hidden by access, so batches are read until the page is full; one more row tells whether another page exists.
    for (;;) {
        const rows: NoticeRow[] = await db.query<NoticeRow>(
            `${NOTICE_SQL} WHERE n.user_id = $1 AND ($2::text IS NULL OR (n.updated_at, n.id) < ($2::text::timestamptz, $3::text)) ORDER BY n.updated_at DESC, n.id DESC LIMIT $4`,
            [userId, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        );
        const visible = new Map((await shown(db, actor, rows)).map(({ notice }) => [notice.id, notice]));
        for (const row of rows) {
            const notice = visible.get(row.id);
            if (notice && items.length === limit) return { items, next: encodeCursor(after!) };
            if (notice) items.push(notice);
            after = [row.updated_key, row.id];
        }
        if (rows.length <= limit) return { items, next: null };
    }
}

/** Unread notifications the person may see, counted among the newest UNREAD_MAX. */
export async function countUnread(db: Db, actor: Actor): Promise<number> {
    const rows = await db.query<PlacedRow>(
        `SELECT n.kind, n.page_id, p.space_id, n.proposal_id, n.read_at FROM notifications n LEFT JOIN pages p ON p.id = n.page_id
         WHERE n.user_id = $1 AND n.read_at IS NULL ORDER BY n.updated_at DESC, n.id DESC LIMIT $2`,
        [ownId(actor), UNREAD_MAX],
    );
    const { shows } = await sightOf(db, actor, rows);
    return rows.filter(shows).length;
}

const READ = "UPDATE notifications SET read_at = now(), mail_at = NULL WHERE user_id = $1 AND read_at IS NULL";

/** Marks the person's notifications read: the listed ones, those about a comment, or all up to a time (`at` of the newest one shown). */
export async function markRead(db: Db, actor: Actor, which: { ids: string[] } | { commentId: string } | { until: string }): Promise<void> {
    const userId = ownId(actor);
    // `at` has milliseconds, the row microseconds.
    if ("until" in which) await db.query(`${READ} AND updated_at < $2::timestamptz + interval '1 millisecond'`, [userId, which.until]);
    else if ("ids" in which) await db.query(`${READ} AND id = ANY($2::text[])`, [userId, which.ids]);
    else await db.query(`${READ} AND comment_id = $2`, [userId, which.commentId]);
}

/** Opening a page reads what is said of the page itself; its comments and requests to acknowledge it stay until opened. */
export async function markPageRead(db: Db, userId: string, pageId: string): Promise<void> {
    await db.query(`${READ} AND page_id = $2 AND comment_id IS NULL AND kind IN ('mention', 'update', 'new_page', 'proposal_accepted')`, [userId, pageId]);
}

/** The person has acknowledged the page: the request is done. */
export async function markAcknowledged(db: Db, userId: string, pageId: string): Promise<void> {
    await db.query(`${READ} AND page_id = $2 AND kind = 'acknowledgement'`, [userId, pageId]);
}

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------

export async function mailMode(db: Db, actor: Actor): Promise<MailMode> {
    const row = await db.one<{ mail_notifications: MailMode }>("SELECT mail_notifications FROM users WHERE id = $1", [ownId(actor)]);
    return row?.mail_notifications ?? "off";
}

export async function setMailMode(db: Db, actor: Actor, mode: MailMode): Promise<void> {
    await db.query("UPDATE users SET mail_notifications = $2 WHERE id = $1", [ownId(actor), mode]);
}

/** Minutes until each next attempt; the attempt after the last of them is the final one. */
export const MAIL_RETRY_MIN = [2, 10, 60, 360] as const;

export interface DueMail {
    to: string;
    notice: NotificationDto;
    /** The whole comment, for the kinds that are about one. */
    body: string;
    /** Marks the mail as sent. News gathered in the notification meanwhile keeps the time of the next attempt. */
    sent(): Promise<void>;
}

/**
 * The next notification whose mail is due, or "skip" when its person may no longer see it or does not want it, or
 * undefined when nothing is due. Taking it sets the time of the next attempt first: a crash while sending repeats the mail
 * later and never loses it.
 */
export async function takeDueMail(db: Db): Promise<DueMail | "skip" | undefined> {
    const taken = await db.one<{ id: string; user_id: string; changes: number }>(
        `UPDATE notifications SET mail_attempts = mail_attempts + 1,
             mail_at = now() + (($1::int[])[mail_attempts + 1] * interval '1 minute')
         WHERE id = (SELECT id FROM notifications WHERE mail_at <= now() ORDER BY mail_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING id, user_id, changes`,
        [[...MAIL_RETRY_MIN]],
    );
    if (!taken) return undefined;
    const done = async (): Promise<void> => {
        await db.query("UPDATE notifications SET mail_at = NULL, mail_attempts = 0 WHERE id = $1 AND changes = $2", [taken.id, taken.changes]);
    };
    const user = await db.one<{ name: string; email: string; is_admin: boolean; disabled: boolean; mail_notifications: MailMode }>(
        "SELECT name, email, is_admin, disabled, mail_notifications FROM users WHERE id = $1",
        [taken.user_id],
    );
    const actor: Actor | null = user && !user.disabled ? { type: "user", id: taken.user_id, name: user.name, email: user.email, isAdmin: user.is_admin } : null;
    const [found] = actor ? await shown(db, actor, await db.query<NoticeRow>(`${NOTICE_SQL} WHERE n.id = $1 AND n.read_at IS NULL`, [taken.id])) : [];
    const isWanted = found && (user!.mail_notifications === "all" || (user!.mail_notifications === "personal" && PERSONAL_KINDS.includes(found.notice.kind)));
    if (!isWanted) {
        await done();
        return "skip";
    }
    return { to: user!.email, ...found, sent: done };
}

/** Mail due while the wiki cannot send any is dropped, so that turning mail on later does not send old news. */
export async function dropDueMail(db: Db): Promise<void> {
    await db.query("UPDATE notifications SET mail_at = NULL WHERE mail_at <= now()");
}
