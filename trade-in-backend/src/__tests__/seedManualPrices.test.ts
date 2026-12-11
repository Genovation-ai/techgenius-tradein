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
const { seedManualPrices, retireNonexistentSizes, alignSeededDisplayPrices } = await import("../services/seedManualPrices.js");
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

describe("2026-12-04 estimates replaced", () => {
  beforeAll(() => {
    const db = getDb();
    db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('smartwatch', 'Smartwatch', 2)").run();
    db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('samsung-watch', 'Samsung', 'smartwatch', 1)").run();
    const dev = db.prepare(
      "INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled) VALUES (?, ?, ?, ?, ?, 1)",
    );
    dev.run("a55", "smartphone", "samsung-smartphone", "Galaxy A55", JSON.stringify(["128GB", "256GB"]));
    dev.run("watch6-classic", "smartwatch", "samsung-watch", "Galaxy Watch6 Classic", JSON.stringify(["47mm", "43mm", "42mm", "46mm"]));
    const price = db.prepare(
      `INSERT OR REPLACE INTO prices (device_id, storage, condition_grade, base_price, source, updated_at)
       VALUES (?, ?, ?, ?, 'data-driven-baseline', datetime('now'))`,
    );
    price.run("a55", "128GB", "defective", 72);
    price.run("watch6-classic", "42mm", "flawless", 100);
    db.close();
  });

  it("quotes the Galaxy A55 from the researched ladder, not the $72-broken estimate", () => {
    const db = getDb();
    try {
      seedManualPrices(db);
    } finally {
      db.close();
    }
    const q = (s: string, g: string) =>
      computeServerQuote({ deviceId: "a55", storage: s, conditionGrade: g })?.quotedPrice ?? null;
    expect(q("128GB", "defective")!).toBeLessThanOrEqual(15);
    expect(q("128GB", "flawless")!).toBeGreaterThan(180);
    expect(q("256GB", "flawless")!).toBeGreaterThanOrEqual(q("128GB", "flawless")!);
  });

  it("removes Watch6 Classic sizes the model never came in, and their estimates", () => {
    const db = getDb();
    try {
      expect(retireNonexistentSizes(db)).toBe(2);
      const row = db.prepare("SELECT storages FROM devices WHERE id = 'watch6-classic'").get() as { storages: string };
      expect(JSON.parse(row.storages)).toEqual(["47mm", "43mm"]);
      expect(db.prepare("SELECT 1 FROM prices WHERE device_id = 'watch6-classic' AND storage = '42mm'").get()).toBeUndefined();
      expect(retireNonexistentSizes(db)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("researched prices for devices that had none", () => {
  it("adds the real size, prices it, and the catalog then offers only real sizes", async () => {
    const { MARKET_PRICES } = await import("../services/marketPrices.js");
    const db = getDb();
    try {
      db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('tablet', 'Tablet', 3)").run();
      db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('apple-tablet', 'Apple', 'tablet', 1)").run();
      db.prepare(
        "INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled) VALUES ('apple-ipad-3-wi-fi-1gb-1gb', 'tablet', 'apple-tablet', 'Apple iPad 3 Wi-Fi', ?, 1)",
      ).run(JSON.stringify(["64GB", "128GB", "256GB"]));
      expect(seedManualPrices(db)).toBe(15); // 16/32/64GB x 5 grades
      const row = db.prepare("SELECT storages FROM devices WHERE id = 'apple-ipad-3-wi-fi-1gb-1gb'").get() as { storages: string };
      expect(JSON.parse(row.storages)).toEqual(["64GB", "128GB", "256GB", "16GB", "32GB"]);
      expect(seedManualPrices(db)).toBe(0);
    } finally {
      db.close();
    }
    const q = (s: string, g: string) =>
      computeServerQuote({ deviceId: "apple-ipad-3-wi-fi-1gb-1gb", storage: s, conditionGrade: g })?.quotedPrice ?? null;
    expect(q("64GB", "flawless")).toBeGreaterThan(0);
    expect(q("64GB", "flawless")!).toBeLessThanOrEqual(10);
    expect(q("256GB", "flawless")).toBeNull();
    // every ladder runs downhill and never pays more broken than working
    for (const m of MARKET_PRICES) {
      const p = m.prices;
      expect([p.flawless, p.good, p.average, p.fair, p.defective]).toEqual(
        [p.flawless, p.good, p.average, p.fair, p.defective].slice().sort((a, b) => b - a),
      );
      expect(p.defective).toBeGreaterThan(0);
    }
  });

  it("shows shoppers the price a seeded size quotes, and leaves staff prices alone", () => {
    const db = getDb();
    try {
      db.prepare(
        `INSERT OR REPLACE INTO prices (device_id, storage, condition_grade, base_price, source, updated_at)
         VALUES ('galaxy-s20-ultra', '256GB', 'flawless', 576, 'data-driven-baseline', datetime('now')),
                ('galaxy-s20-ultra', '256GB', 'good', 999, 'manual', datetime('now'))`,
      ).run();
      expect(alignSeededDisplayPrices(db)).toBeGreaterThan(0);
      const get = (g: string) =>
        db.prepare("SELECT base_price, source FROM prices WHERE device_id = 'galaxy-s20-ultra' AND storage = '256GB' AND condition_grade = ?").get(g) as
          | { base_price: number; source: string }
          | undefined;
      expect(get("flawless")).toEqual({ base_price: 222, source: "gorecell" });
      expect(get("good")).toEqual({ base_price: 999, source: "manual" });
      expect(alignSeededDisplayPrices(db)).toBe(0);
    } finally {
      db.close();
    }
  });
});
