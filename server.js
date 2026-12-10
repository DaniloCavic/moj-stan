// Moj stan – server za Railway: aplikacija + baza podataka sa šifrom (bez dodatnih paketa)
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PASSWORD = process.env.APP_PASSWORD || "";
const VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH || "";
const DATA_DIR = process.env.DATA_DIR || VOLUME || path.join(ROOT, "data");
const DB_FILE = path.join(DATA_DIR, "baza.json");
const BACKUP_DIR = path.join(DATA_DIR, "kopije");
const PERSISTENT = Boolean(VOLUME || process.env.DATA_DIR);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
};
const PUBLIC = new Set(["index.html", "sw.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png"]);

// ---------- baza ----------
fs.mkdirSync(BACKUP_DIR, { recursive: true });
let db = { rev: 0, meta: { currency: "RSD" }, entries: {} };
try {
  const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  db = { rev: raw.rev || 0, meta: raw.meta || db.meta, entries: raw.entries || {} };
  console.log("Baza učitana:", Object.keys(db.entries).length, "unosa");
} catch (e) {
  console.log("Nova, prazna baza u", DB_FILE);
}
// jednokratno: kategorija "Noćenja" se sada zove "Izdavanje"
{
  let n = 0;
  for (const e of Object.values(db.entries)) if (e.category === "Noćenja") { e.category = "Izdavanje"; n++; }
  if (n) { save(); console.log("Preimenovano u Izdavanje:", n, "unosa"); }
}
if (!PERSISTENT) console.log("UPOZORENJE: nema Railway Volume-a – podaci će se izgubiti pri novom deploy-u.");
if (!PASSWORD) console.log("UPOZORENJE: APP_PASSWORD nije postavljen – aplikacija neće pustiti nikoga da uđe.");

function save() {
  db.rev++;
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
  // jedna dnevna kopija, čuva se poslednjih 60
  const day = new Date().toISOString().slice(0, 10);
  const bk = path.join(BACKUP_DIR, "baza-" + day + ".json");
  try {
    fs.copyFileSync(DB_FILE, bk);
    const old = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith("baza-")).sort();
    old.slice(0, Math.max(0, old.length - 60)).forEach(f => fs.unlinkSync(path.join(BACKUP_DIR, f)));
  } catch (e) {}
}

const DATE = /^\d{4}-\d\d-\d\d$/;
function clean(v) {
  if (!v || typeof v !== "object") return null;
  const id = String(v.id || "").slice(0, 64);
  const amount = Math.round((+v.amount || 0) * 100) / 100;
  const date = String(v.date || "").slice(0, 10);
  if (!/^[\w.:-]+$/.test(id) || !(amount > 0) || amount > 1e9 || !DATE.test(date)) return null;
  return {
    id,
    type: v.type === "prihod" ? "prihod" : "trosak",
    amount,
    date,
    category: String(v.category || "Ostalo").slice(0, 60).replace(/^Noćenja$/, "Izdavanje"),
    note: String(v.note || "").slice(0, 500),
    created: +v.created || Date.now(),
  };
}
const snapshot = () => ({ rev: db.rev, meta: db.meta, persistent: PERSISTENT, entries: Object.values(db.entries) });

// ---------- šifra ----------
const SECRET = crypto.createHash("sha256").update("moj-stan:" + PASSWORD).digest();
const tokenFor = () => crypto.createHmac("sha256", SECRET).update("pristup").digest("hex");
function sameText(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const authed = req => PASSWORD && sameText((req.headers.authorization || "").replace(/^Bearer /, ""), tokenFor());
const attempts = new Map(); // ip -> [count, since]
function tooMany(ip) {
  const now = Date.now(), a = attempts.get(ip) || [0, now];
  if (now - a[1] > 15 * 60e3) { a[0] = 0; a[1] = now; }
  a[0]++; attempts.set(ip, a);
  return a[0] > 10;
}

// ---------- HTTP ----------
function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((ok, bad) => {
    let size = 0, chunks = [];
    req.on("data", c => { size += c.length; if (size > 8e6) { bad(new Error("prevelik")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { ok(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { bad(e); } });
    req.on("error", bad);
  });
}

async function api(req, res, url) {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  if (url === "/api/login" && req.method === "POST") {
    if (!PASSWORD) return send(res, 503, { error: "Šifra nije podešena na serveru (APP_PASSWORD)." });
    if (tooMany(ip)) return send(res, 429, { error: "Previše pokušaja. Probaj ponovo za 15 minuta." });
    const b = await body(req);
    if (!sameText(b.password || "", PASSWORD)) return send(res, 401, { error: "Pogrešna šifra." });
    attempts.delete(ip);
    return send(res, 200, { token: tokenFor() });
  }
  if (!authed(req)) return send(res, 401, { error: "Prijavi se ponovo." });

  if (url === "/api/data" && req.method === "GET") return send(res, 200, snapshot());

  if (url === "/api/entries" && req.method === "POST") {
    const e = clean(await body(req));
    if (!e) return send(res, 400, { error: "Neispravan unos." });
    db.entries[e.id] = e; save();
    return send(res, 200, snapshot());
  }
  const m = url.match(/^\/api\/entries\/([\w.:-]+)$/);
  if (m && req.method === "DELETE") {
    delete db.entries[m[1]]; save();
    return send(res, 200, snapshot());
  }
  if (url === "/api/meta" && req.method === "PUT") {
    const b = await body(req);
    if (b.currency === "RSD" || b.currency === "EUR") db.meta.currency = b.currency;
    if (+b.lastBackup) db.meta.lastBackup = +b.lastBackup;
    save();
    return send(res, 200, snapshot());
  }
  // uvoz: dodaje nove i menja one sa istim id-jem; ništa ne briše
  if (url === "/api/import" && req.method === "POST") {
    const b = await body(req);
    const list = Array.isArray(b.entries) ? b.entries : [];
    let added = 0, updated = 0, skipped = 0;
    for (const raw of list) {
      const e = clean(raw);
      if (!e) { skipped++; continue; }
      if (db.entries[e.id]) updated++; else added++;
      db.entries[e.id] = e;
    }
    if (b.meta && (b.meta.currency === "RSD" || b.meta.currency === "EUR")) db.meta.currency = b.meta.currency;
    save();
    return send(res, 200, { ...snapshot(), result: { added, updated, skipped } });
  }
  send(res, 404, { error: "Nepoznato." });
}

http.createServer(async (req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  if (url.startsWith("/api/")) {
    try { await api(req, res, url); } catch (e) { send(res, 400, { error: "Neispravan zahtev." }); }
    return;
  }
  let name = url.replace(/^\/+/, "") || "index.html";
  if (!PUBLIC.has(name)) name = "index.html";
  fs.readFile(path.join(ROOT, name), (err, data) => {
    if (err) { res.writeHead(500); return res.end("Greška"); }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(name)] || "application/octet-stream",
      "Cache-Control": name === "index.html" || name === "sw.js" ? "no-cache" : "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  });
}).listen(PORT, () => console.log("Moj stan radi na portu " + PORT));
