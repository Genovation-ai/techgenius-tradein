import { trustedPriceSql } from "../services/priceTrust.js";
import type { Database } from "better-sqlite3";
import { ensureOAuthSchema } from "../oauth/tokens.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ensureSaasSchema } from "../services/tenancy.js";

/** Additive schema patches for existing DBs (CREATE IF NOT EXISTS / ALTER safe). */
export function applySchemaPatches(db: Database): void {
  ensureOAuthSchema(db);
  /*
   * Where a tenant sells, and in what currency.
   *
   * price_source is null for a region with no catalogue of its own. That is
   * not a gap to be filled by converting Canadian prices — a used phone is
   * worth a different amount in a different market, and an exchange rate
   * knows nothing about carrier locking or import duty. A region with no
   * source quotes by hand, which the widget already does for any device it
   * has no price for.
   */
  db.exec(`
    CREATE TABLE IF NOT EXISTS regions (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      currency TEXT NOT NULL,
      price_source TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare(
    `INSERT INTO regions (code, name, currency, price_source) VALUES (?, ?, ?, ?)
     ON CONFLICT(code) DO NOTHING`,
  ).run("CA", "Canada", "CAD", "gorecell");
  db.prepare(
    `INSERT INTO regions (code, name, currency, price_source) VALUES (?, ?, ?, ?)
     ON CONFLICT(code) DO NOTHING`,
  ).run("US", "United States", "USD", null);

  /*
   * What each tenant used, one row per billable thing.
   *
   * This is both the meter and the analytics. A plan limit that cannot be
   * computed from stored rows is a limit nobody can explain to the customer
   * who hit it, so the count and the evidence are the same table.
   */
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      qty INTEGER NOT NULL DEFAULT 1,
      ref_id TEXT,
      occurred_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_usage_org_month
      ON usage_events(org_id, kind, occurred_at);
  `);

  // Provenance the repair quote shows the customer: whether the supplier had
  // the part in stock when it was read, and how many grades were listed for
  // it. Added after the fact, so existing rows keep working without them.
  const marketCols = new Set(
    (db.prepare("PRAGMA table_info(repair_market_prices)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (marketCols.size) {
    if (!marketCols.has("in_stock")) db.exec("ALTER TABLE repair_market_prices ADD COLUMN in_stock INTEGER");
    if (!marketCols.has("alternatives")) db.exec("ALTER TABLE repair_market_prices ADD COLUMN alternatives INTEGER");
  }

  const offerCols = new Set(
    (db.prepare("PRAGMA table_info(offers)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!offerCols.has("store_id")) {
    db.exec("ALTER TABLE offers ADD COLUMN store_id TEXT DEFAULT 'tg-burlington'");
  }
  if (!offerCols.has("created_by")) {
    db.exec("ALTER TABLE offers ADD COLUMN created_by TEXT");
  }
  if (!offerCols.has("source")) {
    db.exec("ALTER TABLE offers ADD COLUMN source TEXT DEFAULT 'widget'");
  }
  if (!offerCols.has("ai_scan_json")) {
    db.exec("ALTER TABLE offers ADD COLUMN ai_scan_json TEXT");
  }

  const invCols = new Set(
    (db.prepare("PRAGMA table_info(inventory)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!invCols.has("sold_at")) {
    db.exec("ALTER TABLE inventory ADD COLUMN sold_at TEXT");
  }
  if (!invCols.has("sold_note")) {
    db.exec("ALTER TABLE inventory ADD COLUMN sold_note TEXT");
  }
  if (!invCols.has("store_id")) {
    db.exec("ALTER TABLE inventory ADD COLUMN store_id TEXT DEFAULT 'tg-burlington'");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL REFERENCES offers(id),
      customer_id TEXT REFERENCES customers(id),
      amount REAL NOT NULL DEFAULT 0,
      currency TEXT DEFAULT 'CAD',
      status TEXT DEFAULT 'draft',
      line_items_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT,
      issued_at TEXT DEFAULT (datetime('now')),
      paid_at TEXT,
      store_id TEXT DEFAULT 'tg-burlington'
    );

    CREATE TABLE IF NOT EXISTS email_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id TEXT,
      offer_id TEXT,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      provider_response TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      sent_at TEXT
    );

    CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY,
      offer_id TEXT REFERENCES offers(id),
      filename TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER DEFAULT 0,
      storage_path TEXT NOT NULL,
      uploaded_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      inventory_id TEXT NOT NULL REFERENCES inventory(id),
      sell_price REAL NOT NULL,
      note TEXT,
      sold_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS crm_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id TEXT,
      payload_json TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      response TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      sent_at TEXT
    );
  `);

  // Audit trail. A buyback desk handles other people's property and pays out
  // real money, so "who moved this offer to completed, and when" has to be
  // answerable months later — a customer disputing a payout, a manager checking
  // an operator, an insurer asking when a device was received. Statuses alone
  // record the current state and throw away the history.
  db.exec(`
    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action TEXT NOT NULL,
      field TEXT,
      old_value TEXT,
      new_value TEXT,
      actor TEXT,
      actor_role TEXT,
      note TEXT,
      org_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_activity_entity ON activity_log(entity_type, entity_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at);
  `);

  // Abandoned buyback leads: a shopper who priced a device and gave contact
  // details but never submitted. The single largest recoverable revenue pool in
  // a buyback business, and previously thrown away — nothing was recorded until
  // checkout succeeded. Kept out of `offers` so an unfinished quote never
  // pollutes pipeline counts, revenue reports or the payouts board.
  db.exec(`
    CREATE TABLE IF NOT EXISTS abandoned_leads (
      id TEXT PRIMARY KEY,
      org_id TEXT,
      store_id TEXT,
      first_name TEXT,
      last_name TEXT,
      email TEXT,
      phone TEXT,
      offer_type TEXT,
      payout_method TEXT,
      items_json TEXT NOT NULL DEFAULT '[]',
      quoted_total REAL DEFAULT 0,
      furthest_step TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      converted_offer_id TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_abandoned_leads_status ON abandoned_leads(status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_abandoned_leads_email ON abandoned_leads(email);
  `);

  // Laptops are priced on two spec axes; record the memory config alongside the
  // drive so hand-off knows the full configuration that was quoted.
  const offerItemCols = new Set(
    (db.prepare("PRAGMA table_info(offer_items)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (offerItemCols.size && !offerItemCols.has("memory")) {
    db.exec("ALTER TABLE offer_items ADD COLUMN memory TEXT");
  }
  // Customer-declared colour. Never priced on — it is there so the parcel on
  // the bench can be matched to the offer on the screen.
  if (offerItemCols.size && !offerItemCols.has("color")) {
    db.exec("ALTER TABLE offer_items ADD COLUMN color TEXT");
  }

  const uploadCols = new Set(
    (db.prepare("PRAGMA table_info(uploads)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (uploadCols.size && !uploadCols.has("angle")) {
    db.exec("ALTER TABLE uploads ADD COLUMN angle TEXT");
  }

  // Frontend template the widget renders with (see services/widgetTemplate.ts).
  db.prepare(
    `INSERT OR IGNORE INTO settings (key, value) VALUES ('frontend_template', 'techgenius')`,
  ).run();

  db.prepare(
    `INSERT OR IGNORE INTO settings (key, value) VALUES ('stores', ?)`,
  ).run(
    JSON.stringify([
      { id: "tg-burlington", name: "Tech Genius Burlington" },
      { id: "tg-shop", name: "Shop Tech Genius" },
    ]),
  );

  // Indexes for the paths the admin portal hits on every page load. Without
  // these SQLite full-scans: offer_items on each offer detail view, offers on
  // every status filter, and the offers list sorts the whole table through a
  // temp B-tree just to show the newest 50. Invisible at ten offers, and
  // steadily worse as a real shop accumulates them, so they go in now while the
  // tables are small enough for the index build to be instant.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_offer_items_offer   ON offer_items(offer_id);
    CREATE INDEX IF NOT EXISTS idx_offers_created      ON offers(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_offers_status       ON offers(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_offers_customer     ON offers(customer_id);
    CREATE INDEX IF NOT EXISTS idx_inventory_status    ON inventory(status);
    CREATE INDEX IF NOT EXISTS idx_email_outbox_status ON email_outbox(status);
    CREATE INDEX IF NOT EXISTS idx_notifications_offer ON notifications(offer_id);
    CREATE INDEX IF NOT EXISTS idx_customers_email     ON customers(email);
  `);

  // SaaS multi-tenant foundation (orgs, stores, settings, API keys)
  ensureSaasSchema(db);

  repointStalePlaceholderImages(db);
  dedupeScrapedPrices(db);
  seedGorecellProductMap(db);
  remapOrphanGorecellEntries(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id TEXT,
      actor TEXT,
      auth_type TEXT,
      role TEXT,
      tool TEXT NOT NULL,
      args_json TEXT,
      ok INTEGER NOT NULL,
      error TEXT,
      duration_ms INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_org ON mcp_audit(org_id, id DESC);
  `);
  repairInvoiceTenants(db);
  repairInventoryTenants(db);
  disableNonNumericAdjustments(db);
  retireGenericDuplicates(db);
  dropTelusSource(db);
  retireAutoImportDuplicates(db);
  tidyCatalogueNames(db);
}

/**
 * Generic catalogue rows that duplicate specific models.
 *
 * "MacBook Pro 16" sat next to six dated MacBook Pro 16" rows, and "iPad Air
 * M2" next to the 11" and 13" ones. The generic row could not be matched to a
 * GoRecell product (it is several products), so it was priced from seeded
 * numbers while the specific rows carry live prices. Each generic row is
 * switched off once every model it stands for exists, so shoppers pick the
 * one that is priced. Runs once; staff can turn a row back on.
 */
const GENERIC_DUPLICATES: Record<string, string[]> = {
  "ipad-air-m2": ["ipad-air-11-m2-2024", "ipad-air-13-m2-2024"],
  "ipad-pro-11": ["ipad-pro-11-1st-gen-2018", "ipad-pro-11-2nd-gen-2020", "ipad-pro-11-3rd-gen", "ipad-pro-11-4th-gen-2022", "ipad-pro-11-m4-2024", "ipad-pro-11-m5-2025"],
  "ipad-pro-13-m4": ["ipad-pro-13-m4-2024"],
  "ipad-mini-6": ["ipad-mini-6th-gen"],
  "macbook-air-m2": ["macbook-air-13-2022", "macbook-air-15-2023"],
  "macbook-air-m3": ["macbook-air-13-2024", "macbook-air-15-2024"],
  "macbook-pro-13": ["macbook-pro-13-2018", "macbook-pro-13-2019", "macbook-pro-13-2020", "macbook-pro-13-2022"],
  "macbook-pro-14": ["macbook-pro-14-2021", "macbook-pro-14-2023", "macbook-pro-14-nov-2023", "macbook-pro-14-2024", "macbook-pro-14-m5-2025-2026"],
  "macbook-pro-16": ["macbook-pro-16-2019", "macbook-pro-16-2021", "macbook-pro-16-2023", "macbook-pro-16-nov-2023", "macbook-pro-16-2024", "macbook-pro-16-m5"],
  "samsung-a53": ["galaxy-a53-5g"],
};

/** Models a generic row stands for that the catalogue is missing: [id, name, copy-from]. */
const MISSING_SPECIFICS: Array<[string, string, string]> = [
  ["macbook-air-15-2024", 'MacBook Air 15" (2024)', "macbook-air-13-2024"],
];

function retireGenericDuplicates(db: Database): void {
  const FLAG = "patch:retire_generic_duplicates_v1";
  try {
    if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(FLAG)) return;
    const run = db.transaction(() => {
      for (const [id, name, from] of MISSING_SPECIFICS) {
        if (db.prepare("SELECT 1 FROM devices WHERE id = ?").get(id)) continue;
        const src = db.prepare("SELECT * FROM devices WHERE id = ?").get(from) as Record<string, unknown> | undefined;
        if (!src) continue;
        db.prepare(
          "INSERT INTO devices (id, category_id, brand_id, name, storages, image_url, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)",
        ).run(id, src.category_id, src.brand_id, name, src.storages, src.image_url);
        console.log(`[patch] catalogue: added ${id}`);
      }
      const enabled = db.prepare("SELECT 1 FROM devices WHERE id = ? AND enabled = 1");
      for (const [generic, specifics] of Object.entries(GENERIC_DUPLICATES)) {
        if (!enabled.get(generic)) continue;
        if (!specifics.every((s) => enabled.get(s))) continue;
        db.prepare("UPDATE devices SET enabled = 0 WHERE id = ?").run(generic);
        db.prepare("DELETE FROM settings WHERE key = ?").run(`gorecell_product_map:${generic}`);
        console.log(`[patch] catalogue: retired ${generic} (duplicates ${specifics.join(", ")})`);
      }
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '1', datetime('now'))").run(FLAG);
    });
    run();
  } catch (e) {
    console.warn(`[patch] retireGenericDuplicates skipped: ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * One naming style across the catalogue.
 *
 * Names came from four sources (starter catalogue, a spec-catalogue import,
 * GoRecell, staff) and it showed side by side in the picker: "Galaxy S24+"
 * next to "Galaxy S25 Plus", "Pixel 9A" next to "Pixel 10a", "Google Pixel
 * Watch 3" next to "Pixel Watch 2", "iPad 9th Gen" next to "iPad (10th gen)".
 * Each name is changed only while it is still the old text, so a name staff
 * have edited since is left alone. Ids do not change: offers keep pointing at
 * the same rows.
 */
const CATALOGUE_RENAMES: Array<[string, string, string]> = [
  ["apple-iphone-12-mini", "iPhone 12 Mini", "iPhone 12 mini"],
  ["iphone-13-mini", "iPhone 13 Mini", "iPhone 13 mini"],
  ["apple-iphone-se-2nd-gen", "iPhone SE 2nd Gen", "iPhone SE (2nd gen)"],
  ["watch-se-2", "Apple Watch SE (2nd gen)", "Watch SE (2nd gen)"],
  ["apple-ipad-3-wi-fi-1gb-1gb", "Apple iPad 3 Wi-Fi", "iPad (3rd gen) Wi-Fi"],
  ["apple-ipad-9-7", "Apple iPad 9.7", "iPad 9.7\""],
  ["apple-ipad-air", "Apple iPad Air", "iPad Air (1st gen)"],
  ["apple-ipad-air-2", "Apple iPad Air 2", "iPad Air 2"],
  ["apple-ipad-mini-2", "Apple iPad mini 2", "iPad mini 2"],
  ["apple-ipad-mini-3", "Apple iPad mini 3", "iPad mini 3"],
  ["apple-ipad-mini-wi-fi", "Apple iPad mini Wi-Fi", "iPad mini (1st gen) Wi-Fi"],
  ["apple-ipad-mini-wi-fi-plus-cellular", "Apple iPad mini Wi-Fi + Cellular", "iPad mini (1st gen) Wi-Fi + Cellular"],
  ["ipad-11th-gen", "iPad 11th Gen", "iPad (11th gen)"],
  ["ipad-6th-gen", "iPad 6th Gen", "iPad (6th gen)"],
  ["ipad-7th-gen", "iPad 7th Gen", "iPad (7th gen)"],
  ["ipad-8th-gen", "iPad 8th Gen", "iPad (8th gen)"],
  ["ipad-9th-gen", "iPad 9th Gen", "iPad (9th gen)"],
  ["ipad-air-3rd-gen", "iPad Air 3rd Gen", "iPad Air (3rd gen)"],
  ["ipad-air-4th-gen", "iPad Air 4th Gen", "iPad Air (4th gen)"],
  ["ipad-air-5th-gen", "iPad Air 5th Gen", "iPad Air (5th gen)"],
  ["ipad-mini-a17-pro", "iPad Mini (A17 Pro)", "iPad mini (A17 Pro)"],
  ["ipad-mini-4th-gen", "iPad Mini 4th Gen", "iPad mini 4"],
  ["ipad-mini-5th-gen", "iPad Mini 5th Gen", "iPad mini (5th gen)"],
  ["ipad-mini-6th-gen", "iPad Mini 6th Gen", "iPad mini (6th gen)"],
  ["ipad-pro-10-5-2nd-gen-2017", "iPad Pro 10.5\" 2nd Gen (2017)", "iPad Pro 10.5\" (2017)"],
  ["ipad-pro-11-1st-gen-2018", "iPad Pro 11\" 1st Gen (2018)", "iPad Pro 11\" (1st gen, 2018)"],
  ["ipad-pro-11-2nd-gen-2020", "iPad Pro 11\" 2nd Gen (2020)", "iPad Pro 11\" (2nd gen, 2020)"],
  ["ipad-pro-11-3rd-gen", "iPad Pro 11\" 3rd Gen (2021)", "iPad Pro 11\" (3rd gen, 2021)"],
  ["ipad-pro-11-4th-gen-2022", "iPad Pro 11\" 4th Gen (2022)", "iPad Pro 11\" (4th gen, 2022)"],
  ["ipad-pro-12-9-2nd-gen-2017", "iPad Pro 12.9\" 2nd Gen (2017)", "iPad Pro 12.9\" (2nd gen, 2017)"],
  ["ipad-pro-12-9-3rd-gen-2018", "iPad Pro 12.9\" 3rd Gen (2018)", "iPad Pro 12.9\" (3rd gen, 2018)"],
  ["ipad-pro-12-9-4th-gen-2020", "iPad Pro 12.9\" 4th Gen (2020)", "iPad Pro 12.9\" (4th gen, 2020)"],
  ["ipad-pro-12-9-5th-gen-2021", "iPad Pro 12.9\" 5th Gen (2021)", "iPad Pro 12.9\" (5th gen, 2021)"],
  ["ipad-pro-12-9-6th-gen-2022", "iPad Pro 12.9\" 6th Gen (2022)", "iPad Pro 12.9\" (6th gen, 2022)"],
  ["google-pixel", "Google Pixel", "Pixel"],
  ["google-pixel-2-4gb-64gb-4g", "Google Pixel 2", "Pixel 2"],
  ["google-pixel-2-xl-4gb-64gb-4g", "Google Pixel 2 XL", "Pixel 2 XL"],
  ["google-pixel-3-4gb-64gb-4g", "Google Pixel 3", "Pixel 3"],
  ["google-pixel-3-xl-4gb-64gb-4g", "Google Pixel 3 XL", "Pixel 3 XL"],
  ["google-pixel-3a-4gb-64gb-4g", "Google Pixel 3a", "Pixel 3a"],
  ["google-pixel-3a-xl-4gb-64gb-4g", "Google Pixel 3a XL", "Pixel 3a XL"],
  ["google-pixel-4-6gb-64gb-4g", "Google Pixel 4", "Pixel 4"],
  ["google-pixel-4-xl-6gb-128gb-4g", "Google Pixel 4 XL", "Pixel 4 XL"],
  ["google-pixel-4a-6gb-128gb-4g", "Google Pixel 4a", "Pixel 4a"],
  ["google-pixel-4a-5g-6gb-128gb-5g", "Google Pixel 4a 5G", "Pixel 4a 5G"],
  ["google-pixel-6a", "Pixel 6A", "Pixel 6a"],
  ["pixel-7a", "Pixel 7A", "Pixel 7a"],
  ["pixel-8a", "Pixel 8A", "Pixel 8a"],
  ["pixel-9a", "Pixel 9A", "Pixel 9a"],
  ["google-pixel-watch-3", "Google Pixel Watch 3", "Pixel Watch 3"],
  ["google-pixel-watch-4", "Google Pixel Watch 4", "Pixel Watch 4"],
  ["google-pixel-watch-5", "Google Pixel Watch 5", "Pixel Watch 5"],
  ["google-pixel-c-3gb-3gb", "Google Pixel C", "Pixel C"],
  ["mac-mini-2020", "Mac Mini (2020)", "Mac mini (2020)"],
  ["mac-mini-2023", "Mac Mini (2023)", "Mac mini (2023)"],
  ["mac-mini-2024", "Mac Mini (2024)", "Mac mini (2024)"],
  ["edge-plus-2020", "Edge Plus (2020)", "Edge+ (2020)"],
  ["edge-plus-2022", "Edge Plus (2022)", "Edge+ (2022)"],
  ["samsung-galaxy-note-10-plus", "Galaxy Note 10 Plus", "Galaxy Note 10+"],
  ["galaxy-s22-plus", "Galaxy S22 Plus", "Galaxy S22+"],
  ["galaxy-s23-plus", "Galaxy S23 Plus", "Galaxy S23+"],
  ["galaxy-s25-plus", "Galaxy S25 Plus", "Galaxy S25+"],
  ["galaxy-s26-plus", "Galaxy S26 Plus", "Galaxy S26+"],
  ["galaxy-tab-s10-plus", "Galaxy Tab S10 Plus", "Galaxy Tab S10+"],
  ["galaxy-tab-s7-plus", "Galaxy Tab S7 Plus", "Galaxy Tab S7+"],
  ["galaxy-tab-s8-plus", "Galaxy Tab S8 Plus", "Galaxy Tab S8+"],
  ["galaxy-tab-s9-plus", "Galaxy Tab S9 Plus", "Galaxy Tab S9+"],
  ["samsung-galaxy-tab-s-10-5", "Samsung Galaxy Tab S 10.5", "Galaxy Tab S 10.5"],
  ["samsung-galaxy-tab-s-10-5-lte", "Samsung Galaxy Tab S 10.5 LTE", "Galaxy Tab S 10.5 LTE"],
  ["samsung-galaxy-tab-s-8-4", "Samsung Galaxy Tab S 8.4", "Galaxy Tab S 8.4"],
  ["samsung-galaxy-tab-s-8-4-lte", "Samsung Galaxy Tab S 8.4 LTE", "Galaxy Tab S 8.4 LTE"],
  ["samsung-galaxy-tab-s2-8-0", "Samsung Galaxy Tab S2 8.0", "Galaxy Tab S2 8.0"],
  ["samsung-galaxy-tab-s2-9-7", "Samsung Galaxy Tab S2 9.7", "Galaxy Tab S2 9.7"],
  ["samsung-galaxy-tab-s3-9-7", "Samsung Galaxy Tab S3 9.7", "Galaxy Tab S3 9.7"],
  ["samsung-p1000-galaxy-tab", "Samsung P1000 Galaxy Tab", "Galaxy Tab (P1000)"],
  ["galaxy-tab-a-8-4-t307-2020", "Galaxy Tab A 8.4\" (T307) (2020)", "Galaxy Tab A 8.4\" (2020)"],
  ["ray-ban-meta-skyler-gen-1", "Ray-Ban Meta Skyler (Gen 1)", "Ray-Ban Meta Skyler (1st gen)"],
  ["legion-go-gen-2", "Legion Go Gen 2", "Legion Go (Gen 2)"],
];

/**
 * Rows that duplicate another enabled model and only carry prices that are
 * never quoted (a guess made when a shopper typed the name). Retired so the
 * shopper picks the priced row: [duplicate, the row it duplicates].
 */
const DUPLICATE_ROWS: Array<[string, string]> = [
  ["a2179", "macbook-air-13-2020"],          // A2179 is Apple's model number for the 2020 13" MacBook Air
  ["macbook-pro-2019", "macbook-pro-13-2019"], // also 15" and 16" 2019 rows; all priced
  ["apple-ipad-mini-4", "ipad-mini-4th-gen"],  // same tablet, same prices, listed twice
];

function tidyCatalogueNames(db: Database): void {
  const FLAG = "patch:tidy_catalogue_v1";
  try {
    if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(FLAG)) return;
    const run = db.transaction(() => {
      const rename = db.prepare("UPDATE devices SET name = ? WHERE id = ? AND name = ?");
      let renamed = 0;
      for (const [id, from, to] of CATALOGUE_RENAMES) renamed += rename.run(to, id, from).changes;
      const enabled = db.prepare("SELECT 1 FROM devices WHERE id = ? AND enabled = 1");
      const quotable = db.prepare(`SELECT 1 FROM prices WHERE device_id = ? AND base_price > 0 AND ${trustedPriceSql()} LIMIT 1`);
      let retired = 0;
      for (const [dup, keep] of DUPLICATE_ROWS) {
        if (!enabled.get(dup) || !enabled.get(keep)) continue;
        if (!quotable.get(keep)) continue;
        db.prepare("UPDATE devices SET enabled = 0 WHERE id = ?").run(dup);
        retired++;
        console.log(`[patch] catalogue: retired ${dup} (duplicates ${keep})`);
      }
      if (renamed) console.log(`[patch] catalogue: tidied ${renamed} device name(s)`);
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '1', datetime('now'))").run(FLAG);
    });
    run();
  } catch (e) {
    console.warn(`[patch] tidyCatalogueNames skipped: ${e instanceof Error ? e.message : e}`);
  }
}

/** Inventory from completed offers was written without org_id; inherit it. */
function repairInventoryTenants(db: Database): void {
  const r = db
    .prepare(
      `UPDATE inventory SET org_id = (
         SELECT o.org_id FROM offer_items oi JOIN offers o ON o.id = oi.offer_id
          WHERE oi.id = inventory.offer_item_id)
        WHERE org_id IS NULL
          AND offer_item_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM offer_items oi JOIN offers o ON o.id = oi.offer_id
                       WHERE oi.id = inventory.offer_item_id AND o.org_id IS NOT NULL)`,
    )
    .run();
  if (r.changes) console.log(`[patch] inventory: set org_id on ${r.changes} row(s)`);
}

/** Auto-issued invoices were written without org_id; inherit it from the offer. */
function repairInvoiceTenants(db: Database): void {
  const r = db
    .prepare(
      `UPDATE invoices SET org_id = (SELECT o.org_id FROM offers o WHERE o.id = invoices.offer_id)
        WHERE org_id IS NULL
          AND EXISTS (SELECT 1 FROM offers o WHERE o.id = invoices.offer_id AND o.org_id IS NOT NULL)`,
    )
    .run();
  if (r.changes) console.log(`[patch] invoices: set org_id on ${r.changes} row(s)`);
}

/**
 * The adjustments endpoint once stored whatever it was sent. A single text
 * value ("abc", "10%") makes the quote engine multiply by NaN, and every quote
 * on the site comes back null. Switch such rows off rather than delete them,
 * so the shop can see what was entered.
 */
function disableNonNumericAdjustments(db: Database): void {
  const r = db
    .prepare(
      `UPDATE price_adjustments SET enabled = 0
        WHERE enabled = 1
          AND (typeof(adjust_percent) NOT IN ('integer', 'real', 'null')
               OR typeof(adjust_amount) NOT IN ('integer', 'real', 'null'))`,
    )
    .run();
  if (r.changes) console.log(`[patch] price_adjustments: disabled ${r.changes} non-numeric row(s)`);
}

/**
 * Give the weekly GoRecell sync something to visit.
 *
 * The sync iterates gorecell_product_map rows in settings — one per device,
 * mapping our id to GoRecell's product id. Those rows were built by an import
 * script run against a database by hand, which happened on a laptop and never
 * on the deployment. So the deployment had a 416-device catalogue, a weekly
 * sync that finished in fifteen seconds having visited nothing, and live
 * prices for twelve devices. Nothing was failing; there was simply nothing to
 * do, and the job said so by saying nothing.
 *
 * The map now ships with the code, and this seeds it on boot when the table
 * has none. Only ids that exist in this database's devices table are written,
 * so a mapping for a model this deployment does not carry cannot leave the
 * sync chasing a device that is not there. It never overwrites: a deployment
 * that has its own map keeps it.
 */
function seedGorecellProductMap(db: Database): void {
  const existing = (
    db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'gorecell_product_map:%'").get() as {
      n: number;
    }
  ).n;
  if (existing > 0) return;

  const file = [
    path.resolve(import.meta.dirname, "../../config/gorecell-product-map.json"),
    path.resolve(import.meta.dirname, "../../../config/gorecell-product-map.json"),
  ].find((c) => existsSync(c));
  if (!file) return;

  let map: Record<string, string>;
  try {
    map = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  } catch (err) {
    console.warn("[pricing] could not read gorecell-product-map.json:", err);
    return;
  }

  const known = new Set(
    (db.prepare("SELECT id FROM devices").all() as Array<{ id: string }>).map((r) => r.id),
  );
  const insert = db.prepare(
    "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))",
  );
  let seeded = 0;
  const run = db.transaction(() => {
    for (const [deviceId, productId] of Object.entries(map)) {
      if (!known.has(deviceId) || !productId) continue;
      insert.run(`gorecell_product_map:${deviceId}`, String(productId));
      seeded++;
    }
  });
  run();
  console.log(`[pricing] seeded GoRecell product map for ${seeded} of ${Object.keys(map).length} devices`);
}

/**
 * Move orphan GoRecell map entries onto the enabled twin device.
 *
 * The catalogue was renamed at some point: `samsung-galaxy-s20` became
 * `galaxy-s20`, `apple-iphone-11` became `iphone-11`, `galaxy-s22` became
 * `s22`. The old rows were left disabled with their map keys attached, and the
 * new rows came up enabled with no map. The catalog sync iterates map keys and
 * skips anything not in `devices WHERE enabled = 1`, so the orphans do nothing
 * and the twins quietly stay un-scraped. Last count: 32 enabled models paired
 * with an orphan, none of them mapped — every one of the Galaxy S20–S25,
 * recent iPhones, Tab S8/S9, Fold6/Flip6, Watch6/7.
 *
 * Twins are matched by normalized device name (spaces removed, + → plus,
 * lowercased). Only moves when the twin has no map of its own, so a manual
 * mapping someone set later always wins. The orphan row is deleted after the
 * copy — a disabled device has nothing to say.
 */
export function remapOrphanGorecellEntries(db: Database): void {
  // Normalize: lowercase, collapse whitespace, map "+" to "plus", and drop a
  // trailing "5g" tag. "Galaxy S21+" and "Galaxy S21 Plus 5G" are the same
  // model under two different catalogue conventions, and we want to pair them.
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\+/g, "plus")
      .replace(/\s+/g, "")
      .replace(/5g$/, "");

  const orphans = db
    .prepare(
      `SELECT s.key AS key, s.value AS value,
              substr(s.key, length('gorecell_product_map:') + 1) AS src_id
         FROM settings s
        WHERE s.key LIKE 'gorecell_product_map:%'
          AND NOT EXISTS (
            SELECT 1 FROM devices d
             WHERE d.id = substr(s.key, length('gorecell_product_map:') + 1)
               AND d.enabled = 1
          )`,
    )
    .all() as Array<{ key: string; value: string; src_id: string }>;
  if (!orphans.length) return;

  const srcDevices = new Map(
    (
      db.prepare("SELECT id, name FROM devices").all() as Array<{ id: string; name: string }>
    ).map((d) => [d.id, d]),
  );
  const enabledByName = new Map<string, { id: string; name: string }>();
  for (const d of db
    .prepare("SELECT id, name FROM devices WHERE enabled = 1")
    .all() as Array<{ id: string; name: string }>) {
    enabledByName.set(norm(d.name), d);
  }
  const twinHasMap = db.prepare(
    "SELECT 1 FROM settings WHERE key = ?",
  );
  const insert = db.prepare(
    "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))",
  );
  const del = db.prepare("DELETE FROM settings WHERE key = ?");

  let moved = 0;
  let dropped = 0;
  const run = db.transaction(() => {
    for (const o of orphans) {
      const src = srcDevices.get(o.src_id);
      if (!src) {
        // No device row at all — a stale key with nothing to pair to. Leave it,
        // a future catalog import may bring the device back.
        continue;
      }
      const twin = enabledByName.get(norm(src.name));
      if (!twin || twin.id === o.src_id) continue;
      if (twinHasMap.get(`gorecell_product_map:${twin.id}`)) continue;
      insert.run(`gorecell_product_map:${twin.id}`, o.value);
      del.run(o.key);
      moved++;
    }
    // A key whose device has been removed from the catalogue entirely is just
    // dead weight; prune it so the sync's iteration is honest.
    for (const o of orphans) {
      if (srcDevices.has(o.src_id)) continue;
      del.run(o.key);
      dropped++;
    }
  });
  run();
  if (moved || dropped) {
    console.log(
      `[pricing] remapped ${moved} orphan GoRecell entries to their enabled twin` +
        (dropped ? `, pruned ${dropped} dead map key(s)` : ""),
    );
  }
}

/**
 * Collapse the scrape log to one row per price, and keep it that way.
 *
 * Every scrape run inserted a fresh row for every price it found, with no
 * constraint stopping it, so the table held the same competitor, device,
 * storage and condition over and over — locally 19,886 rows covering 3,360
 * actual prices, some stored twenty-four times. Nothing read wrongly, because
 * every query already asks for the latest row per key, but the file grows
 * without limit and the manual "Check competitor prices" button adds a
 * complete duplicate set on each press.
 *
 * The newest row per key survives — exactly the row every read already
 * resolves to — so no price a customer or the shop can see changes. The unique
 * index then makes a repeat physically impossible rather than merely unlikely,
 * and the writer upserts against it.
 *
 * product_id is nullable and SQLite treats NULLs in a unique index as distinct
 * from one another, which would have let null-keyed rows duplicate freely, so
 * the index keys on COALESCE rather than on the column.
 *
 * The index is created only here, never in schema.ts. migrate() executes the
 * schema before the patches, so declaring it there built it against a table
 * that still held duplicates and threw UNIQUE constraint failed on boot — the
 * collapse has to happen first, in the same transaction.
 */
function dedupeScrapedPrices(db: Database): void {
  const has = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scraped_prices'")
    .get();
  if (!has) return;

  const already = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_scraped_prices_unique'")
    .get();
  if (already) return;

  const before = (db.prepare("SELECT COUNT(*) AS n FROM scraped_prices").get() as { n: number }).n;

  const run = db.transaction(() => {
    db.exec(`
      DELETE FROM scraped_prices
       WHERE id NOT IN (
         SELECT MAX(id) FROM scraped_prices
          GROUP BY competitor_name, COALESCE(product_id, ''), variant, condition
       );
    `);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_scraped_prices_unique
        ON scraped_prices(competitor_name, COALESCE(product_id, ''), variant, condition);
    `);
  });
  run();

  const after = (db.prepare("SELECT COUNT(*) AS n FROM scraped_prices").get() as { n: number }).n;
  if (before !== after) {
    console.log(`[pricing] scrape log collapsed ${before} rows to ${after} (one per price)`);
  }
}

/**
 * Point a device at its real photograph once one exists on disk.
 *
 * Device images are served from whatever `devices.image_url` holds, and for a
 * device with no photograph that was a generated plate at
 * `/devices/_silhouette-<id>.png`. Dropping a real photograph in as
 * `/devices/<id>.png` therefore changed nothing a customer could see: the
 * column still named the plate, and the widget kept rendering "Photo coming
 * soon" over a file that had been replaced. Thirty devices sat like that,
 * including iPads whose photographs had already shipped.
 *
 * So the column follows the disk. If a device still names a plate and a real
 * file exists under its own id, the column is repointed. Nothing is touched
 * when the file is absent, and a device already naming something other than a
 * plate is left alone — a deliberate override stays a deliberate override.
 *
 * Runs on boot so a deployment that carries new photographs also publishes
 * them, without a manual step that would eventually be forgotten.
 */
function repointStalePlaceholderImages(db: Database): void {
  const here = import.meta.dirname;
  const devicesDir = [
    path.resolve(here, "../../public/devices"),
    path.resolve(here, "../../../public/devices"),
    path.resolve(here, "../../../trade-in-platform/public/devices"),
  ].find((c) => existsSync(c));
  if (!devicesDir) return;

  const update = db.prepare("UPDATE devices SET image_url = ? WHERE id = ?");
  const stale = db
    .prepare("SELECT id, image_url FROM devices WHERE image_url LIKE '/devices/_silhouette-%'")
    .all() as Array<{ id: string; image_url: string }>;
  // Devices added after the last image backfill (iPhone 18 Pro, Pixel 11, ...)
  // carry no image at all, and the picker shows a bare initial at the top of
  // the brand list. Give each its own photo or, failing that, its own plate.
  const bare = db
    .prepare("SELECT id FROM devices WHERE image_url IS NULL OR trim(image_url) = ''")
    .all() as Array<{ id: string }>;
  if (!stale.length && !bare.length) return;

  let moved = 0;
  let filled = 0;
  const apply = db.transaction(() => {
    for (const d of stale) {
      if (!existsSync(path.join(devicesDir, `${d.id}.png`))) continue;
      update.run(`/devices/${d.id}.png`, d.id);
      moved++;
    }
    for (const d of bare) {
      const own = `${d.id}.png`;
      const plate = `_silhouette-${d.id}.png`;
      const file = existsSync(path.join(devicesDir, own)) ? own : existsSync(path.join(devicesDir, plate)) ? plate : null;
      if (!file) continue;
      update.run(`/devices/${file}`, d.id);
      filled++;
    }
  });
  apply();
  if (moved) console.log(`[images] repointed ${moved} device(s) from a plate to a real photo`);
  if (filled) console.log(`[images] gave ${filled} device(s) with no image their own photo or plate`);
}

/**
 * Give repair pricing something to quote from on the first boot after deploy.
 *
 * The weekly sync refreshes these in place, but it only runs once a week, and
 * triggering it by hand needs a credential the machine that scraped these does
 * not have. So the first load ships in the repository, exactly as the GoRecell
 * product map does, and the weekly job takes over from there.
 *
 * Rows are upserted rather than ignored: shipping a newer scrape should update
 * a stale price, not sit behind it. A device we do not carry is skipped, and a
 * price the shop has since overridden is untouched — overrides live in
 * repair_parts and win over anything here.
 *
 * Called after the catalogue is hydrated, not from applySchemaPatches. A fresh
 * volume has ~63 devices at migrate time and the real ~416 only once the
 * snapshot is loaded, so seeding any earlier skipped every row for a device
 * that was about to exist — which on a new deployment was all of them.
 */
export function seedRepairMarketPrices(db: Database): void {
  const file = [
    path.resolve(import.meta.dirname, "../../config/repair-market-prices.json"),
    path.resolve(import.meta.dirname, "../../../config/repair-market-prices.json"),
  ].find((c) => existsSync(c));
  if (!file) return;

  interface Row {
    source: string;
    device_id: string;
    problem: string;
    product_title: string;
    price: number;
    currency: string;
    price_cad: number;
    fx_rate: number;
    source_url: string;
    scraped_at: string;
    in_stock?: number;
    alternatives?: number;
  }

  let rows: Row[];
  try {
    rows = JSON.parse(readFileSync(file, "utf8")) as Row[];
  } catch (err) {
    console.warn("[repair-market] could not read repair-market-prices.json:", err);
    return;
  }
  if (!Array.isArray(rows) || rows.length === 0) return;

  const known = new Set((db.prepare("SELECT id FROM devices").all() as Array<{ id: string }>).map((r) => r.id));
  const upsert = db.prepare(
    `INSERT INTO repair_market_prices
       (source, device_id, problem, product_title, price, currency, price_cad, fx_rate, source_url, scraped_at, in_stock, alternatives)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, device_id, problem) DO UPDATE SET
       product_title = excluded.product_title, price = excluded.price, currency = excluded.currency,
       price_cad = excluded.price_cad, fx_rate = excluded.fx_rate, source_url = excluded.source_url,
       scraped_at = excluded.scraped_at, in_stock = excluded.in_stock, alternatives = excluded.alternatives
     WHERE excluded.scraped_at >= repair_market_prices.scraped_at`,
  );

  let seeded = 0;
  let skipped = 0;
  const run = db.transaction(() => {
    for (const r of rows) {
      if (!known.has(r.device_id) || !(r.price_cad > 0)) { skipped++; continue; }
      upsert.run(
        r.source, r.device_id, r.problem, r.product_title, r.price, r.currency,
        r.price_cad, r.fx_rate, r.source_url, r.scraped_at, r.in_stock ?? null, r.alternatives ?? null,
      );
      seeded++;
    }
  });
  run();
  console.log(`[repair-market] seeded ${seeded} part prices (${skipped} skipped) from repair-market-prices.json`);
}

/**
 * TELUS stopped returning prices (its trade-in site changed) and was dropped
 * as a source. Turn it off on existing databases once, and move a shop that
 * priced from TELUS onto GoRecell so its quotes keep working.
 */
function dropTelusSource(db: Database): void {
  const FLAG = "patch:drop_telus_v1";
  try {
    if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(FLAG)) return;
    db.transaction(() => {
      db.prepare("UPDATE price_sources SET enabled = 0 WHERE id = 'telus'").run();
      const moved = db
        .prepare("UPDATE settings SET value = 'gorecell', updated_at = datetime('now') WHERE key = 'frontend_price_source' AND value = 'telus'")
        .run().changes;
      if (moved) console.log("[patch] pricing source moved from telus to gorecell");
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '1', datetime('now'))").run(FLAG);
    })();
  } catch (e) {
    console.warn(`[patch] dropTelusSource skipped: ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * The weekly GoRecell import added models the catalogue already had under another name
 * ("iPad Mini 5" next to "iPad mini (5th gen)", Dec 22) and a new model with no photo
 * ("iPad Mini (A20 Pro)", Dec 27). The import now checks model names (catalogPriceSync
 * modelKey); this retires the duplicate it already made — moving its GoRecell link to the
 * kept device when that one has none, so the kept prices keep updating — and points the
 * A20 Pro at its product render. Runs once; staff can turn a row back on.
 */
const AUTO_IMPORT_DUPLICATES: Array<[string, string]> = [["ipad-mini-5", "ipad-mini-5th-gen"]];
const RENDERED_IMAGES: Record<string, string> = { "ipad-mini-a20-pro": "/devices/ipad-mini-a20-pro.png" };

function retireAutoImportDuplicates(db: Database): void {
  const FLAG = "patch:retire_auto_import_duplicates_v1";
  try {
    if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(FLAG)) return;
    db.transaction(() => {
      const mapOf = db.prepare("SELECT value FROM settings WHERE key = ?");
      for (const [dupe, keep] of AUTO_IMPORT_DUPLICATES) {
        const kept = db.prepare("SELECT 1 FROM devices WHERE id = ? AND enabled = 1").get(keep);
        const dup = db.prepare("SELECT 1 FROM devices WHERE id = ? AND enabled = 1").get(dupe);
        if (!kept || !dup) continue;
        const dupMap = mapOf.get(`gorecell_product_map:${dupe}`) as { value: string } | undefined;
        if (dupMap && !mapOf.get(`gorecell_product_map:${keep}`)) {
          db.prepare(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))",
          ).run(`gorecell_product_map:${keep}`, dupMap.value);
        }
        db.prepare("DELETE FROM settings WHERE key = ?").run(`gorecell_product_map:${dupe}`);
        db.prepare("UPDATE devices SET enabled = 0 WHERE id = ?").run(dupe);
        console.log(`[patch] catalogue: retired ${dupe} (duplicate of ${keep})`);
      }
      for (const [id, url] of Object.entries(RENDERED_IMAGES)) {
        db.prepare("UPDATE devices SET image_url = ? WHERE id = ? AND (image_url IS NULL OR image_url = '')").run(url, id);
      }
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '1', datetime('now'))").run(FLAG);
    })();
  } catch (e) {
    console.warn(`[patch] retireAutoImportDuplicates skipped: ${e instanceof Error ? e.message : e}`);
  }
}
