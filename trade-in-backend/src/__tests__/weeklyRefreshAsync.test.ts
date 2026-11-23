import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The weekly refresh outlives any HTTP request Railway keeps open (its edge
 * cut every Sunday cron at ~5 minutes, and curl's retries then hit "already
 * running" and turned the workflow red). These pin the replacement contract:
 * starting returns at once, a second start reports the run in progress
 * instead of throwing, the outcome is recorded where /weekly/status reads it,
 * and a recent successful run is not repeated unless forced.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-weekly-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");
const seed = new Database(process.env.TG_DB_PATH!);
seed.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT);`);
seed.close();

let release: () => void = () => {};
let catalogOutcome: "ok" | "zero" | "none" | "throw" = "ok";
vi.mock("../services/catalogPriceSync.js", () => ({
  syncGorecellCatalogPrices: vi.fn(
    () =>
      new Promise((resolve, reject) => {
        release = () => {
          if (catalogOutcome === "throw") reject(new Error("gorecell.ca answered 503"));
          else
            resolve({
              ok: catalogOutcome === "ok",
              devicesAttempted: catalogOutcome === "none" ? 0 : 3,
              devicesOk: catalogOutcome === "ok" ? 3 : 0,
              devicesFailed: catalogOutcome === "ok" ? 0 : 3,
              storagesUpdated: 0,
              priceRowsUpserted: 0,
              scrapedRows: catalogOutcome === "ok" ? 12 : 0,
              errors: [],
              durationMs: 1,
            });
        };
      }),
  ),
}));
vi.mock("../pricing-engine/orchestrator.js", () => ({ runScraperPipeline: vi.fn() }));
vi.mock("../services/repairMarketSentrix.js", () => ({ syncSentrixPrices: vi.fn(async () => ({ devices: 0, priced: 0, pairs: 0 })) }));
vi.mock("../services/repairMarketIfixit.js", () => ({
  syncIfixitParts: vi.fn(async () => ({ devices: 0, resolved: 0, priced: 0, devicesPriced: 0 })),
}));

const { startWeeklyPriceRefresh, weeklyRefreshStatus } = await import("../jobs/weeklyScrape.js");

async function finish() {
  release();
  for (let i = 0; i < 50 && weeklyRefreshStatus().running; i++) await new Promise((r) => setTimeout(r, 10));
}

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function setSetting(key: string, value: string) {
  const db = new Database(process.env.TG_DB_PATH!);
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  db.close();
}

describe("weekly refresh runs in the background", () => {
  beforeEach(() => {
    catalogOutcome = "ok";
  });

  it("returns at once with the run marked as running, and a second start reports it", async () => {
    const first = startWeeklyPriceRefresh("test");
    expect(first.started).toBe(true);
    expect(first.running).toBe(true);
    expect(first.current?.trigger).toBe("test");

    const second = startWeeklyPriceRefresh("test");
    expect(second.started).toBe(false);
    expect(second.reason).toBe("already running");
    expect(second.running).toBe(true);

    await finish();
    const st = weeklyRefreshStatus();
    expect(st.running).toBe(false);
    expect(st.last?.ok).toBe(true);
    expect(st.last?.summary?.catalogDevicesOk).toBe(3);
    expect(st.last?.finishedAt).toBeTruthy();
  });

  it("skips when a successful run finished recently, unless forced", async () => {
    const skipped = startWeeklyPriceRefresh("test", { minHoursSinceLastOk: 20 });
    expect(skipped.started).toBe(false);
    expect(skipped.reason).toMatch(/successful run finished/);

    const forced = startWeeklyPriceRefresh("test", { minHoursSinceLastOk: 0 });
    expect(forced.started).toBe(true);
    await finish();
  });

  it("records a run that priced nothing as failed", async () => {
    catalogOutcome = "zero";
    startWeeklyPriceRefresh("test");
    await finish();
    const last = weeklyRefreshStatus().last;
    expect(last?.ok).toBe(false);
    expect(last?.error).toMatch(/priced 0 of 3/);
  });

  it("records a run with nothing to refresh as failed", async () => {
    catalogOutcome = "none";
    startWeeklyPriceRefresh("test");
    await finish();
    expect(weeklyRefreshStatus().last?.ok).toBe(false);
    expect(weeklyRefreshStatus().last?.error).toMatch(/no GoRecell-mapped devices/);
  });

  it("shows a run cut short by a restart as interrupted, and clears it when a run ends", async () => {
    // what a container restart mid-run leaves behind: the open-run record and no run in memory
    setSetting("weekly_refresh_open", JSON.stringify({ trigger: "cron-http", startedAt: "2026-11-22T15:51:05.000Z" }));
    const st = weeklyRefreshStatus();
    expect(st.running).toBe(false);
    expect(st.interrupted?.startedAt).toBe("2026-11-22T15:51:05.000Z");

    startWeeklyPriceRefresh("test");
    expect(weeklyRefreshStatus().interrupted).toBeNull();   // a live run is not "interrupted"
    await finish();
    expect(weeklyRefreshStatus().interrupted).toBeNull();
  });

  it("records a crash as failed and frees the slot for the next run", async () => {
    catalogOutcome = "throw";
    startWeeklyPriceRefresh("test");
    await finish();
    const st = weeklyRefreshStatus();
    expect(st.running).toBe(false);
    expect(st.last?.ok).toBe(false);
    expect(st.last?.error).toMatch(/503/);

    catalogOutcome = "ok";
    expect(startWeeklyPriceRefresh("test").started).toBe(true);
    await finish();
    expect(weeklyRefreshStatus().last?.ok).toBe(true);
  });
});
