"use strict";
const crypto = require("crypto");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const net = require("net");

const SEG = /^(?!\.\.?$)(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_\-.~:@+]{1,200}$/;

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const httpErr = (status, message, code) => new HttpError(status, message, code);

/** "a/b/c" -> {col:"a/b", id:"c"}; "a/b" -> {col:"a", id:"b"}; непарна кількість сегментів = колекція */
function parsePath(p) {
  let segs;
  p = String(p);
  try { segs = p.split("/").filter(Boolean); if (p.includes("%")) segs = segs.map(decodeURIComponent); } catch (e) { return null; }
  if (!segs.length || segs.length > 16 || !segs.every(s => SEG.test(s))) return null;
  if (segs.length % 2 === 1) return {col: segs.join("/"), id: null, segs};
  return {col: segs.slice(0, -1).join("/"), id: segs[segs.length - 1], segs};
}
/** До якого проєкту належить колекція/документ (або null) */
function projectOf(col, id) {
  const m = /^projects\/([^/]+)(?:\/|$)/.exec(col);
  if (m) return m[1];
  if (col === "projects" && id) return id;
  return null;
}

const isObj = v => v && typeof v === "object" && !Array.isArray(v);
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const now = () => Date.now();
const uid = (p, n = 6) => p + crypto.randomBytes(n).toString("hex");
const sha256 = s => crypto.createHash("sha256").update(s).digest("hex");
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Рекурсивне злиття (як db.update у claude.ai) + підтримка {__delete__:true} */
/** Без рекурсії: вкладеність ≤ 24 і ≤ 5000 ключів в одному об'єкті. Інакше глибокий JSON валить сервер переповненням стека (500) */
const MAX_DEPTH = 24, MAX_KEYS = 5000;
function checkShape(v) {
  const stack = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x === null || typeof x !== "object") continue;
    if (d > MAX_DEPTH) throw httpErr(400, "Документ занадто вкладений", "too_deep");
    const vals = Array.isArray(x) ? x : Object.values(x);
    if (vals.length > MAX_KEYS) throw httpErr(400, "Документ занадто вкладений", "too_deep");
    for (const y of vals) if (y !== null && typeof y === "object") stack.push([y, d + 1]);
  }
  return v;
}
function mergeDeep(base, patch) {
  const out = isObj(base) ? {...base} : {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === "__proto__") continue;
    if (isObj(v) && v.__delete__ === true) delete out[k];
    else if (isObj(v) && isObj(out[k])) out[k] = mergeDeep(out[k], v);
    else out[k] = isObj(v) ? stripDeletes(v) : v;
  }
  return out;
}
function stripDeletes(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "__proto__" || (isObj(v) && v.__delete__ === true)) continue;
    out[k] = isObj(v) ? stripDeletes(v) : v;
  }
  return out;
}

/** Стабільний колір користувача з id */
const COLORS = ["#2f5fb3", "#0f766e", "#c2410c", "#7c5a2e", "#6c4fd6", "#b42318", "#4d7c0f", "#0e7490", "#a21caf", "#b45309"];
const colorOf = id => COLORS[parseInt(sha256(String(id)).slice(0, 6), 16) % COLORS.length];

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, over = false, idle = null; const chunks = [];
    // повільне або «зависле» тіло запиту обриваємо: 60 с без жодного байта
    const arm = () => { clearTimeout(idle); idle = setTimeout(() => { reject(httpErr(408, "Час очікування тіла запиту вичерпано")); req.destroy(); }, 60000); };
    arm();
    req.on("data", c => {
      arm(); size += c.length;
      if (over) return;
      if (size > limit) { over = true; chunks.length = 0; reject(httpErr(413, "Запит завеликий")); } else chunks.push(c); // решту читаємо й відкидаємо, щоб клієнт отримав 413
    });
    req.on("end", () => { clearTimeout(idle); if (!over) resolve(Buffer.concat(chunks)); });
    req.on("error", e => { clearTimeout(idle); reject(e); });
    req.on("close", () => clearTimeout(idle));
  });
}
async function readJson(req, limit = 2 * 1024 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return null;
  try { return JSON.parse(buf.toString("utf8")); } catch (e) { throw httpErr(400, "Тіло запиту не є коректним JSON"); }
}

/** Атомарний запис JSON-файлу стану: тимчасовий файл + fsync, попередня версія — у .bak, перейменування, fsync каталогу.
    Обрив живлення посеред запису лишає або стару, або нову версію, але не порожній файл */
function writeJsonAtomic(file, obj, mode = 0o600) {
  const tmp = file + ".tmp", data = typeof obj === "string" ? obj : JSON.stringify(obj);
  const fd = fs.openSync(tmp, "w", mode);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { if (fs.statSync(file).size > 0) fs.copyFileSync(file, file + ".bak"); } catch (e) { /* файлу ще немає */ }
  fs.renameSync(tmp, file);
  try { const d = fs.openSync(path.dirname(file), "r"); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch (e) { /* не всі ФС дозволяють */ }
}
/** Прочитати JSON-файл стану: немає — {data: fallback}; зіпсований — відкладається як .corrupt-<час> (не перезаписується),
    дані беруться з .bak ({data, restored: true}), а якщо й там нічого — {data: fallback, corrupt: true} */
function readJsonSafe(file, fallback) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return {data: fallback}; throw e; }
  try { return {data: JSON.parse(raw)}; } catch (e) { /* зіпсований */ }
  const bad = file + ".corrupt-" + new Date().toISOString().replace(/[:.]/g, "-");
  try { fs.renameSync(file, bad); } catch (e) { /* ignore */ }
  try { return {data: JSON.parse(fs.readFileSync(file + ".bak", "utf8")), restored: true, corruptFile: bad}; } catch (e) { /* немає копії */ }
  return {data: fallback, corrupt: true, corruptFile: bad};
}
/** Вільне місце на диску з каталогом (байти) або Infinity, якщо дізнатися не вдалося */
function freeBytes(dir) { try { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } catch (e) { return Infinity; } }
/** Чи приймає клієнт стиснення (gzip/br) — за заголовком Accept-Encoding; q=0 означає «ні» */
function accepts(req, enc) {
  const h = String((req && req.headers && req.headers["accept-encoding"]) || "").toLowerCase();
  return h.split(",").some(p => { const [n, ...prm] = p.trim().split(";"); return (n === enc || (n === "*" && enc !== "identity")) && !prm.some(x => /^\s*q=0(\.0*)?\s*$/.test(x)); });
}
const GZIP_MIN = 1024, GZIP_SYNC_MAX = 64 * 1024;
function send(res, status, body, headers) {
  const h = {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers};
  const text = body === undefined || status === 204 ? "" : JSON.stringify(body);
  const req = res.req;
  // JSON понад 1 КБ стискаємо (5000 блоків — 1,2 МБ → ~50 КБ); великі відповіді — асинхронно, щоб не блокувати сервер
  if (text.length > GZIP_MIN && req && req.method !== "HEAD" && !/event-stream/.test(h["Content-Type"]) && accepts(req, "gzip")) {
    const buf = Buffer.from(text);
    h["Content-Encoding"] = "gzip"; h["Vary"] = "Accept-Encoding";
    if (buf.length <= GZIP_SYNC_MAX) { const z = zlib.gzipSync(buf, {level: 5}); h["Content-Length"] = z.length; res.writeHead(status, h); return res.end(z); }
    res.writeHead(status, h); // заголовки — одразу: повторна відповідь з обробника помилок неможлива
    zlib.gzip(buf, {level: 5}, (err, z) => { if (err) return res.destroy(err); res.end(z); });
    return;
  }
  res.writeHead(status, h);
  res.end(text);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) { const raw = part.slice(i + 1).trim(); let v = raw; try { v = decodeURIComponent(raw); } catch (e) { /* лишаємо як є */ } out[part.slice(0, i).trim()] = v; }
  }
  return out;
}

/** TRUST_PROXY → net.BlockList довірених проксі або null. «1»/«true» — псевдонім для 127.0.0.1, ::1 (і ::ffff:127.0.0.1) */
function parseTrust(v) {
  const items = String(v || "").split(",").map(s => s.trim()).filter(s => s && s !== "0" && s !== "false");
  if (!items.length) return null;
  const bl = new net.BlockList();
  for (const it of items) {
    if (it === "1" || it === "true") { bl.addAddress("127.0.0.1", "ipv4"); bl.addAddress("::1", "ipv6"); continue; }
    const [a, bits] = it.split("/"), fam = net.isIP(a);
    if (!fam) throw new Error(`TRUST_PROXY: «${it}» — не IP-адреса і не підмережа (приклад: 127.0.0.1,172.17.0.1 або 172.16.0.0/12)`);
    const type = fam === 6 ? "ipv6" : "ipv4";
    if (bits !== undefined) bl.addSubnet(a, +bits, type); else bl.addAddress(a, type);
  }
  return bl;
}

/** Чи з’єднання прийшло від проксі зі списку parseTrust (IPv4 у вигляді ::ffff:… теж) */
function isTrusted(trusted, address) {
  const a = String(address || "").replace(/^::ffff:(?=\d+\.)/, ""), fam = net.isIP(a);
  return !!trusted && !!fam && trusted.check(a, fam === 6 ? "ipv6" : "ipv4");
}

module.exports = {SEG, parseTrust, isTrusted, HttpError, httpErr, parsePath, projectOf, isObj, clone, checkShape, now, uid, sha256, safeEq, mergeDeep, colorOf, readBody, readJson, send, accepts, freeBytes, writeJsonAtomic, readJsonSafe, parseCookies};
