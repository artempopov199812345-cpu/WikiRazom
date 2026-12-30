"use strict";
/*
 * Студія схем: сервер. Node.js 18+.
 * createApp(opts) повертає {server, store, auth, hub, …, listen(), close()} — так його запускає server.js і так його тестують.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const {pipeline} = require("stream");

const {openStore} = require("./lib/store");
const {Auth, COOKIE} = require("./lib/auth");
const {Hub} = require("./lib/realtime");
const {Files, TYPES, MAX_FILE} = require("./lib/files");
const {AI, TASKS: AI_TASKS} = require("./lib/ai");
const {Backups} = require("./lib/backup");
const {Digest} = require("./lib/digest");
const {OIDC} = require("./lib/oidc");
const {createAgent} = require("./lib/agent");
const {createMcp} = require("./lib/mcp");
const {Webhooks} = require("./lib/webhooks");
const {Model, validate: validateDiagram} = require("./lib/diagram");
const U = require("./lib/util");
const {httpErr, parsePath, projectOf, isObj, readJson, readBody, send, parseCookies, SEG, now} = U;

const VERSION = "2.3.0";
/** Колекції всередині проєкту (projects/{pid}/…); logring — журнал версії claude.ai */
const PROJECT_COLS = new Set(["nodes", "edges", "comments", "versions", "verdata", "votes", "log", "logring", "files", "filedata", "changesets", "proposals"]);
const ROOT = __dirname;

const MIME = {".woff2": "font/woff2", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json", ".md": "text/markdown; charset=utf-8"};

function createApp(opts = {}) {
  const env = opts.env || process.env;
  const log = opts.log || console;
  const dataDir = path.resolve(opts.dataDir || env.DATA_DIR || path.join(ROOT, "data"));
  const publicDir = path.resolve(opts.publicDir || path.join(ROOT, "public"));
  // TRUST_PROXY: адреси (або підмережі CIDR) проксі через кому, яким дозволено задавати X-Forwarded-*. «1» = лише цей комп'ютер
  const trusted = U.parseTrust(env.TRUST_PROXY);
  let warnedProxy = false;
  const fromProxy = req => {
    if (!trusted) return false;
    if (U.isTrusted(trusted, req.socket.remoteAddress)) return true;
    const a = req.socket.remoteAddress;
    if (!warnedProxy && req.headers["x-forwarded-for"]) { warnedProxy = true; log.log(`[studio] X-Forwarded-For від адреси ${a}, якої немає в TRUST_PROXY: заголовок проігноровано. Якщо це ваш проксі (або шлюз Docker) — додайте адресу в TRUST_PROXY`); }
    return false;
  };
  const publicUrl = (env.PUBLIC_URL || "").replace(/\/+$/, "");
  const aiUserLimit = +env.AI_DAILY_TOKENS_USER || 200000, aiTotalLimit = +env.AI_DAILY_TOKENS || 2000000; // токенів Claude на добу
  fs.mkdirSync(dataDir, {recursive: true});

  // Перевіряємо файл облікових записів до відкриття SQLite. Якщо він пошкоджений, база не лишається заблокованою.
  const auth = new Auth(dataDir, {envTokens: (env.API_TOKENS || "").split(",").map(s => s.trim()).filter(Boolean)});
  const store = opts.store || openStore(dataDir, path.join(ROOT, "data", "seed.json"), env);
  if (store.migrated) log.log("[studio] Дані перенесено з db.json у SQLite (studio.db); старі файли збережено з позначкою .migrated");
  const hub = new Hub(store, auth);
  const files = new Files(dataDir, store, env);
  /* Вільне місце: нижче MIN_FREE_MB (типово 1024) запис даних і вкладень зупиняється з 507, а не обриває базу посеред запису.
     Видаляти можна завжди (так місце звільняють) */
  const minFree = (env.MIN_FREE_MB !== undefined && env.MIN_FREE_MB !== "" ? +env.MIN_FREE_MB : 1024) * 1024 * 1024;
  let freeAt = 0, freeOk = true;
  const diskOk = () => {
    if (!(minFree > 0)) return;
    if (Date.now() - freeAt > 5000) { freeAt = Date.now(); freeOk = U.freeBytes(dataDir) >= minFree; }
    if (!freeOk) throw httpErr(507, "Мало місця на диску сервера: запис зупинено. Звільніть місце (або видаліть зайве) і повторіть", "disk_full");
  };
  files.diskOk = diskOk;
  const ai = new AI(env);
  const oidc = new OIDC(env);
  const backups = new Backups({dir: dataDir, store, auth, files, env, log});
  const digest = new Digest({dir: dataDir, store, auth, env, log});
  const webhooks = new Webhooks({dir: dataDir, store, auth, env, log, publicUrl});
  const docsMd = (() => { for (const p of [path.join(ROOT, "agent-docs.md"), path.join(ROOT, "..", "agent-docs.md")]) if (fs.existsSync(p)) return fs.readFileSync(p, "utf8"); return "# Студія схем\nДокументація недоступна."; })();

  /* ---------- HTML і CSP ---------- */
  let indexHtml = null, idxBr = null, idxGz = null, idxEtag = "", idxStamp = "", csp = "";
  function loadIndex() {
    const f = path.join(publicDir, "index.html");
    let st = null; try { st = fs.statSync(f); } catch (e) { /* немає файлу */ }
    const stamp = st ? st.mtimeMs + ":" + st.size : "none";
    if (indexHtml && stamp === idxStamp) return; // файл не змінився: стиснені варіанти вже готові
    idxStamp = stamp;
    indexHtml = st ? fs.readFileSync(f) : Buffer.from("<h1>public/index.html не знайдено</h1>");
    // стиснення — один раз при завантаженні: gzip одразу (~15 мс), brotli найвищої якості (~120 КБ замість 500) — у фоновому потоці,
    // до його готовності віддається gzip
    idxGz = zlib.gzipSync(indexHtml, {level: 9}); idxBr = null;
    const src = indexHtml;
    zlib.brotliCompress(src, {params: {[zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: src.length}}, (err, out) => { if (!err && indexHtml === src) idxBr = out; });
    idxEtag = '"' + crypto.createHash("sha256").update(indexHtml).digest("hex").slice(0, 16) + '"';
    const hashes = [...indexHtml.toString("utf8").matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => "'sha256-" + crypto.createHash("sha256").update(m[1]).digest("base64") + "'");
    csp = env.CSP === "off" ? "" : ["default-src 'self'", `script-src 'self' ${hashes.join(" ")}`, "style-src 'self' 'unsafe-inline'", "font-src 'self'", "img-src 'self' data: blob:", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"].join("; ");
  }
  loadIndex();

  /* ---------- журнал дій ---------- */
  const auditFile = path.join(dataDir, "audit.ndjson");
  function audit(req, who, status, extra) {
    try {
      const line = JSON.stringify({t: new Date().toISOString(), who: who ? `${who.kind}:${who.id}:${who.name}` : "-", ip: req.ip, m: req.method, p: req.url.split("?")[0].slice(0, 200), s: status, ...extra}) + "\n";
      try { if (fs.statSync(auditFile).size > 5 * 1024 * 1024) fs.renameSync(auditFile, auditFile + ".1"); } catch (e) { /* файлу ще немає */ }
      fs.appendFileSync(auditFile, line);
    } catch (e) { /* журнал не має ламати запит */ }
  }
  function readAudit(limit) {
    if (!fs.existsSync(auditFile)) return [];
    const lines = fs.readFileSync(auditFile, "utf8").trim().split("\n").slice(-Math.max(1, limit | 0));
    return lines.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean).reverse();
  }

  /* ---------- авторизація операцій над документами ---------- */
  const isNewProjectDoc = (col, id) => col === "projects" && id && !store.get("projects", id);
  function authorizeOp(p, op, fresh, skipMissing) {
    if (!op || typeof op !== "object") throw httpErr(400, "Операція має бути об'єктом {op, path, data}");
    const parsed = parsePath(op.path);
    if (!parsed || !parsed.id) throw httpErr(400, "Шлях має вказувати на документ: колекція/документ");
    const {col, id} = parsed;
    // усередині проєкту — лише відомі колекції рівно на один рівень: інакше будь-хто з правом запису складав би довільні дані
    if (col.startsWith("projects/")) { const sg = col.split("/"); if (sg.length !== 3 || !PROJECT_COLS.has(sg[2])) throw httpErr(400, "Невідома колекція: " + col); }
    if (!["set", "update", "delete"].includes(op.op)) throw httpErr(400, "Невідома операція: " + op.op);
    // пакети змін і пропозиції пише лише сам сервер: інакше їх можна було б підробити від чужого імені
    if (/^projects\/[^/]+\/(changesets|proposals)$/.test(col)) throw httpErr(403, "Службова колекція: змінюється лише через /api/projects/{pid}/changesets і /proposals");
    // запис у вкладену колекцію видаленого проєкту створив би «сирітські» дані, яких ніхто не побачить
    const owner = col !== "projects" ? projectOf(col, id) : null;
    if (owner && op.op !== "delete" && !store.get("projects", owner) && !fresh.has(owner)) throw httpErr(404, "Проєкт не знайдено: його видалили");
    // остаточне видалення проєкту (з усіма блоками, файлами й правами) — лише адміністратор; решта переносить у кошик (deletedAt)
    if (col === "projects" && op.op === "delete" && p.role !== "admin") throw httpErr(403, "Остаточно видаляє лише адміністратор; перемістіть проєкт у кошик");
    if (isNewProjectDoc(col, id) && op.op !== "delete") {
      // в WikiRazom проєкт створює лише вікі: без простору його ніхто, крім адміністратора, не побачить
      if (!auth.canCreateProject(p)) throw httpErr(403, auth.hostedInWiki ? "Нову схему створіть у просторі WikiRazom: лише так вона отримує простір і видна колегам" : "Ваша роль не дозволяє створювати проєкти");
      fresh.add(id);
    } else if (!auth.can(p, "write", col, id) && !(fresh.has(projectOf(col, id)))) {
      throw httpErr(403, p.role === "viewer" ? "У вас доступ лише на перегляд" : "Немає доступу до цього проєкту");
    }
    let data = op.data;
    if (op.op !== "delete") {
      if (!isObj(data)) throw httpErr(400, "Документ має бути JSON-об'єктом");
      data = U.clone(U.checkShape(data));
      // безпека: автора записів, голосів і версій визначає сервер, а не клієнт
      if (/\/(comments|votes|log)$/.test(col) || (/\/(versions|verdata)$/.test(col) && p.role !== "admin")) {
        const ex = store.get(col, id);
        // чужий запис журналу чи версію не можна переписати від імені автора (видаляти — можна: клієнт підрізає журнал)
        if (/\/(log|versions|verdata)$/.test(col) && p.role !== "admin" && ex && ex.by && ex.by !== p.id) throw httpErr(403, "Чужий запис історії змінити не можна");
        if (op.op === "update") delete data.by; else data.by = (ex && ex.by) || p.id;
      }
    }
    // час переміщення в кошик ставить сервер: інакше клієнт «з минулого» відправив би проєкт під негайне остаточне видалення
    if (col === "projects" && p.role !== "admin" && isObj(data) && data.deletedAt && !(isObj(data.deletedAt) && data.deletedAt.__delete__ === true)) data.deletedAt = now();
    // блок на вже видаленому аркуші — переносимо на основний (а не лишаємо невидимим «привидом»)
    if (/^projects\/[^/]+\/nodes$/.test(col) && op.op !== "delete" && isObj(data) && typeof data.sheet === "string" && data.sheet) {
      const proj = store.get("projects", projectOf(col, id));
      if (proj && isObj(proj.sheetsGone) && proj.sheetsGone[data.sheet]) { if (op.op === "update") data.sheet = {__delete__: true}; else delete data.sheet; }
    }
    if (col === "templates") {
      // автор шаблону — сервер; «спільним» його робить лише адміністратор; чужий шаблон не змінити й не видалити
      const ex = store.get(col, id);
      if (ex && p.role !== "admin" && ex.by !== p.id) throw auth.templateVisible(p, ex) ? httpErr(403, "Змінювати й видаляти можна лише власні шаблони") : httpErr(404, "Документ не знайдено");
      if (op.op !== "delete") {
        if (op.op === "update") delete data.by; else if (ex) { if (ex.by) data.by = ex.by; else delete data.by; } else data.by = p.id;
        if (p.role !== "admin") { delete data.shared; if (op.op === "set" && ex && ex.shared === true) data.shared = true; }
      }
    }
    if (/\/votes$/.test(col) && p.role !== "admin" && !id.endsWith("__" + p.id)) throw httpErr(403, "Голосувати й прибирати голос можна лише від свого імені");
    // виняток: позначка «блок вкладення зник» (orphanAt), яку ставить і знімає прибирання вкладень у клієнті
    const orphanMark = op.op === "update" && isObj(data) && Object.keys(data).length > 0 && Object.keys(data).every(k => k === "orphanAt") && (typeof data.orphanAt === "number" || (isObj(data.orphanAt) && data.orphanAt.__delete__ === true));
    if (/\/files$/.test(col) && p.role !== "admin" && op.op !== "delete" && !orphanMark) throw httpErr(403, "Файли додаються через /api/files");
    if (/\/comments$/.test(col) && p.role !== "admin") {
      const ex = store.get(col, id);
      if (ex && ex.by && ex.by !== p.id && (op.op !== "update" || Object.keys(data).some(k => k !== "resolved"))) throw httpErr(403, "Чужий коментар можна лише позначити вирішеним");
    }
    return {op: op.op, col, id, data, ...(skipMissing && op.op === "update" ? {skipMissing: true} : {})};
  }
  /** Стрілка не може вести до блока, якого немає (його видалили, поки стрілку додавали): такий запис відхиляється
      (у клієнтських пакетах — тихо пропускається), інакше лишилася б «стрілка в нікуди» */
  function checkEdgeEnds(checked, skipMissing) {
    const touched = new Map();
    for (const o of checked) if (/\/nodes$/.test(o.col)) touched.set(o.col + "\0" + o.id, o.op !== "delete");
    const exists = (pid, id) => { const k = `projects/${pid}/nodes\0${id}`; return touched.has(k) ? touched.get(k) : !!store.get(`projects/${pid}/nodes`, id); };
    return checked.filter(o => {
      const m = /^projects\/([^/]+)\/edges$/.exec(o.col);
      if (!m || o.op === "delete" || !isObj(o.data)) return true;
      const cur = o.op === "update" ? store.get(o.col, o.id) : null;
      const from = typeof o.data.from === "string" ? o.data.from : cur && cur.from, to = typeof o.data.to === "string" ? o.data.to : cur && cur.to;
      if (o.op === "update" && !cur) return true; // пропуск/помилку для відсутнього документа вирішує сховище
      if (from && to && exists(m[1], from) && exists(m[1], to)) return true;
      if (skipMissing) return false;
      throw httpErr(409, "Стрілку не збережено: блок, до якого вона веде, не існує (можливо, його щойно видалили)", "missing_endpoint");
    });
  }
  function afterOps(p, ops) {
    for (const o of ops) {
      if (o.col === "projects" && o.op !== "delete") auth.grantAccess(p, o.id);
      if (o.col === "projects" && o.op === "delete") { store.purgeProject(o.id); files.purgeProject(o.id); auth.revokeProject(o.id); }
      else if (o.op === "delete") files.onDocDeleted(o.col, o.id);
    }
    // видалено аркуш — видаляємо і його блоки (у тому числі ті, що інший учасник додав, поки аркуш видаляли)
    const sheetDels = [];
    for (const o of ops) if (o.col === "projects" && o.op === "update" && isObj(o.data) && isObj(o.data.sheetsM)) {
      const dead = new Set(Object.entries(o.data.sheetsM).filter(([, v]) => isObj(v) && v.__delete__ === true).map(([k]) => k));
      if (!dead.size) continue;
      const ncol = `projects/${o.id}/nodes`;
      for (const d of store.list(ncol)) if (dead.has(d.data.sheet)) sheetDels.push({op: "delete", col: ncol, id: d.id});
      // пам'ятаємо видалені аркуші: блок, який хтось додасть туди пізніше (працюючи без зв'язку), потрапить на основний аркуш
      if (store.get("projects", o.id)) store.applyOps([{op: "update", col: "projects", id: o.id, data: {sheetsGone: Object.fromEntries([...dead].map(k => [k, now()]))}}], {by: "system"});
    }
    if (sheetDels.length) { for (let i = 0; i < sheetDels.length; i += 2000) store.applyOps(sheetDels.slice(i, i + 2000), {by: p.id}); ops = ops.concat(sheetDels); }
    // цілісність: разом із блоком зникають стрілки до нього (інакше лишаються «стрілки в нікуди»)
    const gone = new Map();
    for (const o of ops) { const m = /^projects\/([^/]+)\/nodes$/.exec(o.col); if (m && o.op === "delete") { if (!gone.has(m[1])) gone.set(m[1], new Set()); gone.get(m[1]).add(o.id); } }
    for (const [pid, ids] of gone) {
      const ecol = `projects/${pid}/edges`, dels = store.list(ecol).filter(d => ids.has(d.data.from) || ids.has(d.data.to)).map(d => ({op: "delete", col: ecol, id: d.id}));
      for (let i = 0; i < dels.length; i += 2000) store.applyOps(dels.slice(i, i + 2000), {by: p.id});
    }
    const pids = new Set(ops.map(o => /^projects\/([^/]+)\/nodes$/.exec(o.col)).filter(Boolean).map(m => m[1]));
    for (const pid of pids) scheduleMeta(pid);
  }
  /* Мітки проєкту (кількість блоків, мініатюра, коли змінено) оновлюються не з кожним записом, а раз на 1,5 с:
     інакше кожне натискання клавіші в редакторі породжувало б ще й запис проєкту та 7 КБ SSE в усі вкладки */
  const metaTimers = new Map();
  function scheduleMeta(pid) {
    if (metaTimers.has(pid)) return;
    const t = setTimeout(() => { metaTimers.delete(pid); try { refreshMeta(pid); } catch (e) { log.error("[studio] meta", e.message); } }, 1500);
    if (t.unref) t.unref();
    metaTimers.set(pid, t);
  }
  /** Перед читанням проєкту — дописати відкладені мітки (щоб nodeCount був точним одразу після запису) */
  function flushMeta(pid) { const t = metaTimers.get(pid); if (!t) return; clearTimeout(t); metaTimers.delete(pid); refreshMeta(pid); }
  const flushAllMeta = () => { for (const pid of [...metaTimers.keys()]) { try { flushMeta(pid); } catch (e) { /* ignore */ } } };
  const thumbOf = nodes => nodes.filter(n => !n.sheet).slice(0, 220).map(n => [Math.round(n.x || 0), Math.round(n.y || 0), Math.round(n.w || 200), Math.round(n.h || 80), n.type || "process", n.color || ""]);
  function refreshMeta(pid, force) {
    const proj = store.get("projects", pid); if (!proj) return;
    const col = `projects/${pid}/nodes`, nodeCount = store.count(col), thumb = thumbOf(store.list(col, 660).map(d => d.data));
    const patch = {};
    if (nodeCount !== proj.nodeCount) patch.nodeCount = nodeCount;
    if (JSON.stringify(thumb) !== JSON.stringify(proj.thumb)) patch.thumb = thumb;
    // нічого видимого не змінилось, а «змінено» свіже — проєкт не переписуємо (і не розсилаємо його всім вкладкам)
    if (!force && !Object.keys(patch).length && now() - (+proj.updatedAt || 0) < 30000) return;
    // norev: службові мітки не змінюють ревізію проєкту (інакше агент через 1,5 с після свого запису отримав би conflict)
    store.update("projects", pid, {...patch, updatedAt: now()}, {by: "system", norev: true});
  }
  function applyChecked(p, ops, skipMissing) {
    if (ops.some(o => o && o.op !== "delete")) diskOk();
    const fresh = new Set();
    let checked = ops.map(op => authorizeOp(p, op, fresh, skipMissing));
    checked = checkEdgeEnds(checked, skipMissing);
    store.applyOps(checked, {by: p.id, ...(p.wikiLink ? {wikiLink:p.wikiLink} : {})});
    afterOps(p, checked);
    return checked.length;
  }

  /** Запис без перевірки прав окремих документів: лише для серверних дій, чиї права вже перевірено (відкат пакета) */
  function applyTrusted(p, ops) {
    let checked = ops.map(o => { const pp = parsePath(o.path); if (!pp || !pp.id) throw httpErr(400, "Некоректний шлях"); return {op: o.op, col: pp.col, id: pp.id, data: o.data}; });
    checked = checkEdgeEnds(checked, true); // стрілка до блока, якого вже немає, не записується навіть у серверних діях
    store.applyOps(checked, {by: p.id, ...(p.wikiLink ? {wikiLink:p.wikiLink} : {})});
    afterOps(p, checked);
    return checked.length;
  }
  const agent = createAgent({store, auth, hub, applyChecked, applyTrusted});
  /** Відкат щойно створеного проєкту (схема не записалась): права вже перевірено, тож без правила «видаляє лише адміністратор» */
  function dropNewProject(pid) { try { applyTrusted({id: "system"}, [{op: "delete", path: `projects/${pid}`}]); } catch (e) { /* ignore */ } }
  function listProjects(p) {
    flushAllMeta();
    return store.list("projects").filter(d => !d.data.deletedAt && auth.hasAccess(p, d.id)).map(d => ({id: d.id, name: d.data.name, updatedAt: d.data.updatedAt, nodeCount: d.data.nodeCount, folder: d.data.folder || null, tags: d.data.tags || [], rev: store.revOf(d.id)}));
  }
  function createProject(p, b) {
    requireWrite(p);
    const pid = b.id && SEG.test(b.id) ? b.id : U.uid("p", 5);
    if (store.get("projects", pid)) throw httpErr(409, "Проєкт з таким id вже існує");
    const t = now();
    applyChecked(p, [{op: "set", path: `projects/${pid}`, data: {name: String(b.name || "Новий проєкт").slice(0, 120), desc: String(b.desc || ""), createdAt: t, updatedAt: t, nodeCount: 0, thumb: [], rolesM: Object.fromEntries((Array.isArray(b.roles) ? b.roles : []).filter(r => r && typeof r.name === "string").slice(0, 50).map((r, i) => ["r" + i, {name: r.name.slice(0, 40), color: String(r.color || "grey").slice(0, 12), ord: i}]))}}]);
    return {id: pid, url: (publicUrl || "") + "/#p-" + pid, rev: store.revOf(pid)};
  }
  const docsFor = req => docsMd.replace(/\{URL\}/g, publicUrl || `${isSecure(req) ? "https" : "http"}://${req.headers.host}`);
  const mcp = createMcp({agent, auth, version: VERSION, listProjects, createProject, log, deleteProject: (p, pid) => dropNewProject(pid), docs: () => docsMd.replace(/\{URL\}/g, publicUrl || "")});
  /** If-Match / expect: перевірити ревізії проєктів перед записом */
  function expectRevs(req, b, ops) {
    const pids = [...new Set(ops.map(o => { const pp = parsePath(o && o.path); return pp ? projectOf(pp.col, pp.id) : null; }).filter(Boolean))];
    const im = req.headers["if-match"];
    if (im && im !== "*") { if (pids.length !== 1) throw httpErr(400, "If-Match працює, коли всі операції стосуються одного проєкту"); agent.checkRev(pids[0], im, req.principal); }
    if (b && isObj(b.expect)) for (const [pid, rev] of Object.entries(b.expect)) agent.checkRev(pid, rev, req.principal);
    return pids;
  }
  /** Перевірка без запису: права, розмір документів і якість схеми після змін */
  function dryRunOps(p, ops, pids) {
    const fresh = new Set();
    const checked = ops.map(op => authorizeOp(p, op, fresh));
    store._stage(checked);
    const issues = [];
    for (const pid of pids) {
      if (!store.get("projects", pid)) continue;
      const m = new Model(store, pid), sheets = new Set();
      for (const o of checked) {
        const kind = o.col === `projects/${pid}/nodes` ? "nodes" : o.col === `projects/${pid}/edges` ? "edges" : null; if (!kind) continue;
        if (o.op === "delete") m[kind].delete(o.id); else m[kind].set(o.id, o.op === "update" ? U.mergeDeep(m[kind].get(o.id), o.data) : U.mergeDeep({}, o.data));
        const n = kind === "nodes" ? m.nodes.get(o.id) : m.nodes.get((m.edges.get(o.id) || {}).from); sheets.add(n ? n.sheet || "" : "");
      }
      m.resetZones(); // блоки змінено напряму, повз addNode/removeNode
      for (const sh of sheets) issues.push(...validateDiagram(m, sh).map(i => ({...i, project: pid, sheet: sh})));
    }
    return {ok: true, dryRun: true, ops: checked.length, issues, revs: Object.fromEntries(pids.map(pid => [pid, store.revOf(pid)]))};
  }
  /** Запис від агента (токена) в один проєкт — з пакетом відкату */
  function applyOps(p, ops, pids, summary, skipMissing) {
    if (p.kind === "token" && pids.length === 1 && store.get("projects", pids[0]) && ops.every(o => { const pp = parsePath(o && o.path); return pp && pp.col.startsWith(`projects/${pids[0]}/`) && !/\/(changesets|proposals|files)$/.test(pp.col); })) {
      return {changeset: agent.applyWithChangeset(p, pids[0], ops, summary || `API: ${ops.length} операцій`, "batch", skipMissing), applied: ops.length};
    }
    return {applied: applyChecked(p, ops, skipMissing)};
  }

  function projectExport(pid) {
    flushMeta(pid);
    const project = store.get("projects", pid);
    if (!project) throw httpErr(404, "Проєкт не знайдено");
    const sub = c => Object.fromEntries(store.list(`projects/${pid}/${c}`).map(d => [d.id, d.data]));
    return {id: pid, project, nodes: sub("nodes"), edges: sub("edges"), comments: sub("comments"), versions: sub("versions"), verdata: sub("verdata"), votes: sub("votes"), files: sub("files")};
  }
  /** Імпорт блоків і стрілок у проєкт: один атомарний запис (одна помилка — нічого не змінено); заміна — пакетом змін з відкатом */
  function importInto(pid, body, replace, p) {
    const ops = [];
    for (const kind of ["nodes", "edges"]) {
      const data = body[kind]; if (!data) continue;
      const entries = Array.isArray(data) ? data.map(d => [isObj(d) && d.id || U.uid(kind[0], 4), d]) : Object.entries(data);
      for (const [id, d] of entries) if (typeof id !== "string" || !SEG.test(id) || !isObj(d)) throw httpErr(400, `Некоректний елемент ${kind}: ${id}`);
      if (replace) { const ids = new Set(entries.map(([id]) => id)); for (const d of store.list(`projects/${pid}/${kind}`)) if (!ids.has(d.id)) ops.push({op: "delete", path: `projects/${pid}/${kind}/${d.id}`}); }
      for (const [id, d] of entries) { const v = {...d}; delete v.id; ops.push({op: "set", path: `projects/${pid}/${kind}/${id}`, data: v}); }
    }
    // заміна лише блоків: стрілки видалених блоків прибираємо явно (у пакеті змін), інакше їх зніс би каскад повз пакет і відкат їх не повернув би
    if (replace && !body.edges) {
      const del = new Set(ops.filter(o => o.op === "delete" && o.path.startsWith(`projects/${pid}/nodes/`)).map(o => o.path.slice(`projects/${pid}/nodes/`.length)));
      if (del.size) for (const d of store.list(`projects/${pid}/edges`)) if (del.has(d.data.from) || del.has(d.data.to)) ops.push({op: "delete", path: `projects/${pid}/edges/${d.id}`});
    }
    if (!ops.length) return {applied: 0};
    if (replace) return {applied: ops.length, changeset: agent.applyWithChangeset(p, pid, ops, "Імпорт (заміна)", "batch")};
    return {applied: applyChecked(p, ops)};
  }

  /* ---------- імпорт пакета з claude.ai ---------- */
  function importBundle(bundle, mode) {
    if (!bundle || (bundle.kind !== "studio-export" && !bundle.projects)) throw httpErr(400, "Це не файл експорту Студії схем");
    diskOk();
    const imported = []; let projects = 0, skipped = 0, replaced = 0, droppedEdges = 0, documents = 0, filesOk = 0, filesBad = 0;
    const KINDS = ["nodes", "edges", "comments", "versions", "verdata", "votes", "log", "logring"]; // logring — журнал claude.ai одним документом
    for (const [pid, pack] of Object.entries(isObj(bundle.projects) ? bundle.projects : {})) {
      if (!SEG.test(pid) || !isObj(pack) || !isObj(pack.project)) continue;
      const existed = !!store.get("projects", pid);
      if (existed && mode !== "overwrite") { skipped++; continue; }
      const ops = [{op: "set", col: "projects", id: pid, data: U.checkShape(pack.project)}], keep = new Set();
      const nodes = isObj(pack.nodes) ? pack.nodes : {};
      for (const kind of KINDS) {
        for (const [id, d] of Object.entries(isObj(pack[kind]) ? pack[kind] : {})) {
          if (!SEG.test(id) || !isObj(d) || !U.checkShape(d)) continue;
          // стрілка до блока, якого в пакеті немає, — «стрілка в нікуди»: не імпортуємо
          if (kind === "edges" && !(typeof d.from === "string" && Object.hasOwn(nodes, d.from) && typeof d.to === "string" && Object.hasOwn(nodes, d.to))) { droppedEdges++; continue; }
          const col = `projects/${pid}/${kind}`; keep.add(col + "\0" + id);
          ops.push({op: "set", col, id, data: d});
        }
      }
      // перезапис: проєкт стає рівно таким, як у пакеті (блоки, видалені після попереднього імпорту, не повертаються); права доступу лишаються
      // пакет без files (експорт сервера) вкладень не містить: наявні вкладення проєкту лишаються, а не видаляються разом із диска
      const keepFiles = !isObj(pack.files);
      if (existed) { for (const col of store.colsOfProject(pid)) if (!(keepFiles && /\/(files|filedata)$/.test(col))) for (const d of store.list(col)) if (!keep.has(col + "\0" + d.id)) ops.push({op: "delete", col, id: d.id}); replaced++; }
      store.applyOps(ops, {by: "import"}); // атомарно для кожного проєкту
      if (existed && !keepFiles) files.purgeProject(pid);
      projects++; documents += ops.length; imported.push([pid, pack]);
    }
    const tops = [];
    for (const [id, d] of Object.entries(isObj(bundle.templates) ? bundle.templates : {})) if (SEG.test(id) && isObj(d) && U.checkShape(d)) tops.push({op: "set", col: "templates", id, data: d});
    for (let i = 0; i < tops.length; i += 500) store.applyOps(tops.slice(i, i + 500), {by: "import"});
    documents += tops.length;
    // вкладення: файл лежить у пакеті як data-URL (версія claude.ai) і записується на диск
    for (const [pid, pack] of imported) {
      for (const [fid, f] of Object.entries(isObj(pack.files) ? pack.files : {})) {
        const m = isObj(f) && typeof f.data === "string" ? /^data:([\w.+\/-]+);base64,([\s\S]*)$/.exec(f.data) : null;
        let ok = false;
        if (m) { try { ok = files.importFile(pid, fid, Buffer.from(m[2], "base64"), {name: f.name, type: m[1].toLowerCase(), node: f.node, at: f.at}); } catch (e) { ok = false; } }
        ok ? filesOk++ : filesBad++;
      }
    }
    for (const [pid] of imported) refreshMeta(pid, true);
    return {projects, skipped, replaced, droppedEdges, documents, files: filesOk, filesSkipped: filesBad};
  }

  /* ---------- допоміжне ---------- */
  const dec = s => { try { return decodeURIComponent(s); } catch (e) { throw httpErr(400, "Некоректний шлях"); } };
  function clientIp(req) {
    // за довіреним проксі береться ОСТАННІЙ елемент: його дописав наш проксі, лівіші елементи підробляє клієнт
    // і лише коли запит справді прийшов від проксі зі списку TRUST_PROXY: інакше X-Forwarded-For підробляє будь-хто
    if (req.headers["x-forwarded-for"] && fromProxy(req)) return String(req.headers["x-forwarded-for"]).split(",").pop().trim() || req.socket.remoteAddress || "-";
    return req.socket.remoteAddress || "-";
  }
  const isSecure = req => !!req.socket.encrypted || (req.headers["x-forwarded-proto"] === "https" && fromProxy(req)) || publicUrl.startsWith("https://");
  function meInfo(p) { return p ? {id: p.id, kind: p.kind, name: p.name, login: p.login || null, role: p.role, access: p.access === "all" ? "all" : [...p.access]} : null; }
  function requireAdmin(p) { if (!p || p.role !== "admin") throw httpErr(403, "Потрібні права адміністратора"); }
  function requireWrite(p, pid) { if (!p || (pid ? !auth.canWriteProject(p, pid, "write") : p.role === "viewer")) throw httpErr(403, "У вас доступ лише на перегляд"); }
  function sessionLogin(res, req, user) {
    const sid = auth.newSession(user.id);
    res.setHeader("Set-Cookie", auth.cookieHeader(sid, isSecure(req)));
  }
  /* Перший запуск без STUDIO_PASSWORD: адміністратора створює лише той, хто знає код налаштування з журналу сервера
     (або підключився напряму з цього комп'ютера). Інакше перший, хто відкрив сторінку в мережі, став би адміністратором */
  let setupToken = null;
  const getSetupToken = () => setupToken || (setupToken = String(env.SETUP_TOKEN || "") || crypto.randomBytes(9).toString("base64url"));
  const isLocal = req => { const a = String(req.socket.remoteAddress || ""); return (a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1") && !req.headers["x-forwarded-for"] && !req.headers.forwarded; };
  /** setup: true — форма створення адміністратора (локально); "token" — потрібен ще код налаштування; false — адміністратор уже є */
  const setupState = req => auth.hasUsers() ? false : isLocal(req) ? true : "token";
  const publicHealth = req => ({ok: true, studio: true, version: VERSION, setup: setupState(req), ai: ai.available(), oidc: oidc.enabled() ? {title: oidc.title} : null, wiki: auth.hostedInWiki === true});

  /* ---------- обробник ---------- */
  async function handle(req, res) {
    req.ip = clientIp(req);
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    let principal = null, status = 200;
    const sendJson = (s, body, h) => { status = s; send(res, s, body, h); };
    try {
      if (!p.startsWith("/api/") && p !== "/mcp") return serveStatic(req, res, p);
      const cookies = parseCookies(req.headers.cookie);
      // Cookie-authenticated: a session cookie and no Bearer header. A Basic header does not switch the check off,
      // because the wiki bridge falls back to the cookie for it (studio.ts).
      const cookieAuth = !/^Bearer\s/i.test(req.headers.authorization || "") && !!cookies[COOKIE];
      // CSRF, the rule of server/src/origin.ts: for cookie writes Origin (or Referer when Origin is absent) must name the Host.
      // A foreign or unparsable Origin is refused. With no Origin and no Referer, only Fetch Metadata can refuse it
      // (Sec-Fetch-Site cross-site or same-site). The wiki bridge is stricter and refuses it before this point (studio.ts).
      if (cookieAuth && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
        const hostOf = v => { try { return new URL(v).host; } catch (e) { return null; } };
        const src = req.headers.origin ?? req.headers.referer;
        const host = (req.headers["x-forwarded-host"] && fromProxy(req) && req.headers["x-forwarded-host"]) || req.headers.host;
        const site = req.headers["sec-fetch-site"];
        const refused = src === undefined ? site === "cross-site" || site === "same-site" : hostOf(String(src)) !== hostOf("http://" + String(host || ""));
        if (refused) return sendJson(403, {error: "Заборонено: запит з іншого сайту"});
      }
      if (p === "/api/health") return sendJson(200, publicHealth(req));
      if (p === "/api/docs") return void (status = 200, res.writeHead(200, {"Content-Type": "text/markdown; charset=utf-8"}), res.end(docsFor(req)));
      if (p === "/api/mcp-stdio.js" && req.method === "GET") { status = 200; res.writeHead(200, {"Content-Type": "text/javascript; charset=utf-8", "Content-Disposition": 'attachment; filename="mcp-stdio.js"', "X-Content-Type-Options": "nosniff"}); return res.end(fs.readFileSync(path.join(ROOT, "scripts", "mcp-stdio.js"))); }
      if ((p === "/mcp" || p === "/api/mcp") && req.method !== "POST") { status = 405; res.writeHead(405, {"Allow": "POST", "Content-Type": "application/json"}); return res.end(JSON.stringify({error: "MCP: використовуйте POST (Streamable HTTP без потоку)"})); }

      /* --- вхід --- */
      if (p === "/api/auth/setup" && req.method === "POST") {
        if (auth.hasUsers()) return sendJson(409, {error: "Адміністратора вже створено"});
        auth.checkLock(req.ip + "|setup");
        const b = await readJson(req) || {};
        if (!isLocal(req)) {
          const got = String(b.setupToken || req.headers["x-setup-token"] || "");
          if (!got || !U.safeEq(U.sha256(got), U.sha256(getSetupToken()))) { auth.fail(req.ip + "|setup"); throw httpErr(403, "Потрібен код налаштування: його надруковано в журналі сервера при запуску (або задайте STUDIO_PASSWORD чи SETUP_TOKEN у .env)", "setup_token"); }
        }
        const u = await auth.createUser({login: b.login, name: b.name, password: b.password, role: "admin", onlyIfEmpty: true});
        sessionLogin(res, req, u); audit(req, {kind: "user", id: u.id, name: u.name}, 200, {ev: "setup"});
        return sendJson(200, {ok: true});
      }
      if (p === "/api/auth/login" && req.method === "POST") {
        const b = await readJson(req) || {};
        try {
          const u = await auth.login(b.login || "", b.password || "", req.ip);
          sessionLogin(res, req, u); audit(req, {kind: "user", id: u.id, name: u.name}, 200, {ev: "login"});
          return sendJson(200, {ok: true});
        } catch (e) { audit(req, null, e.status || 500, {ev: "login-fail", login: String(b.login || "").slice(0, 40)}); throw e; }
      }
      if (p === "/api/auth/logout" && req.method === "POST") {
        if (cookies[COOKIE]) { auth.endSession(cookies[COOKIE]); hub.recheck(); }
        res.setHeader("Set-Cookie", auth.cookieHeader("", isSecure(req), true));
        return sendJson(200, {ok: true});
      }
      if (p === "/api/auth/oidc/start") {
        if (!auth.rateOk({kind: "oidc", id: req.ip, rate: 20}, req.ip)) throw httpErr(429, "Забагато спроб входу. Зачекайте хвилину");
        const bind = crypto.randomBytes(24).toString("base64url");
        res.setHeader("Set-Cookie", `studio_oidc=${bind}; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=600${isSecure(req) ? "; Secure" : ""}`);
        const to = await oidc.start(U.sha256(bind)).catch(e => { throw e.status ? e : httpErr(502, "Провайдер входу недоступний"); });
        status = 302; res.writeHead(302, {Location: to, "Cache-Control": "no-store"}); return res.end();
      }
      if (p === "/api/auth/oidc/callback") {
        try {
          if (url.searchParams.get("error")) throw httpErr(403, "Вхід скасовано: " + url.searchParams.get("error"));
          res.setHeader("Set-Cookie", `studio_oidc=; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=0${isSecure(req) ? "; Secure" : ""}`);
          const info = await oidc.callback(url.searchParams.get("code") || "", url.searchParams.get("state") || "", cookies.studio_oidc);
          let u = auth.findByLogin(info.email);
          if (u && u.provider !== "oidc") throw httpErr(403, "Обліковий запис із такою поштою уже існує і входить за паролем. Увійдіть паролем");
          // без обмеження домену новий користувач не отримує жодного проєкту, доки адміністратор не дасть доступ
          if (!u) u = await auth.createUser({login: info.email, name: info.name, role: oidc.role, provider: "oidc", access: oidc.domain ? "all" : []});
          if (u.disabled) throw httpErr(403, "Обліковий запис вимкнено");
          res.setHeader("Set-Cookie", [`studio_oidc=; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=0${isSecure(req) ? "; Secure" : ""}`, auth.cookieHeader(auth.newSession(u.id), isSecure(req))]);
          audit(req, {kind: "user", id: u.id, name: u.name}, 302, {ev: "oidc-login"});
          status = 302; res.writeHead(302, {Location: "/", "Cache-Control": "no-store"}); return res.end();
        } catch (e) {
          status = e.status || 500; audit(req, null, status, {ev: "oidc-fail"});
          res.writeHead(status, {"Content-Type": "text/html; charset=utf-8"});
          return res.end(`<meta charset="utf-8"><p style="font:16px system-ui;padding:32px">Не вдалося увійти: ${String(e.message).replace(/[<>&]/g, "")}. <a href="/">Повернутися</a></p>`);
        }
      }

      /* --- ідентифікація --- */
      principal = await auth.authenticate(req, cookies);
      req.principal = principal;
      // вкладка, відкрита під іншим обліковим записом (у сусідній вкладці увійшли під іншим), не повинна писати від його імені
      const expectUser = req.headers["x-studio-user"];
      if (expectUser && principal && principal.kind === "user" && expectUser !== principal.id && !["GET", "HEAD"].includes(req.method)) return sendJson(409, {error: "У цьому браузері вже ввійшли під іншим обліковим записом. Сторінку буде оновлено", code: "user_changed"});
      if (p === "/api/auth/me") return sendJson(200, {user: meInfo(principal), ...publicHealth(req)});
      if (!principal) return sendJson(401, {error: "Потрібна авторизація", setup: setupState(req)}, p === "/mcp" || p === "/api/mcp" ? {"WWW-Authenticate": 'Bearer realm="studio"'} : undefined);
      if (!auth.rateOk(principal, req.ip)) return sendJson(429, {error: "Забагато запитів. Зачекайте хвилину"}, {"Retry-After": "30"});
      const isMcp = p === "/mcp" || p === "/api/mcp";
      if (backups.restoring && !["GET", "HEAD"].includes(req.method) && !p.startsWith("/api/stream/")) return sendJson(503, {error: "Триває відновлення з резервної копії. Повторіть за хвилину", code: "restoring"}, {"Retry-After": "10"});
      if (principal.scope === "read" && !["GET", "HEAD"].includes(req.method) && !p.startsWith("/api/stream/") && !isMcp) return sendJson(403, {error: "Токен лише для читання"});

      /* --- MCP --- */
      if (isMcp) {
        let b; try { b = await readJson(req, 4 * 1024 * 1024); } catch (e) { return sendJson(e.status === 413 ? 413 : 400, {jsonrpc: "2.0", id: null, error: {code: e.status === 413 ? -32600 : -32700, message: e.status === 413 ? "Запит завеликий (до 4 МБ)" : "Некоректний JSON"}}); }
        const ac = new AbortController(); res.on("close", () => ac.abort()); // клієнт пішов — довге очікування знімається
        const [st, out] = await mcp.handle(principal, b, {protocolVersion: String(req.headers["mcp-protocol-version"] || ""), signal: ac.signal});
        if (!out) { status = st; res.writeHead(st); return res.end(); }
        return sendJson(st, out);
      }

      if (p === "/api/auth/password" && req.method === "POST") {
        if (principal.kind !== "user") throw httpErr(403, "Лише для користувачів");
        const b = await readJson(req) || {};
        const u = auth.db.users[principal.id];
        if (u.provider === "oidc") throw httpErr(400, "Пароль керується провайдером входу");
        try { await auth.login(u.login, b.old || "", req.ip); } catch (e) { throw e.status === 429 ? e : httpErr(403, "Поточний пароль невірний"); }
        await auth.updateUser(u.id, {password: b.new});
        hub.recheck(); sessionLogin(res, req, u);
        return sendJson(200, {ok: true});
      }
      if (p === "/api/auth/profile" && req.method === "PATCH") {
        if (principal.kind !== "user") throw httpErr(403, "Лише для користувачів");
        const b = await readJson(req) || {};
        await auth.updateUser(principal.id, {name: b.name});
        return sendJson(200, {ok: true});
      }
      if (p === "/api/users" && req.method === "GET") return sendJson(200, {users: auth.directory(principal)});

      /* --- реальний час --- */
      if (p === "/api/stream" && req.method === "GET") { status = 200; hub.connect(req, res, principal); return; }
      let m = p.match(/^\/api\/stream\/([a-f0-9]{16})\/(sub|room|presence)$/);
      if (m && req.method === "POST") {
        const b = await readJson(req) || {};
        if (m[2] === "sub") { const r = hub.subscribe(m[1], principal, String(b.col || ""), b.on !== false); return sendJson(200, r); }
        if (m[2] === "room") { hub.joinRoom(m[1], principal, String(b.room || "")); return sendJson(200, {ok: true}); }
        hub.setPresence(m[1], principal, b.state); return sendJson(200, {ok: true});
      }

      /* --- документи --- */
      if (p.startsWith("/api/db/")) {
        const parsed = parsePath(p.slice(8));
        if (!parsed) throw httpErr(400, "Некоректний шлях");
        if (req.method === "GET") {
          if (!auth.can(principal, "read", parsed.col, parsed.id)) throw httpErr(403, "Немає доступу");
          if (parsed.col === "projects") parsed.id ? flushMeta(parsed.id) : flushAllMeta();
          if (!parsed.id) {
            let docs = store.list(parsed.col);
            if (parsed.col === "projects") docs = docs.filter(d => auth.hasAccess(principal, d.id));
            if (parsed.col === "templates") docs = docs.filter(d => auth.templateVisible(principal, d.data));
            return sendJson(200, {docs, seq: store.seq});
          }
          const d = store.get(parsed.col, parsed.id);
          return d && (parsed.col !== "templates" || auth.templateVisible(principal, d)) ? sendJson(200, {id: parsed.id, data: d, seq: store.seq}) : sendJson(404, {error: "Документ не знайдено"});
        }
        if (!parsed.id) throw httpErr(405, "Змінювати можна лише документи");
        const opName = {PUT: "set", PATCH: "update", DELETE: "delete"}[req.method];
        if (!opName) throw httpErr(405, "Метод не підтримується");
        const body = opName === "delete" ? null : await readJson(req);
        if (opName === "update" && !store.get(parsed.col, parsed.id)) throw httpErr(404, "Документ не існує: використайте PUT");
        const one = [{op: opName, path: p.slice(8), data: body}];
        applyOps(principal, one, expectRevs(req, null, one));
        return opName === "delete" ? sendJson(204) : sendJson(200, {ok: true, seq: store.seq});
      }
      if (p === "/api/batch" && req.method === "POST") {
        const b = await readJson(req, 16 * 1024 * 1024);
        if (!b || !Array.isArray(b.ops) || b.ops.length > 500) throw httpErr(400, "Очікується {ops:[…]} (до 500 операцій)");
        const pids = expectRevs(req, b, b.ops);
        if (b.dryRun) return sendJson(200, dryRunOps(principal, b.ops, pids));
        const r = applyOps(principal, b.ops, pids, typeof b.summary === "string" ? b.summary : "", b.skipMissing === true);
        return sendJson(200, {ok: true, ...r, seq: store.seq, revs: Object.fromEntries(pids.map(pid => [pid, store.revOf(pid)]))});
      }

      /* --- зручне API проєктів (для агентів) --- */
      if (p === "/api/projects" && req.method === "GET") return sendJson(200, {projects: listProjects(principal)});
      if (p === "/api/projects" && req.method === "POST") {
        const b = await readJson(req, 16 * 1024 * 1024) || {};
        const {id: pid} = createProject(principal, b);
        if (typeof b.text === "string" && b.text.trim()) { try { agent.writeText(principal, pid, {text: b.text, layout: true, summary: "Початкова схема"}); } catch (e) { dropNewProject(pid); throw e; } }
        if (b.nodes || b.edges) { try { importInto(pid, b, false, principal); } catch (e) { dropNewProject(pid); throw e; } }
        return sendJson(201, {id: pid, url: (publicUrl || "") + "/#p-" + pid});
      }
      m = p.match(/^\/api\/projects\/([^/]+)\/(text|actions|validate|changes|find|changesets|proposals)(?:\/([^/]+)(?:\/(revert|accept|reject))?)?$/);
      if (m) {
        const pid = dec(m[1]), what = m[2], sub = m[3] ? dec(m[3]) : null, act = m[4];
        const qs = k => url.searchParams.get(k);
        const flag = k => ["1", "true", "yes"].includes(String(qs(k) || "").toLowerCase());
        const etag = () => ({"ETag": `"${store.revOf(pid)}"`});
        if (what === "text" && req.method === "GET") {
          const r = agent.read(principal, pid, {format: qs("format") === "mermaid" ? "mermaid" : "text", sheet: qs("sheet"), positions: flag("positions")});
          status = 200; res.writeHead(200, {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...etag()}); return res.end(r.text);
        }
        if (what === "text" && (req.method === "PUT" || req.method === "POST")) {
          const text = (await readBody(req, 4 * 1024 * 1024)).toString("utf8");
          const r = agent.writeText(principal, pid, {text, format: qs("format"), mode: qs("mode"), sheet: qs("sheet"), layout: flag("layout"), dryRun: flag("dryRun"), propose: flag("propose"), summary: qs("summary"), expectRev: req.headers["if-match"] || qs("expectRev") || undefined});
          return sendJson(200, r, etag());
        }
        if (what === "actions" && req.method === "POST") {
          const b = await readJson(req, 4 * 1024 * 1024) || {};
          const r = agent.edit(principal, pid, {actions: b.actions, sheet: b.sheet, dryRun: !!b.dryRun, propose: !!b.propose, summary: b.summary, expectRev: b.expectRev ?? req.headers["if-match"]});
          return sendJson(200, r, etag());
        }
        if (what === "validate" && req.method === "GET") return sendJson(200, agent.check(principal, pid, qs("sheet"), {limit: qs("limit"), code: qs("code"), level: qs("level")}), etag());
        if (what === "find" && req.method === "GET") return sendJson(200, {nodes: agent.find(principal, pid, qs("q"))});
        if (what === "changes" && req.method === "GET") {
          agent.need(principal, pid, false);
          const since = +qs("since") || 0, wait = Math.max(0, Math.min(25, +qs("wait") || 0));
          if (wait) { const ac = new AbortController(); res.on("close", () => ac.abort()); await agent.waitChange(pid, since, wait * 1000, ac.signal, principal); }
          return sendJson(200, agent.changes(principal, pid, since, qs("limit")));
        }
        if (what === "changesets" && req.method === "GET" && !sub) return sendJson(200, {changesets: agent.listChangesets(principal, pid, Math.min(200, +qs("limit") || 50))});
        if (what === "changesets" && sub && act === "revert" && req.method === "POST") { const b = await readJson(req) || {}; return sendJson(200, agent.revert(principal, pid, sub, {force: !!b.force})); }
        if (what === "proposals" && req.method === "GET" && !sub) return sendJson(200, {proposals: agent.listProposals(principal, pid, {all: flag("all")})});
        if (what === "proposals" && sub && (act === "accept" || act === "reject") && req.method === "POST") {
          if (principal.kind === "token") throw httpErr(403, "Пропозиції погоджують люди, а не токени");
          const b = await readJson(req) || {};
          return sendJson(200, agent.decide(principal, pid, sub, act === "accept", {force: !!b.force}));
        }
        throw httpErr(405, "Метод не підтримується");
      }
      m = p.match(/^\/api\/projects\/([^/]+)(\/export|\/import)?$/);
      if (m) {
        const pid = dec(m[1]);
        if (!SEG.test(pid)) throw httpErr(400, "Некоректний id");
        if (!auth.hasAccess(principal, pid)) throw httpErr(403, "Немає доступу до проєкту");
        if (req.method === "GET" && (!m[2] || m[2] === "/export")) return sendJson(200, projectExport(pid), {"ETag": `"${store.revOf(pid)}"`});
        if (req.method === "POST" && m[2] === "/import") {
          requireWrite(principal, pid);
          if (!store.get("projects", pid)) throw httpErr(404, "Проєкт не знайдено");
          const b = await readJson(req, 16 * 1024 * 1024) || {};
          return sendJson(200, {ok: true, ...importInto(pid, b, b.mode !== "merge", principal)});
        }
      }

      /* --- вкладення --- */
      m = p.match(/^\/api\/files\/([^/]+)(?:\/([^/]+))?$/);
      if (m) {
        const pid = dec(m[1]);
        if (!SEG.test(pid) || !auth.hasAccess(principal, pid)) throw httpErr(403, "Немає доступу до проєкту");
        if (req.method === "POST" && !m[2]) {
          requireWrite(principal, pid);
          const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
          const buf = await readBody(req, MAX_FILE + 1024);
          if (opts.scanFile) await opts.scanFile(buf);
          const meta = await files.save(pid, buf, {name: url.searchParams.get("name"), type, node: url.searchParams.get("node"), by: principal.id});
          return sendJson(201, meta);
        }
        if (req.method === "GET" && m[2]) {
          const f = files.read(pid, dec(m[2]));
          status = 200;
          const fname = encodeURIComponent(f.meta.name).replace(/['()]/g, escape);
          const h = {"Content-Type": f.meta.type, "Content-Length": f.meta.size, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Disposition": `${f.inline ? "inline" : "attachment"}; filename*=UTF-8''${fname}`};
          /* CSP для кожного вкладення, не лише зображень: нічого не виконується і не вбудовується (PDF, TXT тощо теж іде через це) */
          h["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
          res.writeHead(200, h); pipeline(f.stream(), res, () => {}); return;
        }
        if (req.method === "DELETE" && m[2]) {
          requireWrite(principal, pid);
          files.remove(pid, dec(m[2])); return sendJson(204);
        }
      }

      /* --- ІІ --- */
      if (p === "/api/ai" && req.method === "POST") {
        requireWrite(principal);
        if (principal.kind !== "user") throw httpErr(403, "Помічник ІІ доступний лише користувачам, не токенам");
        const b = await readJson(req) || {};
        // старі клієнти не передають task: JSON-відповідь — це схема з тексту, інакше — аналіз схеми
        const taskName = b.task === undefined ? (b.json ? "text-to-diagram" : "check") : String(b.task);
        const task = Object.hasOwn(AI_TASKS, taskName) ? AI_TASKS[taskName] : null;
        if (!task) throw httpErr(400, "Невідоме завдання помічника. Можливі: " + Object.keys(AI_TASKS).join(", "));
        if (!ai.available()) return sendJson(501, {error: "Помічник ІІ не налаштований на сервері (ANTHROPIC_API_KEY)", code: "ai_not_configured"});
        if (!auth.rateOk({kind: "ai", id: principal.id, rate: 12}, req.ip)) return sendJson(429, {error: "Забагато запитів до помічника. Зачекайте хвилину"});
        const day = new Date().toISOString().slice(0, 10), mid = "ai-" + day, usage = store.get("meta", mid) || {total: 0, users: {}};
        if ((usage.users[principal.id] || 0) >= aiUserLimit || usage.total >= aiTotalLimit) return sendJson(429, {error: "Денний ліміт AI вичерпано", code: "ai_budget"});
        const r = await ai.complete({input: b.input, json: task.json, system: task.system, maxTokens: task.maxTokens});
        const used = Math.max(0, +r.usage || 0), cur = store.get("meta", mid) || {total: 0, users: {}};
        store.set("meta", mid, {total: (cur.total || 0) + used, users: {...cur.users, [principal.id]: (cur.users[principal.id] || 0) + used}, at: now()}, {by: "system"});
        delete r.usage;
        return sendJson(200, r);
      }

      /* --- адміністрування --- */
      if (p.startsWith("/api/admin/")) {
        requireAdmin(principal);
        if (principal.kind !== "user") throw httpErr(403, "Адміністрування доступне лише користувачам, не токенам");
        const sub = p.slice(11);
        if (sub === "settings" && req.method === "GET") {
          return sendJson(200, {version: VERSION, publicUrl: publicUrl || null, ai: ai.status(), digest: digest.status(), backup: backups.status(), oidc: {enabled: oidc.enabled(), title: oidc.title, domain: oidc.domain || null, role: oidc.role}, users: auth.listUsers().length, projects: store.list("projects").length, secure: isSecure(req)});
        }
        if (sub === "users" && req.method === "GET") return sendJson(200, {users: auth.listUsers(), projects: store.list("projects").map(d => ({id: d.id, name: d.data.name}))});
        if (sub === "users" && req.method === "POST") {
          const b = await readJson(req) || {};
          const u = await auth.createUser({login: b.login, name: b.name, password: b.password, role: b.role || "editor", access: b.access});
          return sendJson(201, auth.publicUser(u));
        }
        let mm = sub.match(/^users\/([^/]+)$/);
        if (mm && req.method === "PATCH") { const u = await auth.updateUser(mm[1], await readJson(req) || {}); hub.recheck(); return sendJson(200, auth.publicUser(u)); }
        if (mm && req.method === "DELETE") { if (mm[1] === principal.id) throw httpErr(409, "Не можна видалити самого себе"); auth.deleteUser(mm[1]); hub.recheck(); return sendJson(204); }
        if (sub === "tokens" && req.method === "GET") return sendJson(200, {tokens: auth.listTokens()});
        if (sub === "tokens" && req.method === "POST") {
          const b = await readJson(req) || {};
          return sendJson(201, auth.createToken({name: b.name, scope: b.scope, projects: b.projects, expiresAt: b.expiresAt, rate: b.rate, createdBy: principal.name}));
        }
        mm = sub.match(/^tokens\/([^/]+)$/);
        if (mm && req.method === "DELETE") { auth.deleteToken(mm[1]); hub.recheck(); return sendJson(204); }
        if (sub === "audit" && req.method === "GET") return sendJson(200, {entries: readAudit(Math.min(1000, +url.searchParams.get("limit") || 200))});
        if (sub === "backups" && req.method === "GET") return sendJson(200, backups.status());
        if (sub === "backups" && req.method === "POST") return sendJson(200, await backups.run("manual"));
        mm = sub.match(/^backups\/(studio-[\w.\-]+\.json\.gz)$/);
        if (mm && req.method === "GET") {
          const f = backups.pathOf(mm[1]); status = 200;
          res.writeHead(200, {"Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="${mm[1]}"`, "Cache-Control": "no-store"});
          pipeline(fs.createReadStream(f), res, () => {}); return;
        }
        if (sub === "restore" && req.method === "POST") {
          const buf = await readBody(req, 256 * 1024 * 1024);
          let bundle; try { bundle = JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? require("zlib").gunzipSync(buf, {maxOutputLength: 512 * 1024 * 1024}) : buf).toString("utf8")); } catch (e) { throw httpErr(400, "Не вдалося прочитати файл копії"); }
          await backups.restore(bundle);
          return sendJson(200, {ok: true});
        }
        if (sub === "webhooks" && req.method === "GET") return sendJson(200, {webhooks: webhooks.list(), events: require("./lib/webhooks").EVENTS});
        if (sub === "webhooks" && req.method === "POST") return sendJson(201, webhooks.create(await readJson(req) || {}));
        mm = sub.match(/^webhooks\/([^/]+)(\/test)?$/);
        if (mm && mm[2] && req.method === "POST") return sendJson(200, await webhooks.test(mm[1]));
        if (mm && !mm[2] && req.method === "PATCH") return sendJson(200, webhooks.update(mm[1], await readJson(req) || {}));
        if (mm && !mm[2] && req.method === "DELETE") { webhooks.remove(mm[1]); return sendJson(204); }
        if (sub === "digest" && req.method === "GET") return sendJson(200, {...digest.status(), preview: digest.preview().text});
        if (sub === "digest" && req.method === "PATCH") return sendJson(200, digest.update(await readJson(req) || {}));
        if (sub === "digest/send" && req.method === "POST") return sendJson(200, await digest.send());
        if (sub === "import" && req.method === "POST") {
          const b = await readJson(req, 128 * 1024 * 1024);
          return sendJson(200, importBundle(b, url.searchParams.get("mode") === "overwrite" ? "overwrite" : "skip"));
        }
        if (sub === "export" && req.method === "GET") {
          // потоком: проєкт за проєктом, документи як є (без розбору), з паузами — експорт великої бази не зупиняє сервер
          flushAllMeta();
          const obj = rows => "{" + rows.map(([id, j]) => JSON.stringify(id) + ":" + j).join(",") + "}";
          async function* chunks() {
            yield `{"kind":"studio-export","version":2,"createdAt":${JSON.stringify(new Date().toISOString())},"projects":{`;
            let first = true;
            for (const [pid, pj] of store.rawRows("projects")) {
              let s = (first ? "" : ",") + JSON.stringify(pid) + ':{"project":' + pj; first = false;
              for (const k of ["nodes", "edges", "comments", "versions", "verdata", "votes", "log", "logring"]) s += "," + JSON.stringify(k) + ":" + obj(store.rawRows(`projects/${pid}/${k}`));
              yield s + "}";
              await new Promise(r => setImmediate(r));
            }
            yield `},"templates":${obj(store.rawRows("templates"))}}`;
          }
          const gz = U.accepts(req, "gzip");
          status = 200;
          res.writeHead(200, {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...(gz ? {"Content-Encoding": "gzip", "Vary": "Accept-Encoding"} : {})});
          const src = require("stream").Readable.from(chunks(), {objectMode: false});
          if (gz) pipeline(src, zlib.createGzip({level: 6}), res, () => {}); else pipeline(src, res, () => {});
          return;
        }
      }
      return sendJson(404, {error: "Невідомий маршрут API. Документація: GET /api/docs"});
    } catch (e) {
      const s = e.status || 500;
      if (!res.headersSent) sendJson(s, {error: e.status ? e.message : "Внутрішня помилка сервера", ...(e.status && e.code ? {code: e.code} : {}), ...(e.status && e.extra ? e.extra : {})});
      else res.end();
      if (!e.status) log.error("[studio]", e);
    } finally {
      if (req.method !== "GET" && req.method !== "HEAD" && (p.startsWith("/api/") || p === "/mcp") && !p.startsWith("/api/stream") && !p.startsWith("/api/auth/")) audit(req, principal, status);
    }
  }

  function serveStatic(req, res, urlPath) {
    let rel;
    try { rel = decodeURIComponent(urlPath); } catch (e) { return send(res, 400, {error: "Некоректний шлях"}); }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, {error: "Метод не підтримується"});
    if (rel === "/" || rel === "" || rel === "/index.html" || !path.extname(rel)) {
      if (env.NODE_ENV !== "production") loadIndex();
      const h = {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY", "ETag": idxEtag, "Vary": "Accept-Encoding"};
      if (csp) h["Content-Security-Policy"] = csp;
      const inm = String(req.headers["if-none-match"] || "");
      if (inm && inm.split(",").some(t => t.trim().replace(/^W\//, "") === idxEtag)) { res.writeHead(304, h); return res.end(); }
      const body = idxBr && U.accepts(req, "br") ? (h["Content-Encoding"] = "br", idxBr) : U.accepts(req, "gzip") ? (h["Content-Encoding"] = "gzip", idxGz) : indexHtml;
      h["Content-Length"] = body.length;
      res.writeHead(200, h); return res.end(req.method === "HEAD" ? undefined : body);
    }
    const file = path.normalize(path.join(publicDir, rel));
    if (!file.startsWith(publicDir + path.sep)) return send(res, 403, {error: "Заборонено"});
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, {error: "Не знайдено"});
      const h = {"Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": rel.startsWith("/vendor/") ? "public, max-age=604800" : "no-cache", "X-Content-Type-Options": "nosniff"};
      const gz = [".js", ".css", ".json", ".svg", ".webmanifest", ".md"].includes(path.extname(file)) && st.size > 1024 && U.accepts(req, "gzip");
      if (gz) { h["Content-Encoding"] = "gzip"; h["Vary"] = "Accept-Encoding"; } else h["Content-Length"] = st.size;
      res.writeHead(200, h);
      if (req.method === "HEAD") return res.end();
      if (gz) pipeline(fs.createReadStream(file), zlib.createGzip({level: 6}), res, () => {}); else pipeline(fs.createReadStream(file), res, () => {});
    });
  }

  const server = http.createServer((req, res) => { handle(req, res); });
  server.headersTimeout = 30000;
  server.requestTimeout = 15 * 60e3; // час на отримання ВСЬОГО запиту (потоки SSE цього не стосується: їхній запит малий)
  server.maxConnections = +(env.MAX_CONNECTIONS || 2000);

  async function init() {
    if (!auth.hasUsers() && env.STUDIO_PASSWORD) {
      await auth.createUser({login: env.STUDIO_USER || "studio", name: env.STUDIO_NAME || "Адміністратор", password: env.STUDIO_PASSWORD, role: "admin"});
      log.log(`[studio] Створено адміністратора «${env.STUDIO_USER || "studio"}» зі змінних середовища`);
    }
    if (!opts.wikiManaged && !auth.hasUsers()) log.log(`[studio] Адміністратора ще немає. Код налаштування для форми першого входу: ${getSetupToken()}`);
    backups.start(); digest.start();
  }
  function close() {
    return new Promise(resolve => {
      try { flushAllMeta(); } catch (e) { /* ignore */ }
      backups.stop(); digest.stop(); hub.close(); webhooks.close();
      auth.saveNow(); store.close();
      if (server.listening) server.close(() => resolve()); else resolve();
      server.closeAllConnections && server.closeAllConnections();
    });
  }
  // Ends what a host's shutdown would wait for, without closing the store: open change streams close (hub.close), and
  // long polls answer now. Used when the host (the wiki) stops: its http server waits for every open request.
  function endStreams() {
    hub.close();
    store.endWaits();
  }

  return {server, store, auth, hub, files, ai, backups, digest, oidc, webhooks, agent, mcp, init, close, endStreams, VERSION, importBundle, getSetupToken};
}

module.exports = {createApp, VERSION};
