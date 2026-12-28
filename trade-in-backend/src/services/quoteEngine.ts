/**
 * Shared server-side quote calculation.
 * Widget submit and /api/quote must use the same path so clients cannot invent prices.
 */
import { getDb } from "../db/migrate.js";
import { getFrontendPricingConfig, resolveFrontendBasePrice } from "./competitorPricing.js";
import { estimateMarketPrice } from "./marketModel/index.js";

export interface QuoteInput {
  deviceId: string;
  storage: string;
  /**
   * Second spec axis, for devices priced on more than one (laptops list both a
   * drive size and a memory config). Optional: phones and tablets have one axis.
   */
  memory?: string | null;
  conditionGrade: string;
  carrier?: string | null;
  batteryHealth?: number | null;
  promoCode?: string | null;
  /** When store-credit, customer offer is boosted +5% (matches checkout UI). */
  payoutMethod?: string | null;
}

export interface QuoteResult {
  quotedPrice: number;
  basePrice: number;
  priceSource: string;
  priceMode: string;
  competitorPrice: number | null;
  scaledFromExcellent: boolean;
  scrapedAt: string | null;
  fromManualTable: boolean;
  promoApplied: boolean;
  storeCreditBoost: boolean;
  /** True when a second spec axis constrained the price (see limitingSpec). */
  multiSpec: boolean;
  /** Which axis set the price, when two were supplied. */
  limitingSpec: string | null;
}

/**
 * A device must exist and be enabled to be quotable.
 *
 * Retiring a catalog row only hides its tile — `/api/quote` and
 * `/api/widget/submit` are public and take a device_id, so without this check a
 * disabled row stays priceable by anyone holding its id. That mattered when the
 * duplicate rows were retired: the surviving iPhone 12 quotes $245, while a
 * retired duplicate still carried a TechAPI retail price of $758.
 */
function isQuotableDevice(deviceId: string): boolean {
  const db = getDb();
  try {
    const row = db
      .prepare("SELECT 1 AS ok FROM devices WHERE id = ? AND enabled = 1")
      .get(deviceId) as { ok: number } | undefined;
    return Boolean(row);
  } finally {
    db.close();
  }
}

/**
 * The storage must be one the device actually offers.
 *
 * Retired storage labels keep their old rows in `prices`, and the quote and
 * submit endpoints are public. On 2026-12-01 the Watch Series 10 offered only
 * configuration labels ("Aluminium, GPS Only | 42mm" - $176 flawless), yet a
 * request naming the retired plain "42mm" label was quoted $274 from a stale
 * manual row. A device with no storage list is left alone.
 */
function isOfferedStorage(deviceId: string, storage: string): boolean {
  const db = getDb();
  try {
    const row = db.prepare("SELECT storages FROM devices WHERE id = ?").get(deviceId) as
      | { storages: string | null }
      | undefined;
    let list: unknown = [];
    try {
      list = JSON.parse(row?.storages || "[]");
    } catch {
      return true;
    }
    if (!Array.isArray(list) || list.length === 0) return true;
    const want = storage.trim().toLowerCase();
    return list.some((s) => String(s).trim().toLowerCase() === want);
  } finally {
    db.close();
  }
}

/** Worst -> best. */
const GRADE_LADDER = ["defective", "fair", "average", "good", "flawless"];

/**
 * Resolve the base price, capped so a worse condition can never be quoted above
 * a better one.
 *
 * This has to happen here, at read time, rather than by cleaning a table.
 * resolveFrontendBasePrice reads live competitor scrapes first and only falls
 * back to the `prices` table, so repairing that table leaves the primary path
 * untouched — and the next scrape would undo a repair anyway. Capping where the
 * price is actually decided covers every source and survives future syncs.
 *
 * Walks down from flawless, carrying the running cap. Grades with no price are
 * skipped rather than treated as zero.
 */
function resolveLadderCappedPrice(deviceId: string, storage: string, grade: string) {
  const index = GRADE_LADDER.indexOf(grade);
  const resolveAt = (g: string) =>
    resolveFrontendBasePrice({ productId: deviceId, variant: storage, conditionGrade: g });

  if (index < 0) return resolveAt(grade); // unknown grade: nothing to compare against

  let cap = Number.POSITIVE_INFINITY;
  let mine = resolveAt(GRADE_LADDER[GRADE_LADDER.length - 1]);

  for (let i = GRADE_LADDER.length - 1; i >= index; i -= 1) {
    const resolved = i === GRADE_LADDER.length - 1 ? mine : resolveAt(GRADE_LADDER[i]);
    let price = resolved.basePrice;
    if (price > 0) {
      if (price > cap) price = cap;
      else cap = price;
    }
    if (i === index) mine = { ...resolved, basePrice: price };
  }
  return mine;
}

/** Capacity in GB, or -1 for trims that are not a capacity (40mm, "default"). */
function capacityGb(value: string): number {
  const m = String(value).trim().toLowerCase().replace(/\s/g, "").match(/^([\d.]+)(tb|gb)$/);
  return m ? parseFloat(m[1]) * (m[2] === "tb" ? 1024 : 1) : -1;
}

/**
 * A smaller capacity must never be quoted above a larger one of the same device
 * and grade.
 *
 * Competitors do not publish every grade for every capacity, so the missing
 * ones are derived from that capacity's own anchor. Nothing in that derivation
 * can see sibling capacities, so a derived price for a small tier can land above
 * a REAL scraped price for a bigger one — GoRecell lists no "fair" iPhone 7
 * 32GB, so ours came out at $6 while the genuine 128GB fair price is $5.
 *
 * Clamping down rather than up keeps the authoritative number: the larger tier's
 * price is real scraped data, the smaller tier's is inferred. It also cannot
 * overpay. Only capacities are compared — laptops list memory in the same field,
 * and 16GB of RAM is not a smaller version of a 1TB drive.
 */
function storageCap(deviceId: string, storage: string, grade: string): number {
  const gb = capacityGb(storage);
  if (gb <= 0) return Number.POSITIVE_INFINITY;

  const db = getDb();
  let siblings: string[];
  try {
    const row = db.prepare("SELECT storages FROM devices WHERE id = ?").get(deviceId) as
      | { storages: string }
      | undefined;
    siblings = row ? (JSON.parse(row.storages || "[]") as string[]) : [];
  } catch {
    siblings = [];
  } finally {
    db.close();
  }

  let cap = Number.POSITIVE_INFINITY;
  for (const other of siblings) {
    const otherGb = capacityGb(other);
    if (otherGb <= gb) continue; // only larger capacities constrain this one
    const price = resolveLadderCappedPrice(deviceId, other, grade).basePrice;
    if (price > 0 && price < cap) cap = price;
  }
  return cap;
}

/** Safety margin taken off a market-model fill-in, on top of the shop's beat percentage. */
export const MODEL_FILL_MARGIN = 0.1;
/** Fill in only where the model's held-out median error for the category is at most this. */
const MODEL_FILL_MAX_ERROR = 0.15;

/**
 * A configuration we sell but hold no price for from any source (GoRecell lists 5,800
 * "good" prices but only ~500 "cracked") used to get no quote at all. The market model
 * prices it from the device's own price level and how every other device's prices relate,
 * then: the shop's beat %, a further 10% margin, and never above a better condition or a
 * larger capacity of the same device that does have a real price. Only devices the model
 * already knows (anchored) and categories where it tested accurate qualify.
 */
function marketModelFill(deviceId: string, storage: string, grade: string) {
  if (process.env.TG_MARKET_MODEL_FILL === "off") return null;
  let est;
  try {
    est = estimateMarketPrice({ deviceId, variant: storage, grade }, { requireAnchor: true });
  } catch {
    return null;
  }
  if (!est || est.medianError > MODEL_FILL_MAX_ERROR) return null;
  const cfg = getFrontendPricingConfig();
  let price = est.price * (1 - MODEL_FILL_MARGIN);
  if (cfg.mode === "beat") price *= 1 - cfg.beatPercent / 100;
  const index = GRADE_LADDER.indexOf(grade);
  for (let i = index + 1; index >= 0 && i < GRADE_LADDER.length; i += 1) {
    const better = resolveLadderCappedPrice(deviceId, storage, GRADE_LADDER[i]).basePrice;
    if (better > 0 && better < price) price = better;
  }
  const cap = storageCap(deviceId, storage, grade);
  if (Number.isFinite(cap) && cap < price) price = cap;
  price = Math.round(price);
  if (!(price > 0)) return null;
  return {
    basePrice: price,
    source: "market-model",
    mode: cfg.mode,
    competitorPrice: null,
    scaled: false,
    scraped_at: null,
    fromManualTable: false,
  };
}

export function computeServerQuote(input: QuoteInput): QuoteResult | null {
  if (!isQuotableDevice(String(input.deviceId))) {
    return null;
  }
  if (!isOfferedStorage(String(input.deviceId), String(input.storage))) {
    return null;
  }

  const grade = String(input.conditionGrade);
  const primary = resolveLadderCappedPrice(String(input.deviceId), String(input.storage), grade);

  // Two-axis devices: we hold a real scraped price for each tier separately,
  // but never for a combination. Rather than invent one by adding them up —
  // which would pay out a number no competitor ever quoted — price on the
  // limiting spec: the cheaper of the two tiers. That is monotonic in both
  // axes (raising either spec can only raise the offer), never exceeds a real
  // quoted tier, and staff confirm the full configuration at hand-off anyway.
  let resolved = primary;
  let limitingSpec: string | null = null;

  // A bigger capacity is worth at least as much as a smaller one.
  const cap = storageCap(String(input.deviceId), String(input.storage), grade);
  if (Number.isFinite(cap) && primary.basePrice > cap) {
    resolved = { ...primary, basePrice: cap };
  }
  const secondAxis = input.memory ? String(input.memory).trim() : "";

  if (secondAxis && secondAxis !== String(input.storage)) {
    const capped = resolved;
    const secondary = resolveLadderCappedPrice(String(input.deviceId), secondAxis, grade);
    if (secondary.basePrice > 0 && capped.basePrice > 0) {
      const primaryWins = capped.basePrice <= secondary.basePrice;
      resolved = primaryWins ? capped : secondary;
      limitingSpec = primaryWins ? String(input.storage) : secondAxis;
    } else if (secondary.basePrice > 0) {
      resolved = secondary;
      limitingSpec = secondAxis;
    }
  }

  if (!resolved.basePrice || resolved.basePrice <= 0) {
    const filled = marketModelFill(String(input.deviceId), String(input.storage), grade);
    if (!filled) return null;
    resolved = filled;
  }

  let price = resolved.basePrice;
  const db = getDb();
  let promoApplied = false;
  let storeCreditBoost = false;

  const adjustments = db
    .prepare(
      "SELECT * FROM price_adjustments WHERE enabled = 1 AND (condition_grade IS NULL OR condition_grade = ?)",
    )
    .all(input.conditionGrade) as Array<{ adjust_percent: number; adjust_amount: number }>;

  // A single text value in this table ("abc", "10%") used to make every quote
  // on the site NaN, which the API serialised as null. Ignore non-numeric rows.
  for (const adj of adjustments) {
    const pct = Number(adj.adjust_percent);
    const amt = Number(adj.adjust_amount);
    if (Number.isFinite(pct)) price *= 1 + pct / 100;
    if (Number.isFinite(amt)) price += amt;
  }

  if (input.carrier === "Unlocked") price *= 1.04;

  if (input.batteryHealth != null) {
    // Coerce first, then check — the widget's JSON sometimes sends the
    // percentage as a string ("82"), and `Number.isFinite("82")` is false,
    // so the earlier `Number.isFinite(input.batteryHealth)` gate silently
    // skipped the discount for any string-encoded reading. The route
    // signature is typed as `number | null`, but the type contract isn't
    // carried into the HTTP boundary — a widget post with a string value
    // used to slip through and silently neutralize the gate.
    const bh = Number(input.batteryHealth as unknown as number | string);
    if (Number.isFinite(bh)) {
      if (bh < 80) price *= 0.88;
      else if (bh < 85) price *= 0.94;
      else if (bh < 90) price *= 0.98;
    }
  }

  if (input.promoCode) {
    const promo = db
      .prepare(
        `SELECT * FROM promo_codes WHERE code = ? AND active = 1
         AND (expires_at IS NULL OR expires_at >= date('now'))
         AND (max_uses IS NULL OR uses < max_uses)`,
      )
      .get(String(input.promoCode).toUpperCase()) as
      | { discount_percent: number; discount_amount: number }
      | undefined;
    if (promo) {
      // Field name is historical: values are customer offer boosts (+%), not markdowns.
      const pct = Number(promo.discount_percent);
      const amt = Number(promo.discount_amount);
      if (Number.isFinite(pct)) price *= 1 + pct / 100;
      if (Number.isFinite(amt)) price += amt;
      promoApplied = true;
    }
  }

  if (input.payoutMethod === "store-credit") {
    price *= 1.05;
    storeCreditBoost = true;
  }

  db.close();

  // Never pay out more than the competitor we beat against for the same grade.
  //
  // resolveFrontendBasePrice already applied beat% to produce basePrice, but the
  // boosters above (price_adjustments, Unlocked +4%, battery, promo, store-credit
  // +5%) stack multiplicatively on top of that. In the common unlocked +
  // store-credit path alone, gorecell × 0.98 × 1.04 × 1.05 lands ~7% ABOVE the
  // competitor's own quote for that grade — and any enabled price_adjustments
  // row makes it worse. That breaks the "beat by 2%" promise the pricing config
  // encodes. Clamping the final number to the raw competitor reference keeps
  // boosters useful (they lift a worse grade back toward parity) without ever
  // crossing the line.
  if (resolved.competitorPrice && resolved.competitorPrice > 0 && price > resolved.competitorPrice) {
    price = resolved.competitorPrice;
  }
  if (!Number.isFinite(price)) price = resolved.basePrice;

  return {
    quotedPrice: Math.max(1, Math.round(price)),
    basePrice: resolved.basePrice,
    priceSource: resolved.source,
    priceMode: resolved.mode,
    competitorPrice: resolved.competitorPrice,
    scaledFromExcellent: resolved.scaled,
    scrapedAt: resolved.scraped_at,
    fromManualTable: resolved.fromManualTable,
    promoApplied,
    storeCreditBoost,
    multiSpec: limitingSpec !== null,
    limitingSpec,
  };
}
