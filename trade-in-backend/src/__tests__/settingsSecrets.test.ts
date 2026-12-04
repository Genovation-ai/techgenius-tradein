import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/**
 * bootSecrets stores the generated master API key, cron secret and admin
 * password in the settings table as `secret:*`. GET /api/settings returned
 * every row, and settings:read is held by every role and by a free
 * self-signup tenant, so anyone could sign up and read the master key.
 */

const tmp = mkdtempSync(join(tmpdir(), "tg-settings-"));
process.env.TG_DB_PATH = join(tmp, "tradein.db");

const express = (await import("express")).default;
const { migrate, getDb } = await import("../db/migrate.js");
const { settingsRouter } = await import("../routes/settings.js");

let server: Server;
let base = "";

beforeAll(async () => {
  migrate();
  const db = getDb();
  const put = db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
  put.run("secret:api_key", "master-key-value");
  put.run("secret:admin_password", "admin-password-value");
  put.run("company_name", "Tech Genius");
  db.close();

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.tgAuth = { type: "session", role: "viewer", orgId: "org-someone-else" };
    next();
  });
  app.use("/api/settings", settingsRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("settings never hand out deployment secrets", () => {
  it("GET leaves out secret:* rows", async () => {
    const body = (await (await fetch(`${base}/api/settings`)).json()) as Record<string, string>;
    expect(body.company_name).toBe("Tech Genius");
    expect(Object.keys(body).filter((k) => k.startsWith("secret:"))).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("master-key-value");
  });

  it("secret rows are recognised for both read and write blocking", async () => {
    const { isSecretSettingKey } = await import("../routes/settings.js");
    expect(isSecretSettingKey("secret:api_key")).toBe(true);
    expect(isSecretSettingKey("company_name")).toBe(false);
  });
});
