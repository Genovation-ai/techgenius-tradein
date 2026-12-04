import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The Galaxy S20 Ultra 256GB and Galaxy S20 128GB answered "No price found":
 * GoRecell never lists those sizes. A boot seed gives each a low manual
 * GoRecell price, once, and never overwrites a real one.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-manual-seed-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");
const { seedManualPrices } = await import("../services/seedManualPrices.js");
const { computeServerQuote } = await import("../services/quoteEngine.js");

beforeAll(() => {
  migrate();
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('smartphone', 'Smartphone', 1)").run();
  db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('samsung-smartphone', 'Samsung', 'smartphone', 1)").run();
  db.prepare(
    `INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled)
     VALUES ('galaxy-s20-ultra', 'smartphone', 'samsung-smartphone', 'Galaxy S20 Ultra', ?, 1)`,
  ).run(JSON.stringify(["512GB", "128GB", "256GB"]));
  db.close();
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const quote = (grade: string) =>
  computeServerQuote({ deviceId: "galaxy-s20-ultra", storage: "256GB", conditionGrade: grade })?.quotedPrice ?? null;

describe("manual price seed", () => {
  it("prices the S20 Ultra 256GB, no higher than the entered ladder", () => {
    const db = getDb();
    try {
      expect(seedManualPrices(db)).toBe(5); // one row per grade; galaxy-s20 is absent here and skipped
    } finally {
      db.close();
    }
    const flawless = quote("flawless");
    expect(flawless).not.toBeNull();
    expect(flawless!).toBeGreaterThan(150);
    expect(flawless!).toBeLessThanOrEqual(196);
    expect(quote("defective")!).toBeLessThanOrEqual(quote("fair")!);
  });

  it("writes nothing once a GoRecell row exists, so a real scrape is never overwritten", () => {
    const db = getDb();
    try {
      db.prepare(
        "UPDATE scraped_prices SET trade_in_price = 222 WHERE product_id = 'galaxy-s20-ultra' AND condition = 'excellent'",
      ).run();
      expect(seedManualPrices(db)).toBe(0);
      const row = db
        .prepare("SELECT trade_in_price FROM scraped_prices WHERE product_id = 'galaxy-s20-ultra' AND condition = 'excellent'")
        .get() as { trade_in_price: number };
      expect(row.trade_in_price).toBe(222);
    } finally {
      db.close();
    }
  });
});
