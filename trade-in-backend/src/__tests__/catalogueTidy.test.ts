import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The picker showed "Galaxy S24+" beside "Galaxy S25 Plus" and "Pixel 9A"
 * beside "Pixel 10a", and listed some models twice (the iPad mini 4 as
 * "Apple iPad mini 4" and "iPad Mini 4th Gen"; "A2179", a shopper-typed model
 * number, beside the 2020 MacBook Air it is). Boot tidies both, once, without
 * touching names staff have changed or rows the duplicate would leave unpriced.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-tidy-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("catalogue tidy", () => {
  it("renames old-style names, keeps staff edits, retires priced duplicates only", () => {
    migrate();
    let db = getDb();
    db.prepare("DELETE FROM settings WHERE key = 'patch:tidy_catalogue_v1'").run();
    db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('smartphone', 'Smartphone', 1)").run();
    db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('x', 'X', 'smartphone', 1)").run();
    const add = db.prepare(
      "INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled) VALUES (?, 'smartphone', 'x', ?, '[]', 1)",
    );
    add.run("galaxy-s22-plus", "Galaxy S22 Plus");
    add.run("pixel-9a", "Pixel 9a (staff)");             // edited by staff: leave it
    add.run("a2179", "A2179");
    add.run("macbook-air-13-2020", 'MacBook Air 13" (2020)');
    add.run("macbook-pro-2019", "MacBook Pro 2019");
    add.run("macbook-pro-13-2019", 'MacBook Pro 13" (2019)');   // no quotable price: keep the duplicate
    const price = db.prepare(
      "INSERT OR REPLACE INTO prices (device_id, storage, condition_grade, base_price, source) VALUES (?, '256GB', 'flawless', ?, ?)",
    );
    price.run("macbook-air-13-2020", 300, "gorecell");
    price.run("macbook-pro-13-2019", 700, "bootstrap");
    db.close();

    migrate();
    db = getDb();
    const row = (id: string) =>
      db.prepare("SELECT name, enabled FROM devices WHERE id = ?").get(id) as { name: string; enabled: number };
    expect(row("galaxy-s22-plus").name).toBe("Galaxy S22+");
    expect(row("pixel-9a").name).toBe("Pixel 9a (staff)");
    expect(row("a2179").enabled).toBe(0);
    expect(row("macbook-air-13-2020").enabled).toBe(1);
    expect(row("macbook-pro-2019").enabled).toBe(1);
    db.close();
  });
});
