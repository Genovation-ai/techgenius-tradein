import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Gadget Swap's own market model (services/marketModel).
 *
 * A synthetic market with a known rule (newer generation, Pro tier, bigger storage and
 * better condition each pay more) stands in for GoRecell. The model must learn it well
 * enough to price a configuration it never saw, hold a glitched price jump without
 * blocking a real price cut, and fill a missing quote without ever paying more than a
 * better condition of the same device.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-market-model-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const GRADES: Record<string, number> = { broken: 0.12, cracked: 0.4, fair: 0.83, good: 1, excellent: 1.17 };
const STORAGES = ["128GB", "256GB", "512GB"];

function truePrice(base: number, gen: number, firstGen: number, pro: boolean, storage: string, grade: string): number {
  const gb = parseInt(storage, 10);
  return Math.round(base * 1.32 ** (gen - firstGen) * (pro ? 1.35 : 1) * 1.09 ** Math.log2(gb / 128) * GRADES[grade]);
}

const HELD_OUT = { d: "t-iphone-14-pro", v: "512GB", g: "fair" };
let heldOutTruth = 0;

beforeAll(async () => {
  const { migrate } = await import("../db/migrate.js");
  migrate();
  const db = new Database(process.env.TG_DB_PATH!);
  db.pragma("foreign_keys = OFF");
  const dev = db.prepare(`INSERT OR REPLACE INTO devices (id, name, brand_id, category_id, storages) VALUES (?, ?, ?, ?, ?)`);
  const sp = db.prepare(
    `INSERT INTO scraped_prices (competitor_name, make, model, product_id, variant, condition, trade_in_price, scraped_at)
     VALUES ('gorecell', ?, ?, ?, ?, ?, ?, datetime('now'))`,
  );
  const families = [
    { brand: "apple-smartphone", make: "Apple", name: (g: number) => `iPhone ${g}`, id: (g: number) => `t-iphone-${g}`, gens: [11, 12, 13, 14, 15, 16], base: 90 },
    { brand: "samsung-smartphone", make: "Samsung", name: (g: number) => `Galaxy S${g}`, id: (g: number) => `t-galaxy-s${g}`, gens: [20, 21, 22, 23, 24, 25], base: 60 },
  ];
  for (const f of families) {
    for (const gen of f.gens) {
      for (const pro of [false, true]) {
        const id = f.id(gen) + (pro ? "-pro" : "");
        const name = f.name(gen) + (pro ? " Pro" : "");
        dev.run(id, name, f.brand, "smartphone", JSON.stringify(STORAGES));
        for (const v of STORAGES) {
          for (const g of Object.keys(GRADES)) {
            const p = truePrice(f.base, gen, f.gens[0], pro, v, g);
            // The whole 512GB configuration of one device is missing (every grade), as
            // when GoRecell drops a configuration we still offer.
            if (id === HELD_OUT.d && v === HELD_OUT.v) {
              if (g === HELD_OUT.g) heldOutTruth = p;
              continue;
            }
            sp.run(f.make, name, id, v, g, p);
          }
        }
      }
    }
  }
  db.prepare(
    `INSERT OR REPLACE INTO settings (key, value) VALUES ('frontend_price_source', 'gorecell'), ('frontend_price_mode', 'beat'), ('frontend_beat_percent', '2')`,
  ).run();
  db.close();
  const { trainMarketModel } = await import("../services/marketModel/index.js");
  const m = await trainMarketModel({ params: { trees: 150, minLeaf: 3 } });
  expect(m).not.toBeNull();
}, 120_000);

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("features", () => {
  it("reads laptop, phone and watch configuration labels", async () => {
    const { parseVariant, parseName } = await import("../services/marketModel/features.js");
    const laptop = parseVariant("XPS 15 9520 | Intel Core i7 12th Gen. | 32GB RAM | 1TB SSD | OLED (3456 x 2160)");
    expect(laptop.lram).toBe(5);
    expect(laptop.lssd).toBe(10);
    expect(laptop.cpu).toBe(7);
    expect(laptop.cgen).toBe(12);
    expect(laptop.oled).toBe(1);
    expect(parseVariant("Alienware M16 R1 | Intel Core i7 13th Gen. | 64GB RAM | 512GB SSD | NVIDIA GeForce RTX 4060").gpu).toBe(46);
    expect(parseVariant("M3 Max 16-Core, 40-Core GPU | 128GB RAM 4TB SSD").apple).toBe(6);
    expect(parseVariant("12GB-RAM 512GB").lssd).toBe(9);
    expect(parseVariant("256GB").lssd).toBe(8);
    expect(parseVariant("Aluminium, GPS + Cell | 42MM").mm).toBe(42);
    expect(parseName("iPhone 15 Pro Max")).toMatchObject({ gen: 15, tier: 1 });
    expect(parseName("Galaxy Tab S9 FE").tier).toBeGreaterThan(0);
  });
});

describe("gradient boosting", () => {
  it("learns a step plus a slope", async () => {
    const { trainGbm, predictGbm } = await import("../services/marketModel/gbm.js");
    const n = 400;
    const x1 = new Float64Array(n);
    const x2 = new Float64Array(n);
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      x1[i] = (i % 40) / 4;
      x2[i] = i % 7 === 0 ? NaN : i % 3;
      y[i] = 0.5 * x1[i] + (x2[i] >= 1 ? 2 : 0);
    }
    const m = await trainGbm(["a", "b"], [x1, x2], y, new Float64Array(n).fill(1), { trees: 200, minLeaf: 2 });
    expect(Math.abs(predictGbm(m, { a: 5, b: 2 }) - 4.5)).toBeLessThan(0.3);
    expect(Math.abs(predictGbm(m, { a: 1, b: 0 }) - 0.5)).toBeLessThan(0.3);
  });
});

describe("market model", () => {
  it("prices a configuration it never saw within 15%", async () => {
    const { estimateMarketPrice } = await import("../services/marketModel/index.js");
    const est = estimateMarketPrice({ deviceId: HELD_OUT.d, variant: HELD_OUT.v, grade: "average" }); // store grade for "fair"
    expect(est).not.toBeNull();
    expect(est!.method).toBe("anchored");
    expect(Math.abs(est!.price / heldOutTruth - 1)).toBeLessThan(0.15);
  });

  it("holds a glitched jump, lets a real cut and a modest rise through", async () => {
    const { guardScrapedPrice } = await import("../services/marketModel/index.js");
    const prev = truePrice(90, 13, 11, false, "128GB", "good");
    const glitch = guardScrapedPrice({ deviceId: "t-iphone-13", variant: "128GB", grade: "good", newPrice: prev * 3, previousPrice: prev });
    expect(glitch.held).toBe(true);
    expect(glitch.price).toBe(prev);
    const cut = guardScrapedPrice({ deviceId: "t-iphone-13", variant: "128GB", grade: "good", newPrice: Math.round(prev * 0.6), previousPrice: prev });
    expect(cut).toMatchObject({ held: false, price: Math.round(prev * 0.6) });
    const rise = guardScrapedPrice({ deviceId: "t-iphone-13", variant: "128GB", grade: "good", newPrice: Math.round(prev * 1.15), previousPrice: prev });
    expect(rise.held).toBe(false);
    const firstPrice = guardScrapedPrice({ deviceId: "t-iphone-13", variant: "128GB", grade: "good", newPrice: prev * 3, previousPrice: null });
    expect(firstPrice.held).toBe(false);
  });

  it("fills a missing quote below the device's better condition, and can be switched off", async () => {
    const { computeServerQuote } = await import("../services/quoteEngine.js");
    const q = computeServerQuote({ deviceId: HELD_OUT.d, storage: HELD_OUT.v, conditionGrade: "average" });
    expect(q).not.toBeNull();
    expect(q!.priceSource).toBe("market-model");
    const good = computeServerQuote({ deviceId: HELD_OUT.d, storage: HELD_OUT.v, conditionGrade: "good" });
    expect(good!.priceSource).toBe("market-model");
    expect(q!.quotedPrice).toBeLessThanOrEqual(good!.quotedPrice);
    expect(q!.quotedPrice).toBeLessThan(heldOutTruth); // margin + beat keep it under the market
    process.env.TG_MARKET_MODEL_FILL = "off";
    try {
      expect(computeServerQuote({ deviceId: HELD_OUT.d, storage: HELD_OUT.v, conditionGrade: "average" })).toBeNull();
    } finally {
      delete process.env.TG_MARKET_MODEL_FILL;
    }
  });

  it("reports status with held-out accuracy", async () => {
    const { marketModelStatus } = await import("../services/marketModel/index.js");
    const s = marketModelStatus();
    expect(s.trained).toBe(true);
    expect(s.rows).toBeGreaterThan(300);
    expect(s.accuracy.anchored.all.median).toBeLessThan(0.15);
  });
});
