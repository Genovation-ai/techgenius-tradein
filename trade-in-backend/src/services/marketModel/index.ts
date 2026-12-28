/**
 * Gadget Swap's own market model: what a used device is worth, learned from the whole
 * GoRecell price table every week.
 *
 * Why: until now every price came straight from one scrape. A glitched GoRecell page could
 * pay out a wrong number, a device GoRecell stops listing (iPhone 7 went 404) has nothing
 * but its last price, and a device GoRecell never listed has no price at all. The model
 * knows how price follows brand, family, generation, tier, storage, memory, chip, GPU and
 * condition across ~18,000 prices, so it can:
 *
 *   1. guard the weekly scrape: a price that jumps up far beyond both last week's number and
 *      what the market model expects is held at last week's price and reported;
 *   2. fill a hole: a device we price, in a storage/grade combination with no price from any
 *      source, gets the model's number minus a safety margin instead of "no quote";
 *   3. estimate a device we have never priced (staff tool), with an error range;
 *   4. report the market each week: accuracy, biggest movers, held prices.
 *
 * Two gradient-boosted tree models (see gbm.ts):
 *   "anchored"   for devices we already hold prices for: it also sees the device's own price
 *                level, so it only has to learn the gap to the missing cell
 *                (offline test, Dec 2026: median error 6.8%);
 *   "new-device" for devices with no price of their own (median error ~17%).
 * Accuracy is measured on held-out prices at every training and stored with the model.
 */
import { getDb } from "../../db/migrate.js";
import { gradeIndex, GRADE_ORDER, NUMERIC_FEATURES, parseName, parseVariant, toMarketGrade, type MarketGrade } from "./features.js";
import { predictGbm, trainGbm, type GbmModel, type GbmParams } from "./gbm.js";

type Db = ReturnType<typeof getDb>;

export interface TrainingRow {
  d: string; // device id
  v: string; // configuration key
  g: MarketGrade;
  p: number; // GoRecell price
  c: string; // category
  b: string; // brand
  n: string; // device name
}

interface Encodings {
  prior: number;
  category: Record<string, number>;
  brand: Record<string, number>;
  family: Record<string, number>;
  gradeEffect: Record<string, number>; // `${category}|${grade}` -> mean log-price offset
}

export interface CategoryError {
  n: number;
  median: number; // median |error| as a fraction (0.068 = 6.8%)
  p90: number;
}

export interface MarketModelBundle {
  version: 1;
  trainedAt: string;
  rows: number;
  devices: number;
  encodings: Encodings;
  anchors: Record<string, number>;
  anchored: GbmModel;
  newDevice: GbmModel;
  metrics: {
    anchored: Record<string, CategoryError>;
    newDevice: Record<string, CategoryError>;
    holdoutRows: number;
  };
}

const MIN_ROWS = 300;
const SHRINK = 5;

export function ensureMarketModelSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trained_at TEXT NOT NULL,
      rows INTEGER NOT NULL,
      metrics_json TEXT,
      report_json TEXT,
      model_json TEXT NOT NULL
    );
    -- Only the prices that moved, so the market's history costs a few KB a week, not 18,000 rows.
    CREATE TABLE IF NOT EXISTS market_price_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      variant TEXT NOT NULL,
      condition TEXT NOT NULL,
      old_price REAL NOT NULL,
      new_price REAL NOT NULL,
      held INTEGER NOT NULL DEFAULT 0,
      changed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_market_price_changes_at ON market_price_changes(changed_at);
  `);
}

export interface PriceChange {
  deviceId: string;
  variant: string;
  condition: string;
  oldPrice: number;
  newPrice: number;
  held: boolean;
}

/** Record this sync's moved and held prices; keep a year of history. */
export function recordPriceChanges(changes: PriceChange[], held: Array<PriceChange & { reason: string }>, at: string): void {
  const db = getDb();
  try {
    ensureMarketModelSchema(db);
    const ins = db.prepare(
      `INSERT INTO market_price_changes (device_id, variant, condition, old_price, new_price, held, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      for (const c of changes) ins.run(c.deviceId, c.variant, c.condition, c.oldPrice, c.newPrice, c.held ? 1 : 0, at);
      db.prepare(`DELETE FROM market_price_changes WHERE changed_at < datetime('now', '-400 days')`).run();
      db.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('market_model:held_prices', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      ).run(JSON.stringify({ at, held: held.slice(0, 200) }));
    })();
  } finally {
    db.close();
  }
}

/** Latest GoRecell price for every enabled device × configuration × condition. */
export function collectTrainingRows(db: Db): TrainingRow[] {
  const rows = db
    .prepare(
      `SELECT sp.product_id AS d, sp.variant AS v, sp.condition AS g, sp.trade_in_price AS p,
              dv.category_id AS c, dv.brand_id AS b, dv.name AS n
       FROM scraped_prices sp
       JOIN (
         SELECT product_id, variant, condition, MAX(scraped_at) AS at
         FROM scraped_prices WHERE competitor_name = 'gorecell' AND trade_in_price > 0
         GROUP BY product_id, variant, condition
       ) latest ON latest.product_id = sp.product_id AND latest.variant = sp.variant
               AND latest.condition = sp.condition AND latest.at = sp.scraped_at
       JOIN devices dv ON dv.id = sp.product_id AND dv.enabled = 1
       WHERE sp.competitor_name = 'gorecell' AND sp.trade_in_price > 0`,
    )
    .all() as Array<{ d: string; v: string; g: string; p: number; c: string | null; b: string | null; n: string }>;
  const seen = new Set<string>();
  const out: TrainingRow[] = [];
  for (const r of rows) {
    const g = toMarketGrade(r.g, "market");
    if (!g || !(r.p >= 5)) continue;
    const key = `${r.d}|${r.v}|${g}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ d: r.d, v: r.v, g, p: r.p, c: r.c || "other", b: r.b || "other", n: r.n || r.d });
  }
  return out;
}

function shrunkMeans(rows: TrainingRow[], y: number[], key: (r: TrainingRow) => string, prior: number) {
  const s: Record<string, [number, number]> = {};
  rows.forEach((r, i) => {
    const k = key(r);
    (s[k] ||= [0, 0]);
    s[k][0] += y[i];
    s[k][1] += 1;
  });
  const out: Record<string, number> = {};
  for (const [k, [sum, cnt]] of Object.entries(s)) out[k] = (sum + prior * SHRINK) / (cnt + SHRINK);
  return out;
}

function encode(rows: TrainingRow[]): Encodings {
  const y = rows.map((r) => Math.log(r.p));
  const prior = y.reduce((a, b) => a + b, 0) / Math.max(1, y.length);
  const category = shrunkMeans(rows, y, (r) => r.c, prior);
  const cg: Record<string, [number, number]> = {};
  rows.forEach((r, i) => {
    const k = `${r.c}|${r.g}`;
    (cg[k] ||= [0, 0]);
    cg[k][0] += y[i];
    cg[k][1] += 1;
  });
  const gradeEffect: Record<string, number> = {};
  for (const [k, [sum, cnt]] of Object.entries(cg)) gradeEffect[k] = sum / cnt - category[k.split("|")[0]];
  return {
    prior,
    category,
    brand: shrunkMeans(rows, y, (r) => `${r.c}|${r.b}`, prior),
    family: shrunkMeans(rows, y, (r) => `${r.c}|${parseName(r.n).family}`, prior),
    gradeEffect,
  };
}

/** A device's price level: its mean log price with the condition effect taken out. */
function anchorsFrom(rows: TrainingRow[], enc: Encodings): Record<string, number> {
  const s: Record<string, [number, number]> = {};
  for (const r of rows) {
    const v = Math.log(r.p) - (enc.gradeEffect[`${r.c}|${r.g}`] ?? 0);
    (s[r.d] ||= [0, 0]);
    s[r.d][0] += v;
    s[r.d][1] += 1;
  }
  const out: Record<string, number> = {};
  for (const [d, [sum, cnt]] of Object.entries(s)) out[d] = sum / cnt;
  return out;
}

const ANCHORED_FEATURES = [...NUMERIC_FEATURES, "te_c", "te_b", "te_fam", "anchor"];
const NEW_FEATURES = [...NUMERIC_FEATURES, "te_c", "te_b", "te_fam"];

function featureRow(
  r: { d: string; v: string; g: MarketGrade; c: string; b: string; n: string },
  enc: Encodings,
  anchor: number,
): Record<string, number> {
  const name = parseName(r.n);
  return {
    ...parseVariant(r.v),
    grade: gradeIndex(r.g),
    gen: name.gen,
    tier: name.tier,
    nyear: name.nyear,
    te_c: enc.category[r.c] ?? enc.prior,
    te_b: enc.brand[`${r.c}|${r.b}`] ?? enc.category[r.c] ?? enc.prior,
    te_fam: enc.family[`${r.c}|${name.family}`] ?? enc.brand[`${r.c}|${r.b}`] ?? enc.category[r.c] ?? enc.prior,
    anchor,
  };
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

async function fitPair(rows: TrainingRow[], params: Partial<GbmParams>) {
  const enc = encode(rows);
  // Out-of-fold anchors: a configuration's own prices never leak into its anchor, so the
  // anchored model learns to price a cell it has not seen (exactly the job it does live).
  const K = 5;
  const fold = rows.map((r) => hash(`${r.d}|${r.v}`) % K);
  const oofAnchor = new Float64Array(rows.length).fill(NaN);
  for (let k = 0; k < K; k++) {
    const a = anchorsFrom(rows.filter((_, i) => fold[i] !== k), enc);
    rows.forEach((r, i) => {
      if (fold[i] === k) oofAnchor[i] = a[r.d] ?? NaN;
    });
  }
  // Every device counts the same: one laptop with 700 configurations must not drown 190 phones.
  const perDevice: Record<string, number> = {};
  for (const r of rows) perDevice[r.d] = (perDevice[r.d] ?? 0) + 1;
  const w = Float64Array.from(rows.map((r) => 1 / Math.sqrt(perDevice[r.d])));
  const y = Float64Array.from(rows.map((r) => Math.log(r.p)));
  const feats = rows.map((r, i) => featureRow(r, enc, oofAnchor[i]));
  const cols = (names: string[]) => names.map((f) => Float64Array.from(feats.map((x) => x[f] ?? NaN)));
  const anchored = await trainGbm(ANCHORED_FEATURES, cols(ANCHORED_FEATURES), y, w, params);
  const newDevice = await trainGbm(NEW_FEATURES, cols(NEW_FEATURES), y, w, params);
  return { enc, anchors: anchorsFrom(rows, enc), anchored, newDevice };
}

function summarise(errs: Array<{ c: string; e: number }>): Record<string, CategoryError> {
  const by: Record<string, number[]> = { all: [] };
  for (const { c, e } of errs) {
    (by[c] ||= []).push(e);
    by.all.push(e);
  }
  const q = (a: number[], p: number) => {
    const s = [...a].sort((x, z) => x - z);
    return s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))] : NaN;
  };
  const out: Record<string, CategoryError> = {};
  for (const [c, a] of Object.entries(by)) {
    if (!a.length) continue;
    out[c] = { n: a.length, median: Math.round(q(a, 0.5) * 1000) / 1000, p90: Math.round(q(a, 0.9) * 1000) / 1000 };
  }
  return out;
}

/**
 * Train on the latest prices, measure accuracy on 10% held out, then refit on everything.
 * Held-out cells are whole configurations for the anchored model (the live job: a missing
 * configuration of a known device) and whole devices for the new-device model.
 */
export async function trainMarketModel(
  opts: { db?: Db; params?: Partial<GbmParams>; save?: boolean } = {},
): Promise<MarketModelBundle | null> {
  const db = opts.db ?? getDb();
  try {
    ensureMarketModelSchema(db);
    const rows = collectTrainingRows(db);
    if (rows.length < MIN_ROWS) return null;
    const params = opts.params ?? {};

    const cellTest = (r: TrainingRow) => hash(`cell|${r.d}|${r.v}`) % 10 === 0;
    const devTest = (r: TrainingRow) => hash(`dev|${r.d}`) % 10 === 0;
    const errA: Array<{ c: string; e: number }> = [];
    const errB: Array<{ c: string; e: number }> = [];
    {
      const fit = await fitPair(rows.filter((r) => !cellTest(r)), params);
      for (const r of rows.filter(cellTest)) {
        const a = fit.anchors[r.d];
        if (a === undefined) continue;
        const pr = Math.exp(predictGbm(fit.anchored, featureRow(r, fit.enc, a)));
        errA.push({ c: r.c, e: Math.abs(pr / r.p - 1) });
      }
    }
    {
      const fit = await fitPair(rows.filter((r) => !devTest(r)), params);
      for (const r of rows.filter(devTest)) {
        const pr = Math.exp(predictGbm(fit.newDevice, featureRow(r, fit.enc, NaN)));
        errB.push({ c: r.c, e: Math.abs(pr / r.p - 1) });
      }
    }

    const final = await fitPair(rows, params);
    const bundle: MarketModelBundle = {
      version: 1,
      trainedAt: new Date().toISOString(),
      rows: rows.length,
      devices: new Set(rows.map((r) => r.d)).size,
      encodings: final.enc,
      anchors: final.anchors,
      anchored: final.anchored,
      newDevice: final.newDevice,
      metrics: { anchored: summarise(errA), newDevice: summarise(errB), holdoutRows: errA.length + errB.length },
    };
    if (opts.save !== false) {
      const report = marketReport(db);
      db.prepare(
        `INSERT INTO market_models (trained_at, rows, metrics_json, report_json, model_json) VALUES (?, ?, ?, ?, ?)`,
      ).run(bundle.trainedAt, bundle.rows, JSON.stringify(bundle.metrics), JSON.stringify(report), JSON.stringify(bundle));
      db.prepare(`DELETE FROM market_models WHERE id NOT IN (SELECT id FROM market_models ORDER BY id DESC LIMIT 2)`).run();
      cached = null;
    }
    return bundle;
  } finally {
    if (!opts.db) db.close();
  }
}

let cached: { id: number; bundle: MarketModelBundle } | null = null;

export function loadMarketModel(db?: Db): MarketModelBundle | null {
  const conn = db ?? getDb();
  try {
    ensureMarketModelSchema(conn);
    const head = conn.prepare(`SELECT id FROM market_models ORDER BY id DESC LIMIT 1`).get() as { id: number } | undefined;
    if (!head) return null;
    if (cached?.id === head.id) return cached.bundle;
    const row = conn.prepare(`SELECT model_json FROM market_models WHERE id = ?`).get(head.id) as { model_json: string };
    cached = { id: head.id, bundle: JSON.parse(row.model_json) as MarketModelBundle };
    return cached.bundle;
  } catch {
    return null;
  } finally {
    if (!db) conn.close();
  }
}

export interface MarketEstimate {
  price: number;
  method: "anchored" | "new-device";
  /** Typical error band from held-out testing (median and 90th percentile). */
  low: number;
  high: number;
  medianError: number;
  trainedAt: string;
}

/**
 * What GoRecell would most likely pay for this device / configuration / condition.
 * `grade` is a store grade (flawless, good, average, fair, defective) unless
 * `gradeKind: "market"` says it is GoRecell's own wording (excellent ... broken).
 */
export function estimateMarketPrice(
  input: { deviceId: string; variant: string; grade: string },
  opts: { db?: Db; bundle?: MarketModelBundle | null; requireAnchor?: boolean; gradeKind?: "store" | "market" } = {},
): MarketEstimate | null {
  const g = toMarketGrade(input.grade, opts.gradeKind ?? "store");
  if (!g) return null;
  const bundle = opts.bundle !== undefined ? opts.bundle : loadMarketModel(opts.db);
  if (!bundle) return null;
  const conn = opts.db ?? getDb();
  let dev: { name: string; category_id: string | null; brand_id: string | null } | undefined;
  try {
    dev = conn.prepare(`SELECT name, category_id, brand_id FROM devices WHERE id = ?`).get(input.deviceId) as typeof dev;
  } finally {
    if (!opts.db) conn.close();
  }
  if (!dev) return null;
  const anchor = bundle.anchors[input.deviceId];
  if (opts.requireAnchor && anchor === undefined) return null;
  const r = { d: input.deviceId, v: input.variant, g, c: dev.category_id || "other", b: dev.brand_id || "other", n: dev.name };
  const anchored = anchor !== undefined;
  const model = anchored ? bundle.anchored : bundle.newDevice;
  const logp = predictGbm(model, featureRow(r, bundle.encodings, anchored ? anchor : NaN));
  const price = Math.exp(logp);
  if (!Number.isFinite(price) || price <= 0) return null;
  const m = anchored ? bundle.metrics.anchored : bundle.metrics.newDevice;
  const err = m[r.c] && m[r.c].n >= 20 ? m[r.c] : m.all ?? { median: 0.2, p90: 0.5, n: 0 };
  return {
    price: Math.round(price),
    method: anchored ? "anchored" : "new-device",
    low: Math.round(price / (1 + err.p90)),
    high: Math.round(price * (1 + err.p90)),
    medianError: err.median,
    trainedAt: bundle.trainedAt,
  };
}

export interface GuardDecision {
  price: number;
  held: boolean;
  reason?: string;
}

/** How far above last week a price may jump before the model is asked whether it is real. */
export const GUARD_JUMP = 1.4;
/** A jump the model does not back (new price this far above its estimate) is held. */
export const GUARD_MODEL_GAP = 1.3;

/**
 * Decide whether a freshly scraped GoRecell price is safe to use.
 *
 * Only sudden increases are held: an overpaid trade-in is money lost, while a price that
 * genuinely dropped must flow through (GoRecell cut iPad 9th gen by a third in Q4 2026; that
 * is the market, not a glitch). An increase is held only when it is both a big jump from
 * last week AND far above what the model expects for this device - a real repricing usually
 * moves a whole device, which the model sees through its other prices.
 */
export function guardScrapedPrice(
  /** grade in GoRecell's wording (excellent, good, fair, cracked, broken), as scraped */
  input: { deviceId: string; variant: string; grade: string; newPrice: number; previousPrice: number | null },
  opts: { db?: Db; bundle?: MarketModelBundle | null } = {},
): GuardDecision {
  const { newPrice, previousPrice } = input;
  if (!previousPrice || previousPrice <= 0 || newPrice <= previousPrice * GUARD_JUMP) {
    return { price: newPrice, held: false };
  }
  const est = estimateMarketPrice(input, { ...opts, requireAnchor: true, gradeKind: "market" });
  if (!est) return { price: newPrice, held: false };
  if (newPrice > est.price * GUARD_MODEL_GAP) {
    return {
      price: previousPrice,
      held: true,
      reason: `jumped ${previousPrice} -> ${newPrice} (+${Math.round((newPrice / previousPrice - 1) * 100)}%), market model expects ~${est.price}`,
    };
  }
  return { price: newPrice, held: false };
}

/** How GoRecell's prices moved over the last `days` days (from market_price_changes). */
export function marketReport(db: Db, days = 30): {
  days: number;
  changed: number;
  rose: number;
  fell: number;
  held: number;
  byCategory: Record<string, { changed: number; medianChangePct: number; rose: number; fell: number }>;
  biggestMoves: Array<{ deviceId: string; variant: string; condition: string; before: number; after: number; changePct: number; at: string; held: boolean }>;
} {
  ensureMarketModelSchema(db);
  const rows = db
    .prepare(
      `SELECT m.device_id AS d, m.variant AS v, m.condition AS g, m.old_price AS before, m.new_price AS after,
              m.held, m.changed_at AS at, dv.category_id AS c
       FROM market_price_changes m LEFT JOIN devices dv ON dv.id = m.device_id
       WHERE m.changed_at >= datetime('now', ?)`,
    )
    .all(`-${Math.max(1, Math.floor(days))} days`) as Array<{ d: string; v: string; g: string; before: number; after: number; held: number; at: string; c: string | null }>;
  const by: Record<string, number[]> = {};
  for (const r of rows) if (!r.held) (by[r.c || "other"] ||= []).push(r.after / r.before - 1);
  const byCategory: Record<string, { changed: number; medianChangePct: number; rose: number; fell: number }> = {};
  for (const [c, a] of Object.entries(by)) {
    const s = [...a].sort((x, z) => x - z);
    byCategory[c] = {
      changed: a.length,
      medianChangePct: Math.round(s[Math.floor((s.length - 1) / 2)] * 1000) / 10,
      rose: a.filter((x) => x > 0).length,
      fell: a.filter((x) => x < 0).length,
    };
  }
  const moves = rows.map((r) => ({
    deviceId: r.d, variant: r.v, condition: r.g, before: r.before, after: r.after,
    changePct: Math.round((r.after / r.before - 1) * 1000) / 10, at: r.at, held: Boolean(r.held),
  }));
  return {
    days,
    changed: rows.filter((r) => !r.held).length,
    rose: moves.filter((m) => !m.held && m.changePct > 0).length,
    fell: moves.filter((m) => !m.held && m.changePct < 0).length,
    held: rows.filter((r) => r.held).length,
    byCategory,
    biggestMoves: moves.sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct)).slice(0, 20),
  };
}

/** Status for the admin API: when the model last trained, how accurate it is, what it held. */
export function marketModelStatus(db?: Db) {
  const conn = db ?? getDb();
  try {
    ensureMarketModelSchema(conn);
    const head = conn
      .prepare(`SELECT trained_at, rows, metrics_json, report_json FROM market_models ORDER BY id DESC LIMIT 1`)
      .get() as { trained_at: string; rows: number; metrics_json: string; report_json: string | null } | undefined;
    const held = conn.prepare(`SELECT value FROM settings WHERE key = 'market_model:held_prices'`).get() as
      | { value: string }
      | undefined;
    return {
      trained: Boolean(head),
      trainedAt: head?.trained_at ?? null,
      rows: head?.rows ?? 0,
      accuracy: head ? JSON.parse(head.metrics_json) : null,
      market: head?.report_json ? JSON.parse(head.report_json) : null,
      heldLastSync: held ? JSON.parse(held.value) : [],
    };
  } finally {
    if (!db) conn.close();
  }
}

export { GRADE_ORDER };
