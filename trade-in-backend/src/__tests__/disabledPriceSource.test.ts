import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * TELUS was switched off as a price source (its scrape returned nothing for
 * weeks), but the pricing API and the MCP tools still let anyone pick it as
 * the live source, which would quote every customer from frozen prices.
 * A switched-off source must be refused; enabled ones still work.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-disabled-src-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");
const { pricingRouter } = await import("../routes/pricing.js");

let server: Server;
let base = "";

beforeAll(async () => {
  migrate();
  const db = getDb();
  db.prepare("UPDATE price_sources SET enabled = 0 WHERE id = 'telus'").run();
  db.close();
  const app = express();
  app.use(express.json());
  app.use("/api/pricing", pricingRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/pricing`;
});

afterAll(() => {
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function put(body: unknown) {
  const r = await fetch(`${base}/frontend-source`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

describe("a switched-off price source cannot go live", () => {
  it("refuses TELUS as the live source", async () => {
    const r = await put({ source: "telus" });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toMatch(/switched off/);
  });

  it("refuses copying TELUS prices into the catalogue", async () => {
    const r = await fetch(`${base}/apply-source`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ competitor: "telus" }),
    });
    expect(r.status).toBe(400);
  });

  it("still accepts an enabled source, manual and best", async () => {
    expect((await put({ source: "gorecell", mode: "beat", beat_percent: 2 })).status).toBe(200);
    expect((await put({ source: "manual" })).status).toBe(200);
    expect((await put({ source: "best" })).status).toBe(200);
  });
});
