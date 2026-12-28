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
        NOT EXISTS (SELECT 1 FROM attachments a WHERE a.sha256=b.sha256 AND a.deleted_at IS NULL)`,hash?[hash]:[]);
}
interface CopiedFile { id:string; page_id:string; size_bytes:number }
/** Files of the pages about to be copied to a space, once they fit its quota. Takes lockBlobs first, so none is deleted before the copy is saved. */
export async function attachmentsToCopy(t:Db,spaceId:string,pageIds:string[]) {
    const files=await t.query<CopiedFile>("SELECT id,page_id,size_bytes FROM attachments WHERE page_id=ANY($1::text[]) AND deleted_at IS NULL",[pageIds]);
    if(files.length) await checkSpaceQuota(t,spaceId,files.reduce((sum,file)=>sum+Number(file.size_bytes),0));
    return files;
}
/** The files of copied pages under their new ids. The bytes are stored once, by their hash, and both files share them. */
export async function copyAttachments(t:Db,files:readonly CopiedFile[],pageIds:ReadonlyMap<string,string>,fileIds:ReadonlyMap<string,string>,by:{type:string;id:string}) {
    if(!files.length)return;
    await t.query(`INSERT INTO attachments (id,page_id,file_name,mime_type,size_bytes,sha256,data,uploaded_by_type,uploaded_by_id,created_at)
        SELECT c.id,c.page_id,a.file_name,a.mime_type,a.size_bytes,a.sha256,a.data,$4,$5,a.created_at
        FROM unnest($1::text[],$2::text[],$3::text[]) AS c(source_id,id,page_id) JOIN attachments a ON a.id=c.source_id`,
        [files.map(file=>file.id),files.map(file=>fileIds.get(file.id)),files.map(file=>pageIds.get(file.page_id)),by.type,by.id]);
}
