/**
 * Full-catalog GoRecell price sync.
 * For every mapped device: scrape product-page query_data, replace guessed
 * storages with real storage tiers, and write exact prices per storage × grade.
 */
import { guardScrapedPrice, loadMarketModel, recordPriceChanges, type PriceChange } from "./marketModel/index.js";
import { getDb } from "../db/migrate.js";
import { parseQueryData } from "../pricing-engine/adapters/gorecellStepFlowAdapter.js";
import { computeQueryFlowPriceMulti, configKey, enumerateConfigs, specHeading } from "./gorecellConfigs.js";
import { persistScrapedRows } from "../pricing-engine/orchestrator.js";
import {
  COMPETITOR_TO_STORE,
  type CompetitorCondition,
  type ScrapedPrice,
  type StoreCondition,
} from "../pricing-engine/types.js";
import { isCompoundVariant } from "../pricing-engine/deviceMatch.js";
import {
  applyCompetitorSourceToPrices,
  getFrontendPricingConfig,
  setFrontendPricingConfig,
} from "./competitorPricing.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const STEP_FLOW = "https://gorecell.ca/step-flow/";
const PRODUCT_BASE = "https://gorecell.ca/product/";
/** Most configurations read per product (the largest GoRecell laptop has ~700). */
const CONFIG_CAP = 3000;

// Mirrors the adapter's broadened map — synonyms GoRecell's step-flow theme
// has shipped at least once. Keeping them in both places means a single
// theme rebuild doesn't take down both scrape paths.
const COND_MAP: Array<{ label: RegExp; condition: CompetitorCondition }> = [
  { label: /^(like\s*new|mint|pristine|new)$/i, condition: "excellent" },
  { label: /^(good|great|very\s*good)$/i, condition: "good" },
  { label: /^(fair|average|decent|okay)$/i, condition: "fair" },
  { label: /^(cracked|damaged|issues?|screen\s*cracked)/i, condition: "cracked" },
  { label: /^(defective|broken|non[-\s]?working|dead|not\s*working)$/i, condition: "broken" },
];

interface StepProduct {
  _id?: number | string;
  _name?: string;
  _url?: string;
  name?: string;
  _categories_names?: string;
  _barands_names?: string;
}

/** GoRecell's shop categories -> ours. */
const CATEGORY_FROM_GORECELL: Record<string, string> = {
  smartphone: "smartphone",
  tablet: "tablet",
  smartwatch: "smartwatch",
  "gaming console": "gaming-console",
  macbook: "laptop",
  laptops: "laptop",
  "microsoft surface": "laptop",
  vr: "vr",
  mac: "computer",
  imac: "computer",
  monitors: "monitor",
};

function slugify(s: string): string {
  return s.toLowerCase().replace(/\+/g, " plus ").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

const LEADING_BRAND = /^(apple|samsung|google|motorola|microsoft|sony|lg|huawei|oneplus|asus|lenovo|nokia|htc|dell|hp)\s+/;

/**
 * A model's identity as a shopper names it, so "iPad Mini 5" and "iPad mini (5th gen)" are
 * one product while "Galaxy S24" and "Galaxy S24+" stay two. Used to stop the import
 * re-adding a model the catalogue already lists under another spelling.
 */
export function modelKey(name: string): string {
  let n = String(name || "").toLowerCase();
  n = n.replace(/\+/g, " plus ").replace(/&/g, " and ");
  n = n.replace(/(\d+)\s*(?:st|nd|rd|th)\b\s*(?:gen(?:eration)?\b)?/g, "$1");
  n = n.replace(/\bgen(?:eration)?\b/g, " ");
  n = n.replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  return n.replace(LEADING_BRAND, "").trim();
}

/**
 * Add the GoRecell products we do not list yet (new models: iPhone 18 Pro, Pixel 11, Fold8 …).
 * A product is new only when no device - enabled OR retired - has its slug or name and none is
 * mapped to its GoRecell id, so models staff retired as duplicates stay retired. A product whose
 * modelKey matches a device in the same category is the same model spelled differently and is
 * reported in `duplicates`, not created. Prices come
 * from the sync that follows; nothing is seeded or guessed here.
 */
export async function importMissingGorecellProducts(
  products: StepProduct[],
  opts: { max?: number } = {},
): Promise<{ created: string[]; errors: string[]; duplicates: string[] }> {
  const created: string[] = [];
  const errors: string[] = [];
  const duplicates: string[] = [];
  const db = getDb();
  const mapRows = db
    .prepare(`SELECT key, value FROM settings WHERE key LIKE 'gorecell_product_map:%'`)
    .all() as Array<{ key: string; value: string }>;
  const mapped = new Set(mapRows.map((r) => String(r.value)));
  const mappedDevices = new Set(mapRows.map((r) => r.key.slice("gorecell_product_map:".length)));
  const ids = new Set((db.prepare(`SELECT id FROM devices`).all() as Array<{ id: string }>).map((r) => r.id));
  const rows = db.prepare(`SELECT id, name, category_id FROM devices`).all() as Array<{
    id: string;
    name: string;
    category_id: string;
  }>;
  const names = new Set(rows.map((r) => r.name.trim().toLowerCase()));
  const models = new Map(rows.map((r) => [`${r.category_id}|${modelKey(r.name)}`, r.id]));
  db.close();
  const max = opts.max ?? 40;
  for (const p of products) {
    if (created.length >= max) break;
    const gid = p._id != null ? String(p._id) : "";
    const slug = String(p._url || "").match(/\/product\/([^/]+)/)?.[1]?.toLowerCase() ?? "";
    const name = String(p._name || "").trim().replace(/^IPhone/, "iPhone");
    const cat = CATEGORY_FROM_GORECELL[String(p._categories_names || "").trim().toLowerCase()];
    if (!gid || !slug || !name || !cat) continue;
    if (mapped.has(gid) || ids.has(slug) || names.has(name.toLowerCase())) continue;
    const same = models.get(`${cat}|${modelKey(name)}`);
    if (same) {
      duplicates.push(`${name} = ${same}`);
      if (!mappedDevices.has(same)) {
        // the listed model had no GoRecell link: give it this product's, so it gets prices
        try {
          const w = getDb();
          w.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))`).run(
            `gorecell_product_map:${same}`,
            gid,
          );
          w.close();
          mappedDevices.add(same);
          mapped.add(gid);
        } catch (e) {
          errors.push(`link ${same}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      continue;
    }
    const brandName = String(p._barands_names || "").split(",")[0].trim() || name.split(/\s+/)[0];
    try {
      const w = getDb();
      w.transaction(() => {
        const found = w
          .prepare(`SELECT id FROM brands WHERE category_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`)
          .get(cat, brandName) as { id: string } | undefined;
        const brandId = found?.id ?? `${slugify(brandName)}-${cat}`.slice(0, 48);
        if (!found) {
          w.prepare(
            `INSERT INTO brands (id, name, category_id, enabled) VALUES (?, ?, ?, 1) ON CONFLICT(id) DO NOTHING`,
          ).run(brandId, brandName, cat);
        }
        w.prepare(
          `INSERT INTO devices (id, category_id, brand_id, name, storages, image_url, enabled) VALUES (?, ?, ?, ?, '[]', NULL, 1)`,
        ).run(slug, cat, brandId, name);
        w.prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
        ).run(`gorecell_product_map:${slug}`, gid);
      })();
      w.close();
      created.push(slug);
      ids.add(slug);
      names.add(name.toLowerCase());
      models.set(`${cat}|${modelKey(name)}`, slug);
      mapped.add(gid);
    } catch (e) {
      errors.push(`import ${slug}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { created, errors, duplicates };
}

interface QueryRule {
  title: string;
  price: string;
  price_formate: string;
}

interface QueryQuestion {
  title: string;
  rules: Record<string, QueryRule>;
}

type QueryData = Record<string, QueryQuestion>;

export interface CatalogSyncOptions {
  /** Cap devices processed (0 = all). */
  limit?: number;
  /** Pause between product fetches (ms). */
  delayMs?: number;
  /** When true (default), set frontend mode to beat so quotes undercut slightly. */
  applyBeat?: boolean;
  /** Override beat percent when applyBeat is true (default 2). */
  beatPercent?: number;
  /** Set frontend source to gorecell after sync (default true). */
  setFrontend?: boolean;
  /** Optional device id filter (substring match). */
  deviceFilter?: string;
  /** Add GoRecell products we do not list yet before syncing (default true for a full run). */
  importMissing?: boolean;
  onProgress?: (info: { done: number; total: number; deviceId: string; ok: boolean }) => void;
}

export interface CatalogSyncResult {
  ok: boolean;
  devicesAttempted: number;
  devicesOk: number;
  devicesFailed: number;
  /** GoRecell links moved off retired duplicates onto their live twin this run. */
  linksMoved?: Array<{ from: string; to: string }>;
  storagesUpdated: number;
  priceRowsUpserted: number;
  scrapedRows: number;
  /** GoRecell products added to the catalog this run. */
  devicesImported?: string[];
  errors: string[];
  /** Prices that moved since the last sync (recorded in market_price_changes). */
  priceChanges?: number;
  /** Suspicious jumps the market model held at last week's price. */
  pricesHeld?: number;
  durationMs: number;
  frontend?: ReturnType<typeof getFrontendPricingConfig>;
}

async function fetchHtml(url: string, retries = 3): Promise<{ ok: boolean; status: number; html: string }> {
  let lastStatus = 0;
  let lastHtml = "";
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      // A hung connection used to stall the whole weekly run (and hold its "already running"
      // lock) until the server restarted; 30 s is far above a normal product page.
      const res = await fetch(url, {
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-CA,en;q=0.9",
        },
        signal: AbortSignal.timeout(30_000),
      });
      lastStatus = res.status;
      lastHtml = await res.text();
      if (res.ok) return { ok: true, status: res.status, html: lastHtml };
      // Back off on rate limits / transient errors
      if (!(res.status === 429 || res.status >= 500)) break;
    } catch {
      // network error or timeout: as transient as a 5xx (status 0 also sends it to the retry queue)
      lastStatus = 0;
      lastHtml = "";
    }
    if (attempt < retries) await sleep(800 * (attempt + 1) * (attempt + 1));
  }
  return { ok: false, status: lastStatus, html: lastHtml };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadStepFlowIndex(): Promise<{
  byId: Map<string, StepProduct>;
  byUrlSlug: Map<string, StepProduct>;
}> {
  const byId = new Map<string, StepProduct>();
  const byUrlSlug = new Map<string, StepProduct>();
  try {
    const { ok, html } = await fetchHtml(STEP_FLOW);
    if (!ok) return { byId, byUrlSlug };
    const m = html.match(/var\s+products\s*=\s*(\[[\s\S]*?\]);/);
    if (!m) return { byId, byUrlSlug };
    const products = JSON.parse(m[1]) as StepProduct[];
    for (const p of products) {
      if (p._id != null) byId.set(String(p._id), p);
      const url = String(p._url || "");
      const slug = url.match(/\/product\/([^/]+)/)?.[1];
      if (slug) byUrlSlug.set(slug.toLowerCase(), p);
    }
  } catch {
    /* fall back to slug URLs */
  }
  return { byId, byUrlSlug };
}

function findConditionQuestion(data: QueryData): QueryQuestion | null {
  for (const q of Object.values(data)) {
    if (/condition/i.test(q.title)) return q;
  }
  for (const q of Object.values(data)) {
    const titles = Object.values(q.rules || {}).map((r) => r.title.toLowerCase());
    if (titles.some((t) => /like new|good|fair|defective|cracked/.test(t))) return q;
  }
  return null;
}

function mapConditionRules(
  q: QueryQuestion,
): Array<{ condition: CompetitorCondition; rule: QueryRule; label: string }> {
  const out: Array<{ condition: CompetitorCondition; rule: QueryRule; label: string }> = [];
  const used = new Set<string>();
  for (const { label, condition } of COND_MAP) {
    const rule = Object.values(q.rules || {}).find((r) => label.test(r.title.trim()));
    if (!rule || used.has(condition)) continue;
    used.add(condition);
    out.push({ condition, rule, label: rule.title });
  }
  return out;
}

function parseBasePrice(html: string): number {
  const baseMatch =
    html.match(/class="[^"]*product-price[^"]*"[^>]*data-price="([^"]*)"/i) ||
    html.match(/data-price="([^"]*)"[^>]*class="[^"]*product-price/i);
  if (!baseMatch) return 0;
  const n = Number(baseMatch[1]);
  // Negative or non-finite base prices come up when the theme ships a broken
  // template; the percent branch of computeQueryFlowPrice inverts on a
  // negative seed, so silently coerce to 0 and let the storage fixed price
  // drive the math.
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function brandFromDevice(brandId: string | null, name: string): string {
  if (brandId) {
    const base = brandId.replace(
      /-(smartphone|tablet|smartwatch|laptop|computer|gaming-console|vr|monitor)$/i,
      "",
    );
    return base
      .split("-")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  }
  return name.split(/\s+/)[0] || "Unknown";
}

/**
 * Sync exact per-storage GoRecell prices into scraped_prices + prices,
 * and correct device.storages from live query_data (drops RAM false-positives).
 */
/** "iPhone SE (3rd gen)", "iPhone SE 3rd Gen" -> "iphonese3": one product, written two ways. */
export function modelNameKey(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(apple|google|samsung)\b/g, " ")
    .replace(/(\d+)(st|nd|rd|th)\b/g, "$1")
    .replace(/\b(gen|generation)\b/g, " ")
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * The catalog dedupe retires duplicate rows (enabled = 0) but used to leave their GoRecell link
 * behind, so the live twin ("iPad (10th gen)") was never priced while the sync kept failing on
 * the retired "iPad 10th Gen". Move such a link to the one live device of the same category and
 * model name that has no link of its own. Ambiguous or twinless links are left for the report.
 */
export function repointRetiredMaps(): Array<{ from: string; to: string }> {
  const db = getDb();
  const moved: Array<{ from: string; to: string }> = [];
  try {
    const stale = db
      .prepare(
        `SELECT s.key, d.id, d.name, d.category_id FROM settings s JOIN devices d ON d.id = substr(s.key, 22)
         WHERE s.key LIKE 'gorecell_product_map:%' AND d.enabled = 0`,
      )
      .all() as Array<{ key: string; id: string; name: string; category_id: string }>;
    if (!stale.length) return moved;
    const live = db
      .prepare(
        `SELECT id, name, category_id FROM devices d WHERE enabled = 1
         AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key = 'gorecell_product_map:' || d.id)`,
      )
      .all() as Array<{ id: string; name: string; category_id: string }>;
    const move = db.transaction((from: string, to: string) => {
      for (const prefix of ["gorecell_product_map:", "gorecell_product_url:"]) {
        db.prepare(`UPDATE OR IGNORE settings SET key = ? WHERE key = ?`).run(prefix + to, prefix + from);
        db.prepare(`DELETE FROM settings WHERE key = ?`).run(prefix + from);
      }
    });
    const taken = new Set<string>();
    for (const r of stale) {
      const k = modelNameKey(r.name);
      const twins = live.filter((d) => d.category_id === r.category_id && !taken.has(d.id) && modelNameKey(d.name) === k);
      if (twins.length !== 1) continue;
      move(r.id, twins[0].id);
      taken.add(twins[0].id);
      moved.push({ from: r.id, to: twins[0].id });
    }
  } finally {
    db.close();
  }
  return moved;
}

/** Prices the market model held at the last sync: `${device}|${variant}|${condition}` -> scraped price. */
function previouslyHeld(): Map<string, number> {
  const out = new Map<string, number>();
  const db = getDb();
  try {
    const row = db.prepare(`SELECT value FROM settings WHERE key = 'market_model:held_prices'`).get() as
      | { value: string }
      | undefined;
    const parsed = row ? (JSON.parse(row.value) as { held?: PriceChange[] }) : null;
    for (const h of parsed?.held ?? []) out.set(`${h.deviceId}|${h.variant}|${h.condition}`, h.newPrice);
  } catch {
    /* no history yet */
  } finally {
    db.close();
  }
  return out;
}

export async function syncGorecellCatalogPrices(
  opts: CatalogSyncOptions = {},
): Promise<CatalogSyncResult> {
  const started = Date.now();
  const delayMs = opts.delayMs ?? 120;
  const errors: string[] = [];
  let devicesOk = 0;
  let devicesFailed = 0;
  let storagesUpdated = 0;
  let priceRowsUpserted = 0;
  const scraped: ScrapedPrice[] = [];
  /** device id -> the configuration keys GoRecell offers today (devices read OK this run) */
  const synced = new Map<string, Set<string>>();
  const scrapedAt = new Date().toISOString();
  // Last week's market model guards this week's prices (it is retrained after the sync).
  const marketModel = loadMarketModel();
  const priceChanges: PriceChange[] = [];
  const heldPrices: Array<PriceChange & { reason: string }> = [];
  // A jump held last week that GoRecell shows again is real repricing, not a glitch: take it.
  const heldBefore = previouslyHeld();

  const { byId, byUrlSlug } = await loadStepFlowIndex();
  let imported: string[] = [];
  if (opts.importMissing !== false && !opts.deviceFilter && !opts.limit && byId.size > 0) {
    const r = await importMissingGorecellProducts([...byId.values()]);
    imported = r.created;
    errors.push(...r.errors);
  }

  const linksMoved = opts.deviceFilter || opts.limit ? [] : repointRetiredMaps();

  const db = getDb();
  let maps = db
    .prepare(
      `SELECT key, value FROM settings WHERE key LIKE 'gorecell_product_map:%' ORDER BY key`,
    )
    .all() as Array<{ key: string; value: string }>;
  db.close();

  if (opts.deviceFilter) {
    const f = opts.deviceFilter.toLowerCase();
    if (f.startsWith("id:") || f.startsWith("gorecell_product_map:")) {
      const id = f.replace(/^id:/, "").replace(/^gorecell_product_map:/, "");
      maps = maps.filter((m) => m.key === `gorecell_product_map:${id}`);
    } else {
      maps = maps.filter((m) => m.key.toLowerCase().includes(f));
    }
  }
  if (opts.limit && opts.limit > 0) {
    maps = maps.slice(0, opts.limit);
  }

  const total = maps.length;

  // A product refused with 429 / 5xx goes to the back of the queue once, after a pause, so a
  // short GoRecell rate limit does not cost the device a week of prices.
  const work = [...maps];
  let retryPauseDone = false;
  for (let i = 0; i < work.length; i++) {
    const isRetry = i >= maps.length;
    if (isRetry && !retryPauseDone) {
      retryPauseDone = true;
      await sleep(30_000);
    }
    const { key, value: gorecellId } = work[i];
    const deviceId = key.replace(/^gorecell_product_map:/, "");

    const dbDev = getDb();
    const device = dbDev
      .prepare(
        `SELECT id, name, brand_id, category_id, storages FROM devices WHERE id = ? AND enabled = 1`,
      )
      .get(deviceId) as
      | { id: string; name: string; brand_id: string; category_id: string; storages: string }
      | undefined;
    dbDev.close();

    if (!device) {
      // repointRetiredMaps already moved every link that has one clear live twin.
      const dbChk = getDb();
      const retired = dbChk.prepare(`SELECT 1 FROM devices WHERE id = ? AND enabled = 0`).get(deviceId);
      dbChk.close();
      devicesFailed += 1;
      errors.push(
        retired
          ? `GoRecell link on retired device ${deviceId} with no single live twin; relink it in admin`
          : `missing device ${deviceId}`,
      );
      opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: false });
      continue;
    }

    const product = byId.get(String(gorecellId)) || byUrlSlug.get(deviceId.toLowerCase());
    const url = (product?._url && String(product._url)) || `${PRODUCT_BASE}${deviceId}/`;

    try {
      const { ok, status, html } = await fetchHtml(url);
      if (!ok) {
        if (!isRetry && (status === 429 || status >= 500 || status === 0)) {
          work.push(work[i]);
          if (delayMs) await sleep(delayMs);
          continue;
        }
        devicesFailed += 1;
        errors.push(`${deviceId}: ${status ? `HTTP ${status}` : "no response (network error or timeout)"} @ ${url}`);
        opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: false });
        if (delayMs) await sleep(delayMs);
        continue;
      }

      const data = parseQueryData(html) as QueryData | null;
      if (!data) {
        devicesFailed += 1;
        errors.push(`${deviceId}: no query_data @ ${url}`);
        opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: false });
        if (delayMs) await sleep(delayMs);
        continue;
      }

      const conditionQ = findConditionQuestion(data);
      if (!conditionQ) {
        devicesFailed += 1;
        errors.push(`${deviceId}: missing condition @ ${url}`);
        opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: false });
        if (delayMs) await sleep(delayMs);
        continue;
      }

      const conditions = mapConditionRules(conditionQ);
      if (!conditions.length) {
        devicesFailed += 1;
        errors.push(`${deviceId}: no mappable conditions @ ${url}`);
        opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: false });
        if (delayMs) await sleep(delayMs);
        continue;
      }

      // Every configuration GoRecell offers: each path through its processor / graphics /
      // memory + drive / size … questions, including the ones that only appear after an
      // earlier answer (Mac mini 2024: three processors, each with its own memory/drive list).
      // The condition question is never a configuration, even when its title lacks the word
      // "condition" and only its answers gave it away (it would be counted twice otherwise).
      const configs = enumerateConfigs(data, CONFIG_CAP, conditionQ);
      if (configs.length >= CONFIG_CAP) {
        errors.push(`${deviceId}: more than ${CONFIG_CAP} configurations - the rest were not priced @ ${url}`);
      }
      const storages: string[] = [];
      const seen = new Set<string>();
      const keyed: Array<{ variant: string; config: (typeof configs)[number] }> = [];
      for (const config of configs) {
        const variant = configKey(config.parts);
        if (seen.has(variant)) continue;
        seen.add(variant);
        storages.push(variant);
        keyed.push({ variant, config });
      }
      if (!storages.length) {
        storages.push("default");
        keyed.push({ variant: "default", config: { parts: [], rules: [] } });
      }
      const compound = storages.some((v) => isCompoundVariant(v));
      const headings = keyed[0]?.config.parts.map((p) => specHeading(p.question)) ?? [];

      const basePrice = parseBasePrice(html);
      const make = brandFromDevice(device.brand_id, device.name);
      const devicePrices: Array<{ storage: string; grade: StoreCondition; price: number }> = [];
      const dbPrev = getDb();
      const previous = new Map(
        (
          dbPrev
            .prepare(
              `SELECT variant, condition, trade_in_price AS p FROM scraped_prices
               WHERE competitor_name = 'gorecell' AND product_id = ? AND trade_in_price > 0`,
            )
            .all(deviceId) as Array<{ variant: string; condition: string; p: number }>
        ).map((r) => [`${r.variant}|${r.condition}`, r.p]),
      );
      dbPrev.close();

      for (const { variant, config } of keyed) {
        for (const { condition, rule: condRule, label } of conditions) {
          const scrapedPrice = computeQueryFlowPriceMulti([...config.rules, condRule], basePrice);
          if (!scrapedPrice || scrapedPrice < 5) continue;
          const prev = previous.get(`${variant}|${condition}`) ?? null;
          const seenBefore = heldBefore.get(`${deviceId}|${variant}|${condition}`);
          const confirmed = seenBefore !== undefined && Math.abs(seenBefore / scrapedPrice - 1) <= 0.05;
          const guard = confirmed
            ? { price: scrapedPrice, held: false }
            : guardScrapedPrice(
                { deviceId, variant, grade: condition, newPrice: scrapedPrice, previousPrice: prev },
                { bundle: marketModel },
              );
          const price = guard.price;
          if (prev && prev !== scrapedPrice) {
            const change = { deviceId, variant, condition, oldPrice: prev, newPrice: scrapedPrice, held: guard.held };
            priceChanges.push(change);
            if (guard.held) heldPrices.push({ ...change, reason: guard.reason || "held" });
          }
          const storeGrade = COMPETITOR_TO_STORE[condition];
          devicePrices.push({ storage: variant, grade: storeGrade, price });
          scraped.push({
            competitor_name: "gorecell",
            make,
            model: device.name,
            product_id: deviceId,
            variant,
            condition,
            trade_in_price: price,
            sell_price: null,
            currency: "CAD",
            raw: {
              source: url,
              engine: "gorecell-query-flow",
              payload: {
                configuration: config.parts,
                configurationPrices: config.rules.map((r) => r.price),
                condition: label,
                conditionPrice: condRule.price,
                conditionFormat: condRule.price_formate,
                computed: scrapedPrice,
                ...(guard.held ? { heldByMarketModel: guard.reason } : {}),
              },
            },
            scraped_at: scrapedAt,
          });
        }
      }

      if (!devicePrices.length) {
        // The page loaded but nothing on it priced (a question layout this sync does not read).
        // Reporting that is the point: counted as OK it would sit unpriced without anyone knowing.
        devicesFailed += 1;
        errors.push(`${deviceId}: GoRecell page loaded but no configuration priced @ ${url}`);
        opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: false });
        if (delayMs) await sleep(delayMs);
        continue;
      }

      const allowed = new Set(devicePrices.map((p) => p.storage));
      // Only expose storage tiers that actually have live prices
      const pricedStorages = storages.filter((s) => allowed.has(s));
      const finalStorages = pricedStorages.length ? pricedStorages : storages;

      const dbWrite = getDb();
      const tx = dbWrite.transaction(() => {
        // Drop storage tiers this competitor no longer offers — but only rows
        // THIS sync owns.
        //
        // A partial scrape is normal: GoRecell can return 128GB and miss 256GB
        // on a flaky load. The previous version deleted every price row for the
        // missing tiers regardless of origin, so one bad page permanently wiped
        // manual, baseline and seeded prices and stripped those capacities off
        // the device. Restricting the delete to `source LIKE 'gorecell%'` means
        // a partial scrape can only retire its own stale rows; independently
        // sourced prices survive and keep the device quotable.
        const existing = dbWrite
          .prepare(
            `SELECT storage FROM prices WHERE device_id = ? AND source LIKE 'gorecell%'`,
          )
          .all(deviceId) as Array<{ storage: string }>;
        const keep = new Set(finalStorages);
        for (const row of existing) {
          if (!keep.has(row.storage)) {
            dbWrite
              .prepare(
                `DELETE FROM prices WHERE device_id = ? AND storage = ? AND source LIKE 'gorecell%'`,
              )
              .run(deviceId, row.storage);
          }
        }

        const upsert = dbWrite.prepare(
          `INSERT INTO prices (device_id, storage, condition_grade, base_price, source, updated_at)
           VALUES (?, ?, ?, ?, 'gorecell', datetime('now'))
           ON CONFLICT(device_id, storage, condition_grade) DO UPDATE SET
             base_price = excluded.base_price, source = excluded.source, updated_at = datetime('now')`,
        );
        for (const p of devicePrices) {
          upsert.run(deviceId, p.storage, p.grade, p.price);
          priceRowsUpserted += 1;
        }

        // Offer exactly the tiers that ended up priced — computed after the
        // writes, from any source, so a partial scrape narrows the picker only
        // when a tier genuinely has no price left. Falls back to the declared
        // list if somehow nothing is priced, so a device never loses every
        // option to a bad run.
        const pricedNow = (
          dbWrite
            .prepare(
              `SELECT DISTINCT storage FROM prices WHERE device_id = ? AND base_price > 0`,
            )
            .all(deviceId) as Array<{ storage: string }>
        ).map((r) => r.storage);
        const offered = storages.filter((s) => pricedNow.includes(s));
        // A configuration device lists exactly GoRecell's configurations: an old "2TB" or "32GB"
        // price row left by another source is not one of them and would make the picker unanswerable.
        const extras = compound ? [] : pricedNow.filter((s) => !storages.includes(s));
        const nextStorages = [...offered, ...extras];
        dbWrite
          .prepare(`UPDATE devices SET storages = ? WHERE id = ?`)
          .run(JSON.stringify(nextStorages.length ? nextStorages : storages), deviceId);

        dbWrite
          .prepare(
            `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
          )
          .run(`gorecell_product_url:${deviceId}`, url);
        // Headings for the step-by-step picker ("Processor", "Configuration" …), one per level.
        const qKey = `variant_questions:${deviceId}`;
        if (compound && headings.length > 1) {
          dbWrite
            .prepare(
              `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
            )
            .run(qKey, JSON.stringify(headings));
        } else {
          dbWrite.prepare(`DELETE FROM settings WHERE key = ?`).run(qKey);
        }
      });
      tx();
      dbWrite.close();

      synced.set(deviceId, new Set(storages));
      storagesUpdated += 1;
      devicesOk += 1;
      opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: true });
    } catch (e) {
      devicesFailed += 1;
      errors.push(`${deviceId}: ${e instanceof Error ? e.message : String(e)}`);
      opts.onProgress?.({ done: Math.min(i + 1, total), total, deviceId, ok: false });
    }

    if (delayMs) await sleep(delayMs);
  }

  const scrapedRows = scraped.length ? persistScrapedRows(scraped, "gorecell-query-flow") : 0;
  if (!opts.deviceFilter && !opts.limit) {
    try {
      recordPriceChanges(priceChanges, heldPrices, scrapedAt);
    } catch (e) {
      errors.push(`info: price history not recorded: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (heldPrices.length) {
    errors.push(
      `info: market model held ${heldPrices.length} suspicious price jump(s) at last week's price: ${heldPrices
        .slice(0, 3)
        .map((h) => `${h.deviceId} ${h.variant} ${h.condition} ${h.reason}`)
        .join("; ")}`,
    );
  }

  // Retire what GoRecell no longer offers for the devices read this run: scraped rows and
  // GoRecell price rows under keys that are not one of today's configurations (the old
  // collapsed "2TB" / "32GB" tiers). Without this the mirror below would copy the stale
  // scraped rows straight back into the price table.
  if (synced.size) {
    const dbClean = getDb();
    const tx = dbClean.transaction(() => {
      const oldScraped = dbClean.prepare(
        `SELECT DISTINCT variant FROM scraped_prices WHERE competitor_name = 'gorecell' AND product_id = ?`,
      );
      const delScraped = dbClean.prepare(
        `DELETE FROM scraped_prices WHERE competitor_name = 'gorecell' AND product_id = ? AND variant = ?`,
      );
      const oldPrices = dbClean.prepare(
        `SELECT DISTINCT storage FROM prices WHERE device_id = ? AND source LIKE 'gorecell%'`,
      );
      const delPrices = dbClean.prepare(
        `DELETE FROM prices WHERE device_id = ? AND storage = ? AND source LIKE 'gorecell%'`,
      );
      for (const [deviceId, keep] of synced) {
        for (const { variant } of oldScraped.all(deviceId) as Array<{ variant: string }>) {
          if (!keep.has(variant)) delScraped.run(deviceId, variant);
        }
        for (const { storage } of oldPrices.all(deviceId) as Array<{ storage: string }>) {
          if (!keep.has(storage)) delPrices.run(deviceId, storage);
        }
      }
    });
    tx();
    dbClean.close();
  }

  // Opt-in only. This used to default to on, so every weekly sync and every
  // "sync catalog" press reset the shop's chosen rule to gorecell / beat 2%.
  if (opts.setFrontend === true) {
    const beat = opts.beatPercent ?? 2;
    setFrontendPricingConfig({
      source: "gorecell",
      mode: opts.applyBeat === false ? "match" : "beat",
      beatPercent: beat,
    });
  }

  // Mirror latest scraped into prices (keeps fair/average bridge consistent)
  applyCompetitorSourceToPrices("gorecell");

  return {
    ok: devicesOk > 0,
    devicesAttempted: total,
    devicesOk,
    devicesFailed,
    linksMoved,
    storagesUpdated,
    priceRowsUpserted,
    scrapedRows,
    devicesImported: imported,
    errors: errors.slice(0, 80),
    priceChanges: priceChanges.length,
    pricesHeld: heldPrices.length,
    durationMs: Date.now() - started,
    frontend: getFrontendPricingConfig(),
  };
}
