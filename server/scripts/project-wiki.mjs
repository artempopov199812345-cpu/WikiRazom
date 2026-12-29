import { join, resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/db.ts";
import { createStudio } from "../src/studio.ts";
import { createServices } from "../src/services.ts";
import { buildApp } from "../src/http.ts";
import { initializeTeam, needsSetup } from "../src/setup.ts";
import { verifyPassword, markTourSeen } from "../src/auth.ts";
import { settingsFor } from "../src/settings/store.ts";
import { claimPidFile, removePidFile, removeStaleShutdownRequest, watchShutdownTrigger } from "../src/stop-channel.ts";
import { plan, publish } from "./git-guides.mjs";

const dir = join(process.env.LOCALAPPDATA,"WikiRazom","project");
const root = resolve(import.meta.dirname,"../..");
const base = "http://localhost:3435";
const port = process.env.WIKI_PROJECT_ISOLATED === "1" ? 55435 : 55419;
const url = `postgresql://wikirazom@127.0.0.1:${port}/wikirazom_project`;
const email = "owner@wiki.local";
const password = process.env.WIKI_PROJECT_PASSWORD;
delete process.env.WIKI_PROJECT_PASSWORD;
// Not the folder of the wiki started from the same checkout.
process.env.WIKI_FILES_DIR ||= join(dir,"files");
if (!password || process.env.PUBLIC_URL !== base) throw Error("Запускайте через project-wiki.ps1");
claimPidFile(dir,{pid:process.pid,port:3435,startedAt:new Date().toISOString()});
removeStaleShutdownRequest(dir);
process.on("exit",()=>removePidFile(dir));
const db=await openDb({url});
const fresh=await needsSetup(db);
if(fresh) await initializeTeam(db,{email,name:"Артем",password});
const user=await db.one("SELECT id,name,password_hash FROM users WHERE email=$1 AND is_admin",[email]);
if (!user || !await verifyPassword(password,user.password_hash)) throw Error("Перевірте локальний профіль");
const owner={type:"user",id:user.id,name:user.name,email,isAdmin:true};
const svc=createServices(db);
if(fresh){
  await markTourSeen(db,user.id);
  await settingsFor(db).update(owner,{"content.agentsMustPropose":false});
}
const space=await db.one("SELECT id FROM spaces WHERE key='wiki'") ?? await svc.createSpace(owner,{key:"wiki",name:"WikiRazom"});
const agentName="Документатор Git";
let agent=(await svc.listAgents(owner)).find(a=>a.name===agentName);
if (!agent) {
  agent=await svc.createAgent(owner,{name:agentName});
  await svc.setGrant(owner,{resourceType:"space",resourceId:space.id,principalType:"agent",principalId:agent.id,level:"edit"});
}
const studio=await createStudio({db,postgresUrl:url,dataDir:join(dir,"studio"),publicUrl:base});
const app=await buildApp({db,services:svc,studio,webDist:join(root,"web","dist"),logger:false});
app.addHook("onRequest",async(req,res)=>{if(req.headers.host!=="localhost:3435")return res.code(403).send()});
await app.listen({host:"127.0.0.1",port:3435});
const file=join(dir,"sync.json");
const state=existsSync(file)?JSON.parse(readFileSync(file,"utf8")):{};
function save(obj) {
  writeFileSync(file+".tmp",JSON.stringify(obj,null,2));
  renameSync(file+".tmp",file);
}
let busy=false, stopping=false, lastPlan="";
async function run() {
  if(busy || stopping)return;
  busy=true;
  const client=new Client({name:"wiki-git",version:"1.0"});
  let tokenId;
  try {
    const work=plan(root,join(root,"docs","git-guides"));
    const fingerprint=JSON.stringify(work);
    if(lastPlan===fingerprint)return;
    const {token,info}=await svc.createToken(owner,agent.id,{name:"Git sync",spaceIds:[space.id],
      maxLevel:"edit",tools:["get_page_tree","read_page","create_page","update_page","list_studio_diagrams","create_studio_diagram"],
      expiresAt:new Date(Date.now()+300000).toISOString()});
    tokenId=info.id;
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp",base),{
      requestInit:{headers:{Authorization:"Bearer "+token},redirect:"error"}}));
    async function call(name,args) {
      const result=await client.callTool({name,arguments:args});
      if(result.isError)throw Error("MCP "+name+" "+result.content[0].text.slice(0,160));
      return JSON.parse(result.content[0].text);
    }
    const summary=await publish(work,space.id,call,state,save);
    delete state.failedAt;
    state.summary=summary;
    save(state);
    lastPlan=fingerprint;
    console.log(JSON.stringify(summary));
  } catch(e) {
    console.error("Синхронізація зупинена",e.name);
    save({...state,failedAt:new Date().toISOString()});
    lastPlan="";
  } finally {
    await client.close().catch(()=>{});
    if(tokenId)await svc.revokeToken(owner,tokenId).catch(()=>console.error("Перевірте відкликання токена"));
    busy=false;
  }
}
const timer=setInterval(run,300000);
async function stop(){
  if(stopping)return;
  stopping=true;
  clearInterval(timer);
  while(busy)await new Promise(resolve=>setTimeout(resolve,100));
  await app.close();
  await studio.close();
  await db.close();
  process.exit(0);
}
watchShutdownTrigger(dir,stop);
process.once("SIGINT",stop);
process.once("SIGTERM",stop);
await run();
