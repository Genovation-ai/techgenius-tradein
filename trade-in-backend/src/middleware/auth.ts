import type { Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "node:crypto";
import { getDb } from "../db/migrate.js";
import { type Capability, roleHasCapability } from "./roles.js";
import { DEFAULT_ORG_ID, findOrgApiKey } from "../services/tenancy.js";
import { resolveOAuthAccessToken } from "../oauth/tokens.js";

/**
 * Read when used, not when this module loads.
 *
 * Module bodies run before anything in server.ts, so capturing the key at
 * import time froze the built-in default in place before boot could put a
 * generated one into the environment.
 */
const masterKey = (): string => process.env.TG_API_KEY || "tg-dev-key-2026";

export interface TgAuthContext {
  type: "master" | "session" | "api_key" | "org_key" | "oauth";
  userId?: string;
  email?: string;
  name?: string;
  role: string;
  /** Paying shop / SaaS tenant — required for ops isolation */
  orgId: string;
}

declare global {
  namespace Express {
    interface Request {
      tgAuth?: TgAuthContext;
    }
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

function extractToken(req: Request): string | null {
  const headerKey = req.headers["x-api-key"];
  if (typeof headerKey === "string" && headerKey) return headerKey;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

export function resolveRequestOrgId(req: Request): string | null {
  if (req.tgAuth?.orgId) return req.tgAuth.orgId;
  const header = req.headers["x-org-id"] || req.headers["x-org-slug"];
  if (typeof header === "string" && header.trim()) return header.trim();
  const q = req.query.org_id || req.query.org;
  if (typeof q === "string" && q.trim()) return q.trim();
  return null;
}

export function apiKeyAuth(req: Request, res: Response, next: NextFunction) {
  const key = extractToken(req);
  if (!key) {
    return res.status(401).json({ error: "Not authenticated. Sign in at /admin/login." });
  }

  if (constantTimeEquals(key, masterKey())) {
    req.tgAuth = {
      type: "master",
      role: "master",
      name: "Master API Key",
      orgId: DEFAULT_ORG_ID,
    };
    return next();
  }

  const db = getDb();

  // Per-tenant integration keys (tg_live_…)
  if (key.startsWith("tg_live_")) {
    const hit = findOrgApiKey(db, key);
    if (hit) {
      req.tgAuth = {
        type: "org_key",
        // Keys carry their own scope. Legacy "integration" keys stay manager.
        role: ["admin", "manager", "operator", "viewer"].includes(String(hit.role)) ? String(hit.role) : "manager",
        name: hit.name,
        orgId: hit.org_id,
      };
      db.close();
      return next();
    }
  }

  // OAuth access tokens from the MCP sign-in flow (claude.ai connectors etc.).
  // They act as the staff member who approved them, at the level they chose,
  // never above that member's current role.
  if (key.startsWith("tg_oat_")) {
    const id = resolveOAuthAccessToken(key);
    db.close();
    if (!id) {
      if (!res.getHeader("WWW-Authenticate")) {
        res.set("WWW-Authenticate", 'Bearer error="invalid_token", error_description="The access token expired or was revoked"');
      }
      return res.status(401).json({ error: "Access token expired or revoked. Reconnect the assistant." });
    }
    req.tgAuth = { type: "oauth", userId: id.userId, email: id.email, name: id.name, role: id.role, orgId: id.orgId };
    return next();
  }

  if (key.startsWith("tg_sess_")) {
    const row = db
      .prepare(
        `SELECT s.token, s.expires_at, u.id, u.email, u.name, u.role, u.enabled, u.org_id
         FROM admin_sessions s
         JOIN admin_users u ON u.id = s.user_id
         WHERE s.token = ?`,
      )
      .get(key) as
      | {
          token: string;
          expires_at: string;
          id: string;
          email: string;
          name: string;
          role: string;
          enabled: number;
          org_id: string | null;
        }
      | undefined;

    if (row && row.enabled && new Date(row.expires_at).getTime() >= Date.now()) {
      req.tgAuth = {
        type: "session",
        userId: row.id,
        email: row.email,
        name: row.name,
        role: row.role || "admin",
        orgId: row.org_id || DEFAULT_ORG_ID,
      };
      db.close();
      return next();
    }
    if (row) db.prepare("DELETE FROM admin_sessions WHERE token = ?").run(key);
    db.close();
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }

  const row = db.prepare("SELECT value FROM settings WHERE key = 'api_keys'").get() as
    | { value: string }
    | undefined;

  if (row) {
    try {
      const keys: string[] = JSON.parse(row.value);
      if (keys.includes(key)) {
        req.tgAuth = {
          type: "api_key",
          role: "master",
          name: "Legacy API Key",
          orgId: DEFAULT_ORG_ID,
        };
        db.close();
        return next();
      }
    } catch {
      /* invalid JSON */
    }
  }

  db.close();
  // A wrong, expired or revoked key is a failed sign-in (401), not a permission
  // refusal (403): clients use 401 to ask for new credentials.
  if (!res.getHeader("WWW-Authenticate")) res.set("WWW-Authenticate", 'Bearer realm="gadget-swap"');
  return res.status(401).json({ error: "Invalid or revoked credentials." });
}

/**
 * For public routes that show staff more than shoppers: true when the request
 * carries valid credentials (and sets req.tgAuth), false otherwise. Never
 * answers the request itself — a missing or bad key just means "shopper".
 */
export function isAuthenticatedRequest(req: Request): boolean {
  if (req.tgAuth) return true;
  if (!extractToken(req)) return false;
  let ok = false;
  const silent = {
    status: () => silent,
    json: () => silent,
    set: () => silent,
    getHeader: () => "set",
  } as unknown as Response;
  apiKeyAuth(req, silent, () => {
    ok = true;
  });
  return ok;
}

export function requireCapability(...caps: Capability[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const role = req.tgAuth?.role;
    if (!role) {
      return res.status(401).json({ error: "Not authenticated" });
    }
    for (const cap of caps) {
      if (!roleHasCapability(role, cap)) {
        return res.status(403).json({
          error: `Forbidden: role '${role}' lacks capability '${cap}'`,
          role,
          capability: cap,
        });
      }
    }
    return next();
  };
}

/** Require an authenticated tenant context for SaaS ops routes. */
export function requireOrg(req: Request, res: Response, next: NextFunction) {
  if (!req.tgAuth?.orgId) {
    return res.status(401).json({ error: "Organization context missing" });
  }
  return next();
}
