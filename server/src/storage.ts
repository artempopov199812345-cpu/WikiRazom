import type { Db } from "./db.js";
import { AppError } from "./types.js";

function limit(name:string) {
    const n=Number(process.env[name] ?? 0);
    if (!Number.isSafeInteger(n) || n<0) throw Error(name);
    return n;
}
export async function storageUsage(db:Db) {
    const rows=await db.query<{id:string;name:string;bytes:string;files:string}>(`
        SELECT s.id,s.name,coalesce(sum(a.size_bytes),0)::text bytes,count(a.id)::text files
        FROM spaces s LEFT JOIN pages p ON p.space_id=s.id
        LEFT JOIN attachments a ON a.page_id=p.id AND a.deleted_at IS NULL
        GROUP BY s.id,s.name ORDER BY s.name`);
    const totals=await db.one("SELECT coalesce(sum(octet_length(data)),0) bytes,count(*) blobs FROM attachment_blobs");
    return { spaces:rows.map(r=>({...r,bytes:Number(r.bytes),files:Number(r.files)})),
        bytes:Number(totals!.bytes),blobs:Number(totals!.blobs),quota:limit("WIKI_STORAGE_BYTES"),spaceQuota:limit("WIKI_SPACE_BYTES") };
}
/** Серіалізація завантажень, копіювання і очищення, включно з паралельними процесами. */
export const lockBlobs=(t:Db)=>t.query("LOCK TABLE attachment_blobs IN SHARE ROW EXCLUSIVE MODE");
async function checkSpaceQuota(t:Db,spaceId:string,added:number) {
    const cap=limit("WIKI_SPACE_BYTES");
    if(!cap)return;
    const used=await t.one(`SELECT coalesce(sum(a.size_bytes),0) bytes FROM attachments a JOIN pages p ON p.id=a.page_id
        WHERE a.deleted_at IS NULL AND p.space_id=$1`,[spaceId]);
    if(Number(used!.bytes)+added>cap) throw new AppError(413,"quota","Перевищено квоту простору");
}
export async function storeBlob(t:Db,pageId:string,hash:string,data:Buffer) {
    await lockBlobs(t);
    await checkSpaceQuota(t,(await t.one<{space_id:string}>("SELECT space_id FROM pages WHERE id=$1",[pageId]))!.space_id,data.length);
    const inserted=await t.one("INSERT INTO attachment_blobs VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING sha256",[hash,data]);
    const total=limit("WIKI_STORAGE_BYTES");
    if(inserted && total && Number((await t.one("SELECT sum(octet_length(data)) bytes FROM attachment_blobs"))!.bytes)>total)
        throw new AppError(413,"quota","Перевищено квоту сховища");
}
export async function collectBlobs(t:Db,hash?:string){
    await lockBlobs(t);
    await t.query(`DELETE FROM attachment_blobs b WHERE ${hash?"b.sha256=$1 AND ":""}
        NOT EXISTS (SELECT 1 FROM attachments a WHERE a.sha256=b.sha256 AND a.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM page_templates p, jsonb_array_elements(p.files) f WHERE f->>'sha256'=b.sha256)`,hash?[hash]:[]);
}
/** A file by its content hash, apart from the page it is attached to. */
export interface StoredFile { id:string; fileName:string; mimeType:string; sizeBytes:number; sha256:string; createdAt:string }
export type PageFile = StoredFile & { pageId:string };
/** Files by the page they are attached to, or by their own ids. Under lockBlobs none of them is deleted before the transaction ends. */
export async function filesOf(t:Db,key:"page_id"|"id",ids:string[]):Promise<PageFile[]> {
    const rows=await t.query(`SELECT id,page_id,file_name,mime_type,size_bytes,sha256,created_at FROM attachments
        WHERE ${key}=ANY($1::text[]) AND deleted_at IS NULL ORDER BY created_at,id`,[ids]);
    return rows.map(r=>({id:r.id,pageId:r.page_id,fileName:r.file_name,mimeType:r.mime_type,sizeBytes:Number(r.size_bytes),sha256:r.sha256,createdAt:new Date(r.created_at).toISOString()}));
}
/** Attaches files whose bytes are stored already, once they fit the quota of the space: every page shares one copy of the bytes. */
export async function attachStored(t:Db,spaceId:string,files:readonly PageFile[],by:{type:string;id:string}) {
    if(!files.length)return;
    await checkSpaceQuota(t,spaceId,files.reduce((sum,file)=>sum+file.sizeBytes,0));
    const column=(key:keyof PageFile)=>files.map(file=>file[key]);
    await t.query(`INSERT INTO attachments (id,page_id,file_name,mime_type,size_bytes,sha256,created_at,data,uploaded_by_type,uploaded_by_id)
        SELECT f.*,''::bytea,$8,$9 FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::int[],$6::text[],$7::timestamptz[]) f`,
        [column("id"),column("pageId"),column("fileName"),column("mimeType"),column("sizeBytes"),column("sha256"),column("createdAt"),by.type,by.id]);
}
