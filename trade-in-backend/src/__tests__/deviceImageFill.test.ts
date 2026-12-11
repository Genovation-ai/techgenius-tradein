import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Devices added after the last image backfill had no image_url at all, so the
 * picker showed a bare initial for the iPhone 18 Pro at the top of the Apple
 * list. Boot now gives such a device its own photo or its own plate when the
 * file ships with the build.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-image-fill-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("devices with no image", () => {
  it("get their own photo (or plate) at boot, and unknown ones are left alone", () => {
    migrate();
    const db = getDb();
    db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('smartphone', 'Smartphone', 1)").run();
    db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('apple-smartphone', 'Apple', 'smartphone', 1)").run();
    const add = db.prepare(
      "INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, image_url, enabled) VALUES (?, 'smartphone', 'apple-smartphone', ?, '[]', ?, 1)",
    );
    add.run("iphone-18-pro", "iPhone 18 Pro", null);
    add.run("no-such-phone-xyz", "No Such Phone", "");
    // Still pointing at its plate from before the photo shipped.
    add.run("pixel-11", "Pixel 11", "/devices/_silhouette-pixel-11.png");
    db.close();

    migrate();
    const db2 = getDb();
    const img = (id: string) =>
      (db2.prepare("SELECT image_url FROM devices WHERE id = ?").get(id) as { image_url: string | null }).image_url;
    expect(img("iphone-18-pro")).toBe("/devices/iphone-18-pro.png");
    expect(img("pixel-11")).toBe("/devices/pixel-11.png");
    expect(img("no-such-phone-xyz") || "").toBe("");
    db2.close();
  });
});
