/** Whom pages ask to acknowledge them (page-acknowledgements.ts), read also by the notifications of those requests. */
import type { Db } from "./db.js";
import { settingsFor } from "./settings/store.js";

export async function acknowledgementsOn(db: Db): Promise<boolean> {
    const settings = settingsFor(db);
    await settings.ready;
    return settings.get("content.acknowledgementsEnabled");
}

/** SQL for the ids of everyone a page asks. A group asks its members now; the built-in "everyone" group asks every active person. */
export const askedBy = (page: string): string => `SELECT principal_id AS user_id FROM acknowledgement_audience WHERE page_id = ${page} AND principal_type = 'user'
             UNION SELECT m.member_id FROM acknowledgement_audience a
                 JOIN group_members m ON m.group_id = a.principal_id AND m.member_type = 'user'
                 WHERE a.page_id = ${page} AND a.principal_type = 'group'
             UNION SELECT u.id FROM acknowledgement_audience a JOIN groups g ON g.id = a.principal_id AND g.is_everyone
                 CROSS JOIN users u WHERE a.page_id = ${page} AND a.principal_type = 'group'`;

/** Which of the pages ask the person to acknowledge them now. */
export async function pagesAsking(db: Db, userId: string, pageIds: string[]): Promise<Set<string>> {
    if (pageIds.length === 0 || !(await acknowledgementsOn(db))) return new Set();
    const rows = await db.query<{ page_id: string }>(
        `SELECT r.page_id FROM acknowledgement_requests r
         WHERE r.page_id = ANY($2::text[]) AND EXISTS (SELECT 1 FROM (${askedBy("r.page_id")}) asked WHERE asked.user_id = $1)`,
        [userId, pageIds],
    );
    return new Set(rows.map((row) => row.page_id));
}
