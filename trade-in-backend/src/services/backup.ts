import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import { getDb } from "../db/migrate.js";

/**
 * Backups you can restore from, rather than backups you have configured.
 *
 * Everything lives in one SQLite file on one Railway volume. That is fine for
 * one tenant and wrong the moment someone is paying: a corrupted page or a
 * mistaken delete has no answer, and "the volume is persistent" is not a
 * backup — it is one copy.
 *
 * Postgres is the eventual answer. It is also 267 synchronous query sites
 * across 46 files, because better-sqlite3 is synchronous and every Postgres
 * driver is not, so it is a staged migration rather than an afternoon. This
 * closes the actual hole in the meantime, which is that losing the file loses
 * the business.
 *
 * Two things make this a backup rather than a copied file:
 *
 *   - SQLite's online backup API, so the snapshot is consistent even while
 *     the service is writing. `cp` on a live database can capture a torn
 *     page and produce a file that only fails when you need it.
 *   - Every snapshot is opened and checked before it is kept. A backup that
 *     has never been read is a guess.
 */

export interface Snapshot {
  file: string;
  bytes: number;
  created_at: string;
  verified: boolean;
  tables?: Record<string, number>;
  error?: string;
}

/** Tables whose emptiness would mean the snapshot is not worth keeping. */
const MUST_HAVE = ["orgs", "devices", "offers", "customers"] as const;

function backupDir(): string {
  const dbPath = process.env.TG_DB_PATH || path.resolve(process.cwd(), "data/tradein.db");
  const dir = path.join(path.dirname(dbPath), "backups");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Take a snapshot, then read it back.
 *
 * The verification is the point. It opens the file as a database, runs
 * SQLite's own integrity check, and counts the tables the product cannot work
 * without — so a snapshot that is present but unreadable is deleted rather
 * than left to be discovered during an incident.
 */
/** Free and total bytes on the volume that holds the database. */
export function volumeSpace(): { freeBytes: number; totalBytes: number } | null {
  try {
    const st = fs.statfsSync(backupDir());
    return { freeBytes: st.bavail * st.bsize, totalBytes: st.blocks * st.bsize };
  } catch {
    return null;
  }
}

function liveDbBytes(): number {
  const dbPath = process.env.TG_DB_PATH || path.resolve(process.cwd(), "data/tradein.db");
  let total = 0;
  for (const f of [dbPath, `${dbPath}-wal`]) {
    try {
      total += fs.statSync(f).size;
    } catch {
      /* absent */
    }
  }
  return total;
}

/**
 * Room a snapshot needs: its own size plus headroom for the live database to
 * keep writing (the weekly refresh rewrites ~18k price rows through the WAL).
 * From 2026-12-06 the backups filled the volume and every weekly refresh died
 * with "database or disk is full", so prices stopped updating for weeks.
 */
const HEADROOM_BYTES = 150 * 1024 * 1024;

export async function takeSnapshot(): Promise<Snapshot> {
  const dir = backupDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `tradein-${stamp}.db`);

  // Make room from the oldest snapshots first; never fill the volume for one.
  const need = liveDbBytes() * 1.2 + HEADROOM_BYTES;
  for (let keep = DEFAULT_KEEP - 1; keep >= 1; keep--) {
    const space = volumeSpace();
    if (!space || space.freeBytes >= need) break;
    pruneSnapshots(keep);
  }
  const space = volumeSpace();
  if (space && space.freeBytes < need) {
    return {
      file: path.basename(file),
      bytes: 0,
      created_at: new Date().toISOString(),
      verified: false,
      error: `skipped: ${Math.round(space.freeBytes / 1048576)}MB free, need ${Math.round(need / 1048576)}MB`,
    };
  }

  const live = getDb();
  try {
    await live.backup(file);
  } catch (e) {
    // A half-written copy is the thing that fills the disk; never leave one.
    try {
      fs.unlinkSync(file);
    } catch {
      /* nothing written */
    }
    throw e;
  } finally {
    live.close();
  }

  const snap: Snapshot = {
    file: path.basename(file),
    bytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
    created_at: new Date().toISOString(),
    verified: false,
  };

  try {
    const copy = new Database(file, { readonly: true });
    try {
      const integrity = copy.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") throw new Error(`integrity_check said ${String(integrity)}`);

      const tables: Record<string, number> = {};
      for (const t of MUST_HAVE) {
        const row = copy.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number };
        tables[t] = row.c;
      }
      if (tables.orgs < 1) throw new Error("no organizations in the snapshot");
      if (tables.devices < 1) throw new Error("no devices in the snapshot");

      snap.tables = tables;
      snap.verified = true;
    } finally {
      copy.close();
    }
  } catch (e) {
    snap.error = e instanceof Error ? e.message : String(e);
    // An unverifiable snapshot is worse than none: it is a false sense of a
    // position to fall back to.
    try {
      fs.unlinkSync(file);
    } catch {
      /* leave it; the error above is what matters */
    }
  }

  if (snap.verified) {
    // Verified, so compress it: a SQLite file is mostly repeated text and
    // shrinks several times over, which is what lets a week of copies fit on a
    // small volume. Restore with: gunzip -k tradein-<stamp>.db.gz
    try {
      await pipeline(fs.createReadStream(file), zlib.createGzip({ level: 9 }), fs.createWriteStream(`${file}.gz`));
      fs.unlinkSync(file);
      snap.file = `${path.basename(file)}.gz`;
      snap.bytes = fs.statSync(`${file}.gz`).size;
    } catch (e) {
      // Keep the plain copy rather than none; drop a partial .gz.
      try {
        fs.unlinkSync(`${file}.gz`);
      } catch {
        /* never written */
      }
      console.warn("[backup] could not compress, kept uncompressed:", e instanceof Error ? e.message : e);
    }
  }

  return snap;
}

/**
 * Compact the live database when much of it is empty pages.
 *
 * SQLite does not hand freed pages back to the disk; after price refreshes
 * rewrite thousands of rows the file keeps its high-water size (locally 12.8MB
 * holding 5MB of data). VACUUM rewrites it tight, but needs about the file's
 * size again in free space while it runs, so it only runs when that is there.
 */
export function compactIfWorthIt(): { before: number; after: number } | null {
  const db = getDb();
  try {
    const pageSize = db.pragma("page_size", { simple: true }) as number;
    const pages = db.pragma("page_count", { simple: true }) as number;
    const free = db.pragma("freelist_count", { simple: true }) as number;
    const before = pages * pageSize;
    if (pages === 0 || free / pages < 0.2) return null;
    const space = volumeSpace();
    if (space && space.freeBytes < before * 2 + HEADROOM_BYTES / 3) return null;
    db.exec("VACUUM");
    db.pragma("wal_checkpoint(TRUNCATE)");
    const after = (db.pragma("page_count", { simple: true }) as number) * pageSize;
    return { before, after };
  } finally {
    db.close();
  }
}

/**
 * Gzip snapshots taken before compression existed, one at a time, so the
 * space they hold comes back without waiting a week for them to age out.
 */
export async function compressOldSnapshots(): Promise<number> {
  const dir = backupDir();
  let done = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".db"))) {
    const src = path.join(dir, f);
    const space = volumeSpace();
    if (space && space.freeBytes < fs.statSync(src).size / 2 + 32 * 1048576) break;
    try {
      const t = fs.statSync(src).mtime;
      await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 9 }), fs.createWriteStream(`${src}.gz`));
      fs.utimesSync(`${src}.gz`, t, t); // keep its age, so pruning order holds
      fs.unlinkSync(src);
      done++;
    } catch {
      try {
        fs.unlinkSync(`${src}.gz`);
      } catch {
        /* never written */
      }
    }
  }
  return done;
}

/** Newest first. */
export function listSnapshots(): Snapshot[] {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".db") || f.endsWith(".db.gz"))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return {
        file: f,
        bytes: st.size,
        created_at: st.mtime.toISOString(),
        verified: true,
      };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/**
 * Keep a week (fewer when the volume is tight, see takeSnapshot).
 *
 * Long enough that a problem noticed on a Monday can be answered from before
 * the weekend, short enough that the volume does not fill. Fourteen did fill it — and a full volume
 * stops the service, which is the failure a backup is supposed to prevent.
 */
const DEFAULT_KEEP = 7;

export function pruneSnapshots(keep = DEFAULT_KEEP): number {
  const dir = backupDir();
  const all = listSnapshots();
  let removed = 0;
  for (const s of all.slice(keep)) {
    try {
      fs.unlinkSync(path.join(dir, s.file));
      removed++;
    } catch {
      /* nothing to do about a file we cannot remove */
    }
  }
  return removed;
}

/** Daily, and once at boot so a fresh container always has one. */
export function startBackupSchedule(): void {
  const DAY = 24 * 60 * 60 * 1000;
  const run = async () => {
    try {
      const old = await compressOldSnapshots();
      if (old) console.log(`[backup] compressed ${old} older snapshot(s)`);
      const snap = await takeSnapshot();
      const pruned = pruneSnapshots();
      try {
        const c = compactIfWorthIt();
        if (c) console.log(`[backup] database compacted ${(c.before / 1048576).toFixed(1)}MB -> ${(c.after / 1048576).toFixed(1)}MB`);
      } catch (e) {
        console.warn("[backup] compaction skipped:", e instanceof Error ? e.message : e);
      }
      // Hand the WAL's space back to the volume once nothing is mid-write.
      const db = getDb();
      try {
        db.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      if (snap.verified) {
        console.log(
          `[backup] ${snap.file} ${(snap.bytes / 1024 / 1024).toFixed(1)}MB verified` +
            (pruned ? `, ${pruned} old removed` : ""),
        );
      } else {
        console.error(`[backup] not kept: ${snap.error}`);
      }
    } catch (e) {
      console.error("[backup] could not run:", e instanceof Error ? e.message : e);
    }
  };
  void run();
  const timer = setInterval(() => void run(), DAY);
  timer.unref?.();
}
