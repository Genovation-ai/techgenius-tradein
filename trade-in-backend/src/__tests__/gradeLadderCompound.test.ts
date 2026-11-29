import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Copying GoRecell prices into the price table fills grades GoRecell does not quote
 * (defective) from its "excellent" price, then clamps so a worse condition never pays more.
 * The clamp keyed rows as "device|storage" and split on "|" - but configuration labels contain
 * " | ", so configuration devices were never clamped: on 2026-11-29 the live Watch Series 10
 * paid $20 for defective against $13 for fair (GoRecell's real cracked price).
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-ladder-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");
const { applyCompetitorSourceToPrices } = await import("../services/competitorPricing.js");

const CONFIG = "Aluminium, GPS + Cell | 42mm";

beforeAll(() => {
  migrate();
  const db = getDb();
  const ins = db.prepare(
    `INSERT INTO scraped_prices (competitor_name, make, model, product_id, variant, condition, trade_in_price, scraped_at)
     VALUES ('gorecell', 'Apple', 'Watch Series 10', 'test-watch', ?, ?, ?, '2026-11-29T00:00:00Z')`,
  );
  for (const v of [CONFIG, "128GB"]) {
    ins.run(v, "excellent", 195);
    ins.run(v, "good", 165);
    ins.run(v, "fair", 136);
    ins.run(v, "cracked", 13);   // real cracked price, far below 10% of excellent
  }
  db.close();
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function grades(storage: string) {
  const db = getDb();
  const rows = db
    .prepare("SELECT condition_grade g, base_price p FROM prices WHERE device_id = 'test-watch' AND storage = ?")
    .all(storage) as Array<{ g: string; p: number }>;
  db.close();
  return Object.fromEntries(rows.map((r) => [r.g, r.p]));
}

describe("grade ladder after copying competitor prices", () => {
  it("never pays more for defective than fair on a configuration label", () => {
    applyCompetitorSourceToPrices("gorecell");
    const g = grades(CONFIG);
    expect(g.fair).toBe(13);
    expect(g.defective).toBeLessThanOrEqual(g.fair);
  });

  it("still clamps plain storage labels", () => {
    const g = grades("128GB");
    expect(g.defective).toBeLessThanOrEqual(g.fair);
  });
});
