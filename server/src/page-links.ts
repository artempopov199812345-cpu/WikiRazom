import type { Db } from "./db.js";
import { marked } from "marked";
import { spacesAccessBatch, pageLevel } from "./permissions.js";
import { type Actor, atLeast, notFound } from "./types.js";

/** A link to a page, in Markdown or in the HTML of a table cell or a collapsible title. */
const PAGE_LINK = /(?:\]\(|<a href=")\/p\/([a-z0-9_-]{1,100})(?=[#?\s)"])/gi;

const PAGE_OR_FILE = /(\/p\/|\/api\/attachments\/)([a-z0-9_-]{1,100})/gi;

/** Text of a copied page: links to the pages and files copied with it lead to their copies, all others stay. */
export function relinkCopy(text: string, pageIds: ReadonlyMap<string, string>, fileIds: ReadonlyMap<string, string>): string {
    return text.replace(PAGE_OR_FILE, (link, path: string, id: string) => {
        const copy = (path === "/p/" ? pageIds : fileIds).get(id);
        return copy ? path + copy : link;
    });
}

/** Ids of the files a text shows or links to. */
export function fileIdsIn(text: string): Set<string> {
    const ids = new Set<string>();
    if (!text.includes("/api/attachments/")) return ids;
    const collect = (url: string) => {
        const id = /^\/api\/attachments\/([\w-]{1,100})(?:[?#]|$)/.exec(url)?.[1];
        if (id) ids.add(id);
    };
    // Лише посилання й зображення. Приклади коду та звичайний текст не переносять файлів.
    marked.walkTokens(marked.lexer(text), (token) => {
        if (token.type === "link" || token.type === "image") collect(token.href);
        if (token.type !== "html") return;
        // Формати редактора для таблиць, заголовків details і зображень із розміром.
        const html = token.raw.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
        if (!/^\s*<(?:table>|details>|summary>|figure>|img |a )/.test(html)) return;
        for (const match of html.matchAll(/<(?:a href|img(?: alt="[^"]*")? src)="([^"]+)"/g)) collect(match[1]);
    });
    return ids;
}

export async function syncLinks(db: Db, pageId: string, text: string, isNew: boolean) {
    if (!isNew) await db.query("DELETE FROM page_links WHERE source_id=$1", [pageId]);
    if (!text.includes("/p/")) return;
    const ids = new Set<string>();
    let fence = "";
    for (const line of text.split("\n")) {
        const mark = line.match(/^\s*(```|~~~)/)?.[1];
        if (mark) { if (!fence || fence === mark) fence = fence ? "" : mark; continue; }
        if (fence) continue;
        for (const match of line.replace(/`[^`]*`/g, "").matchAll(PAGE_LINK)) {
            if (match[1] !== pageId) ids.add(match[1]);
        }
    }
    if (ids.size) await db.query("INSERT INTO page_links SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING", [pageId,[...ids]]);
}

export async function backfillLinks(db: Db) {
    if (await db.one("SELECT 1 FROM wiki_backfills WHERE name='links-v1'")) return;
    await db.tx(async t => {
        let last = "";
        for (;;) {
            const rows = await t.query("SELECT id,content_md FROM pages WHERE id>$1 AND content_md LIKE '%/p/%' ORDER BY id LIMIT 64 FOR UPDATE",[last]);
            if (!rows.length) break;
            for (const row of rows) await syncLinks(t,row.id,row.content_md,false);
            last = rows.at(-1).id;
        }
        await t.query("INSERT INTO wiki_backfills VALUES ('links-v1') ON CONFLICT DO NOTHING");
    });
}

export async function linkedPages(db: Db, actor: Actor, pageId: string) {
    const root = await pageLevel(db,actor,pageId);
    if (!root || !atLeast(root.level,"read")) throw notFound();
    const rows = await db.query(`SELECT p.id,p.title,p.space_id, l.source_id=$1 AS outgoing
        FROM page_links l JOIN pages p ON p.id=CASE WHEN l.source_id=$1 THEN l.target_id ELSE l.source_id END
        WHERE (l.source_id=$1 OR l.target_id=$1) AND p.deleted_at IS NULL ORDER BY p.title,p.id`,[pageId]);
    const rights = await spacesAccessBatch(db,actor,rows.map(r=>r.space_id));
    return rows.filter(r=>atLeast(rights.get(r.space_id)?.levels.get(r.id) ?? "none","read"))
        .map(r=>({id:r.id,title:r.title,spaceId:r.space_id,direction:r.outgoing?"outgoing":"incoming"}));
}
