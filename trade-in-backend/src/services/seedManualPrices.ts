import type Database from "better-sqlite3";
import { persistScrapedRows } from "../pricing-engine/orchestrator.js";
import { STORE_TO_COMPETITOR, type CompetitorCondition, type StoreCondition } from "../pricing-engine/types.js";
import { MARKET_PRICES } from "./marketPrices.js";

/**
 * Hand-entered competitor prices for sizes the weekly GoRecell sync cannot find.
 *
 * On 2026-12-01 the Galaxy S20 Ultra 256GB and Galaxy S20 128GB held only
 * untrusted placeholder prices ($576 and $412 flawless - more than the S20
 * Ultra 512GB's real $206), so /api/quote answered "No price found" and a
 * customer picking either size hit a dead end. Each takes the ladder of the
 * nearest size of the same phone that has live GoRecell data, so they err low.
 *
 * Written once, at boot, only while no GoRecell row exists for that size: a
 * real scrape (or a staff entry in admin) is never overwritten, and replaces
 * these the same way it replaces any manual entry.
 */
export const MANUAL_PRICES: Array<{
  productId: string;
  variant: string;
  prices: Record<StoreCondition, number>;
  note: string;
}> = [
  {
    productId: "galaxy-s20-ultra",
    variant: "256GB",
    prices: { flawless: 196, good: 157, average: 118, fair: 29, defective: 10 },
    note: "Copied from the S20 Ultra 128GB until GoRecell lists 256GB",
  },
  {
    productId: "galaxy-s20",
    variant: "128GB",
    prices: { flawless: 98, good: 69, average: 34, fair: 10, defective: 10 },
    note: "Copied from the S20 default tier until GoRecell lists 128GB",
  },
  /*
   * 2026-12-04: these quoted from estimated "data-driven-baseline" rows, well
   * above what anyone pays (A55 broken $71; Pixel Watch 2 41mm $137 while the
   * same watch as "GPS" was $49). GoRecell and UniverCell do not list the A55,
   * so its ladder sits between GoRecell's A54 ($180 like new, $135 good, $100
   * fair) and A56 ($250/$260 like new, -16% good, -35% fair) and below
   * UniverCell's A57 ($270/$290). Broken follows the A-series norm (~$10-27).
   */
  {
    productId: "a55",
    variant: "128GB",
    prices: { flawless: 205, good: 165, average: 125, fair: 30, defective: 15 },
    note: "Between GoRecell A54 and A56 (A55 not listed by GoRecell/UniverCell)",
  },
  {
    productId: "a55",
    variant: "256GB",
    prices: { flawless: 215, good: 172, average: 130, fair: 30, defective: 15 },
    note: "Between GoRecell A54 and A56 (A55 not listed by GoRecell/UniverCell)",
  },
  // The Pixel Watch 2 only came in 41mm; "41mm" and "default" are the GPS model
  // under another label, so they take GoRecell's GPS ladder ($50, -23%, -50%).
  {
    productId: "pixel-watch-2",
    variant: "41mm",
    prices: { flawless: 50, good: 38, average: 25, fair: 20, defective: 5 },
    note: "Same watch as GoRecell's Pixel Watch 2 GPS",
  },
  {
    productId: "pixel-watch-2",
    variant: "default",
    prices: { flawless: 50, good: 38, average: 25, fair: 20, defective: 5 },
    note: "Same watch as GoRecell's Pixel Watch 2 GPS",
  },
];

/**
 * Sizes a model never came in. The Galaxy Watch6 Classic is 43mm or 47mm only;
 * 42mm and 46mm are Watch4 Classic sizes and quoted $98 from an estimate, double
 * the real 47mm price. Removed from the device at boot (with their estimated
 * prices) unless a real GoRecell scrape ever lists them.
 */
export const RETIRED_SIZES: Array<{ productId: string; variant: string }> = [
  { productId: "watch6-classic", variant: "42mm" },
  { productId: "watch6-classic", variant: "46mm" },
];

export function retireNonexistentSizes(db: Database.Database): number {
  let removed = 0;
  for (const r of RETIRED_SIZES) {
    const device = db.prepare("SELECT storages FROM devices WHERE id = ?").get(r.productId) as
      | { storages: string | null }
      | undefined;
    if (!device) continue;
    let storages: string[] = [];
    try {
      storages = JSON.parse(device.storages || "[]");
    } catch {
      continue;
    }
    const real = db
      .prepare(
        "SELECT 1 FROM scraped_prices WHERE competitor_name = 'gorecell' AND product_id = ? AND lower(variant) = lower(?) AND engine != 'manual' LIMIT 1",
      )
      .get(r.productId, r.variant);
    if (real) continue;
    const kept = storages.filter((s) => s.toLowerCase() !== r.variant.toLowerCase());
    if (kept.length === storages.length || kept.length === 0) continue;
    db.prepare("UPDATE devices SET storages = ? WHERE id = ?").run(JSON.stringify(kept), r.productId);
    db.prepare("DELETE FROM prices WHERE device_id = ? AND lower(storage) = lower(?) AND source != 'manual'").run(
      r.productId,
      r.variant,
    );
    removed += 1;
  }
  return removed;
}

export function seedManualPrices(db: Database.Database): number {
  let written = 0;
  const entries = [
    ...MANUAL_PRICES.map((m) => ({ ...m, addSize: false })),
    // Researched sizes are real ones; the old catalog rows often listed made-up
    // sizes instead (an iPad 3 "256GB"), so a missing real size is added.
    ...MARKET_PRICES.map((m) => ({ ...m, addSize: true })),
  ];
  for (const m of entries) {
    const device = db
      .prepare("SELECT name, brand_id, storages FROM devices WHERE id = ?")
      .get(m.productId) as { name: string; brand_id: string | null; storages: string | null } | undefined;
    if (!device) continue;
    let storages: string[] = [];
    try {
      storages = JSON.parse(device.storages || "[]");
    } catch {
      storages = [];
    }
    let variant = storages.find((s) => s.toLowerCase() === m.variant.toLowerCase());
    if (!variant && m.addSize) {
      variant = m.variant;
      storages.push(variant);
      db.prepare("UPDATE devices SET storages = ? WHERE id = ?").run(JSON.stringify(storages), m.productId);
    }
    if (!variant) continue;
    const existing = db
      .prepare(
        "SELECT 1 FROM scraped_prices WHERE competitor_name = 'gorecell' AND product_id = ? AND lower(variant) = lower(?) LIMIT 1",
      )
      .get(m.productId, variant);
    if (existing) continue;
    const make = (device.brand_id || device.name.split(" ")[0] || "Unknown").split("-")[0];
    const now = new Date().toISOString();
    written += persistScrapedRows(
      (Object.entries(m.prices) as Array<[StoreCondition, number]>).map(([grade, price]) => ({
        competitor_name: "gorecell",
        make,
        model: device.name,
        product_id: m.productId,
        variant,
        condition: STORE_TO_COMPETITOR[grade] as CompetitorCondition,
        trade_in_price: Math.round(price),
        sell_price: null,
        currency: "CAD",
        raw: { source: "manual:boot-seed", engine: "manual", payload: { note: m.note, entered_by: "boot-seed" } },
        scraped_at: now,
      })),
      "manual",
    );
  }
  return written;
}
