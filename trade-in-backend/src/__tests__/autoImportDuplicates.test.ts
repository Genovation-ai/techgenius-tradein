import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The weekly GoRecell import added "iPad Mini 5" (Dec 22) next to the "iPad mini (5th gen)"
 * the catalogue already had, so shoppers saw the same iPad twice. The import now compares
 * model names, and a boot patch retires the duplicate it already made without leaving the
 * kept device unlinked from GoRecell.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-autoimport-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");
const { modelKey, importMissingGorecellProducts } = await import("../services/catalogPriceSync.js");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("modelKey", () => {
  it("treats ordinal generations as the model number", () => {
    expect(modelKey("iPad Mini 5")).toBe(modelKey("iPad mini (5th gen)"));
    expect(modelKey("iPad (10th generation)")).toBe(modelKey("Apple iPad 10"));
    expect(modelKey("iPad mini (6th gen)")).toBe("ipad mini 6");
  });

  it("keeps different models apart", () => {
    expect(modelKey("Galaxy S24")).not.toBe(modelKey("Galaxy S24+"));
    expect(modelKey("Galaxy S24+")).toBe(modelKey("Samsung Galaxy S24 Plus"));
    expect(modelKey("Edge (2023)")).not.toBe(modelKey("Edge+ (2023)"));
    expect(modelKey("iPad mini (A17 Pro)")).not.toBe(modelKey("iPad Mini (A20 Pro)"));
    expect(modelKey("iPhone 18 Pro")).not.toBe(modelKey("iPhone 18 Pro Max"));
  });
});

describe("importMissingGorecellProducts", () => {
  it("skips a model listed under another name, links it, and still adds new models", async () => {
    migrate();
    const db = getDb();
    db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('tablet', 'Tablet', 2)").run();
    db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('apple-tablet', 'Apple', 'tablet', 1)").run();
    db.prepare(
      "INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled) VALUES ('ipad-mini-5th-gen', 'tablet', 'apple-tablet', 'iPad mini (5th gen)', '[]', 1)",
    ).run();
    db.prepare("DELETE FROM settings WHERE key LIKE 'gorecell_product_map:%'").run();
    db.close();

    const r = await importMissingGorecellProducts([
      { _id: 501, _name: "iPad Mini 5", _url: "https://gorecell.ca/product/ipad-mini-5/", _categories_names: "Tablet", _barands_names: "Apple" },
      { _id: 502, _name: "iPad Mini (A20 Pro)", _url: "https://gorecell.ca/product/ipad-mini-a20-pro/", _categories_names: "Tablet", _barands_names: "Apple" },
    ]);

    expect(r.created).toEqual(["ipad-mini-a20-pro"]);
    expect(r.duplicates).toEqual(["iPad Mini 5 = ipad-mini-5th-gen"]);
    const check = getDb();
    expect(check.prepare("SELECT 1 FROM devices WHERE id = 'ipad-mini-5'").get()).toBeUndefined();
    expect(
      (check.prepare("SELECT value FROM settings WHERE key = 'gorecell_product_map:ipad-mini-5th-gen'").get() as { value: string })
        .value,
    ).toBe("501");
    check.close();
  });
});

describe("retire auto-import duplicates patch", () => {
  it("retires the duplicate, moves its GoRecell link, sets the render", async () => {
    let db = getDb();
    db.prepare(
      "INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled) VALUES ('ipad-mini-5', 'tablet', 'apple-tablet', 'iPad Mini 5', '[]', 1)",
    ).run();
    db.prepare("UPDATE devices SET image_url = NULL WHERE id = 'ipad-mini-a20-pro'").run();
    db.prepare("DELETE FROM settings WHERE key LIKE 'gorecell_product_map:%'").run();
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('gorecell_product_map:ipad-mini-5', '501', datetime('now'))").run();
    db.prepare("DELETE FROM settings WHERE key = 'patch:retire_auto_import_duplicates_v1'").run();
    db.close();

    migrate(); // boot patches run here

    db = getDb();
    expect((db.prepare("SELECT enabled FROM devices WHERE id = 'ipad-mini-5'").get() as { enabled: number }).enabled).toBe(0);
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'gorecell_product_map:ipad-mini-5'").get()).toBeUndefined();
    expect(
      (db.prepare("SELECT value FROM settings WHERE key = 'gorecell_product_map:ipad-mini-5th-gen'").get() as { value: string })
        .value,
    ).toBe("501");
    expect(
      (db.prepare("SELECT image_url FROM devices WHERE id = 'ipad-mini-a20-pro'").get() as { image_url: string }).image_url,
    ).toBe("/devices/ipad-mini-a20-pro.png");
    db.close();
  });
});
