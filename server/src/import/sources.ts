/**
 * Where imported objects came from (table import_sources). A repeat import finds what it wrote before and compares
 * versions instead of creating duplicates. One store per source system: the key is the importer and its normalised base
 * URL, so two Confluence instances never share records.
 */
import type { Db } from "../db.js";

export type SourceKind = "space" | "page" | "attachment" | "comment";

export interface SourceRecord {
    kind: SourceKind;
    sourceId: string;
    targetId: string;
    /** Version at the source when it was last imported; null while the object is created but its content not yet written. */
    sourceVersion: number | null;
    /** Version the import wrote in WikiRazom: a page whose version differs has been edited here since. */
    targetVersion: number | null;
    sourceUrl?: string;
    sourceAuthor?: string;
    sourceCreatedAt?: string | null;
    sourceUpdatedAt?: string | null;
}

const COLUMNS = `kind, source_id AS "sourceId", target_id AS "targetId", source_version AS "sourceVersion",
    target_version AS "targetVersion", source_url AS "sourceUrl", source_author AS "sourceAuthor",
    source_created_at AS "sourceCreatedAt", source_updated_at AS "sourceUpdatedAt"`;

/**
 * Marks imported comments as deleted in the wiki from this page: their records name the page itself, so an import does not add
 * them there again. A page made anew still gets them.
 */
export async function forgetComments(db: Db, commentIds: readonly string[], pageId: string): Promise<void> {
    await db.query("UPDATE import_sources SET target_id = $2 WHERE kind = 'comment' AND target_id = ANY($1::text[])", [commentIds, pageId]);
}

export class ImportSources {
    constructor(
        private readonly db: Db,
        readonly source: string,
    ) {}

    /** Records of one kind by source id. */
    async all(kind: SourceKind): Promise<Map<string, SourceRecord>> {
        const rows = await this.db.query<SourceRecord>(`SELECT ${COLUMNS} FROM import_sources WHERE source = $1 AND kind = $2`, [this.source, kind]);
        return new Map(rows.map((row) => [row.sourceId, row]));
    }

    async save(record: SourceRecord): Promise<void> {
        await this.db.query(
            `INSERT INTO import_sources (source, kind, source_id, target_id, source_version, target_version, source_url, source_author,
                 source_created_at, source_updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (source, kind, source_id) DO UPDATE SET target_id = EXCLUDED.target_id, source_version = EXCLUDED.source_version,
                 target_version = EXCLUDED.target_version, source_url = EXCLUDED.source_url, source_author = EXCLUDED.source_author,
                 source_created_at = EXCLUDED.source_created_at, source_updated_at = EXCLUDED.source_updated_at, imported_at = now()`,
            [
                this.source,
                record.kind,
                record.sourceId,
                record.targetId,
                record.sourceVersion,
                record.targetVersion,
                record.sourceUrl ?? "",
                record.sourceAuthor ?? "",
                record.sourceCreatedAt ?? null,
                record.sourceUpdatedAt ?? null,
            ],
        );
    }
}
