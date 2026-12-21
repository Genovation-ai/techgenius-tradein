import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";

/** Backups are stored gzipped, and the live file gives back its empty pages. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tg-backup-gz-"));
process.env.TG_DB_PATH = path.join(tmp, "tradein.db");

const { migrate, getDb } = await import("../db/migrate.js");
const { takeSnapshot, listSnapshots, compactIfWorthIt } = await import("../services/backup.js");

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("compressed backups", () => {
  it("keeps a verified .db.gz that unzips to a working database", async () => {
    migrate();
    const db = getDb();
    db.prepare("INSERT OR IGNORE INTO categories (id, name, sort_order) VALUES ('smartphone', 'Smartphone', 1)").run();
    db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug) VALUES ('o1', 'Shop', 'shop')").run();
    db.prepare("INSERT OR REPLACE INTO devices (id, category_id, name, storages, enabled) VALUES ('d1', 'smartphone', 'Phone', '[]', 1)").run();
    db.close();

    const snap = await takeSnapshot();
    expect(snap.verified).toBe(true);
    expect(snap.file).toMatch(/\.db\.gz$/);
    expect(listSnapshots().map((s) => s.file)).toEqual([snap.file]);

    const out = path.join(tmp, "restored.db");
    fs.writeFileSync(out, zlib.gunzipSync(fs.readFileSync(path.join(tmp, "backups", snap.file))));
    const r = new Database(out, { readonly: true });
    expect((r.prepare("SELECT name FROM devices WHERE id = 'd1'").get() as { name: string }).name).toBe("Phone");
    r.close();
  });

  it("compacts the live file once most of it is empty pages", () => {
    const db = getDb();
    db.exec("CREATE TABLE IF NOT EXISTS filler (x TEXT)");
    const ins = db.prepare("INSERT INTO filler VALUES (?)");
    db.transaction(() => { for (let i = 0; i < 4000; i++) ins.run("y".repeat(500)); })();
    db.exec("DELETE FROM filler");
    db.close();
    const c = compactIfWorthIt();
    expect(c).not.toBeNull();
    expect(c!.after).toBeLessThan(c!.before / 2);
    expect(compactIfWorthIt()).toBeNull();
  });
});

describe("snapshots from before compression", () => {
  it("are gzipped in place and keep their age", async () => {
    const { compressOldSnapshots } = await import("../services/backup.js");
    const dir = path.join(tmp, "backups");
    const f = path.join(dir, "tradein-2026-12-01T00-00-00-000Z.db");
    fs.copyFileSync(process.env.TG_DB_PATH!, f);
    const t = new Date(2026, 11, 1);
    fs.utimesSync(f, t, t);
    expect(await compressOldSnapshots()).toBe(1);
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.statSync(`${f}.gz`).mtime.getTime()).toBe(t.getTime());
  });
});
