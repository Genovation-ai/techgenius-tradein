import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/**
 * "catalog-seed" rows are starter-catalog placeholders (one number x fixed grade
 * multipliers), not trade-in values. On 2026-12-04 the live store quoted nineteen
 * old tablets at the same $78 flawless / $31 broken from them, and offered sizes
 * those models never came in: the iPad mini 4 "256GB" paid $31 broken while its
 * real sizes paid $6-7. Placeholders must not be quoted, and the customer catalog
 * must only offer sizes that can be priced.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-seed-placeholder-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const express = (await import("express")).default;
const { migrate, getDb } = await import("../db/migrate.js");
const { computeServerQuote } = await import("../services/quoteEngine.js");
const { catalogRouter } = await import("../routes/catalog.js");

let server: Server;
let base = "";

beforeAll(() => {
  migrate();
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('tablet', 'Tablet', 1)").run();
  db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('apple-tablet', 'Apple', 'tablet', 1)").run();
  const dev = db.prepare(
    "INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled) VALUES (?, 'tablet', 'apple-tablet', ?, ?, 1)",
  );
  dev.run("mini-4", "iPad mini 4", JSON.stringify(["128GB", "256GB"]));
  dev.run("ipad-3", "iPad 3", JSON.stringify(["64GB", "128GB"]));
  dev.run("tab-x", "Tab X", JSON.stringify(["32GB", "64GB"]));
  const price = db.prepare(
    `INSERT OR REPLACE INTO prices (device_id, storage, condition_grade, base_price, source, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`,
  );
  price.run("mini-4", "128GB", "flawless", 80, "gorecell");
  price.run("mini-4", "128GB", "defective", 7, "gorecell");
  price.run("mini-4", "256GB", "flawless", 78, "catalog-seed");   // a size the model never had
  price.run("mini-4", "256GB", "defective", 31, "catalog-seed");
  price.run("ipad-3", "64GB", "flawless", 78, "catalog-seed");     // only placeholders
  price.run("ipad-3", "128GB", "flawless", 78, "catalog-seed");
  db.prepare(
    `INSERT INTO scraped_prices (competitor_name, make, model, product_id, variant, condition, trade_in_price, scraped_at)
     VALUES ('gorecell', 'Tab', 'X', 'tab-x', '64GB', 'excellent', 120, ?)`,
  ).run(new Date().toISOString());   // priced from a scrape only, no prices row
  db.close();

  const app = express();
  app.use("/api/catalog", catalogRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

type Dev = {
  id: string;
  storages: string[];
  price_matrix?: Record<string, Record<string, number>>;
  prices?: Array<{ source: string }>;
};
const STAFF = { "x-api-key": process.env.TG_API_KEY || "tg-dev-key-2026" };
const list = async (q = "", headers: Record<string, string> = {}) =>
  (await (await fetch(`${base}/api/catalog/devices${q}`, { headers })).json()) as Dev[];

describe("starter-catalog placeholder prices", () => {
  it("are never quoted", () => {
    expect(computeServerQuote({ deviceId: "mini-4", storage: "256GB", conditionGrade: "defective" })).toBeNull();
    expect(computeServerQuote({ deviceId: "ipad-3", storage: "64GB", conditionGrade: "flawless" })).toBeNull();
  });

  it("leave real sizes quoting as before", () => {
    expect(computeServerQuote({ deviceId: "mini-4", storage: "128GB", conditionGrade: "defective" })?.quotedPrice).toBeLessThanOrEqual(7);
  });

  it("customer catalog offers only priceable sizes and hides placeholder-only devices", async () => {
    const rows = await list();
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("mini-4")?.storages).toEqual(["128GB"]);
    expect(byId.has("ipad-3")).toBe(false);
    expect(byId.get("tab-x")?.storages).toEqual(["64GB"]);   // scrape-only size kept
  });

  it("a shopper cannot ask for the staff view", async () => {
    const rows = await list("?include_unquotable=1&include_prices=1");
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.has("ipad-3")).toBe(false);
    expect(Object.keys(byId.get("mini-4")?.price_matrix ?? {})).toEqual(["128GB"]);   // no placeholder row
    expect(byId.get("mini-4")?.prices?.every((p) => p.source === "")).toBe(true);    // no source names
  });

  it("admin listing still shows every label", async () => {
    const rows = await list("?include_unquotable=1&include_prices=1", STAFF);
    expect(rows.find((r) => r.id === "mini-4")?.prices?.some((p) => p.source === "catalog-seed")).toBe(true);
    expect(rows.find((r) => r.id === "mini-4")?.storages).toEqual(["128GB", "256GB"]);
    expect(rows.some((r) => r.id === "ipad-3")).toBe(true);
  });
});
