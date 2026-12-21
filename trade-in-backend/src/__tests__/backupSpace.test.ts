import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * From 2026-12-06 the production volume was full: fourteen database copies sat
 * beside the database, and every weekly price refresh died with "database or
 * disk is full". A backup must make room from older copies, and skip rather
 * than take the last of the space.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tg-backup-space-"));
process.env.TG_DB_PATH = path.join(tmp, "tradein.db");
fs.writeFileSync(process.env.TG_DB_PATH, Buffer.alloc(1024));

const { takeSnapshot, volumeSpace } = await import("../services/backup.js");

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("backups on a nearly full volume", () => {
  it("drops old copies down to one, then skips instead of filling the disk", async () => {
    const dir = path.join(tmp, "backups");
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 10; i++) {
      const f = path.join(dir, `tradein-2026-12-${String(i + 1).padStart(2, "0")}.db`);
      fs.writeFileSync(f, "x");
      const t = new Date(2026, 11, i + 1);
      fs.utimesSync(f, t, t);
    }
    vi.spyOn(fs, "statfsSync").mockReturnValue({
      bavail: 10, bsize: 4096, blocks: 1_000_000,
    } as unknown as fs.StatsFs);

    const snap = await takeSnapshot();

    expect(snap.verified).toBe(false);
    expect(snap.error).toMatch(/^skipped: 0MB free/);
    const left = fs.readdirSync(dir);
    expect(left).toEqual(["tradein-2026-12-10.db"]); // only the newest survives
    expect(volumeSpace()).toEqual({ freeBytes: 40960, totalBytes: 4096 * 1_000_000 });
  });
});
