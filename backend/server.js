// ===== MY STORES MANAGER — BACKEND v20 =====
// + DEBTS + EXPENSES + CLOSING + NOTES + CUSTOMERS + MORNING REPORT + DAY VIEW + POS + MONEY POSITION + HANDOVERS + CALIBRATE + AUDIT + AUTO-REV (goods purchases excluded from money tracking + per-batch delete + double-add guard)
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { AsyncLocalStorage } = require("async_hooks");
const { MongoClient } = require("mongodb");
const Jimp = require("jimp");

process.env.TZ = "Africa/Lagos";

const app = express();
app.use(cors());
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000" });
  next();
});
process.on("unhandledRejection", (e) => console.error("Request failed:", e && e.message));
app.use(express.json({ limit: "25mb" }));

// ---------- SAVE ONCE, NEVER TWICE ----------
// Every write carries an id from the phone. The id is stored together with the
// record, so a re-send (bad network, double tap) never records a second time.
const writeContext = new AsyncLocalStorage();
const nowISO = () => (writeContext.getStore() || {}).at || new Date().toISOString();
const replies = new Map();
let saveFailed = false;
const NOT_SAVED = { error: "Not saved yet - it will be sent again." };

function markDone() {
  const ctx = writeContext.getStore();
  if (!ctx || !ctx.rid) return;
  const s = ctx.storeId ? db.stores.find((x) => x.id === ctx.storeId) : db.stores[db.stores.length - 1];
  if (!s) return;
  s.done = s.done || [];
  if (!s.done.includes(ctx.rid)) s.done.push(ctx.rid);
  if (s.done.length > 3000) s.done = s.done.slice(-3000);
}

app.use("/api", async (req, res, next) => {
  const write = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  let release, releaseDb, timer;
  const done = async () => {
    if (!release) return;
    const r = release, d = releaseDb; release = null;
    clearTimeout(timer);
    if (d) await d();
    r();
  };
  try {
    release = await localLock();
    if (write) releaseDb = await dbLock();
    await refresh();
  } catch (e) {
    console.error("Database unavailable:", e.message);
    await done();
    return res.status(503).json(NOT_SAVED);
  }
  if (!write) { await done(); return next(); }

  timer = setTimeout(done, LOCK_MS);
  res.on("finish", done);
  const send = res.json.bind(res);
  const rid = String(req.headers["x-request-id"] || "").slice(0, 64);
  const t = Date.parse(req.headers["x-recorded-at"]);
  const at = t <= Date.now() + 60000 && t > Date.now() - 60 * 86400000 ? new Date(t).toISOString() : "";
  res.json = (body) => {
    if (res.statusCode < 400 && saveFailed) { res.status(503); body = NOT_SAVED; }
    else if (rid && res.statusCode < 400) {
      replies.set(rid, body);
      if (replies.size > 1000) replies.delete(replies.keys().next().value);
    }
    saveFailed = false;
    done();
    return send(body);
  };
  if (rid && db.stores.some((s) => (s.done || []).includes(rid))) return res.json(replies.get(rid) || { ok: true });
  const m = req.path.match(/^\/stores\/([^/]+)/);
  writeContext.run({ rid, at, storeId: m && m[1] }, next);
});

const DATA_FILE = path.join(__dirname, "data.json");
const PORT = process.env.PORT || 3000;

const MONGO_URL = process.env.MONGO_URL || "";
let mongoClient = null;
let mongoCol = null;

async function connectMongo() {
  if (!MONGO_URL) return;
  try {
    mongoClient = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 8000, socketTimeoutMS: 20000 });
    await mongoClient.connect();
    mongoCol = mongoClient.db("mystores").collection("app");
    console.log("Connected to MongoDB");
  } catch (e) { console.error("MongoDB connection error:", e.message); }
}

const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("hex"); // old format, still accepted
// salted, deliberately slow password storage
function hashPass(p) {
  const salt = crypto.randomBytes(16).toString("hex");
  return "s2$" + salt + "$" + crypto.scryptSync(String(p), salt, 32).toString("hex");
}
function samePass(p, stored) {
  if (!stored) return false;
  const [kind, salt, key] = stored.split("$");
  const got = kind === "s2" ? crypto.scryptSync(String(p), salt, 32).toString("hex") : hash(p);
  const want = kind === "s2" ? key : stored;
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
const isOldHash = (stored) => !String(stored).startsWith("s2$");
const uid = () => crypto.randomBytes(8).toString("hex");
const round2 = (x) => Math.round(Number(x || 0) * 100) / 100;

async function readAll() {
  const meta = (await mongoCol.findOne({ _id: "meta" })) || {};
  const docs = await mongoCol.find({ _id: { $regex: /^store:/ } }).toArray();
  return { ownerPassword: meta.ownerPassword || hash("owner123"), lowStockDefault: meta.lowStockDefault || 5,
    rev: meta.rev || 0, secret: meta.secret, dbId: meta.dbId, stores: docs.map((d) => d.data) };
}
// pick up what another server saved since we last looked
async function refresh() {
  if (!mongoCol) return;
  const meta = await mongoCol.findOne({ _id: "meta" }, { projection: { rev: 1 } });
  if (((meta && meta.rev) || 0) !== db.rev) db = await readAll();
}

// ---------- TAKING TURNS: only one server writes at a time ----------
const ME = crypto.randomBytes(8).toString("hex");
const LOCK_MS = 30000;
let queueTail = Promise.resolve();
function localLock() {
  let release;
  const before = queueTail;
  queueTail = new Promise((r) => { release = r; });
  return before.then(() => release);
}
async function dbLock() {
  if (!mongoCol) return async () => {};
  for (const end = Date.now() + 15000; Date.now() < end; ) {
    try {
      await mongoCol.updateOne({ _id: "lock", $or: [{ owner: null }, { owner: ME }, { until: { $lt: Date.now() } }] },
        { $set: { owner: ME, until: Date.now() + LOCK_MS } }, { upsert: true });
      return async () => { try { await mongoCol.updateOne({ _id: "lock", owner: ME }, { $set: { owner: null } }); } catch (e) {} };
    } catch (e) {
      if (e.code !== 11000) throw e; // 11000 = another server holds it
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error("Database busy");
}
async function stillMyTurn() {
  const r = await mongoCol.updateOne({ _id: "lock", owner: ME }, { $set: { until: Date.now() + LOCK_MS } });
  if (!r.matchedCount) throw new Error("Lost the write turn");
}

async function loadDB() {
  // Hosted servers lose local files and must share one database.
  if (!MONGO_URL && (process.env.RAILWAY_ENVIRONMENT || process.env.RENDER)) throw new Error("MONGO_URL is not set");
  await connectMongo();
  // Never start empty when a database is configured but unreachable.
  if (MONGO_URL && !mongoCol) throw new Error("Cannot connect to MongoDB");
  if (mongoCol) {
    const release = await dbLock();
    try {
      // one-time settings shared by every server
      const have = (await mongoCol.findOne({ _id: "meta" })) || {};
      const set = {};
      if (!have.secret) set.secret = crypto.randomBytes(32).toString("hex");
      if (!have.dbId) set.dbId = uid();
      // one-time merge of the old single-document format; running it again would bring back deleted stores
      const old = !have.migrated && (await mongoCol.findOne({ _id: "main" }));
      if (old && old.data && Array.isArray(old.data.stores)) {
        for (const s of old.data.stores) {
          if (s && s.id) await mongoCol.updateOne({ _id: "store:" + s.id }, { $setOnInsert: { data: s } }, { upsert: true });
        }
        if (!have.ownerPassword && old.data.ownerPassword) set.ownerPassword = old.data.ownerPassword;
        if (!have.lowStockDefault && old.data.lowStockDefault) set.lowStockDefault = old.data.lowStockDefault;
      }
      set.migrated = true;
      await mongoCol.updateOne({ _id: "meta" }, { $set: set }, { upsert: true });
      const loaded = await readAll();
      console.log("Data loaded:", loaded.stores.length, "store(s)");
      return loaded;
    } finally { await release(); }
  }
  const local = fs.existsSync(DATA_FILE) ? JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))
    : { ownerPassword: hash("owner123"), lowStockDefault: 5, stores: [] };
  local.secret = local.secret || crypto.randomBytes(32).toString("hex");
  local.dbId = local.dbId || uid();
  return local;
}

async function saveDB() {
  markDone();
  db.rev = Date.now(); // revision: tells every phone when data changed
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); } catch (e) {}
  if (mongoCol) {
    const doSave = async () => {
      await stillMyTurn();
      // rev changes before and after, so other servers reload even if a save is cut short
      await mongoCol.updateOne({ _id: "meta" },
        { $set: { ownerPassword: db.ownerPassword, lowStockDefault: db.lowStockDefault, rev: db.rev - 1 } }, { upsert: true });
      for (const s of db.stores) {
        await mongoCol.updateOne({ _id: "store:" + s.id }, { $set: { data: s } }, { upsert: true });
      }
      await mongoCol.updateOne({ _id: "meta" }, { $set: { rev: db.rev } });
    };
    try { await doSave(); saveFailed = false; }
    catch (e) {
      console.error("Mongo save failed, retrying:", e.message);
      try { await doSave(); saveFailed = false; } catch (e2) { saveFailed = true; console.error("Mongo save failed again:", e2.message); }
    }
  }
}

// ---------- DAILY BACKUP: one copy of every store per day, last 14 days ----------
const BACKUP_DAYS = 14;
const backupCol = () => mongoClient.db("mystores").collection("backups");
async function dailyBackup() {
  if (!mongoCol) return;
  const release = await localLock();
  let releaseDb;
  try {
    const day = new Date().toISOString().slice(0, 10);
    if (await backupCol().findOne({ _id: "done:" + day })) return;
    releaseDb = await dbLock();
    await refresh();
    for (const s of db.stores) {
      const { done, ...data } = s;
      await backupCol().updateOne({ _id: day + ":" + s.id }, { $setOnInsert: { day, data } }, { upsert: true });
    }
    await backupCol().updateOne({ _id: "done:" + day }, { $setOnInsert: { day, marker: true } }, { upsert: true });
    const days = (await backupCol().find({ marker: true }).project({ day: 1 }).toArray()).map((x) => x.day).sort().reverse();
    if (days.length > BACKUP_DAYS) await backupCol().deleteMany({ day: { $lte: days[BACKUP_DAYS] } });
    console.log("Daily backup saved:", day);
  } catch (e) { console.error("Backup failed:", e.message); }
  finally { if (releaseDb) await releaseDb(); release(); }
}

async function deleteStoreDoc(id) {
  if (!mongoCol) return;
  try { await mongoCol.deleteOne({ _id: "store:" + id }); } catch (e) {}
}

async function shrinkPhoto(dataUrl) {
  if (!dataUrl || !String(dataUrl).startsWith("data:image")) return dataUrl || "";
  try {
    const buf = Buffer.from(String(dataUrl).split(",")[1], "base64");
    if (buf.length < 60 * 1024) return dataUrl;
    const img = await Jimp.read(buf);
    img.scaleToFit(512, 512);
    img.quality(68);
    const out = await img.getBufferAsync(Jimp.MIME_JPEG);
    return "data:image/jpeg;base64," + out.toString("base64");
  } catch (e) { console.error("Photo error:", e.message); return null; }
}

// Signed logins: valid on every server sharing the database, and cancelled by a password change.
const TOKEN_MS = 30 * 86400000;
const signature = (kind, id, exp, pass) => crypto.createHmac("sha256", db.secret).update([kind, id, exp, pass].join("|")).digest("hex");
function makeToken(kind, id, pass) {
  const exp = Date.now() + TOKEN_MS;
  return [kind, id, exp, signature(kind, id, exp, pass)].join(".");
}
function readToken(token, kind) {
  const [k, id, exp, sig] = String(token || "").split(".");
  if (k !== kind || !(Number(exp) > Date.now())) return null;
  let pass = db.ownerPassword;
  if (kind !== "owner") {
    const [sid, staffId] = String(id).split(":");
    const s = db.stores.find((x) => x.id === sid) || {};
    pass = kind === "store" ? s.password : ((s.staff || []).find((m) => m.id === staffId) || {}).password;
  }
  if (!pass) return null;
  const good = Buffer.from(signature(k, id, exp, pass)), got = Buffer.from(sig || "");
  return good.length === got.length && crypto.timingSafeEqual(good, got) ? id : null;
}
const isOwnerToken = (t) => readToken(t, "owner") !== null;
// who a shop-floor login belongs to: a named staff account, or the shared store password
function session(t) {
  const shared = readToken(t, "store");
  if (shared) return { storeId: shared };
  const staff = readToken(t, "staff");
  if (!staff) return null;
  const [storeId, staffId] = staff.split(":");
  return { storeId, name: db.stores.find((s) => s.id === storeId).staff.find((m) => m.id === staffId).name };
}
const storeOfToken = (t) => (session(t) || {}).storeId || null;

// slow down password guessing
const failures = new Map();
function tooManyTries(req, res, target) {
  const key = req.ip + "|" + target, f = failures.get(key);
  if (!f || Date.now() - f.first > 15 * 60000) return false;
  if (f.count < 10) return false;
  res.status(429).json({ error: "Too many wrong passwords. Wait 15 minutes." });
  return true;
}
function wrongTry(req, target) {
  if (failures.size > 10000) failures.clear();
  const key = req.ip + "|" + target, f = failures.get(key);
  if (!f || Date.now() - f.first > 15 * 60000) failures.set(key, { first: Date.now(), count: 1 });
  else f.count++;
}

function ownerAuth(req, res, next) {
  if (isOwnerToken(req.headers["x-owner-token"])) return next();
  res.status(401).json({ error: "Owner login required" });
}
function storeAuth(req, res, next) {
  const who = session(req.headers["x-store-token"]);
  const store = db.stores.find((s) => s.id === req.params.id);
  req.body = req.body || {};
  // the login must be for the store named in the address, never just any store
  if (store && who && who.storeId === store.id) {
    if (who.name) req.body.worker = who.name; // nobody can record under another name
  } else if (store && isOwnerToken(req.headers["x-owner-token"])) {
    req.body.worker = String(req.body.worker || "").trim() || "Owner";
  } else return res.status(401).json({ error: "Please log in to this store again" });
  req.store = store;
  next();
}
function ownerOnly(req, res, next) {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  if (isOwnerToken(req.headers["x-owner-token"])) { req.store = s; return next(); }
  res.status(403).json({ error: "Only the owner can add or adjust goods" });
}
const getStore = (id) => db.stores.find((s) => s.id === id);

function withCalc(store) {
  return store.products.map((p) => {
    const sold = round2(store.sales.filter((s) => s.productId === p.id).reduce((a, s) => a + Number(s.qty), 0));
    const remaining = round2(Number(p.qtyArrived) - sold);
    const status = remaining <= 0 ? "FINISHED"
      : remaining <= (store.lowStock ?? db.lowStockDefault) ? "LOW STOCK" : "OK";
    return { ...p, createdAt: p.createdAt || p.addedAt || null, purchases: p.purchases || [], sold, remaining, status };
  });
}

// ---------- OWNER AUTH ----------
app.post("/api/owner/login", async (req, res) => {
  if (tooManyTries(req, res, "owner")) return;
  const password = String(req.body.password || "");
  if (!samePass(password, db.ownerPassword)) {
    wrongTry(req, "owner");
    return res.status(401).json({ error: "Wrong owner password" });
  }
  // the factory password is public: it must be replaced before it opens anything
  if (password === "owner123") {
    const next = String(req.body.newPassword || "");
    if (next.length < 8 || next === "owner123") return res.json({ mustChange: true });
    db.ownerPassword = hashPass(next);
    await saveDB();
  } else if (isOldHash(db.ownerPassword)) {
    db.ownerPassword = hashPass(password);
    await saveDB();
  }
  res.json({ token: makeToken("owner", "owner", db.ownerPassword) });
});

app.post("/api/owner/password", ownerAuth, async (req, res) => {
  const next = String(req.body.newPassword || "");
  if (next.length < 8 || next === "owner123") return res.status(400).json({ error: "Use at least 8 characters." });
  db.ownerPassword = hashPass(next);
  await saveDB();
  res.json({ ok: true, token: makeToken("owner", "owner", db.ownerPassword) });
});

// downloads never contain passwords
const publicStore = ({ password, staff, done, ...s }) => ({ ...s, staff: (staff || []).map(({ id, name }) => ({ id, name })) });
app.get("/api/export", ownerAuth, (req, res) =>
  res.json({ lowStockDefault: db.lowStockDefault, stores: db.stores.map(publicStore) }));

app.get("/api/backups", ownerAuth, async (req, res) => {
  if (!mongoCol) return res.json([]);
  try { res.json((await backupCol().find({ marker: true }).toArray()).map((x) => x.day).sort().reverse()); }
  catch (e) { res.status(503).json({ error: "Backups are not reachable right now." }); }
});
app.get("/api/backups/:day", ownerAuth, async (req, res) => {
  if (!mongoCol) return res.status(404).json({ error: "No backup" });
  try {
    const docs = await backupCol().find({ day: req.params.day, marker: { $ne: true } }).toArray();
    res.json({ day: req.params.day, stores: docs.map((d) => publicStore(d.data)) });
  } catch (e) { res.status(503).json({ error: "Backups are not reachable right now." }); }
});

const staffProduct = ({ costPrice, purchases, ...p }) => ({ ...p, purchases: (purchases || []).map(({ id, qty, date }) => ({ id, qty, date })) });
const staffSale = ({ costPrice, profit, ...x }) => x;

// light check so phones can refresh quickly without downloading everything
app.get("/api/rev", (req, res) => res.json({ rev: db.rev || 0, db: db.dbId, v: 2 }));

// ---------- STORES ----------
app.get("/api/stores", (req, res) => {
  res.json(db.stores.map((s) => ({ id: s.id, name: s.name, registeredName: s.registeredName, color: s.color })));
});

app.get("/api/stores/:id", (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const isOwner = isOwnerToken(req.headers["x-owner-token"]);
  const sid = storeOfToken(req.headers["x-store-token"]);
  if (!isOwner && sid !== s.id) return res.status(401).json({ error: "Login required" });
  const products = withCalc(s).map((p) => { const { photo, ...rest } = p; return { ...rest, hasPhoto: !!photo }; });
  const totalIn = round2(s.sales.reduce((a, x) => a + x.amount, 0));
  let spent = 0;
  for (const p of s.products) for (const b of (p.purchases || [])) spent += (b.qty || 0) * (b.costPrice || 0);
  spent = round2(spent);
  let stockValue = 0;
  for (const p of products) stockValue += Math.max(0, p.remaining) * (p.costPrice || 0);
  // ===== DEBTS / EXPENSES / CLOSING =====
  const debts = s.debts || [];
  const unpaid = debts.filter((d) => !d.paid).sort((a, b) => b.date.localeCompare(a.date));
  const paidDebts = debts.filter((d) => d.paid).sort((a, b) => (b.paidDate || "").localeCompare(a.paidDate || ""));
  const owedTotal = round2(unpaid.reduce((a, d) => a + d.amount, 0));
  const expenses = s.expenses || [];
  const expensesTotal = round2(expenses.reduce((a, x) => a + x.amount, 0));
  // ===== MONEY POSITION: cash drawer bucket + POS/bank bucket =====
  let spentCash = 0, spentBank = 0;
  for (const p of s.products || []) for (const b of (p.purchases || [])) {
    if (b.paidFrom === "BANK") spentBank += (b.qty || 0) * (b.costPrice || 0);
    else spentCash += (b.qty || 0) * (b.costPrice || 0);
  }
  spentCash = round2(spentCash); spentBank = round2(spentBank);
  const expCash = round2((s.expenses || []).filter((e) => e.paidFrom !== "BANK").reduce((a, e) => a + e.amount, 0));
  const expBank = round2((s.expenses || []).filter((e) => e.paidFrom === "BANK").reduce((a, e) => a + e.amount, 0));
  const posCashIn = round2((s.pos || []).filter((x) => x.type === "TRANSFER").reduce((a, x) => a + x.total, 0));
  const posCashOut = round2((s.pos || []).filter((x) => x.type === "WITHDRAW").reduce((a, x) => a + x.amount, 0));
  const posBankIn = round2((s.pos || []).filter((x) => x.type === "WITHDRAW").reduce((a, x) => a + x.total, 0));
  const posBankOut = round2((s.pos || []).filter((x) => x.type === "TRANSFER").reduce((a, x) => a + x.amount, 0));
  const handovers = (s.handovers || []).slice().reverse();
  const handoversTotal = round2((s.handovers || []).reduce((a, h) => a + h.amount, 0));
  const lastHandover = (s.handovers || []).slice(-1)[0] || null;
  const openingCash = (s.openingCash === undefined || s.openingCash === null) ? ((s.cashOpening === undefined || s.cashOpening === null) ? null : round2(s.cashOpening)) : round2(s.openingCash);
  const openingBank = (s.openingBank === undefined || s.openingBank === null) ? null : round2(s.openingBank);
  // Drawer: opening + cash sales + debt repayments + POS transfer cash in - POS withdraw cash out - expenses - goods - handovers
  // Goods purchases are NOT subtracted: where the money came from is the owner's business.
  // Money position tracks only real cash movements: sales, repayments, POS, expenses, handovers.
  const drawerCash = openingCash === null ? null : round2(openingCash + totalIn + posCashIn - posCashOut - expensesTotal - handoversTotal);
  // Bank/POS: opening + withdraw money in - transfer money out
  const bankCash = openingBank === null ? null : round2(openingBank + posBankIn - posBankOut);
  const grandTotal = (drawerCash === null || bankCash === null) ? null : round2(drawerCash + bankCash);
  // staff possession since last handover
  const since = lastHandover ? lastHandover.date : "0000";
  const flowSum = (arr, val) => round2((arr || []).filter((x) => x.date > since).reduce((a, x) => a + val(x), 0));
  const staffPossession = round2(
    flowSum(s.sales, (x) => x.amount) + flowSum(s.pos, (x) => (x.type === "TRANSFER" ? x.total : -x.amount)) - flowSum(s.expenses, (x) => x.amount));
  res.json({
    rev: db.rev || 0,
    id: s.id, name: s.name, registeredName: s.registeredName, color: s.color,
    lowStock: s.lowStock ?? db.lowStockDefault,
    photosAt: s.photosAt || 0,
    cashOpening: openingCash, cashNow: grandTotal, openingCash, openingBank,
    drawerCash, bankCash, grandTotal, handovers, lastHandover, staffPossession,
    cashInTotal: round2(totalIn + posCashIn),
    cashOutTotal: round2(expensesTotal + posCashOut + handoversTotal),
    posCashNet: round2(posCashIn - posCashOut),
    staff: isOwner ? (s.staff || []).map(({ id, name }) => ({ id, name })) : undefined,
    isOwner, products: isOwner ? products : products.map(staffProduct),
    sales: s.sales.slice().reverse().map((x) => (isOwner ? x : staffSale(x))),
    corrections: isOwner ? (s.corrections || []).slice().reverse() : [],
    debts: unpaid, debtsPaid: paidDebts, owedTotal,
    posToday: (() => { const t = nowISO().slice(0, 10); return (s.pos || []).filter((x) => x.date.slice(0, 10) === t).slice().reverse(); })(),
    posChargesToday: round2((s.pos || []).filter((x) => x.date.slice(0, 10) === nowISO().slice(0, 10)).reduce((a, x) => a + x.charge, 0)),
    posChargesAll: round2((s.pos || []).reduce((a, x) => a + x.charge, 0)),
    notes: isOwner ? (s.notes || []).slice().reverse() : [],
    customers: isOwner ? (s.customers || []).slice().reverse() : [],
    expenses: expenses.slice().reverse().map((e) => (isOwner ? e : { id: e.id, amount: e.amount, date: e.date })), expensesTotal,
    closings: isOwner ? (s.closings || []).slice().reverse().slice(0, 60) : [],
    totals: { totalIn, ...(isOwner ? { spent, profit: round2(totalIn - spent - expensesTotal), stockValue: round2(stockValue) } : {}),
      count: s.sales.length, alerts: products.filter((p) => p.status !== "OK").length }
  });
});

app.get("/api/stores/:id/photos", (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const isOwner = isOwnerToken(req.headers["x-owner-token"]);
  const sid = storeOfToken(req.headers["x-store-token"]);
  if (!isOwner && sid !== s.id) return res.status(401).json({ error: "Login required" });
  const photos = {};
  for (const p of s.products) if (p.photo) photos[p.id] = p.photo;
  res.json({ photosAt: s.photosAt || 0, photos });
});

app.post("/api/stores", ownerAuth, async (req, res) => {
  const { name, registeredName, password, color } = req.body;
  if (!name || !password) return res.status(400).json({ error: "Name and password are required" });
  if (String(password).length < 6) return res.status(400).json({ error: "Store password needs at least 6 characters." });
  const s = { id: uid(), name, registeredName: registeredName || "", password: hashPass(password),
    color: color || "#1F4E79", lowStock: db.lowStockDefault,
    products: [], sales: [], corrections: [], debts: [], expenses: [], closings: [], photosAt: 0 };
  db.stores.push(s);
  await saveDB();
  res.json({ id: s.id });
});

app.post("/api/stores/:id/login", async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  if (tooManyTries(req, res, s.id)) return;
  const password = String(req.body.password || "");
  const staffOnly = s.staffOnly || (s.staff || []).length > 0;
  const name = String(req.body.name || "").trim().toLowerCase();
  const account = staffOnly ? (s.staff || []).find((m) => m.name.toLowerCase() === name) : s;
  if (!account || !samePass(password, account.password)) {
    wrongTry(req, s.id);
    return res.status(401).json({ error: staffOnly ? "Wrong name or password" : "Wrong password for this store" });
  }
  if (isOldHash(account.password)) { account.password = hashPass(password); await saveDB(); }
  res.json(staffOnly
    ? { token: makeToken("staff", s.id + ":" + account.id, account.password), name: account.name }
    : { token: makeToken("store", s.id, s.password) });
});

// ---------- STAFF ACCOUNTS (owner only) ----------
app.post("/api/stores/:id/staff", ownerOnly, async (req, res) => {
  const s = req.store;
  const name = String(req.body.name || "").trim().slice(0, 40);
  const password = String(req.body.password || "");
  if (!name) return res.status(400).json({ error: "Type the staff name." });
  if (name.toLowerCase() === "owner") return res.status(400).json({ error: "Choose another name." });
  if (password.length < 6) return res.status(400).json({ error: "Password needs at least 6 characters." });
  s.staff = s.staff || [];
  const old = s.staff.find((m) => m.name.toLowerCase() === name.toLowerCase());
  if (old) old.password = hashPass(password);
  else s.staff.push({ id: uid(), name, password: hashPass(password) });
  // from now on only named logins: the shared password stops working
  if (!s.staffOnly) { s.staffOnly = true; s.password = hashPass(uid() + uid()); }
  await saveDB();
  res.json({ ok: true });
});
app.delete("/api/stores/:id/staff/:staffId", ownerOnly, async (req, res) => {
  req.store.staff = (req.store.staff || []).filter((m) => m.id !== req.params.staffId);
  await saveDB();
  res.json({ ok: true });
});

app.put("/api/stores/:id", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const { name, registeredName, color, lowStock, newPassword } = req.body;
  if (newPassword && String(newPassword).length < 6)
    return res.status(400).json({ error: "Store password needs at least 6 characters." });
  if (newPassword && (s.staff || []).length)
    return res.status(400).json({ error: "This store uses staff logins. Change the staff passwords instead." });
  if (name) s.name = name;
  if (registeredName !== undefined) s.registeredName = registeredName;
  if (color) s.color = color;
  if (lowStock !== undefined) s.lowStock = Number(lowStock);
  if (newPassword) {
    s.password = hashPass(newPassword);
    s.staffOnly = false;
  }
  await saveDB();
  res.json({ ok: true });
});

// deleting keeps a copy that the owner can restore
app.delete("/api/stores/:id", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.json({ ok: true });
  if (tooManyTries(req, res, "owner")) return;
  if (!samePass(String((req.body || {}).password || ""), db.ownerPassword)) {
    wrongTry(req, "owner");
    return res.status(403).json({ error: "Wrong owner password. Nothing was deleted." });
  }
  const copy = { data: s, deletedAt: new Date().toISOString() };
  if (mongoCol) {
    try { await mongoCol.updateOne({ _id: "deleted:" + s.id }, { $set: copy }, { upsert: true }); }
    catch (e) { return res.status(503).json(NOT_SAVED); }
  } else db.deleted = [...(db.deleted || []), copy];
  db.stores = db.stores.filter((x) => x.id !== s.id);
  await deleteStoreDoc(s.id);
  await saveDB();
  res.json({ ok: true });
});
const deletedStores = async () =>
  (mongoCol ? await mongoCol.find({ _id: { $regex: /^deleted:/ } }).toArray() : db.deleted || []);
app.get("/api/deleted-stores", ownerAuth, async (req, res) => {
  try { res.json((await deletedStores()).map((x) => ({ id: x.data.id, name: x.data.name, deletedAt: x.deletedAt }))); }
  catch (e) { res.status(503).json(NOT_SAVED); }
});
app.post("/api/deleted-stores/:id/restore", ownerAuth, async (req, res) => {
  try {
    const found = (await deletedStores()).find((x) => x.data.id === req.params.id);
    if (!found) return res.status(404).json({ error: "Deleted store not found" });
    if (!getStore(found.data.id)) db.stores.push(found.data);
    await saveDB();
    if (!saveFailed) {
      if (mongoCol) await mongoCol.deleteOne({ _id: "deleted:" + req.params.id });
      else db.deleted = db.deleted.filter((x) => x.data.id !== req.params.id);
    }
    res.json({ ok: true });
  } catch (e) { res.status(503).json(NOT_SAVED); }
});

// ---------- PRODUCTS ----------
app.post("/api/stores/:id/products", ownerOnly, async (req, res) => {
  const { name, qtyArrived, costPrice, sellPrice, supplier } = req.body;
  if (!name || !(qtyArrived > 0)) return res.status(400).json({ error: "Name and quantity required" });
  const photo = await shrinkPhoto(req.body.photo);
  if (photo === null) return res.status(400).json({ error: "Photo too large or unsupported. Use a JPG/PNG photo." });
  const now = nowISO();
  const p = { id: uid(), name, photo: photo || "", qtyArrived: round2(qtyArrived),
    costPrice: Number(costPrice) || 0, sellPrice: Number(sellPrice) || 0, createdAt: now,
    purchases: [{ id: uid(), qty: round2(qtyArrived), costPrice: Number(costPrice) || 0, supplier: (supplier || "").trim(), date: now, paidFrom: (req.body.paidFrom === "BANK" ? "BANK" : "CASH") }] };
  req.store.products.push(p);
  req.store.photosAt = Date.now();
  await saveDB();
  res.json({ id: p.id });
});

app.put("/api/stores/:id/products/:pid", ownerOnly, async (req, res) => {
  const p = req.store.products.find((x) => x.id === req.params.pid);
  if (!p) return res.status(404).json({ error: "Product not found" });
  const { name, sellPrice, costPrice } = req.body;
  if (name !== undefined && String(name).trim()) p.name = String(name).trim();
  if (sellPrice !== undefined && sellPrice !== "") p.sellPrice = Number(sellPrice);
  if (costPrice !== undefined && costPrice !== "") p.costPrice = Number(costPrice);
  if (req.body.photo) {
    const shrunk = await shrinkPhoto(req.body.photo);
    if (shrunk === null) return res.status(400).json({ error: "Photo too large or unsupported." });
    p.photo = shrunk;
    req.store.photosAt = Date.now();
  }
  await saveDB();
  res.json({ ok: true });
});

app.post("/api/stores/:id/products/:pid/restock", ownerOnly, async (req, res) => {
  const p = req.store.products.find((x) => x.id === req.params.pid);
  if (!p) return res.status(404).json({ error: "Product not found" });
  const qty = round2(req.body.qty);
  if (!(qty > 0)) return res.status(400).json({ error: "Quantity required" });
  p.qtyArrived = round2(Number(p.qtyArrived) + qty);
  if (req.body.costPrice) p.costPrice = Number(req.body.costPrice);
  if (req.body.sellPrice) p.sellPrice = Number(req.body.sellPrice);
  p.purchases = p.purchases || [];
  p.purchases.push({ id: uid(), qty, costPrice: req.body.costPrice ? Number(req.body.costPrice) : p.costPrice,
    supplier: (req.body.supplier || "").trim(), date: nowISO(),
    paidFrom: (req.body.paidFrom === "BANK" ? "BANK" : "CASH") });
  await saveDB();
  res.json({ ok: true });
});

app.delete("/api/stores/:id/products/:pid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  s.products = s.products.filter((p) => p.id !== req.params.pid);
  s.sales = s.sales.filter((x) => x.productId !== req.params.pid);
  s.photosAt = Date.now();
  await saveDB();
  res.json({ ok: true });
});

// ---------- SALES ----------
app.post("/api/stores/:id/sales", storeAuth, async (req, res) => {
  const { productId, amount, worker } = req.body;
  const qty = round2(req.body.qty);
  if (!worker || !String(worker).trim()) return res.status(400).json({ error: "Worker name is required." });
  const p = req.store.products.find((x) => x.id === productId);
  if (!p) return res.status(404).json({ error: "Product not found" });
  if (!(qty > 0)) return res.status(400).json({ error: "Quantity required" });
  const remaining = round2(Number(p.qtyArrived) - req.store.sales.filter((s) => s.productId === p.id).reduce((a, s) => a + Number(s.qty), 0));
  if (qty > remaining) return res.status(400).json({ error: `Only ${remaining} left in stock` });
  const amt = amount !== undefined && amount !== "" ? Number(amount) : round2(p.sellPrice * qty);
  if (!(amt >= 0 && Number.isFinite(amt))) return res.status(400).json({ error: "Amount cannot be negative." });
  const sale = { id: uid(), productId: p.id, productName: p.name, qty, amount: amt, costPrice: p.costPrice,
    profit: round2(amt - qty * p.costPrice), worker: String(worker).trim(), date: nowISO() };
  req.store.sales.push(sale);
  req.store.sales.sort((a, b) => a.date.localeCompare(b.date));
  await saveDB();
  res.json({ id: sale.id });
});

app.delete("/api/stores/:id/sales/:sid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const sale = s.sales.find((x) => x.id === req.params.sid);
  if (!sale) return res.status(404).json({ error: "Sale not found" });
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reason is required (for the corrections log)." });
  s.corrections = s.corrections || [];
  s.corrections.push({ id: uid(), type: "SALE REMOVED", date: nowISO(), by: "OWNER", reason,
    details: sale.qty + " x " + sale.productName + " - " + sale.amount + " (recorded " + sale.date + " by " + (sale.worker || "-") + ")" });
  s.sales = s.sales.filter((x) => x.id !== req.params.sid);
  await saveDB();
  res.json({ ok: true });
});

// ---------- DEBT BOOK (staff add debts, mark paid; owner sees everything) ----------
app.post("/api/stores/:id/debts", storeAuth, async (req, res) => {
  const customer = String(req.body.customer || "").trim();
  const amount = Number(req.body.amount);
  if (!customer) return res.status(400).json({ error: "Customer name is required." });
  if (!(amount > 0)) return res.status(400).json({ error: "Amount is required." });
  const d = { id: uid(), customer, amount, note: String(req.body.note || "").trim(),
    worker: String(req.body.worker || "").trim(), date: nowISO(), paid: false };
  req.store.debts = req.store.debts || [];
  req.store.debts.push(d);
  await saveDB();
  res.json({ id: d.id });
});

app.put("/api/stores/:id/debts/:did/pay", storeAuth, async (req, res) => {
  const d = (req.store.debts || []).find((x) => x.id === req.params.did);
  if (!d) return res.status(404).json({ error: "Debt not found" });
  if (!d.paid) {
    d.paid = true;
    d.paidDate = nowISO();
    d.paidBy = String(req.body.worker || "").trim();
    await saveDB();
  }
  res.json({ ok: true });
});

app.delete("/api/stores/:id/debts/:did", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const d = (s.debts || []).find((x) => x.id === req.params.did);
  if (!d) return res.status(404).json({ error: "Debt not found" });
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reason is required (for the corrections log)." });
  s.corrections = s.corrections || [];
  s.corrections.push({ id: uid(), type: "DEBT REMOVED", date: nowISO(), by: "OWNER", reason,
    details: d.customer + " - " + d.amount + (d.paid ? " (was paid)" : " (UNPAID)") });
  s.debts = s.debts.filter((x) => x.id !== req.params.did);
  await saveDB();
  res.json({ ok: true });
});

// ---------- EXPENSES (owner only) ----------
app.post("/api/stores/:id/expenses", ownerOnly, async (req, res) => {
  const amount = Number(req.body.amount);
  const reason = String(req.body.reason || "").trim();
  if (!(amount > 0)) return res.status(400).json({ error: "Amount is required." });
  if (!reason) return res.status(400).json({ error: "Reason is required (e.g. transport, fuel, rent)." });
  const e = { id: uid(), amount, reason, date: nowISO(), by: "OWNER",
    paidFrom: (req.body.paidFrom === "BANK" ? "BANK" : "CASH") };
  req.store.expenses = req.store.expenses || [];
  req.store.expenses.push(e);
  await saveDB();
  res.json({ id: e.id });
});

app.delete("/api/stores/:id/expenses/:eid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const e = (s.expenses || []).find((x) => x.id === req.params.eid);
  if (!e) return res.status(404).json({ error: "Expense not found" });
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reason is required (for the corrections log)." });
  s.corrections = s.corrections || [];
  s.corrections.push({ id: uid(), type: "EXPENSE REMOVED", date: nowISO(), by: "OWNER", reason,
    details: e.reason + " - " + e.amount });
  s.expenses = s.expenses.filter((x) => x.id !== req.params.eid);
  await saveDB();
  res.json({ ok: true });
});

// ---------- DAILY CLOSING (staff count cash; owner sees history) ----------
app.post("/api/stores/:id/closing", storeAuth, async (req, res) => {
  const counted = Number(req.body.counted);
  if (!(counted >= 0)) return res.status(400).json({ error: "Counted amount is required." });
  const today = nowISO().slice(0, 10);
  const salesSum = req.store.sales.filter((x) => x.date.slice(0, 10) === today).reduce((a, x) => a + x.amount, 0);
  const posCash = (req.store.pos || []).filter((x) => x.date.slice(0, 10) === today)
    .reduce((a, x) => a + (x.type === "TRANSFER" ? x.total : -x.amount), 0);
  const expected = round2(salesSum + posCash);
  const difference = round2(counted - expected);
  const c = { id: uid(), date: nowISO(), day: today, expected, counted, difference,
    worker: String(req.body.worker || "").trim() };
  req.store.closings = req.store.closings || [];
  req.store.closings.push(c);
  await saveDB();
  res.json({ expected, counted, difference });
});

// ---------- VOICE NOTES TO OWNER (staff send, owner reviews) ----------
app.post("/api/stores/:id/notes", storeAuth, async (req, res) => {
  const text = String(req.body.text || "").trim();
  if (!text) return res.status(400).json({ error: "Say or type the message first." });
  if (text.length > 500) return res.status(400).json({ error: "Keep the note short (under 500 letters)." });
  const n = { id: uid(), text, worker: String(req.body.worker || "").trim(), date: nowISO(), heard: false };
  req.store.notes = req.store.notes || [];
  req.store.notes.push(n);
  await saveDB();
  res.json({ id: n.id });
});

app.put("/api/stores/:id/notes/:nid/heard", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const n = (s.notes || []).find((x) => x.id === req.params.nid);
  if (!n) return res.status(404).json({ error: "Note not found" });
  n.heard = true;
  await saveDB();
  res.json({ ok: true });
});

app.delete("/api/stores/:id/notes/:nid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  s.notes = (s.notes || []).filter((x) => x.id !== req.params.nid);
  await saveDB();
  res.json({ ok: true });
});

// ---------- CUSTOMER MEASUREMENTS BOOK (owner only) ----------
app.post("/api/stores/:id/customers", ownerOnly, async (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Customer name is required." });
  const c = { id: uid(), name, phone: String(req.body.phone || "").trim(),
    bust: String(req.body.bust || "").trim(), waist: String(req.body.waist || "").trim(),
    hip: String(req.body.hip || "").trim(), shoulder: String(req.body.shoulder || "").trim(),
    length: String(req.body.length || "").trim(), notes: String(req.body.notes || "").trim(),
    date: nowISO() };
  req.store.customers = req.store.customers || [];
  req.store.customers.push(c);
  await saveDB();
  res.json({ id: c.id });
});

app.put("/api/stores/:id/customers/:cid", ownerOnly, async (req, res) => {
  const c = (req.store.customers || []).find((x) => x.id === req.params.cid);
  if (!c) return res.status(404).json({ error: "Customer not found" });
  for (const k of ["name","phone","bust","waist","hip","shoulder","length","notes"]) {
    if (req.body[k] !== undefined) c[k] = String(req.body[k]).trim();
  }
  if (!c.name) return res.status(400).json({ error: "Customer name is required." });
  await saveDB();
  res.json({ ok: true });
});

app.delete("/api/stores/:id/customers/:cid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  s.customers = (s.customers || []).filter((x) => x.id !== req.params.cid);
  await saveDB();
  res.json({ ok: true });
});

// ---------- OWNER MORNING REPORT (all stores, one screen) ----------
app.get("/api/owner/report", ownerAuth, (req, res) => {
  const today = nowISO().slice(0, 10);
  const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  let T = { todaySales: 0, todayProfit: 0, todayCount: 0, yestSales: 0, owed: 0, debtsTodayTotal: 0, expensesToday: 0, lowCount: 0, openNotes: 0, posChargesToday: 0 };
  const stores = db.stores.map((s) => {
    const products = withCalc(s);
    const sales = s.sales || [];
    const tSales = sales.filter((x) => x.date.slice(0, 10) === today);
    const ySales = sales.filter((x) => x.date.slice(0, 10) === yest);
    const sum = (arr) => round2(arr.reduce((a, x) => a + x.amount, 0));
    const tProfit = round2(tSales.reduce((a, x) => a + (x.amount - (x.qty || 0) * (x.costPrice || 0)), 0));
    const debts = s.debts || [];
    const tDebts = debts.filter((d) => d.date.slice(0, 10) === today && !d.paid);
    const owed = round2(debts.filter((d) => !d.paid).reduce((a, d) => a + d.amount, 0));
    const expToday = round2((s.expenses || []).filter((e) => e.date.slice(0, 10) === today).reduce((a, e) => a + e.amount, 0));
    const lowCount = products.filter((p) => p.status !== "OK").length;
    const openNotes = (s.notes || []).filter((n) => !n.heard).length;
    const posChargesToday = round2((s.pos || []).filter((x) => x.date.slice(0, 10) === today).reduce((a, x) => a + x.charge, 0));
    const lastClosing = (s.closings || []).slice(-1)[0] || null;
    const row = { id: s.id, name: s.name, color: s.color,
      todaySales: sum(tSales), todayProfit: tProfit, todayCount: tSales.length, yestSales: sum(ySales),
      owed, debtsToday: tDebts.length, debtsTodayTotal: round2(tDebts.reduce((a, d) => a + d.amount, 0)),
      expensesToday: expToday, lowCount, openNotes, lastClosing, posChargesToday };
    T.todaySales = round2(T.todaySales + row.todaySales); T.todayProfit = round2(T.todayProfit + row.todayProfit);
    T.todayCount += row.todayCount; T.yestSales = round2(T.yestSales + row.yestSales);
    T.owed = round2(T.owed + owed); T.debtsTodayTotal = round2(T.debtsTodayTotal + row.debtsTodayTotal);
    T.expensesToday = round2(T.expensesToday + expToday); T.lowCount += lowCount; T.openNotes += openNotes;
    T.posChargesToday = round2(T.posChargesToday + posChargesToday);
    return row;
  });
  res.json({ today, stores, totals: T });
});

// ---------- DAY VIEW: everything that happened on one day ----------
// ---------- POS (withdraw / transfer agent transactions) ----------
app.post("/api/stores/:id/pos", storeAuth, async (req, res) => {
  const type = String(req.body.type || "").toUpperCase();
  if (type !== "WITHDRAW" && type !== "TRANSFER") return res.status(400).json({ error: "Choose WITHDRAW or TRANSFER." });
  const amount = Number(req.body.amount);
  if (!(amount > 0)) return res.status(400).json({ error: "Amount is required." });
  const charge = Math.max(0, Number(req.body.charge) || 0);
  const t = { id: uid(), type, amount, charge, total: round2(amount + charge),
    note: String(req.body.note || "").trim(), worker: String(req.body.worker || "").trim(),
    date: nowISO() };
  req.store.pos = req.store.pos || [];
  req.store.pos.push(t);
  await saveDB();
  res.json({ id: t.id, total: t.total });
});

app.delete("/api/stores/:id/pos/:pid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const t = (s.pos || []).find((x) => x.id === req.params.pid);
  if (!t) return res.status(404).json({ error: "Transaction not found" });
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reason is required (for the corrections log)." });
  s.corrections = s.corrections || [];
  s.corrections.push({ id: uid(), type: "POS REMOVED", date: nowISO(), by: "OWNER", reason,
    details: t.type + " " + t.amount + " (charge " + t.charge + ") - " + (t.worker || "-") });
  s.pos = s.pos.filter((x) => x.id !== req.params.pid);
  await saveDB();
  res.json({ ok: true });
});

app.get("/api/stores/:id/day",  (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const isOwner = isOwnerToken(req.headers["x-owner-token"]);
  const sid = storeOfToken(req.headers["x-store-token"]);
  if (!isOwner && sid !== s.id) return res.status(401).json({ error: "Login required" });
  const day = String(req.query.d || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: "Pick a date first." });
  const sales = (s.sales || []).filter((x) => x.date.slice(0, 10) === day).sort((a, b) => b.date.localeCompare(a.date));
  const debtsAll = s.debts || [];
  const debtsAdded = debtsAll.filter((d) => d.date.slice(0, 10) === day);
  const debtsPaid = debtsAll.filter((d) => d.paid && (d.paidDate || "").slice(0, 10) === day);
  const expenses = (s.expenses || []).filter((e) => e.date.slice(0, 10) === day)
    .map((e) => (isOwner ? e : { id: e.id, amount: e.amount, date: e.date }));
  const closings = (s.closings || []).filter((c) => c.day === day);
  const corrections = isOwner ? (s.corrections || []).filter((c) => c.date.slice(0, 10) === day) : [];
  const pos = (s.pos || []).filter((x) => x.date.slice(0, 10) === day).sort((a, b) => b.date.localeCompare(a.date));
  const posCash = round2(pos.reduce((a, x) => a + (x.type === "TRANSFER" ? x.total : -x.amount), 0));
  const posCharges = round2(pos.reduce((a, x) => a + x.charge, 0));
  const saleProfit = (x) => (x.profit !== undefined ? x.profit : round2(x.amount - (x.qty || 0) * (x.costPrice || 0)));
  res.json({ day, sales: isOwner ? sales : sales.map(staffSale), debtsAdded, debtsPaid, expenses, closings, corrections, pos,
    totals: {
      posCharges, posCash,
      money: round2(sales.reduce((a, x) => a + x.amount, 0)),
      profit: isOwner ? round2(sales.reduce((a, x) => a + saleProfit(x), 0)) : undefined,
      expensesTotal: round2(expenses.reduce((a, e) => a + e.amount, 0)),
      debtsAddedTotal: round2(debtsAdded.reduce((a, d) => a + d.amount, 0)),
      debtsPaidTotal: round2(debtsPaid.reduce((a, d) => a + d.amount, 0)) } });
});

// ---------- OPENING BALANCES + HANDOVERS ----------
app.put("/api/stores/:id/opening", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const cash = Number(req.body.cash), bank = Number(req.body.bank);
  if (!(cash >= 0) || isNaN(cash) || !(bank >= 0) || isNaN(bank))
    return res.status(400).json({ error: "Type both amounts (0 is allowed)." });
  s.openingCash = round2(cash);
  s.openingBank = round2(bank);
  s.cashOpening = round2(cash + bank); // legacy mirror
  await saveDB();
  res.json({ ok: true });
});

// staff gives money to owner — leaves staff possession, dated
app.post("/api/stores/:id/handovers", storeAuth, async (req, res) => {
  const amount = Number(req.body.amount);
  if (!(amount > 0)) return res.status(400).json({ error: "Amount given to owner is required." });
  const h = { id: uid(), amount, note: String(req.body.note || "").trim(),
    worker: String(req.body.worker || "").trim(), date: nowISO() };
  req.store.handovers = req.store.handovers || [];
  req.store.handovers.push(h);
  req.store.handovers.sort((a, b) => a.date.localeCompare(b.date));
  await saveDB();
  res.json({ id: h.id });
});

app.delete("/api/stores/:id/handovers/:hid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const h = (s.handovers || []).find((x) => x.id === req.params.hid);
  if (!h) return res.status(404).json({ error: "Handover not found" });
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reason is required (for the corrections log)." });
  s.corrections = s.corrections || [];
  s.corrections.push({ id: uid(), type: "HANDOVER REMOVED", date: nowISO(), by: "OWNER", reason,
    details: h.worker + " gave " + h.amount + " to owner on " + h.date });
  s.handovers = s.handovers.filter((x) => x.id !== req.params.hid);
  await saveDB();
  res.json({ ok: true });
});

// ---------- CALIBRATE: "how much do I have right now?" — no history needed ----------
app.put("/api/stores/:id/calibrate", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const cash = Number(req.body.cash), bank = Number(req.body.bank);
  if (!(cash >= 0) || isNaN(cash) || !(bank >= 0) || isNaN(bank))
    return res.status(400).json({ error: "Type both amounts (0 is allowed)." });
  const now = nowISO();
  const before = (arr, val) => round2((arr || []).filter((x) => (x.date || "") <= now).reduce((a, x) => a + val(x), 0));
  const salesB = before(s.sales, (x) => x.amount);
  const posCashInB = before((s.pos || []).filter((x) => x.type === "TRANSFER"), (x) => x.total);
  const posCashOutB = before((s.pos || []).filter((x) => x.type === "WITHDRAW"), (x) => x.amount);
  const expB = before(s.expenses, (x) => x.amount);
  const hoB = before(s.handovers, (x) => x.amount);
  let spentB = 0;
  for (const p of s.products || []) for (const b of (p.purchases || [])) if ((b.date || "") <= now) spentB += (b.qty || 0) * (b.costPrice || 0);
  const bankInB = before((s.pos || []).filter((x) => x.type === "WITHDRAW"), (x) => x.total);
  const bankOutB = before((s.pos || []).filter((x) => x.type === "TRANSFER"), (x) => x.amount);
  s.openingCash = round2(cash - (salesB + posCashInB - posCashOutB - expB - spentB - hoB));
  s.openingBank = round2(bank - (bankInB - bankOutB));
  s.cashOpening = round2(s.openingCash + s.openingBank);
  s.calibratedAt = now;
  await saveDB();
  res.json({ ok: true, openingCash: s.openingCash, openingBank: s.openingBank });
});

// ---------- AUDIT: auto-detect mistakes, overpayments, leftover money ----------
app.get("/api/stores/:id/audit", ownerAuth, (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const findings = [];
  const pmap = {};
  for (const p of s.products || []) pmap[p.id] = p;
  const sales = (s.sales || []).slice().sort((a, b) => a.date.localeCompare(b.date));
  for (const x of sales) {
    const p = pmap[x.productId];
    const cost = p ? p.costPrice || 0 : 0;
    const unit = x.qty ? x.amount / x.qty : x.amount;
    const profit = x.profit !== undefined ? x.profit : round2(x.amount - x.qty * cost);
    if (profit < 0)
      findings.push({ type: "LOSS", severity: "high", id: x.id, date: x.date, worker: x.worker,
        message: x.productName + " x" + x.qty + " for " + x.amount + " — SOLD BELOW COST (loss " + round2(-profit) + ")" });
    if (p && p.sellPrice) {
      if (unit < p.sellPrice * 0.8)
        findings.push({ type: "UNDERCHARGE", severity: "high", id: x.id, date: x.date, worker: x.worker,
          message: x.productName + " at " + round2(unit) + "/unit vs set price " + p.sellPrice + " — customer undercharged or typo" });
      else if (unit > p.sellPrice * 1.5)
        findings.push({ type: "OVERPAYMENT", severity: "medium", id: x.id, date: x.date, worker: x.worker,
          message: x.productName + " at " + round2(unit) + "/unit vs set price " + p.sellPrice + " — possible overcharge or extra zero" });
    }
  }
  for (let i = 1; i < sales.length; i++) {
    const a = sales[i - 1], b = sales[i];
    if (a.productId === b.productId && a.qty === b.qty && a.worker && a.worker === b.worker
        && (new Date(b.date) - new Date(a.date)) < 120000)
      findings.push({ type: "DOUBLE-TAP", severity: "high", id: b.id, date: b.date, worker: b.worker,
        message: "Two identical entries: " + b.productName + " x" + b.qty + " twice within 2 minutes — was one a mistake?" });
  }
  for (const c of (s.closings || [])) {
    if (c.difference !== 0)
      findings.push({ type: "CLOSING_GAP", severity: c.difference < 0 ? "high" : "medium", id: c.id, date: c.date, worker: c.worker,
        message: "Closing " + c.day + ": counted " + c.counted + " vs expected " + c.expected + " — "
          + (c.difference < 0 ? "MONEY SHORT by " + round2(-c.difference) : "MONEY LEFT OVER +" + round2(c.difference)) });
  }
  const now = Date.now();
  for (const d of (s.debts || []).filter((d) => !d.paid)) {
    if (now - new Date(d.date).getTime() > 7 * 86400000)
      findings.push({ type: "OLD_DEBT", severity: "low", id: d.id, date: d.date, worker: d.worker,
        message: d.customer + " owes " + d.amount + " for more than 7 days" });
  }
  findings.sort((a, b) => b.date.localeCompare(a.date));
  res.json({ count: findings.length, findings: findings.slice(0, 50) });
});

// ---------- DELETE ONE PURCHASE BATCH (keep product + original date) ----------
app.delete("/api/stores/:id/products/:pid/purchases/:bid", ownerAuth, async (req, res) => {
  const s = getStore(req.params.id);
  if (!s) return res.status(404).json({ error: "Store not found" });
  const p = s.products.find((x) => x.id === req.params.pid);
  if (!p) return res.status(404).json({ error: "Product not found" });
  const b = (p.purchases || []).find((x) => x.id === req.params.bid);
  if (!b) return res.status(404).json({ error: "Batch not found" });
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reason is required (for the corrections log)." });
  const soldQty = (s.sales || []).filter((x) => x.productId === p.id).reduce((a, x) => a + Number(x.qty), 0);
  if (round2(Number(p.qtyArrived) - b.qty) < soldQty)
    return res.status(400).json({ error: "Cannot remove this batch - some of it was already sold. Remove the sale first (Corrections)." });
  p.qtyArrived = round2(Number(p.qtyArrived) - b.qty);
  p.purchases = p.purchases.filter((x) => x.id !== req.params.bid);
  s.corrections = s.corrections || [];
  s.corrections.push({ id: uid(), type: "PURCHASE REMOVED", date: nowISO(), by: "OWNER", reason,
    details: p.name + ": " + b.qty + " @ " + b.costPrice + " (" + b.date + ")" });
  await saveDB();
  res.json({ ok: true });
});

// ---------- WEBSITE ----------
app.use("/frontend", express.static(path.join(__dirname, "..", "frontend")));
app.get("/", (req, res) => res.redirect("/frontend/"));

// ---------- START ----------
let db;
loadDB().then(async (loaded) => {
  db = loaded;
  const release = await dbLock();
  await refresh();
  let fixed = 0;
  for (const s of db.stores) {
    let touched = false;
    for (const p of s.products || []) {
      if (p.photo && p.photo.length > 120 * 1024) {
        const shrunk = await shrinkPhoto(p.photo);
        if (shrunk && shrunk.length < p.photo.length) { p.photo = shrunk; touched = true; fixed++; } // otherwise keep the original
      }
    }
    if (touched) s.photosAt = Date.now();
  }
  if (fixed) { console.log("Old photos fixed:", fixed); await saveDB(); }
  await release();
  dailyBackup();
  setInterval(dailyBackup, 3600000);
  app.listen(PORT, () => console.log("Server running on port " + PORT));
}).catch((e) => { console.error("Startup failed:", e.message); process.exit(1); });
