import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Retired storage labels keep their old rows in `prices`, and /api/quote and
 * /api/widget/submit are public. On 2026-12-01 the live Watch Series 10 offered
 * only configuration labels ("Aluminium, GPS Only | 42mm" at $176 flawless), but
 * a request naming the retired plain "42mm" label was quoted $274 from a stale
 * manual row. A quote must name a storage the device actually offers.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-retired-storage-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");
const { computeServerQuote } = await import("../services/quoteEngine.js");

const CONFIG = "Aluminium, GPS Only | 42mm";

beforeAll(() => {
  migrate();
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('smartwatch', 'Smartwatch', 1)").run();
  db.prepare("INSERT OR IGNORE INTO brands (id, name, category_id, enabled) VALUES ('apple-smartwatch', 'Apple', 'smartwatch', 1)").run();
  db.prepare(
    `INSERT OR REPLACE INTO devices (id, category_id, brand_id, name, storages, enabled)
     VALUES ('test-watch', 'smartwatch', 'apple-smartwatch', 'Test Watch', ?, 1)`,
  ).run(JSON.stringify([CONFIG]));
  const put = db.prepare(
    `INSERT OR REPLACE INTO prices (device_id, storage, condition_grade, base_price, source, updated_at)
     VALUES ('test-watch', ?, 'flawless', ?, 'manual', datetime('now'))`,
  );
  put.run(CONFIG, 176);
  put.run("42mm", 274);   // retired label, stale row
  db.close();
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("quotes only for storages the device offers", () => {
  it("prices an offered configuration", () => {
    const q = computeServerQuote({ deviceId: "test-watch", storage: CONFIG, conditionGrade: "flawless" });
    expect(q).not.toBeNull();
  });

  it("refuses a retired storage label even though a price row is left", () => {
    expect(computeServerQuote({ deviceId: "test-watch", storage: "42mm", conditionGrade: "flawless" })).toBeNull();
  });
});
