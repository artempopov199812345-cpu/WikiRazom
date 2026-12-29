import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { filePath, isIntact } from "../src/files.js";
import { verifyStudioFile } from "./backup-studio.js";
import { findPgBin, restore } from "./backup-lib.js";
import {initdbArgs} from "./pg-initdb.js";

// Відновлення лише у власний тимчасовий кластер. Адресу робочої БД не приймаємо.
export async function verifyRestore(archive:string, check?: (client: pg.Client) => Promise<void>) {
    const dir=mkdtempSync(join(tmpdir(),"wrz-verify-"));
    const data=join(dir,"pg");
    const files=join(dir,"files");
    const old=process.env.PGPASSWORD;
    const password=randomBytes(32).toString("hex");
    let started=false;
    const ctl=(...args:string[])=>execFileSync(findPgBin("pg_ctl"),["-D",data,"-w",...args],{stdio:"ignore"});
    try {
        const listener=createServer();
        await new Promise<void>((ok,no)=>listener.once("error",no).listen(0,"127.0.0.1",ok));
        const port=(listener.address() as {port:number}).port;
        await new Promise<void>(ok=>listener.close(()=>ok()));
        const pw=join(dir,"init");
        writeFileSync(pw,password,{mode:0o600});
        execFileSync(findPgBin("initdb"),initdbArgs(data,"verify",pw,"scram-sha-256"),{stdio:"ignore"});
        rmSync(pw);
        ctl("-o","-h 127.0.0.1 -p "+port+" -c unix_socket_directories=","-l",join(dir,"pg.log"),"start");
        started=true;
        process.env.PGPASSWORD=password;
        const url="postgresql://verify@127.0.0.1:"+port+"/postgres";
        const result=await restore({target:{kind:"postgres",url},in:archive,studioDir:join(dir,"studio"),filesDir:files});
        const client=new pg.Client({connectionString:url});
        await client.connect();
        try{
            const blobs=(await client.query("SELECT to_regclass('attachment_blobs') AS t")).rows[0].t;
            const query=blobs?"SELECT a.*,b.data AS payload FROM attachments a LEFT JOIN attachment_blobs b USING(sha256) WHERE a.deleted_at IS NULL":"SELECT *,data AS payload FROM attachments WHERE deleted_at IS NULL";
            const stats=(await client.query("SELECT (SELECT count(*) FROM pages) pages, (SELECT count(*) FROM users) users, count(*) files, count(*) FILTER (WHERE payload IS NOT NULL AND (size_bytes<>octet_length(payload) OR sha256<>encode(sha256(payload),'hex'))) broken FROM ("+query+") active")).rows[0];
            if(Number(stats.broken))throw Error("Пошкоджені вкладення");
            // Файли поза базою: кожен має бути в архіві, цілий і того розміру, який названо в базі.
            const onDisk=(await client.query("SELECT DISTINCT sha256,size_bytes FROM ("+query+") active WHERE payload IS NULL")).rows;
            for(const file of onDisk) if(!await isIntact(file.sha256,files) || statSync(filePath(file.sha256,files)).size!==file.size_bytes) throw Error("Пошкоджене або відсутнє вкладення "+file.sha256);
            if((await client.query("SELECT to_regclass('studio_docs') AS t")).rows[0].t) {
                stats.studio=(await client.query("SELECT count(*) n FROM studio_docs")).rows[0].n;
                const files = await client.query("SELECT col,id,body->'size' AS size FROM studio_docs WHERE col LIKE 'projects/%/files'");
                for (const row of files.rows) verifyStudioFile(join(dir, "studio"), row.col, row.id, row.size);
            }
            await check?.(client);
            console.log("Відновлення перевірено",stats,"Studio files",result.studio.files);
        }finally{await client.end();}
    }finally{
        if(old===undefined)delete process.env.PGPASSWORD;else process.env.PGPASSWORD=old;
        if(started)ctl("-m","fast","stop");
        rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:200});
    }
}
