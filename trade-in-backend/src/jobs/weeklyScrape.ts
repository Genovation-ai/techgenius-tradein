/**
 * Lightweight in-process scheduler for weekly competitor + catalog scrapes.
 * No external cron dependency — uses setTimeout cascading from env TG_SCRAPE_CRON
 * or a default of Sunday 03:00 local time.
 *
 * Enable with TG_WEEKLY_SCRAPE=1 (or "true"). Disable with TG_WEEKLY_SCRAPE=0.
 */
import { syncGorecellCatalogPrices } from "../services/catalogPriceSync.js";
import { runScraperPipeline } from "../pricing-engine/orchestrator.js";
import type { ToScrape } from "../pricing-engine/types.js";
import { getDb } from "../db/migrate.js";
import fs from "node:fs";
import path from "node:path";

function loadTargets(): ToScrape[] {
  const cfgPath = path.resolve(import.meta.dirname, "../../config/pricing-engine.json");
  if (!fs.existsSync(cfgPath)) return [];
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as { targets?: ToScrape[] };
  return cfg.targets || [];
}

function loadProviders(): string[] {
  const cfgPath = path.resolve(import.meta.dirname, "../../config/pricing-engine.json");
  if (!fs.existsSync(cfgPath)) return ["univercell", "bell", "gorecell"];
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as { providers?: string[] };
  return cfg.providers || ["univercell", "bell", "gorecell"];
}

/** Next occurrence of weekday 0=Sun … 6=Sat at hour:minute local. */
export function msUntilWeeklySlot(weekday = 0, hour = 3, minute = 0): number {
  const now = new Date();
  const next = new Date(now);
  next.setSeconds(0, 0);
  next.setHours(hour, minute, 0, 0);
  const dayDiff = (weekday - now.getDay() + 7) % 7;
  next.setDate(now.getDate() + dayDiff);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 7);
  }
  return next.getTime() - now.getTime();
}

let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * What the last weekly refresh did, kept in settings so it survives a restart.
 * The refresh takes longer than Railway lets one HTTP request stay open, so
 * callers start it and then read this record instead of waiting on the request.
 */
export interface WeeklyRunRecord {
  trigger: string;
  startedAt: string;
  finishedAt?: string;
  ok?: boolean;
  error?: string;
  summary?: {
    catalogDevicesOk: number;
    catalogDevicesAttempted: number;
    catalogRows: number;
    competitorRows?: number;
    competitorErrors?: string[];
    catalogDevicesFailed?: number;
    priceChanges?: number;
    pricesHeld?: number;
    marketModel?: { rows: number; anchoredMedianError?: number; newDeviceMedianError?: number };
    warnings?: string[];
  };
}

const LAST_RUN_KEY = "weekly_refresh_last";
/** Written when a run starts and removed when it ends: still there with nothing running = the run was cut short. */
const OPEN_RUN_KEY = "weekly_refresh_open";
let current: WeeklyRunRecord | null = null;

function writeSetting(key: string, rec: WeeklyRunRecord | null): void {
  let db: ReturnType<typeof getDb> | undefined;
  try {
    db = getDb();
    if (rec === null) db.prepare(`DELETE FROM settings WHERE key = ?`).run(key);
    else
      db.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      ).run(key, JSON.stringify(rec));
  } catch (e) {
    console.warn("[weekly-scrape] could not record the run:", e instanceof Error ? e.message : e);
  } finally {
    db?.close();
  }
}

function readSetting(key: string): WeeklyRunRecord | null {
  let db: ReturnType<typeof getDb> | undefined;
  try {
    db = getDb();
    const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as WeeklyRunRecord) : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export function readLastWeeklyRun(): WeeklyRunRecord | null {
  return readSetting(LAST_RUN_KEY);
}

export function weeklyRefreshStatus(): {
  running: boolean;
  current: WeeklyRunRecord | null;
  last: WeeklyRunRecord | null;
  /** A run that started but never recorded an end (the server restarted mid-run). */
  interrupted: WeeklyRunRecord | null;
} {
  return {
    running: current !== null,
    current,
    last: readLastWeeklyRun(),
    interrupted: current === null ? readSetting(OPEN_RUN_KEY) : null,
  };
}

/**
 * Start the weekly refresh and return at once. A second call while one is
 * running is not an error: it reports the run already in progress. With
 * `minHoursSinceLastOk`, a run is skipped when a successful one finished that
 * recently (the in-process Sunday timer and the GitHub cron both fire on
 * Sundays; one full pass over the competitors' sites a week is enough).
 */
export function startWeeklyPriceRefresh(
  trigger: string,
  opts: { minHoursSinceLastOk?: number } = {},
): { started: boolean; reason?: string } & ReturnType<typeof weeklyRefreshStatus> {
  if (current) {
    return { started: false, reason: "already running", ...weeklyRefreshStatus() };
  }
  const last = readLastWeeklyRun();
  const minH = opts.minHoursSinceLastOk ?? 0;
  if (minH > 0 && last?.ok && last.finishedAt && Date.now() - Date.parse(last.finishedAt) < minH * 3600_000) {
    return { started: false, reason: `a successful run finished at ${last.finishedAt}`, ...weeklyRefreshStatus() };
  }
  // runWeeklyPriceRefresh marks the run as current before its first await,
  // so the status returned below already shows it running.
  void runWeeklyPriceRefresh(trigger).catch((e) => console.error("[weekly-scrape] failed:", e));
  return { started: true, ...weeklyRefreshStatus() };
}

export async function runWeeklyPriceRefresh(trigger = "manual"): Promise<{
  catalog: Awaited<ReturnType<typeof syncGorecellCatalogPrices>>;
  competitors?: unknown;
  repairMarket?: unknown;
  sentrix?: unknown;
}> {
  if (current) {
    throw new Error("Weekly price refresh already running");
  }
  current = { trigger, startedAt: new Date().toISOString() };
  const run = current;
  writeSetting(OPEN_RUN_KEY, run);
  console.log(`[weekly-scrape] starting full catalog GoRecell sync (${trigger})…`);
  try {
    const catalog = await syncGorecellCatalogPrices({
      delayMs: 100,
      applyBeat: true,
      beatPercent: Number(process.env.TG_BEAT_PERCENT || 2),
      // Refresh prices only; the pricing rule is the shop's decision.
      setFrontend: false,
      onProgress: (p) => {
        if (p.done % 25 === 0 || p.done === p.total) {
          console.log(`[weekly-scrape] catalog ${p.done}/${p.total} (${p.deviceId} ${p.ok ? "ok" : "fail"})`);
        }
      },
    });
    console.log(
      `[weekly-scrape] catalog done: ${catalog.devicesOk}/${catalog.devicesAttempted} devices, ${catalog.scrapedRows} rows`,
    );

    let competitors: unknown;
    const targets = loadTargets();
    if (targets.length > 0) {
      console.log(`[weekly-scrape] competitor scrape for ${targets.length} targets…`);
      competitors = await runScraperPipeline(targets, {
        providers: loadProviders().filter((p) => p !== "gorecell"),
        dualMode: false,
        timeoutMs: 300_000,
      });
    }
    // Repair part prices refresh on the same weekly cadence, after the
    // trade-in work, and a failure here must not mark the whole run failed.
    let repairMarket: unknown;
    let sentrix: unknown;
    // Problems that do not fail the run but must be seen (a source quietly pricing nothing).
    const warnings: string[] = [];
    // The Canadian supplier first: its prices need no conversion and it covers
    // the categories iFixit does not stock. Each source is tried on its own so
    // one being down does not cost us the other's prices.
    try {
      const { syncSentrixPrices } = await import("../services/repairMarketSentrix.js");
      const r = await syncSentrixPrices({});
      sentrix = { devices: r.devices, priced: r.priced, pairs: r.pairs, errors: r.errors?.slice(0, 5) };
      if (r.errors?.length) warnings.push(`mobilesentrix: ${r.errors.slice(0, 2).join("; ")}`);
      console.log(`[weekly-scrape] mobilesentrix: ${r.priced} prices across ${r.devices} devices`);
    } catch (e) {
      console.warn("[weekly-scrape] mobilesentrix refresh failed:", e);
      warnings.push(`mobilesentrix failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      const { syncIfixitParts } = await import("../services/repairMarketIfixit.js");
      const r = await syncIfixitParts({ onlyMissing: true });
      repairMarket = { devices: r.devices, resolved: r.resolved, priced: r.priced, removedWrong: r.removedWrong, pagesTried: r.pagesTried, pagesRead: r.pagesRead, errors: r.errors.slice(0, 5) };
      if (r.errors.length) warnings.push(`ifixit: ${r.errors.slice(0, 2).join("; ")}`);
      console.log(`[weekly-scrape] ifixit: ${r.priced} prices across ${r.devicesPriced} devices it could fill (${r.removedWrong ?? 0} wrong-model parts removed)`);
    } catch (e) {
      console.warn("[weekly-scrape] repair part refresh failed:", e);
      warnings.push(`ifixit failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Retrain the market model on this week's prices. Last week's model stays in use if
    // training fails, so a bad run can never leave the guard or the fill-in without a model.
    let marketModel: { rows: number; anchoredMedianError?: number; newDeviceMedianError?: number } | undefined;
    try {
      const { trainMarketModel } = await import("../services/marketModel/index.js");
      const m = await trainMarketModel();
      if (m) {
        marketModel = {
          rows: m.rows,
          anchoredMedianError: m.metrics.anchored.all?.median,
          newDeviceMedianError: m.metrics.newDevice.all?.median,
        };
        console.log(
          `[weekly-scrape] market model trained on ${m.rows} prices (${m.devices} devices); held-out median error ${(
            (m.metrics.anchored.all?.median ?? 0) * 100
          ).toFixed(1)}%`,
        );
      } else {
        warnings.push("market model: not enough prices to train");
      }
    } catch (e) {
      console.warn("[weekly-scrape] market model training failed:", e);
      warnings.push(`market model failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (catalog.pricesHeld) {
      warnings.push(`market model held ${catalog.pricesHeld} suspicious GoRecell price jump(s) at last week's price`);
    }
    const comp = competitors as { ok?: boolean; rowsPersisted?: number; errors?: string[] } | undefined;
    const problems: string[] = [];
    if (catalog.devicesAttempted === 0) {
      problems.push("no GoRecell-mapped devices to refresh (run map-gorecell)");
    } else if (catalog.devicesOk === 0) {
      problems.push(`GoRecell catalogue sync priced 0 of ${catalog.devicesAttempted} devices`);
    } else if (catalog.devicesFailed > Math.max(5, catalog.devicesAttempted * 0.1)) {
      // "ok" used to mean "at least one device priced", so half the catalogue could fail unseen.
      problems.push(
        `GoRecell catalogue sync failed ${catalog.devicesFailed} of ${catalog.devicesAttempted} devices: ${catalog.errors.slice(0, 3).join("; ")}`,
      );
    } else if (catalog.devicesFailed > 0) {
      warnings.push(`GoRecell: ${catalog.devicesFailed} device(s) failed: ${catalog.errors.filter((e) => !e.startsWith("info:")).slice(0, 3).join("; ")}`);
    }
    if (comp && comp.ok === false) {
      problems.push(`competitor scrape saved no prices: ${(comp.errors || []).slice(0, 3).join("; ")}`);
    }
    writeSetting(LAST_RUN_KEY, {
      ...run,
      finishedAt: new Date().toISOString(),
      ok: problems.length === 0,
      error: problems.length ? problems.join(" | ") : undefined,
      summary: {
        catalogDevicesOk: catalog.devicesOk,
        catalogDevicesAttempted: catalog.devicesAttempted,
        catalogRows: catalog.scrapedRows,
        competitorRows: comp?.rowsPersisted,
        competitorErrors: comp?.errors?.slice(0, 10),
        catalogDevicesFailed: catalog.devicesFailed,
        priceChanges: catalog.priceChanges,
        pricesHeld: catalog.pricesHeld,
        marketModel,
        warnings: warnings.length ? warnings : undefined,
      },
    });
    return { catalog, competitors, repairMarket, sentrix };
  } catch (e) {
    writeSetting(LAST_RUN_KEY, { ...run, finishedAt: new Date().toISOString(), ok: false, error: e instanceof Error ? e.message : String(e) });
    throw e;
  } finally {
    writeSetting(OPEN_RUN_KEY, null);
    current = null;
  }
}

function scheduleNext(): void {
  const ms = msUntilWeeklySlot(0, 3, 0);
  const hours = (ms / 3600_000).toFixed(1);
  console.log(`[weekly-scrape] next run in ${hours}h (Sunday 03:00 local)`);
  timer = setTimeout(() => {
    const r = startWeeklyPriceRefresh("schedule", { minHoursSinceLastOk: 20 });
    if (!r.started) console.log(`[weekly-scrape] Sunday run skipped: ${r.reason}`);
    scheduleNext();
  }, ms);
  // Prevent keeping process alive solely for the timer in some runtimes — we want it alive with the server.
  if (timer && typeof timer === "object" && "unref" in timer) {
    // keep referenced so weekly jobs fire while server runs
  }
}

export function startWeeklyScrapeScheduler(): void {
  const flag = (process.env.TG_WEEKLY_SCRAPE ?? "1").toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") {
    console.log("[weekly-scrape] disabled (TG_WEEKLY_SCRAPE=0)");
    return;
  }
  if (timer) return;
  scheduleNext();
}

export function stopWeeklyScrapeScheduler(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
