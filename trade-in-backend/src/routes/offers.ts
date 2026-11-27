import { Router } from "express";
import { activeShippingProvider, shippingReadiness, shopAddress } from "../services/shipping.js";
import { getDb } from "../db/migrate.js";
import { logActivityWith, historyFor, type Actor } from "../services/activityLog.js";
import type { Request } from "express";
import { nanoid } from "nanoid";
import { notifyOfferStatusChange, recordOfferNotification } from "../services/notifications.js";
import { ensureInvoiceForCompletedOffer } from "./invoices.js";
import { requireCapability } from "../middleware/auth.js";
import { orgFilter, ownsOffer, ownsRow } from "../middleware/orgScope.js";
import { asyncRoute } from "../middleware/asyncRoute.js";
import { computeServerQuote } from "../services/quoteEngine.js";
import { dispatchCrmWebhook } from "../services/crmWebhook.js";
import { resolveStoreId } from "../services/tenancy.js";

export const offersRouter = Router();

// Every /:id route on an offer — status, edits, regrade, labels, history —
// answers 404 to a caller from another tenant, the same as an unknown id.
// Guarding here instead of per handler means a new /:id route is covered by
// default. Leads have their own table and ids, so they are left to their route.
offersRouter.param("id", (req, res, next, id: string) => {
  if (req.path.startsWith("/leads/")) return next();
  const db = getDb();
  try {
    const exists = db.prepare("SELECT 1 FROM offers WHERE id = ?").get(id);
    if (exists && !ownsOffer(db, req, id)) return res.status(404).json({ error: "Not found" });
  } finally {
    db.close();
  }
  next();
});

const ALLOWED_STATUSES = new Set([
  "active_lead",
  "in_transit",
  "delivered",
  "being_inspected",
  "general_hold",
  "payout_processing",
  "revised_offer",
  "completed",
  "returned",
]);

// List offers with filters (server-side search)
/**
 * Abandoned buybacks — people who priced a device and left contact details but
 * never submitted. This is the shop's follow-up list.
 */
offersRouter.get("/leads", requireCapability("offers:read"), (req, res) => {
  const db = getDb();
  try {
    const status = String(req.query.status || "open");
    const store = req.query.store_id ? String(req.query.store_id) : null;
    const params: unknown[] = [status];
    let sql = "SELECT * FROM abandoned_leads WHERE status = ?";
    const org = orgFilter(req);
    sql += org.sql;
    params.push(...org.params);
    if (store) {
      sql += " AND store_id = ?";
      params.push(store);
    }
    sql += " ORDER BY updated_at DESC LIMIT 300";
    const rows = (db.prepare(sql).all(...params) as Array<Record<string, unknown>>).map((r) => ({
      ...r,
      items: JSON.parse(String(r.items_json || "[]")),
    }));
    const totals = db
      .prepare(
        `SELECT status, COUNT(*) AS count, COALESCE(SUM(quoted_total), 0) AS value
           FROM abandoned_leads WHERE 1=1${orgFilter(req).sql} GROUP BY status`,
      )
      .all(...orgFilter(req).params);
    res.json({ rows, totals });
  } finally {
    db.close();
  }
});

/** Close a lead by hand — recovered off-platform, or not worth chasing. */
offersRouter.patch("/leads/:id", requireCapability("offers:write"), (req, res) => {
  const next = String(req.body?.status || "");
  if (!["open", "contacted", "converted", "dismissed"].includes(next)) {
    return res.status(400).json({ error: "status must be open, contacted, converted or dismissed" });
  }
  const db = getDb();
  try {
    const org = orgFilter(req);
    const result = db
      .prepare(
        `UPDATE abandoned_leads SET status = ?, updated_at = datetime('now') WHERE id = ?${org.sql}`,
      )
      .run(next, req.params.id, ...org.params);
    if (!result.changes) return res.status(404).json({ error: "Lead not found" });
    res.json({ ok: true, id: req.params.id, status: next });
  } finally {
    db.close();
  }
});

offersRouter.get("/", requireCapability("offers:read"), (req, res) => {
  const db = getDb();
  const { status, offer_type, limit, q, store_id } = req.query;
  const orgId = req.tgAuth?.orgId;
  let sql =
    "SELECT o.*, c.first_name, c.last_name, c.email FROM offers o LEFT JOIN customers c ON o.customer_id = c.id WHERE 1=1";
  const params: unknown[] = [];
  if (orgId) {
    // Hard filter. The old clause also matched rows with no org, so anything
    // created without one was visible to every tenant at once. ensureSaasSchema
    // adopts orphaned rows into the default org on boot, so an unassigned row
    // now belongs to nobody rather than everybody.
    sql += " AND o.org_id = ?";
    params.push(orgId);
  }
  if (status) {
    sql += " AND o.status = ?";
    params.push(status);
  }
  if (offer_type) {
    sql += " AND o.offer_type = ?";
    params.push(offer_type);
  }
  if (store_id) {
    sql += " AND o.store_id = ?";
    params.push(String(store_id));
  }
  if (q && String(q).trim()) {
    const like = `%${String(q).trim().replace(/%/g, "")}%`;
    sql +=
      " AND (o.id LIKE ? OR c.email LIKE ? OR c.first_name LIKE ? OR c.last_name LIKE ? OR (c.first_name || ' ' || c.last_name) LIKE ?)";
    params.push(like, like, like, like, like);
  }
  sql += " ORDER BY o.created_at DESC LIMIT ?";
  const rowLimit = Math.min(Math.max(parseInt(String(limit || "50"), 10) || 50, 1), 500);
  params.push(rowLimit);
  const rows = db.prepare(sql).all(...params);
  db.close();
  res.json(rows);
});

offersRouter.get("/:id", requireCapability("offers:read"), (req, res) => {
  const db = getDb();
  const offer = db
    .prepare(
      `SELECT o.*, c.first_name, c.last_name, c.email, c.phone
     FROM offers o LEFT JOIN customers c ON o.customer_id = c.id
     WHERE o.id = ?`,
    )
    .get(req.params.id);
  if (!offer || !ownsRow(req, offer as { org_id?: unknown })) {
    db.close();
    return res.status(404).json({ error: "Not found" });
  }
  const items = db
    .prepare(
      `SELECT oi.*, d.image_url AS device_image_url
     FROM offer_items oi
     LEFT JOIN devices d ON d.id = oi.device_id
     WHERE oi.offer_id = ?`,
    )
    .all(req.params.id);
  const invoice = db
    .prepare("SELECT id, status, amount FROM invoices WHERE offer_id = ? ORDER BY issued_at DESC LIMIT 1")
    .get(req.params.id);
  const uploads = db
    .prepare(
      "SELECT id, filename, mime_type, size_bytes, created_at, angle FROM uploads WHERE offer_id = ? ORDER BY created_at DESC",
    )
    .all(req.params.id);
  db.close();
  const offerRow = offer as Record<string, unknown>;
  let aiScan = null;
  if (typeof offerRow.ai_scan_json === "string" && offerRow.ai_scan_json) {
    try {
      aiScan = JSON.parse(offerRow.ai_scan_json);
    } catch {
      aiScan = null;
    }
  }
  res.json({ ...offerRow, items, invoice, uploads, ai_scan: aiScan });
});

/** Staff hand-off: create walk-in / drop-off offer from admin. */
offersRouter.post("/handoff", requireCapability("offers:handoff"), asyncRoute(async (req, res) => {
  const contact = req.body?.contact || {};
  const itemsIn = (req.body?.items || []) as Array<{
    device_id?: string;
    device_name?: string;
    storage: string;
    condition_grade: string;
    carrier?: string;
    battery_health?: number;
    imei?: string;
  }>;
  if (!contact.first_name || !contact.last_name || !itemsIn.length) {
    return res.status(400).json({ error: "contact + items required" });
  }

  const { ensureDeviceFromName } = await import("../services/deviceBootstrap.js");

  const priced = [];
  for (const item of itemsIn) {
    let deviceId = String(item.device_id || "").trim();
    let deviceName = String(item.device_name || "").trim();

    // Counter / telephone intake: name alone is enough — bootstrap device + image.
    if ((!deviceId || deviceId === "auto" || deviceId === "new") && deviceName) {
      const boot = await ensureDeviceFromName({ name: deviceName, seedPrices: true });
      deviceId = boot.device.id;
      deviceName = boot.device.name;
      if (!item.storage && boot.device.storages?.[0]) {
        item.storage = boot.device.storages[0];
      }
    }
    if (!deviceId) {
      return res.status(400).json({ error: "Each item needs device_id or device_name" });
    }

    const q = computeServerQuote({
      deviceId,
      storage: item.storage,
      conditionGrade: item.condition_grade,
      carrier: item.carrier,
      batteryHealth: item.battery_health,
      promoCode: req.body?.promo_code,
    });
    if (!q) return res.status(422).json({ error: `No price for ${deviceId}` });
    priced.push({
      ...item,
      device_id: deviceId,
      device_name: deviceName || deviceId,
      quoted_price: q.quotedPrice,
    });
  }

  const db = getDb();
  const customerId = nanoid(12);
  db.prepare(
    "INSERT INTO customers (id, first_name, last_name, email, phone) VALUES (?, ?, ?, ?, ?)",
  ).run(
    customerId,
    String(contact.first_name).slice(0, 120),
    String(contact.last_name).slice(0, 120),
    contact.email ? String(contact.email).slice(0, 254) : null,
    contact.phone ? String(contact.phone).slice(0, 40) : null,
  );

  const id = `TG-${Date.now().toString(36).toUpperCase()}-${nanoid(4).toUpperCase()}`;
  const total = priced.reduce((s, i) => s + i.quoted_price, 0);
  db.prepare(
    `INSERT INTO offers (id, customer_id, status, offer_type, total_value, payout_method, promo_code, notes, store_id, created_by, source, org_id)
     VALUES (?, ?, 'active_lead', ?, ?, ?, ?, ?, ?, ?, 'handoff', ?)`,
  ).run(
    id,
    customerId,
    req.body?.offer_type || "drop-off",
    total,
    req.body?.payout_method || "cash",
    req.body?.promo_code || null,
    req.body?.notes || null,
    resolveStoreId(db, req.tgAuth?.orgId || "org-tech-genius", req.body?.store_id),
    req.tgAuth?.userId || null,
    req.tgAuth?.orgId || "org-tech-genius",
  );
  db.prepare("UPDATE customers SET org_id = ? WHERE id = ?").run(
    req.tgAuth?.orgId || "org-tech-genius",
    customerId,
  );

  const insertItem = db.prepare(
    `INSERT INTO offer_items (offer_id, device_id, device_name, storage, carrier, condition_grade, quoted_price, battery_health, imei)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const item of priced) {
    insertItem.run(
      id,
      item.device_id,
      item.device_name,
      item.storage,
      item.carrier || null,
      item.condition_grade,
      item.quoted_price,
      item.battery_health ?? null,
      item.imei || null,
    );
  }

  recordOfferNotification(db, {
    offerId: id,
    type: "handoff_created",
    channel: "in_app",
    recipient: contact.email || null,
    subject: `Hand-off offer ${id} ($${total})`,
  });
  notifyOfferStatusChange(db, id, "active_lead");
  db.close();

  await dispatchCrmWebhook(id, {
    type: "offer.created",
    source: "handoff",
    offer_id: id,
    total_value: total,
    contact,
  });

  res.status(201).json({ id, total_value: total, status: "active_lead" });
}));

offersRouter.post("/", requireCapability("offers:write"), (req, res) => {
  const { customer_id, offer_type, items, payout_method, promo_code, notes, store_id } = (req.body || {}) as {
    customer_id?: string;
    offer_type?: string;
    payout_method?: string;
    promo_code?: string;
    notes?: string;
    store_id?: string;
    items?: Array<{
      device_id?: string;
      device_name?: string;
      storage?: string;
      memory?: string;
      carrier?: string;
      condition_grade?: string;
      battery_health?: number | null;
      imei?: string;
    }>;
  };
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "items[] is required" });
  if (items.length > 50) return res.status(400).json({ error: "Too many items in a single offer" });

  // Every line is priced here. This route used to store whatever quoted_price
  // the caller sent, so any key with offers:write could create a $99,999 offer.
  const priced: Array<{
    device_id: string;
    device_name: string;
    storage: string;
    carrier: string | null;
    condition_grade: string;
    quoted_price: number;
    battery_health: number | null;
    imei: string | null;
  }> = [];
  for (const item of items) {
    const deviceId = item?.device_id ? String(item.device_id).slice(0, 64) : "";
    const storage = item?.storage ? String(item.storage).slice(0, 200) : "";   // full configurations ("M4 Pro 12-Core, 16-Core GPU | 24GB RAM 512GB SSD") run past 40
    const grade = item?.condition_grade ? String(item.condition_grade).slice(0, 40) : "";
    if (!deviceId || !storage || !grade) {
      return res.status(400).json({ error: "Each item needs device_id, storage and condition_grade so the server can price it" });
    }
    const battery = item.battery_health == null ? null : Number(item.battery_health);
    const q = computeServerQuote({
      deviceId,
      storage,
      memory: item.memory ? String(item.memory) : null,
      conditionGrade: grade,
      carrier: item.carrier,
      batteryHealth: Number.isFinite(battery) ? battery : null,
      promoCode: promo_code,
      payoutMethod: payout_method,
    });
    if (!q) return res.status(422).json({ error: `No server price for ${deviceId} ${storage} / ${grade}` });
    priced.push({
      device_id: deviceId,
      device_name: String(item.device_name || deviceId).slice(0, 200),
      storage,
      carrier: item.carrier ? String(item.carrier).slice(0, 40) : null,
      condition_grade: grade,
      quoted_price: q.quotedPrice,
      battery_health: Number.isFinite(battery) ? battery : null,
      imei: item.imei ? String(item.imei).slice(0, 40) : null,
    });
  }

  const db = getDb();
  try {
    const orgId = req.tgAuth?.orgId || "org-tech-genius";
    if (customer_id) {
      const cust = db.prepare("SELECT org_id FROM customers WHERE id = ?").get(String(customer_id)) as
        | { org_id: string | null }
        | undefined;
      // Another shop's customer id would put their name and email on this offer.
      if (!cust || !ownsRow(req, cust)) return res.status(404).json({ error: "Customer not found" });
    }
    const id = `TG-${Date.now().toString(36).toUpperCase()}-${nanoid(4).toUpperCase()}`;
    const totalValue = priced.reduce((s, i) => s + i.quoted_price, 0);
    db.transaction(() => {
      db.prepare(
        `INSERT INTO offers (id, customer_id, status, offer_type, total_value, payout_method, promo_code, notes, store_id, created_by, source, org_id)
         VALUES (?, ?, 'active_lead', ?, ?, ?, ?, ?, ?, ?, 'api', ?)`,
      ).run(
        id,
        customer_id ? String(customer_id) : null,
        offer_type ? String(offer_type).slice(0, 40) : "mail-in",
        totalValue,
        payout_method ? String(payout_method).slice(0, 40) : null,
        promo_code ? String(promo_code).slice(0, 40) : null,
        notes ? String(notes).slice(0, 2000) : null,
        resolveStoreId(db, orgId, store_id),
        req.tgAuth?.userId || null,
        orgId,
      );
      const insertItem = db.prepare(
        `INSERT INTO offer_items (offer_id, device_id, device_name, storage, carrier, condition_grade, quoted_price, battery_health, imei)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of priced) {
        insertItem.run(id, item.device_id, item.device_name, item.storage, item.carrier, item.condition_grade, item.quoted_price, item.battery_health, item.imei);
      }
    })();
    res.status(201).json({ id, total_value: totalValue, status: "active_lead", items: priced.map((i) => ({ device_id: i.device_id, quoted_price: i.quoted_price })) });
  } finally {
    db.close();
  }
});

offersRouter.patch("/:id/status", requireCapability("offers:write"), (req, res) => {
  const db = getDb();
  const status = String(req.body?.status || "").trim();
  if (!ALLOWED_STATUSES.has(status)) {
    db.close();
    return res.status(400).json({ error: "Invalid status" });
  }

  const existingOffer = db
    .prepare("SELECT id, status FROM offers WHERE id = ?")
    .get(req.params.id) as { id: string; status: string } | undefined;
  if (!existingOffer) {
    db.close();
    return res.status(404).json({ error: "Not found" });
  }

  db.prepare("UPDATE offers SET status = ?, updated_at = datetime('now') WHERE id = ?").run(
    status,
    req.params.id,
  );

  logActivityWith(
    db,
    {
      entityType: "offer",
      entityId: req.params.id,
      action: "status_changed",
      field: "status",
      oldValue: existingOffer.status,
      newValue: status,
    },
    actorOf(req),
  );

  let inventoryCreated = 0;
  let invoiceId: string | null = null;
  if (status === "completed") {
    const existing = db
      .prepare(
        `SELECT COUNT(*) as c FROM inventory i
       JOIN offer_items oi ON oi.id = i.offer_item_id
       WHERE oi.offer_id = ?`,
      )
      .get(req.params.id) as { c: number };
    if (!existing.c) {
      const items = db.prepare("SELECT * FROM offer_items WHERE offer_id = ?").all(req.params.id) as Array<{
        id: number;
        device_name: string;
        imei?: string;
        condition_grade?: string;
        quoted_price: number;
      }>;
      const storeRow = db.prepare("SELECT store_id, org_id FROM offers WHERE id = ?").get(req.params.id) as {
        store_id?: string;
        org_id?: string | null;
      };
      // org_id was missing here, so every device bought through a completed
      // offer was stored tenantless and never showed on the shop's Inventory.
      const insert = db.prepare(
        "INSERT INTO inventory (id, offer_item_id, device_name, imei, condition_grade, cost, status, store_id, org_id) VALUES (?, ?, ?, ?, ?, ?, 'available', ?, ?)",
      );
      for (const item of items) {
        insert.run(
          nanoid(12),
          item.id,
          item.device_name,
          item.imei || null,
          item.condition_grade || null,
          item.quoted_price,
          storeRow?.store_id || "tg-burlington",
          storeRow?.org_id || null,
        );
        inventoryCreated += 1;
      }
    }
    db.prepare(
      `UPDATE offers SET payout_status = CASE
         WHEN payout_status IS NULL OR payout_status = 'pending' THEN 'ready'
         ELSE payout_status
       END, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(req.params.id);
    invoiceId = ensureInvoiceForCompletedOffer(db, req.params.id);
  }

  notifyOfferStatusChange(db, req.params.id, status);
  db.close();
  res.json({ ok: true, status, inventory_created: inventoryCreated, invoice_id: invoiceId });
});

offersRouter.patch("/:id", requireCapability("offers:write"), (req, res) => {
  const db = getDb();
  const { payout_method, payout_status, shipping_label_url, tracking_number, courier, notes, store_id } =
    req.body;

  // Status moves live on PATCH /:id/status because they also create invoices and
  // inventory. This route used to accept `status` into the void and answer 200,
  // so a caller believed an offer had advanced when nothing had happened —
  // silent success is worse than an error, and it fooled our own smoke test.
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, "status")) {
    db.close();
    return res.status(400).json({
      error: "Use PATCH /api/offers/:id/status to change status",
      detail:
        "Status transitions also issue invoices and create inventory, so they are handled by a dedicated endpoint.",
    });
  }

  const before = db
    .prepare("SELECT payout_method, payout_status, tracking_number, courier, store_id FROM offers WHERE id = ?")
    .get(req.params.id) as Record<string, string | null> | undefined;
  if (!before) {
    db.close();
    return res.status(404).json({ error: "Not found" });
  }

  db.prepare(
    `UPDATE offers SET
      payout_method = COALESCE(?, payout_method),
      payout_status = COALESCE(?, payout_status),
      shipping_label_url = COALESCE(?, shipping_label_url),
      tracking_number = COALESCE(?, tracking_number),
      courier = COALESCE(?, courier),
      notes = COALESCE(?, notes),
      store_id = COALESCE(?, store_id),
      updated_at = datetime('now')
    WHERE id = ?`,
  ).run(
    payout_method,
    payout_status,
    shipping_label_url,
    tracking_number,
    courier,
    notes,
    store_id,
    req.params.id,
  );

  // Record only what actually moved, so the trail stays readable.
  const changes: Array<[string, unknown]> = [
    ["payout_method", payout_method],
    ["payout_status", payout_status],
    ["tracking_number", tracking_number],
    ["courier", courier],
    ["store_id", store_id],
  ];
  for (const [field, next] of changes) {
    if (next == null || String(next) === String(before[field] ?? "")) continue;
    logActivityWith(db, {
      entityType: "offer", entityId: req.params.id, action: "updated",
      field, oldValue: before[field], newValue: String(next),
    }, actorOf(req));
  }
  if (notes != null) {
    logActivityWith(db, {
      entityType: "offer", entityId: req.params.id, action: "note_added", field: "notes",
      newValue: String(notes).slice(0, 200),
    }, actorOf(req));
  }

  db.close();
  res.json({ ok: true });
});

const VALID_GRADES = ["flawless", "good", "average", "fair", "defective"];

/**
 * Re-grade a device after it arrives, and re-price it.
 *
 * The flow promises the customer "we check it when it arrives — if it is better
 * than you said, you get the higher price", but until now the shop had no way
 * to act on that: condition on an offer item was write-once at submission.
 * A device that turns up worse (or better) than claimed left the shop stuck
 * with the customer's own grade. This lets staff set the real grade.
 *
 * Price follows the grade the same way the original quote did — through
 * computeServerQuote, so a revision is priced on the same ladder the customer
 * saw, never a number invented by hand. A manual `price` overrides that when a
 * shop needs to, and the override is logged like any other change.
 */
offersRouter.patch("/:id/items/:itemId/regrade", requireCapability("offers:write"), (req, res) => {
  const grade = String(req.body?.condition_grade || "").toLowerCase();
  if (!VALID_GRADES.includes(grade)) {
    return res.status(400).json({ error: `condition_grade must be one of ${VALID_GRADES.join(", ")}` });
  }
  const itemId = Number(req.params.itemId);
  if (!Number.isInteger(itemId)) return res.status(400).json({ error: "Invalid item id" });

  const db = getDb();
  try {
    const item = db
      .prepare(
        "SELECT id, device_id, device_name, storage, carrier, condition_grade, quoted_price, battery_health FROM offer_items WHERE id = ? AND offer_id = ?",
      )
      .get(itemId, req.params.id) as
      | {
          id: number;
          device_id: string;
          device_name: string;
          storage: string | null;
          carrier: string | null;
          condition_grade: string | null;
          quoted_price: number;
          battery_health: number | null;
        }
      | undefined;
    if (!item) return res.status(404).json({ error: "Offer item not found on this offer" });

    const battery =
      req.body?.battery_health != null ? Number(req.body.battery_health) : item.battery_health;

    // A manual override wins; otherwise re-price on the catalogue ladder for
    // the new grade, exactly as the customer's quote was computed.
    let newPrice: number;
    const override = req.body?.price;
    if (override != null && override !== "") {
      const n = Number(override);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: "price must be a non-negative number" });
      newPrice = Math.round(n * 100) / 100;
    } else {
      const q = computeServerQuote({
        deviceId: item.device_id,
        storage: item.storage ?? "",
        conditionGrade: grade,
        carrier: item.carrier,
        batteryHealth: battery,
      });
      if (!q) {
        return res.status(422).json({
          error: `No catalogue price for ${item.device_name} at grade "${grade}". Enter a price manually to revise it.`,
        });
      }
      newPrice = q.quotedPrice;
    }

    const prevGrade = item.condition_grade;
    const prevPrice = item.quoted_price;

    db.prepare(
      `UPDATE offer_items
          SET condition_grade = ?, quoted_price = ?, final_price = ?, battery_health = ?
        WHERE id = ?`,
    ).run(grade, newPrice, newPrice, battery, itemId);

    // The offer total is the sum of its items, so it moves with the revision.
    const total = (
      db.prepare("SELECT COALESCE(SUM(quoted_price), 0) AS t FROM offer_items WHERE offer_id = ?").get(req.params.id) as {
        t: number;
      }
    ).t;
    db.prepare("UPDATE offers SET total_value = ?, updated_at = datetime('now') WHERE id = ?").run(
      total,
      req.params.id,
    );

    // The history lives in the activity trail, so overwriting the item is safe.
    if (prevGrade !== grade) {
      logActivityWith(
        db,
        { entityType: "offer", entityId: req.params.id, action: "updated", field: "condition_grade", oldValue: prevGrade, newValue: grade },
        actorOf(req),
      );
    }
    if (prevPrice !== newPrice) {
      logActivityWith(
        db,
        { entityType: "offer", entityId: req.params.id, action: "updated", field: "quoted_price", oldValue: String(prevPrice), newValue: String(newPrice) },
        actorOf(req),
      );
    }

    res.json({ ok: true, item_id: itemId, condition_grade: grade, price: newPrice, total_value: total });
  } finally {
    db.close();
  }
});

/** What is missing before real carrier labels can be bought. */
offersRouter.get("/shipping/status", requireCapability("shipping:write"), (_req, res) => {
  res.json(shippingReadiness());
});

/**
 * Buy a real label from a carrier.
 *
 * Falls back to nothing: a shop with no carrier account keeps the printable
 * page and its own reference, and is told so rather than handed an error. The
 * tracking number written here is one the carrier issued, so the number shown
 * to the customer is one they can actually look up — which the invented "TG"
 * reference never was.
 */
offersRouter.post("/:id/shipping/purchase", requireCapability("shipping:write"), async (req, res) => {
  const provider = activeShippingProvider();
  if (!provider.configured()) {
    return res.status(503).json({
      error: "No carrier account is connected, so labels are printed rather than bought.",
      provider: provider.name,
      missing: shippingReadiness().missing,
    });
  }

  const db = getDb();
  try {
    const offer = db
      .prepare(
        `SELECT o.id, o.org_id, c.first_name, c.last_name, c.email, c.phone
           FROM offers o LEFT JOIN customers c ON c.id = o.customer_id
          WHERE o.id = ?`,
      )
      .get(req.params.id) as Record<string, string> | undefined;
    if (!offer) return res.status(404).json({ error: "Not found" });

    const to = shopAddress(db, offer.org_id);
    if (!to) {
      return res.status(409).json({
        error: "Add your shop's return address in Settings before buying labels.",
      });
    }

    const body = (req.body || {}) as {
      from?: Record<string, string>;
      parcel?: Record<string, number>;
      carrier?: string;
      service?: string;
    };
    if (!body.from?.street1 || !body.from?.city || !body.from?.zip) {
      return res.status(400).json({ error: "The customer's address is required to buy a label." });
    }

    const label = await provider.buy(
      {
        to,
        from: {
          name: `${offer.first_name ?? ""} ${offer.last_name ?? ""}`.trim() || "Customer",
          street1: String(body.from.street1),
          street2: body.from.street2 ? String(body.from.street2) : null,
          city: String(body.from.city),
          state: String(body.from.state ?? ""),
          zip: String(body.from.zip),
          country: String(body.from.country ?? "CA"),
          phone: offer.phone ?? null,
          email: offer.email ?? null,
        },
        // A phone in a padded box. Overridable, because a laptop is not.
        parcel: {
          length_cm: Number(body.parcel?.length_cm ?? 25),
          width_cm: Number(body.parcel?.width_cm ?? 18),
          height_cm: Number(body.parcel?.height_cm ?? 8),
          weight_kg: Number(body.parcel?.weight_kg ?? 0.6),
        },
        reference: offer.id,
      },
      { carrier: body.carrier, service: body.service },
    );

    db.prepare(
      `UPDATE offers
          SET shipping_label_url = ?, tracking_number = ?, courier = ?, updated_at = datetime('now')
        WHERE id = ?`,
    ).run(label.label_url, label.tracking_number, label.carrier, req.params.id);

    recordOfferNotification(db, {
      offerId: req.params.id,
      type: "shipping_label_purchased",
      channel: "in_app",
      subject: `${label.carrier} ${label.service} ${label.tracking_number} ($${label.cost})`,
    });

    res.json(label);
  } catch (e) {
    console.warn("[shipping] purchase failed:", e instanceof Error ? e.message : e);
    res.status(502).json({ error: "The carrier could not produce a label for that address." });
  } finally {
    db.close();
  }
});

/** Generate printable mail-in shipping label (HTML) and store URL. */
offersRouter.post("/:id/shipping-label", requireCapability("shipping:write"), (req, res) => {
  const db = getDb();
  const offer = db
    .prepare(
      `SELECT o.*, c.first_name, c.last_name, c.email, c.phone
       FROM offers o LEFT JOIN customers c ON c.id = o.customer_id WHERE o.id = ?`,
    )
    .get(req.params.id) as Record<string, unknown> | undefined;
  if (!offer) {
    db.close();
    return res.status(404).json({ error: "Not found" });
  }
  const tracking =
    String(req.body?.tracking_number || offer.tracking_number || "").trim() ||
    `TG${Date.now().toString(36).toUpperCase()}`;
  const courier = String(req.body?.courier || offer.courier || "Canada Post").slice(0, 40);
  const labelUrl = `/api/offers/${encodeURIComponent(req.params.id)}/shipping-label`;
  db.prepare(
    `UPDATE offers SET shipping_label_url = ?, tracking_number = ?, courier = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(labelUrl, tracking, courier, req.params.id);
  recordOfferNotification(db, {
    offerId: req.params.id,
    type: "shipping_label_generated",
    channel: "in_app",
    subject: `Shipping label ${tracking} for ${req.params.id}`,
  });
  db.close();
  res.json({ ok: true, shipping_label_url: labelUrl, tracking_number: tracking, courier });
});

/**
 * The label is HTML built from customer-supplied values (name, email, phone,
 * device name). Interpolating those raw let anything typed into the widget run
 * as markup in a staff member's browser when they printed the label.
 */
function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

offersRouter.get("/:id/shipping-label", requireCapability("shipping:write"), (req, res) => {
  const db = getDb();
  const offer = db
    .prepare(
      `SELECT o.*, c.first_name, c.last_name, c.email, c.phone,
              (SELECT value FROM settings WHERE key = 'company_name') AS company_name,
              (SELECT value FROM settings WHERE key = 'company_phone') AS company_phone,
              (SELECT value FROM settings WHERE key = 'company_address') AS company_address
       FROM offers o LEFT JOIN customers c ON c.id = o.customer_id WHERE o.id = ?`,
    )
    .get(req.params.id) as Record<string, unknown> | undefined;
  const items = db
    .prepare("SELECT device_name, storage, condition_grade FROM offer_items WHERE offer_id = ?")
    .all(req.params.id) as Array<{ device_name: string; storage?: string; condition_grade?: string }>;
  db.close();
  if (!offer) return res.status(404).send("Not found");

  // The shipping address comes from settings. It used to be hardcoded as
  // "Burlington, ON" with no street or postal code, which is not an address a
  // parcel can be sent to — the label printed fine and was simply unusable.
  const address = String(offer.company_address || "").trim();
  const addressBlock = address
    ? address
        .split("\n")
        .map((l) => escapeHtml(l.trim()))
        .filter(Boolean)
        .join("<br/>")
    : `<span class="missing">No shipping address set — add “company_address” in Settings before sending this to a customer.</span>`;

  const html = `<!doctype html><html><head><meta charset="utf-8"/><title>Label ${escapeHtml(String(offer.id))}</title>
  <style>
    body{font-family:Arial,sans-serif;margin:1.5rem;color:#111}
    .box{border:2px solid #111;padding:1rem;max-width:420px}
    h1{font-size:1.1rem;margin:0 0 .5rem}
    .code{font-size:1.4rem;font-weight:700;letter-spacing:.04em}
    .note{font-size:.78rem;color:#555;margin-top:.75rem;line-height:1.45}
    .missing{color:#b3453c;font-weight:700}
    @media print{button{display:none}}
  </style></head><body>
  <button onclick="print()">Print label</button>
  <div class="box">
    <h1>${escapeHtml(String(offer.company_name || "Tech Genius Burlington"))}</h1>
    <p>MAIL-IN TRADE-IN<br/>${escapeHtml(String(offer.company_phone || ""))}</p>
    <p class="code">${escapeHtml(String(offer.tracking_number || offer.id))}</p>
    <p>Offer: ${escapeHtml(String(offer.id))}<br/>From: ${escapeHtml(String(offer.first_name || ""))} ${escapeHtml(String(offer.last_name || ""))}<br/>${escapeHtml(String(offer.email || ""))} · ${escapeHtml(String(offer.phone || ""))}</p>
    <ul>${items.map((i) => `<li>${escapeHtml(i.device_name)} ${escapeHtml(i.storage || "")} ${escapeHtml(i.condition_grade || "")}</li>`).join("")}</ul>
    <p><strong>Ship to:</strong><br/>${addressBlock}</p>
    <p class="note">
      The code above is this shop's own reference, not a courier tracking
      number, and this sheet is not prepaid postage — postage is paid at the
      counter. Print it and put it in the box so the parcel can be matched to
      the right offer on arrival.
    </p>
  </div></body></html>`;
  res.type("html").send(html);
});

/** Who is making this change, for the audit trail. */
function actorOf(req: Request): Actor {
  return {
    name: req.tgAuth?.name ?? req.tgAuth?.userId ?? "unknown",
    role: req.tgAuth?.role ?? null,
    orgId: req.tgAuth?.orgId ?? null,
  };
}

/** Full change history for one offer — who did what, when. */
offersRouter.get("/:id/history", requireCapability("offers:read"), (req, res) => {
  res.json(historyFor("offer", req.params.id));
});
