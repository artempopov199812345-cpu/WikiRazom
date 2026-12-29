// Тест перенесення старих вкладень на одноразовій PostgreSQL.
import { mkdtempSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startEmbeddedPostgres } from "./loadtest/seed.ts";
import { PgStore } from "../../studio/lib/pg-store.js";
import { openDb } from "../src/db.ts";
import { filePath } from "../src/files.ts";
import { freeMovedSpace,moveFilesToDisk } from "../src/storage.ts";
import { backup } from "./backup-lib.ts";
import { verifyRestore } from "./verify-restore.ts";

const temp=mkdtempSync(join(tmpdir(),"wrz-migrate-"));
if(process.env.PG_BIN)process.env.WIKI_LOAD_PG_BIN=process.env.PG_BIN;
const filesDir=join(temp,"files");
process.env.WIKI_FILES_DIR=filesDir;
const cluster=await startEmbeddedPostgres(join(temp,"pg"),temp,true,false);
const url="postgresql://wrz@127.0.0.1:"+cluster.port+"/postgres";
process.env.PGPASSWORD="wrz";
let db;
try{
    db=await openDb({url});
    await db.query("INSERT INTO spaces(id,key,name) VALUES('s','s','S')");
    await db.query("INSERT INTO pages(id,space_id,title) VALUES('p','s','P')");
    const bytes=Buffer.from("Дані із резервної копії");
    await db.query(`INSERT INTO attachments(id,page_id,file_name,mime_type,size_bytes,sha256,data,uploaded_by_type)
        SELECT n::text,'p','file.txt','text/plain',octet_length($1::bytea),encode(sha256($1::bytea),'hex'),$1,'user'
        FROM generate_series(1,2) n`,[bytes]);
    for(let i=0;i<2;i++){
        await db.close();
        db=await openDb({url});
        assert.equal((await db.one("SELECT count(*)::int n FROM attachment_blobs")).n,1);
        assert.equal((await db.one("SELECT count(*)::int n FROM attachments a JOIN attachment_blobs b USING(sha256) WHERE b.data=$1 AND octet_length(a.data)=0",[bytes])).n,2);
    }
    // Байти переходять на диск, у базі лишаються тільки відомості.
    assert.equal(await moveFilesToDisk(db),1);
    assert.equal(await freeMovedSpace(db),false);
    assert.deepEqual(await db.one("SELECT data,size_bytes FROM attachment_blobs"),{data:null,size_bytes:bytes.length});
    const sha256=(await db.one("SELECT sha256 FROM attachment_blobs")).sha256;
    assert.deepEqual(readFileSync(filePath(sha256)),bytes);
    await db.query("INSERT INTO revisions(id,page_id,version,title,content_md,actor_type) VALUES('r','p',1,'P','Історія','user')");
    await db.query("INSERT INTO grants(id,resource_type,resource_id,principal_type,principal_id,level) VALUES('g','page','p','user','u','none')");
    const store = new PgStore(temp,url,false);
    try {
        assert.throws(() => store.set("projects","bad",{title:"Помилка"},{wikiLink:{spaceId:"missing"}}));
        assert.equal((await db.one("SELECT seq FROM studio_state")).seq,"0");
        assert.equal((await db.one("SELECT count(*)::int n FROM studio_docs")).n,0);
        store.set("projects","d",{title:"Перша версія"},{wikiLink:{spaceId:"s"}});
        store.update("projects","d",{title:"Схема"});
        assert.equal((await db.one("SELECT seq FROM studio_state")).seq,"2");
    } finally { store.close(); }
    const out=join(temp,"test.dump");
    await backup({target:{kind:"postgres",url},out,studioDir:null,filesDir});
    await verifyRestore(out, async client => {
        const rows = async sql => (await client.query(sql)).rows;
        assert.deepEqual(await rows("SELECT content_md FROM revisions WHERE page_id='p' AND version=1"), [{content_md:"Історія"}]);
        assert.deepEqual(await rows("SELECT level FROM grants WHERE resource_id='p' AND principal_id='u'"), [{level:"none"}]);
        assert.deepEqual(await rows("SELECT seq FROM studio_state"), [{seq:"2"}]);
        assert.deepEqual(await rows("SELECT body FROM studio_docs JOIN studio_projects ON project_id=id WHERE space_id='s'"), [{body:{title:"Схема"}}]);
        assert.deepEqual(await rows("SELECT b.sha256 FROM attachments a JOIN attachment_blobs b USING(sha256) WHERE page_id='p'"), [{sha256},{sha256}]);
        assert.deepEqual(await rows("SELECT count(*)::int n FROM attachment_blobs"), [{n:1}]);
    });
    // Архів без файлу, на який посилається база, перевірку не проходить.
    rmSync(filePath(sha256));
    const incomplete=await backup({target:{kind:"postgres",url},out,studioDir:null,filesDir});
    assert.deepEqual([incomplete.path,incomplete.files],[out+".incomplete",{count:0,damaged:0,missing:1}]);
    await assert.rejects(verifyRestore(incomplete.path),/відсутнє вкладення/);
    await verifyRestore(out);
}finally{
    await db?.close();
    cluster.stop();
    rmSync(temp,{recursive:true,force:true,maxRetries:4});
}
