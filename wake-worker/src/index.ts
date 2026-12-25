import { DurableObject } from "cloudflare:workers";
import type { Env } from "../cloudflare.config";
import { renderAppIconSvg, renderManifestJson, renderMobileAppHtml, renderServiceWorkerJs } from "./app-ui";
import {
  generateVapidKeyPair,
  sendWebPush,
  type PushSubscriptionData,
  type VapidKeyPair,
} from "./push";
import {
  AUTOMATION_ID,
  AUTOMATION_NAME,
  DEFAULT_CENTRAL_HUB_URL,
  V1_RETENTION_DAYS,
  V1_RETENTION_MS,
  clampDays,
  emptyV1Daily,
  emptyV1Totals,
  fetchInstagramV1Analytics,
  forwardAlertToCentralHub,
  istWindowDates,
  mapStudioState,
  matchesAutomationFilter,
  normalizeAlertKind,
  safeHttpsOrNull,
  v1IstDate,
  v1Json,
  v1CorsHeaders,
  type V1AlertKind,
  type V1AnalyticsSnapshot,
  type V1RunningJob,
} from "./v1-helpers";

const WAKE_COOKIE_NAME = "wake_pin";
const COOKIE_MAX_AGE_SEC = 30 * 24 * 3600;
const TOKEN_SAFETY_BUFFER_MS = 90_000;
const ALERT_COOLDOWN_MS = 20 * 60_000;
const WAKE_TIMEOUT_MS = 10 * 60_000;
const GENERATE_TIMEOUT_MS = 32 * 60_000;
const SLOT_CAROUSELS_TARGET = 1;
const SLOT_REELS_TARGET = 3;
const HUB_RETENTION_MS = 7 * 24 * 3600 * 1000;
const ANALYTICS_CACHE_TTL_MS = 15 * 60_000;
const DEFAULT_WORKER_BASE = "https://aureon-studio-wake.aureon-ecom.workers.dev";
// Pacing offsets (ms) inside each slot so Instagram never triggers 4/2207051 spam-guard cooldown.
const PACING_OFFSETS_MS = [0, 6 * 60_000, 14 * 60_000, 22 * 60_000];
const textEncoder = new TextEncoder();

export type PeakSlotDef = {
  id: string;
  label: string;
  cron: string;
  wakeIst: string;
  postIst: string;
  utcHour: number;
  utcMinute: number;
  kind?: "post" | "prep";
};

const PEAK_SLOTS: PeakSlotDef[] = [
  { id: "morning", label: "Morning Commute", cron: "55 4 * * *", wakeIst: "10:25 AM IST", postIst: "10:30 AM IST", utcHour: 4, utcMinute: 55, kind: "post" },
  { id: "lunch", label: "Lunch Scroll Peak", cron: "55 7 * * *", wakeIst: "1:25 PM IST", postIst: "1:30 PM IST", utcHour: 7, utcMinute: 55, kind: "post" },
  { id: "evening", label: "Prime Evening Checkout", cron: "55 14 * * *", wakeIst: "8:25 PM IST", postIst: "8:30 PM IST", utcHour: 14, utcMinute: 55, kind: "post" },
];

const DAILY_PREP_SLOT: PeakSlotDef = {
  id: "daily-prep",
  label: "9:00 PM Daily ASIN Reminder",
  cron: "30 15 * * *",
  wakeIst: "9:00 PM IST",
  postIst: "9:00 PM IST",
  utcHour: 15,
  utcMinute: 30,
  kind: "prep",
};

type OAuthSessionRow = {
  id: number;
  access_token: string;
  refresh_token: string;
  access_expires_at: number;
  refresh_expires_at: number | null;
  updated_at: number;
};

type ParsedStudioStatus = {
  ok: boolean;
  phase: string;
  startupStages: unknown;
  startupPercentage: number | null;
  computeConfig: unknown;
  rawStatusCode: number;
  error?: string;
};

type SlotQueueItem = {
  id: string;
  runId: string;
  asin: string;
  mode: "carousel" | "reel";
  files: string[];
  dueAt: number;
  status: "pending" | "publishing" | "done" | "error" | "skipped";
  permalink?: string | null;
  error?: string | null;
};

type SlotPhase =
  | "idle"
  | "waking"
  | "checking_stock"
  | "waiting_accounts"
  | "generating"
  | "publishing"
  | "done"
  | "error";

type ActiveSlotState = {
  slotId: string;
  label: string;
  trigger: "cron" | "manual" | "restock";
  phase: SlotPhase;
  startedAt: number;
  updatedAt: number;
  wakeDeadlineAt: number | null;
  genStartedAt: number | null;
  genAsin: string | null;
  queue: SlotQueueItem[];
  lastMessage: string;
  stockSummary?: {
    unpublishedCarousels: number;
    unpublishedReels: number;
    unusedAccounts: number;
  };
  cooldownHit?: boolean;
  wakeRetries?: number;
};

type SlotHistoryEntry = {
  at: string;
  slotId: string;
  label: string;
  trigger: string;
  status: "done" | "partial" | "waiting_accounts" | "error";
  published: number;
  failed: number;
  summary: string;
  links: string[];
};

type StudioRunRecord = {
  id: string;
  asin: string;
  savedAt?: string | null;
  carousels?: Array<{ name: string }>;
  reels?: Array<{ name: string }>;
  published?: Array<{ mode?: string; files?: string[] }>;
  verification?: { complete?: boolean };
};

type StockInventory = {
  unpublishedCarousels: Array<{ runId: string; asin: string; files: string[] }>;
  unpublishedReels: Array<{ runId: string; asin: string; file: string }>;
  unusedAccounts: number;
  cachedAsins: string[];
  allRunAsins: Set<string>;
};

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return new Uint8Array(digest);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = await sha256Bytes(value);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function safeEqualSha256(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const [a, b] = await Promise.all([sha256Bytes(provided), sha256Bytes(expected)]);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pinCookieDigest(pin: string): Promise<string> {
  return sha256Hex(`aureon_wake_cookie:${pin}`);
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    try {
      out[key] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      out[key] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

function isHttpsUrl(url: URL): boolean {
  return url.protocol === "https:";
}

function buildWakeCookie(value: string, url: URL, maxAgeSec: number): string {
  const parts = [`${WAKE_COOKIE_NAME}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSec}`];
  if (isHttpsUrl(url)) parts.push("Secure");
  return parts.join("; ");
}

async function isAuthorizedCookie(req: Request, env: Env): Promise<boolean> {
  const pin = (env.WAKE_PIN ?? "").trim();
  if (!pin) return false;
  const cookies = parseCookies(req.headers.get("cookie"));
  const provided = (cookies[WAKE_COOKIE_NAME] ?? "").trim();
  return safeEqualSha256(provided, await pinCookieDigest(pin));
}

type HubAlertRow = {
  id: number;
  ts: number;
  level: string;
  category: string;
  title: string;
  body: string;
  meta_json: string | null;
};

type HubPageAnalytics = {
  pageId: string;
  pageName: string;
  igUserId: string;
  username: string;
  followers: number | null;
  follows: number | null;
  mediaCount: number | null;
  reachDay: number | null;
  profileViewsDay: number | null;
  accountsEngagedDay: number | null;
  error?: string;
};

type HubAnalyticsPayload = {
  ok: boolean;
  configured: boolean;
  fetchedAt: string | null;
  cached: boolean;
  graphVersion: string;
  primaryUsername: string;
  totals: {
    pages: number;
    followers: number;
    mediaCount: number;
    reachDay: number;
    profileViewsDay: number;
    accountsEngagedDay: number;
  };
  pages: HubPageAnalytics[];
  error?: string;
};

type HubDailyReportData = {
  reportDateIst: string;
  slotsRun: number;
  published: number;
  failed: number;
  prepReminders: number;
  alertsCount: number;
  links: string[];
  analyticsTotals: HubAnalyticsPayload["totals"] | null;
  lastUpdatedAt: string;
};

function istDateString(ms = Date.now()): string {
  // Format YYYY-MM-DD in Asia/Kolkata without locale quirks.
  return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
}

function corsHubHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, x-wake-pin, x-hub-key",
    "access-control-max-age": "86400",
    "cache-control": "no-store",
  };
}

function hubJson(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: corsHubHeaders() });
}

async function isAuthorizedHubRequest(req: Request, env: Env): Promise<boolean> {
  if (await isAuthorizedCookie(req, env)) return true;
  if (await isAuthorizedPinHeader(req, env)) return true;
  const authHeader = (req.headers.get("authorization") ?? "").trim();
  const bearer = /^bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() ?? "";
  const hubHeader = (req.headers.get("x-hub-key") ?? "").trim();
  const candidate = hubHeader || bearer;
  if (!candidate) return false;
  const hubKey = (env.HUB_API_KEY ?? "").trim();
  if (hubKey && (await safeEqualSha256(candidate, hubKey))) return true;
  const pin = (env.WAKE_PIN ?? "").trim();
  if (pin && (await safeEqualSha256(candidate, pin))) return true;
  return false;
}

async function isAuthorizedV1Request(req: Request, env: Env): Promise<boolean> {
  const authHeader = (req.headers.get("authorization") ?? "").trim();
  const bearer = /^bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() ?? "";
  const hubHeader = (req.headers.get("x-hub-api-key") ?? "").trim();
  const candidate = hubHeader || bearer;
  if (!candidate) return false;
  const hubKey = (env.HUB_API_KEY ?? "").trim();
  const expected = hubKey || (env.WAKE_PIN ?? "").trim();
  if (!expected) return false;
  return safeEqualSha256(candidate, expected);
}

async function isAuthorizedPinHeader(req: Request, env: Env): Promise<boolean> {
  const pin = (env.WAKE_PIN ?? "").trim();
  if (!pin) return false;
  const provided = (req.headers.get("x-wake-pin") ?? "").trim();
  return safeEqualSha256(provided, pin);
}

function vaultStub(env: Env): DurableObjectStub<LightningAuthVault> {
  const ns = env.LIGHTNING_AUTH_VAULT as unknown as DurableObjectNamespace<LightningAuthVault>;
  return ns.getByName("primary");
}

function toEpochMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num > 1e12 ? Math.round(num) : Math.round(num * 1000);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function extractOAuthPayload(raw: unknown): {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number | null;
} {
  if (!raw || typeof raw !== "object") {
    throw new Error("Expected Lightning login.json object");
  }
  const obj = raw as Record<string, unknown>;
  const nested =
    (obj.token && typeof obj.token === "object" ? (obj.token as Record<string, unknown>) : null) ??
    (obj.auth && typeof obj.auth === "object" ? (obj.auth as Record<string, unknown>) : null) ??
    obj;

  const accessToken = String(nested.access_token ?? nested.accessToken ?? obj.access_token ?? "").trim();
  const refreshToken = String(nested.refresh_token ?? nested.refreshToken ?? obj.refresh_token ?? "").trim();
  if (!accessToken || !refreshToken) {
    throw new Error("login.json must contain access_token and refresh_token");
  }

  const now = Date.now();
  const expiresInSec = Number(nested.expires_in ?? nested.expiresIn ?? obj.expires_in ?? 0);
  const accessExpiresAt =
    nested.access_expires_at !== undefined || nested.expires_at !== undefined || nested.expiresAt !== undefined
      ? toEpochMs(nested.access_expires_at ?? nested.expires_at ?? nested.expiresAt, now + 3600_000)
      : expiresInSec > 0
        ? now + Math.round(expiresInSec * 1000)
        : now + 3600_000;

  const rawRefreshExp =
    nested.refresh_expires_at ?? nested.refreshExpiresAt ?? obj.refresh_expires_at ?? obj.refreshExpiresAt;
  const refreshExpiresAt = rawRefreshExp !== undefined && rawRefreshExp !== null ? toEpochMs(rawRefreshExp, now + 30 * 86400_000) : null;

  return { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt };
}

function parseCodeStatus(data: unknown, statusCode: number): ParsedStudioStatus {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const nested =
    (obj.inUse && typeof obj.inUse === "object" ? (obj.inUse as Record<string, unknown>) : null) ??
    (obj.requested && typeof obj.requested === "object" ? (obj.requested as Record<string, unknown>) : null) ??
    obj;

  const phase = String(nested.phase ?? obj.phase ?? "UNKNOWN").toUpperCase();
  const startupStages = nested.startupStages ?? obj.startupStages ?? null;
  const pctRaw = nested.startupPercentage ?? obj.startupPercentage;
  const startupPercentage = typeof pctRaw === "number" && Number.isFinite(pctRaw) ? pctRaw : null;
  const computeConfig = nested.computeConfig ?? obj.computeConfig ?? null;

  return { ok: true, phase, startupStages, startupPercentage, computeConfig, rawStatusCode: statusCode };
}

function nextFromDefs(defs: PeakSlotDef[], nowMs = Date.now()): { slot: PeakSlotDef; nextWakeAt: string } {
  const now = new Date(nowMs);
  let best: { slot: PeakSlotDef; ts: number } | null = null;
  for (const slot of defs) {
    const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), slot.utcHour, slot.utcMinute, 0, 0));
    if (candidate.getTime() <= nowMs + 1_000) candidate.setUTCDate(candidate.getUTCDate() + 1);
    if (!best || candidate.getTime() < best.ts) best = { slot, ts: candidate.getTime() };
  }
  return { slot: best!.slot, nextWakeAt: new Date(best!.ts).toISOString() };
}

function nextSlotRunUtc(nowMs = Date.now()): { slot: PeakSlotDef; nextWakeAt: string } {
  return nextFromDefs(PEAK_SLOTS, nowMs);
}

function nextAlarmEventUtc(nowMs = Date.now()): { slot: PeakSlotDef; nextWakeAt: string } {
  return nextFromDefs([...PEAK_SLOTS, DAILY_PREP_SLOT], nowMs);
}

function extractAsinsFromText(raw: string): string[] {
  const matches = raw.toUpperCase().match(/\bB0[A-Z0-9]{8}\b/g) ?? [];
  return [...new Set(matches)];
}

function isMetaCooldownError(msg: string): boolean {
  return /2207051|restrict certain activity|spam|rate limit|action.*block|too many requests|code["']?\s*:\s*4\b/i.test(msg);
}

async function checkAppHealth(appUrl: string, timeoutMs = 3_000): Promise<{ ok: boolean; status: number }> {
  const base = appUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base) || base.includes("REPLACE_STUDIO_ID")) {
    return { ok: false, status: 0 };
  }
  try {
    const res = await fetch(`${base}/api/health`, {
      method: "GET",
      headers: { "user-agent": "aureon-studio-wake/1.0" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: res.status === 200, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

function buildStockInventory(
  runs: StudioRunRecord[],
  stateJson: { accounts?: { accounts?: Array<{ enabled?: boolean; status?: string; canRun?: boolean }> } },
  scrapes: Array<{ asin?: string }>,
): StockInventory {
  const sorted = [...runs].sort((a, b) => {
    const ca = a.verification?.complete ? 1 : 0;
    const cb = b.verification?.complete ? 1 : 0;
    if (cb !== ca) return cb - ca;
    return String(b.savedAt ?? b.id).localeCompare(String(a.savedAt ?? a.id));
  });

  const unpublishedCarousels: StockInventory["unpublishedCarousels"] = [];
  const unpublishedReels: StockInventory["unpublishedReels"] = [];
  const allRunAsins = new Set<string>();

  for (const run of sorted) {
    if (run.asin) allRunAsins.add(run.asin.toUpperCase());
    const pub = Array.isArray(run.published) ? run.published : [];
    const hasCarouselPub = pub.some((p) => p.mode === "carousel");
    const publishedReelFiles = new Set<string>();
    for (const p of pub) {
      if (p.mode === "reel" && Array.isArray(p.files)) {
        for (const f of p.files) publishedReelFiles.add(f);
      }
    }

    const carFiles = (run.carousels ?? [])
      .map((c) => c.name)
      .filter((name) => Boolean(name) && !/(?:^|\/)(?:missing-|debug-|error-|timeout-|failed-)/i.test(name));
    if (!hasCarouselPub && carFiles.length > 0) {
      unpublishedCarousels.push({ runId: run.id, asin: run.asin, files: carFiles.slice(0, 10) });
    }
    for (const r of run.reels ?? []) {
      if (r.name && !publishedReelFiles.has(r.name)) {
        unpublishedReels.push({ runId: run.id, asin: run.asin, file: r.name });
      }
    }
  }

  const accList = stateJson?.accounts?.accounts ?? [];
  const unusedAccounts = accList.filter(
    (a) => a.enabled !== false && a.canRun === true && a.status !== "used" && a.status !== "exhausted",
  ).length;

  const cachedAsins = (Array.isArray(scrapes) ? scrapes : [])
    .map((s) => String(s?.asin ?? "").trim().toUpperCase())
    .filter((a) => /^[A-Z0-9]{10}$/.test(a));

  return { unpublishedCarousels, unpublishedReels, unusedAccounts, cachedAsins: [...new Set(cachedAsins)], allRunAsins };
}

function buildPacedQueue(inv: StockInventory, nowMs: number, allowPartial = false): SlotQueueItem[] {
  const carPick = inv.unpublishedCarousels.slice(0, SLOT_CAROUSELS_TARGET);
  const reelPick = inv.unpublishedReels.slice(0, SLOT_REELS_TARGET);
  const items: Array<{ runId: string; asin: string; mode: "carousel" | "reel"; files: string[] }> = [];

  // Queue Reels first (higher reach, single-container API call) so a Carousel burst/cooldown never blocks Reels.
  for (const r of reelPick) items.push({ runId: r.runId, asin: r.asin, mode: "reel", files: [r.file] });
  for (const c of carPick) items.push({ runId: c.runId, asin: c.asin, mode: "carousel", files: c.files });

  if (!allowPartial && (carPick.length < SLOT_CAROUSELS_TARGET || reelPick.length < SLOT_REELS_TARGET)) {
    return [];
  }

  return items.map((it, idx) => ({
    id: `${it.mode}-${idx + 1}-${Date.now().toString(36)}`,
    runId: it.runId,
    asin: it.asin,
    mode: it.mode,
    files: it.files,
    dueAt: nowMs + (PACING_OFFSETS_MS[idx] ?? idx * 7 * 60_000),
    status: "pending",
  }));
}

export class LightningAuthVault extends DurableObject<Env> {
  private refreshInFlight: Promise<OAuthSessionRow> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS oauth_session (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          access_token TEXT NOT NULL,
          refresh_token TEXT NOT NULL,
          access_expires_at INTEGER NOT NULL,
          refresh_expires_at INTEGER,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS scheduler_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL DEFAULT 1,
          active_slot_json TEXT,
          pending_accounts_text TEXT,
          pending_asins_json TEXT NOT NULL DEFAULT '[]',
          history_json TEXT NOT NULL DEFAULT '[]',
          last_alert_at INTEGER NOT NULL DEFAULT 0,
          next_slot_alarm_at INTEGER NOT NULL DEFAULT 0,
          next_slot_id TEXT,
          updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS vapid_keys (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          public_key TEXT NOT NULL,
          private_jwk TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint TEXT PRIMARY KEY,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          user_agent TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS hub_alerts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          level TEXT NOT NULL,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          meta_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_hub_alerts_ts ON hub_alerts (ts DESC);
        CREATE TABLE IF NOT EXISTS hub_daily_reports (
          report_date TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          data_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS hub_config (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS analytics_cache (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          fetched_at INTEGER NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_alerts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          source TEXT NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          url TEXT,
          yt_url TEXT,
          ig_url TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_alerts_ts ON v1_alerts (ts DESC);
        CREATE TABLE IF NOT EXISTS v1_reports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          date_ist TEXT NOT NULL,
          app_id TEXT NOT NULL,
          status TEXT NOT NULL,
          slot_id TEXT,
          title TEXT,
          summary TEXT,
          error TEXT,
          ig_url TEXT,
          yt_url TEXT,
          links_json TEXT,
          metrics_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_reports_date ON v1_reports (date_ist DESC, ts DESC);
        CREATE TABLE IF NOT EXISTS v1_cache (
          key TEXT PRIMARY KEY,
          updated_at INTEGER NOT NULL,
          value_json TEXT NOT NULL
        );
      `);
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO scheduler_meta (id, enabled, pending_asins_json, history_json, last_alert_at, updated_at) VALUES (1, 1, '[]', '[]', 0, ?)",
        Date.now(),
      );
      // Migrate existing DO instances created before self-scheduling alarm columns existed.
      const cols = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(scheduler_meta)").toArray().map((c) => c.name);
      if (!cols.includes("next_slot_alarm_at")) {
        this.ctx.storage.sql.exec("ALTER TABLE scheduler_meta ADD COLUMN next_slot_alarm_at INTEGER NOT NULL DEFAULT 0");
      }
      if (!cols.includes("next_slot_id")) {
        this.ctx.storage.sql.exec("ALTER TABLE scheduler_meta ADD COLUMN next_slot_id TEXT");
      }
    });
  }

  private apiBase(): string {
    return (this.env.LIGHTNING_API_BASE || "https://platform.lightning.ai").trim().replace(/\/+$/, "");
  }

  private appUrl(): string {
    return (this.env.APP_URL || "").trim().replace(/\/+$/, "");
  }

  private targetIgUsername(): string {
    return (this.env.TARGET_IG_USERNAME || "aureonvendor").trim().replace(/^@+/, "");
  }

  private readSession(): OAuthSessionRow | null {
    const rows = this.ctx.storage.sql
      .exec<OAuthSessionRow>("SELECT id, access_token, refresh_token, access_expires_at, refresh_expires_at, updated_at FROM oauth_session WHERE id = 1")
      .toArray();
    return rows[0] ?? null;
  }

  private writeSession(row: Omit<OAuthSessionRow, "id">): OAuthSessionRow {
    this.ctx.storage.sql.exec(
      `INSERT INTO oauth_session (id, access_token, refresh_token, access_expires_at, refresh_expires_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         access_token = excluded.access_token,
         refresh_token = excluded.refresh_token,
         access_expires_at = excluded.access_expires_at,
         refresh_expires_at = excluded.refresh_expires_at,
         updated_at = excluded.updated_at`,
      row.access_token,
      row.refresh_token,
      row.access_expires_at,
      row.refresh_expires_at,
      row.updated_at,
    );
    return { id: 1, ...row };
  }

  private readMeta(): {
    enabled: boolean;
    activeSlot: ActiveSlotState | null;
    pendingAccountsText: string;
    pendingAsins: string[];
    history: SlotHistoryEntry[];
    lastAlertAt: number;
    nextSlotAlarmAt: number;
    nextSlotId: string | null;
    updatedAt: number;
  } {
    const row = this.ctx.storage.sql
      .exec<{
        enabled: number;
        active_slot_json: string | null;
        pending_accounts_text: string | null;
        pending_asins_json: string;
        history_json: string;
        last_alert_at: number;
        next_slot_alarm_at: number;
        next_slot_id: string | null;
        updated_at: number;
      }>("SELECT * FROM scheduler_meta WHERE id = 1")
      .one();

    const safeJson = <T>(raw: string | null, fallback: T): T => {
      if (!raw) return fallback;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };

    return {
      enabled: row.enabled !== 0,
      activeSlot: safeJson<ActiveSlotState | null>(row.active_slot_json, null),
      pendingAccountsText: row.pending_accounts_text ?? "",
      pendingAsins: safeJson<string[]>(row.pending_asins_json, []),
      history: safeJson<SlotHistoryEntry[]>(row.history_json, []),
      lastAlertAt: row.last_alert_at ?? 0,
      nextSlotAlarmAt: row.next_slot_alarm_at ?? 0,
      nextSlotId: row.next_slot_id ?? null,
      updatedAt: row.updated_at ?? 0,
    };
  }

  private writeMeta(patch: {
    enabled?: boolean;
    activeSlot?: ActiveSlotState | null;
    pendingAccountsText?: string | null;
    pendingAsins?: string[];
    history?: SlotHistoryEntry[];
    lastAlertAt?: number;
    nextSlotAlarmAt?: number;
    nextSlotId?: string | null;
  }): void {
    const cur = this.readMeta();
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled ? 1 : 0;
    const activeSlotJson = patch.activeSlot !== undefined ? (patch.activeSlot ? JSON.stringify(patch.activeSlot) : null) : cur.activeSlot ? JSON.stringify(cur.activeSlot) : null;
    const pendingAccountsText = patch.pendingAccountsText !== undefined ? (patch.pendingAccountsText || null) : cur.pendingAccountsText || null;
    const pendingAsinsJson = JSON.stringify(patch.pendingAsins ?? cur.pendingAsins);
    const historyJson = JSON.stringify((patch.history ?? cur.history).slice(0, 20));
    const lastAlertAt = patch.lastAlertAt !== undefined ? patch.lastAlertAt : cur.lastAlertAt;
    const nextSlotAlarmAt = patch.nextSlotAlarmAt !== undefined ? patch.nextSlotAlarmAt : cur.nextSlotAlarmAt;
    const nextSlotId = patch.nextSlotId !== undefined ? patch.nextSlotId : cur.nextSlotId;
    this.ctx.storage.sql.exec(
      `UPDATE scheduler_meta
       SET enabled = ?, active_slot_json = ?, pending_accounts_text = ?, pending_asins_json = ?, history_json = ?, last_alert_at = ?, next_slot_alarm_at = ?, next_slot_id = ?, updated_at = ?
       WHERE id = 1`,
      enabled,
      activeSlotJson,
      pendingAccountsText,
      pendingAsinsJson,
      historyJson,
      lastAlertAt,
      nextSlotAlarmAt,
      nextSlotId,
      Date.now(),
    );
  }

  private isSlotInFlight(slot: ActiveSlotState | null): boolean {
    return Boolean(slot && (slot.phase === "waking" || slot.phase === "checking_stock" || slot.phase === "generating" || slot.phase === "publishing"));
  }

  /** Arms the single Durable Object alarm for the next peak IST post slot OR 9:00 PM IST daily ASIN prompt (0 Cron Triggers). */
  private async scheduleNextPeakAlarm(): Promise<void> {
    const meta = this.readMeta();
    if (!meta.enabled) {
      this.writeMeta({ nextSlotAlarmAt: 0, nextSlotId: null });
      if (!this.isSlotInFlight(meta.activeSlot)) {
        await this.ctx.storage.deleteAlarm().catch(() => {});
      }
      return;
    }
    if (this.isSlotInFlight(meta.activeSlot)) return;
    const { slot, nextWakeAt } = nextAlarmEventUtc();
    const wakeTs = Date.parse(nextWakeAt);
    this.writeMeta({ nextSlotAlarmAt: wakeTs, nextSlotId: slot.id });
    await this.ctx.storage.setAlarm(wakeTs);
  }

  /** Sends the daily 9:00 PM IST reminder without waking Lightning Studio. */
  private async runDailyPrepReminder(): Promise<{ sent: boolean; delivered: number; failed: number; reason?: string }> {
    const meta = this.readMeta();
    const count = meta.pendingAsins.length;
    const title = "Aureon: Add ASINs for Tomorrow";
    const body =
      count === 0
        ? "No ASINs queued yet for tomorrow. Tap to paste tomorrow's ASINs (and Pixii accounts if needed) before 10:30 AM IST."
        : `${count} ASIN(s) queued for tomorrow (${meta.pendingAsins.slice(0, 4).join(", ")}${count > 4 ? "…" : ""}). Tap to add more or update Pixii accounts.`;
    const push = await this.sendPhoneAlert(title, body, {
      force: true,
      priority: "high",
      path: "/app#restock",
      tag: "aureon-daily-prep",
    });
    this.pushHistory({
      at: new Date().toISOString(),
      slotId: DAILY_PREP_SLOT.id,
      label: DAILY_PREP_SLOT.label,
      trigger: "cron",
      status: "done",
      published: 0,
      failed: 0,
      summary: push.sent
        ? `Sent 9:00 PM IST prompt (${count} ASIN(s) queued) to ${push.delivered} device(s).`
        : `9:00 PM IST prompt fired (${count} ASIN(s) queued; push not delivered: ${push.reason || "no device subscribed"}).`,
      links: [],
    });
    this.upsertDailyReport({ prepDelta: 1 });
    return push;
  }

  private pushHistory(entry: SlotHistoryEntry): void {
    const cur = this.readMeta();
    this.writeMeta({ history: [entry, ...cur.history].slice(0, 20) });
  }

  private async getValidAccessToken(forceRefresh = false): Promise<string> {
    const session = this.readSession();
    if (!session) throw new Error("Lightning OAuth session not seeded yet — run link-lightning.ps1");
    const stillValid = !forceRefresh && session.access_expires_at - TOKEN_SAFETY_BUFFER_MS > Date.now();
    if (stillValid) return session.access_token;

    if (!this.refreshInFlight) {
      this.refreshInFlight = this.doRefresh(session).finally(() => {
        this.refreshInFlight = null;
      });
    }
    const refreshed = await this.refreshInFlight;
    return refreshed.access_token;
  }

  private async doRefresh(current: OAuthSessionRow): Promise<OAuthSessionRow> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: current.refresh_token,
      client_id: "lightning-cli",
    });

    const res = await fetch(`${this.apiBase()}/oidc/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const errText = (await res.text().catch(() => "")).slice(0, 240);
      throw new Error(`Lightning OAuth refresh failed (HTTP ${res.status}): ${errText || "re-link via link-lightning.ps1"}`);
    }

    const json = (await res.json()) as Record<string, unknown>;
    const accessToken = String(json.access_token ?? "").trim();
    const refreshToken = String(json.refresh_token ?? current.refresh_token).trim();
    if (!accessToken) throw new Error("Lightning OAuth refresh returned no access_token");

    const now = Date.now();
    const expiresInSec = Number(json.expires_in ?? 3600);
    const refreshExpiresInSec = Number(json.refresh_expires_in ?? 0);
    return this.writeSession({
      access_token: accessToken,
      refresh_token: refreshToken,
      access_expires_at: now + Math.max(60, expiresInSec) * 1000,
      refresh_expires_at: refreshExpiresInSec > 0 ? now + refreshExpiresInSec * 1000 : current.refresh_expires_at,
      updated_at: now,
    });
  }

  private studioPath(): string {
    const projectId = (this.env.LIGHTNING_PROJECT_ID ?? "").trim();
    const studioId = (this.env.LIGHTNING_STUDIO_ID ?? "").trim();
    if (!projectId || !studioId) throw new Error("LIGHTNING_PROJECT_ID or LIGHTNING_STUDIO_ID secret is missing");
    return `/v1/projects/${encodeURIComponent(projectId)}/cloudspaces/${encodeURIComponent(studioId)}`;
  }

  private async lightningFetch(pathSuffix: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getValidAccessToken(false);
    const run = (tok: string) =>
      fetch(`${this.apiBase()}${this.studioPath()}${pathSuffix}`, {
        ...init,
        headers: { ...(init.headers ?? {}), authorization: `Bearer ${tok}` },
        signal: AbortSignal.timeout(15_000),
      });

    let res = await run(token);
    if (res.status === 401) {
      const refreshed = await this.getValidAccessToken(true);
      res = await run(refreshed);
    }
    return res;
  }

  /** Calls the protected Aureon Studio API on Lightning with X-App-Pin + Origin (required by lightning-router). */
  private async studioApi<T = unknown>(
    path: string,
    options: { method?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
    const base = this.appUrl();
    const appPin = (this.env.APP_ACCESS_PIN ?? "").trim();
    if (!base || !appPin) {
      return { ok: false, status: 0, data: null, error: "APP_URL or APP_ACCESS_PIN missing on Worker" };
    }
    const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
    const headers: Record<string, string> = {
      "x-app-pin": appPin,
      origin: base,
      referer: `${base}/`,
      "user-agent": "aureon-studio-wake/1.0",
    };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(options.timeoutMs ?? 25_000),
      });
      const text = await res.text().catch(() => "");
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok) {
        const errMsg =
          (parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
            ? (parsed as { error: string }).error
            : text.slice(0, 220)) || `HTTP ${res.status}`;
        return { ok: false, status: res.status, data: parsed as T | null, error: errMsg };
      }
      return { ok: true, status: res.status, data: parsed as T };
    } catch (err) {
      return { ok: false, status: 0, data: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async getOrCreateVapidKeys(): Promise<VapidKeyPair> {
    const existing = this.ctx.storage.sql
      .exec<{ public_key: string; private_jwk: string }>("SELECT public_key, private_jwk FROM vapid_keys WHERE id = 1")
      .toArray()[0];
    if (existing?.public_key && existing?.private_jwk) {
      try {
        return { publicKeyB64u: existing.public_key, privateJwk: JSON.parse(existing.private_jwk) as JsonWebKey };
      } catch {
        // Regenerate if corrupt
      }
    }
    const generated = await generateVapidKeyPair();
    this.ctx.storage.sql.exec(
      `INSERT INTO vapid_keys (id, public_key, private_jwk, created_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         public_key = excluded.public_key,
         private_jwk = excluded.private_jwk,
         created_at = excluded.created_at`,
      generated.publicKeyB64u,
      JSON.stringify(generated.privateJwk),
      Date.now(),
    );
    return generated;
  }

  async getVapidPublicKey(): Promise<{ publicKey: string }> {
    const kp = await this.getOrCreateVapidKeys();
    return { publicKey: kp.publicKeyB64u };
  }

  async savePushSubscription(raw: unknown, userAgent?: string): Promise<{ ok: boolean; count: number }> {
    if (!raw || typeof raw !== "object") throw new Error("Invalid push subscription");
    const obj = raw as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
    const endpoint = String(obj.endpoint ?? "").trim();
    const p256dh = String(obj.keys?.p256dh ?? "").trim();
    const auth = String(obj.keys?.auth ?? "").trim();
    if (!endpoint.startsWith("https://") || !p256dh || !auth) {
      throw new Error("Push subscription requires https endpoint, p256dh, and auth keys");
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         created_at = excluded.created_at`,
      endpoint,
      p256dh,
      auth,
      (userAgent ?? "").slice(0, 180) || null,
      Date.now(),
    );
    const countRow = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM push_subscriptions").one();
    return { ok: true, count: countRow.c };
  }

  private listPushSubscriptions(): PushSubscriptionData[] {
    return this.ctx.storage.sql
      .exec<{ endpoint: string; p256dh: string; auth: string }>("SELECT endpoint, p256dh, auth FROM push_subscriptions")
      .toArray()
      .map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
  }

  private pruneHubData(nowMs = Date.now()): void {
    const cutoff = nowMs - HUB_RETENTION_MS;
    const cutoffDateIst = v1IstDate(nowMs - (V1_RETENTION_DAYS - 1) * 86_400_000);
    this.ctx.storage.sql.exec("DELETE FROM hub_alerts WHERE ts < ?", cutoff);
    this.ctx.storage.sql.exec("DELETE FROM hub_daily_reports WHERE ts < ?", cutoff);
    this.ctx.storage.sql.exec("DELETE FROM v1_alerts WHERE ts < ?", nowMs - V1_RETENTION_MS);
    this.ctx.storage.sql.exec("DELETE FROM v1_reports WHERE date_ist < ? OR ts < ?", cutoffDateIst, nowMs - V1_RETENTION_MS);
    const meta = this.readMeta();
    const freshHistory = meta.history.filter((h) => {
      const parsed = Date.parse(h.at);
      return !Number.isFinite(parsed) || parsed >= cutoff;
    });
    if (freshHistory.length !== meta.history.length) {
      this.writeMeta({ history: freshHistory });
    }
  }

  private getV1Cache<T>(key: string): { updatedAt: number; value: T } | null {
    const row = this.ctx.storage.sql
      .exec<{ updated_at: number; value_json: string }>("SELECT updated_at, value_json FROM v1_cache WHERE key = ?", key)
      .toArray()[0];
    if (!row?.value_json) return null;
    try {
      return { updatedAt: row.updated_at, value: JSON.parse(row.value_json) as T };
    } catch {
      return null;
    }
  }

  private setV1Cache(key: string, value: unknown, ts = Date.now()): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO v1_cache (key, updated_at, value_json) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at, value_json = excluded.value_json",
      key,
      ts,
      JSON.stringify(value),
    );
  }

  private recordV1Alert(input: {
    source?: string;
    kind?: V1AlertKind;
    title: string;
    body: string;
    url?: string | null;
    yt_url?: string | null;
    ig_url?: string | null;
  }): { id: number; ts: number; at: string; source: string; kind: V1AlertKind; title: string; body: string; url: string | null; yt_url: string | null; ig_url: string | null } {
    const ts = Date.now();
    this.pruneHubData(ts);
    const source = String(input.source || AUTOMATION_ID).trim().slice(0, 64) || AUTOMATION_ID;
    const kind = normalizeAlertKind(input.kind, `${input.title} ${input.body}`);
    const title = String(input.title || "Aureon Alert").trim().slice(0, 180);
    const body = String(input.body || "").trim().slice(0, 1200);
    const url = safeHttpsOrNull(input.url);
    const yt_url = safeHttpsOrNull(input.yt_url);
    const ig_url = safeHttpsOrNull(input.ig_url);
    this.ctx.storage.sql.exec(
      "INSERT INTO v1_alerts (ts, source, kind, title, body, url, yt_url, ig_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ts,
      source,
      kind,
      title,
      body,
      url,
      yt_url,
      ig_url,
    );
    const id = this.ctx.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    return { id, ts, at: new Date(ts).toISOString(), source, kind, title, body, url, yt_url, ig_url };
  }

  private recordV1Report(input: {
    ts?: number;
    app_id?: string;
    status: string;
    slot_id?: string | null;
    title?: string | null;
    summary?: string | null;
    error?: string | null;
    ig_url?: string | null;
    yt_url?: string | null;
    links?: string[];
    metrics?: Record<string, number | string | null>;
  }): void {
    const ts = input.ts ?? Date.now();
    const date_ist = v1IstDate(ts);
    this.pruneHubData(ts);
    this.ctx.storage.sql.exec(
      `INSERT INTO v1_reports (ts, date_ist, app_id, status, slot_id, title, summary, error, ig_url, yt_url, links_json, metrics_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ts,
      date_ist,
      input.app_id || AUTOMATION_ID,
      input.status,
      input.slot_id ?? null,
      input.title ?? null,
      input.summary ? input.summary.slice(0, 800) : null,
      input.error ? input.error.slice(0, 500) : null,
      safeHttpsOrNull(input.ig_url),
      safeHttpsOrNull(input.yt_url),
      JSON.stringify(input.links ?? []),
      JSON.stringify(input.metrics ?? {}),
    );
  }

  private buildV1RunningJob(slot: ActiveSlotState | null): V1RunningJob | null {
    if (!slot || !this.isSlotInFlight(slot)) return null;
    const elapsed_seconds = Math.max(0, Math.round((Date.now() - slot.startedAt) / 1000));
    const progressByPhase: Record<string, number> = {
      waking: 15,
      checking_stock: 30,
      generating: 55,
      publishing: 82,
    };
    const doneQ = slot.queue.filter((q) => q.status === "done").length;
    const totalQ = slot.queue.length;
    const progress =
      slot.phase === "publishing" && totalQ > 0
        ? Math.min(98, 70 + Math.round((doneQ / totalQ) * 28))
        : progressByPhase[slot.phase] ?? 25;
    return {
      phase: slot.phase,
      label: slot.label,
      progress,
      message: slot.lastMessage,
      elapsed_seconds,
    };
  }

  private async getV1AnalyticsSnapshot(forceSync = false): Promise<{ snapshot: V1AnalyticsSnapshot; synced: boolean; syncError: string | null }> {
    const cached = this.getV1Cache<V1AnalyticsSnapshot>("analytics_v1");
    if (!forceSync && cached && Date.now() - cached.updatedAt < ANALYTICS_CACHE_TTL_MS) {
      return { snapshot: cached.value, synced: false, syncError: cached.value.error };
    }
    const token = (this.env.META_ACCESS_TOKEN ?? "").trim();
    if (!token && cached) {
      return { snapshot: cached.value, synced: false, syncError: cached.value.error };
    }
    const snap = await fetchInstagramV1Analytics({
      token,
      graphVersion: (this.env.META_GRAPH_VERSION || "v23.0").trim(),
      targetUsername: this.targetIgUsername(),
    });
    if (!snap.error || !cached) {
      this.setV1Cache("analytics_v1", snap, snap.fetchedAtMs);
    }
    return { snapshot: snap.error && cached ? cached.value : snap, synced: true, syncError: snap.error };
  }

  private async syncV1StudioSnapshot(): Promise<{ appReady: boolean; synced: boolean; syncError: string | null }> {
    const health = await checkAppHealth(this.appUrl(), 2_200);
    if (!health.ok) return { appReady: false, synced: false, syncError: null };
    const inv = await this.fetchInventory();
    if (!inv) return { appReady: true, synced: false, syncError: "Studio inventory endpoint unavailable" };
    const cachedInv = {
      unpublishedCarousels: inv.unpublishedCarousels.length,
      unpublishedReels: inv.unpublishedReels.length,
      unusedAccounts: inv.unusedAccounts,
      cachedAsins: inv.cachedAsins.length,
    };
    this.setV1Cache("studio_snapshot", cachedInv);
    return { appReady: true, synced: true, syncError: null };
  }

  async v1IngestAlert(input: {
    source?: string;
    kind?: string;
    title?: string;
    body?: string;
    url?: string;
    yt_url?: string;
    ig_url?: string;
    send_push?: boolean;
  }): Promise<{ ok: boolean; alert: Record<string, string | number | null>; push: { sent: boolean; delivered: number; failed: number; reason?: string } | null }> {
    const title = String(input.title ?? "").trim();
    const body = String(input.body ?? "").trim();
    if (!title && !body) throw new Error("Alert requires title or body");
    const saved = this.recordV1Alert({
      source: input.source,
      kind: normalizeAlertKind(input.kind, `${title} ${body}`),
      title: title || "Automation Alert",
      body: body || title,
      url: input.url ?? input.ig_url ?? input.yt_url ?? null,
      yt_url: input.yt_url ?? null,
      ig_url: input.ig_url ?? null,
    });
    this.recordHubAlert(
      saved.kind === "error" ? "error" : saved.kind === "limit" ? "warn" : "info",
      saved.source,
      saved.title,
      saved.body,
      { url: saved.url, ig_url: saved.ig_url, yt_url: saved.yt_url },
    );
    let push: { sent: boolean; delivered: number; failed: number; reason?: string } | null = null;
    if (input.send_push !== false) {
      push = await this.dispatchWebPushOnly(saved.title, saved.body, {
        force: true,
        path: "/app#alerts",
        tag: `v1-${saved.source}`,
      });
    }
    return {
      ok: true,
      alert: {
        id: saved.id,
        ts: saved.ts,
        at: saved.at,
        source: saved.source,
        kind: saved.kind,
        title: saved.title,
        body: saved.body,
        url: saved.url,
        yt_url: saved.yt_url,
        ig_url: saved.ig_url,
      },
      push,
    };
  }

  private async dispatchWebPushOnly(
    title: string,
    message: string,
    options: { force?: boolean; workerBase?: string; path?: string; tag?: string } = {},
  ): Promise<{ sent: boolean; delivered: number; failed: number; reason?: string }> {
    const meta = this.readMeta();
    if (!options.force && Date.now() - meta.lastAlertAt < ALERT_COOLDOWN_MS) {
      return { sent: false, delivered: 0, failed: 0, reason: "cooldown" };
    }
    const subs = this.listPushSubscriptions();
    if (subs.length === 0) {
      return {
        sent: false,
        delivered: 0,
        failed: 0,
        reason: "No phone subscribed yet — open /app → Alerts → Enable Push Alerts.",
      };
    }
    const vapid = await this.getOrCreateVapidKeys();
    const base = (options.workerBase || DEFAULT_WORKER_BASE).replace(/\/+$/, "");
    const targetUrl = `${base}${options.path || "/app#restock"}`;
    let delivered = 0;
    let failed = 0;
    let lastErr = "";
    for (const sub of subs) {
      const res = await sendWebPush(sub, { title, body: message, url: targetUrl, tag: options.tag || "aureon-alert" }, vapid);
      if (res.ok) {
        delivered++;
      } else {
        failed++;
        lastErr = res.error || `HTTP ${res.status}`;
        if (res.expired) {
          this.ctx.storage.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ?", sub.endpoint);
        }
      }
    }
    if (delivered > 0 && !options.force) this.writeMeta({ lastAlertAt: Date.now() });
    return { sent: delivered > 0, delivered, failed, ...(delivered === 0 ? { reason: lastErr || "Push delivery failed" } : {}) };
  }

  async v1GetAlerts(limit = 50, appFilter: string | null = "all"): Promise<{
    ok: boolean;
    app: string;
    retentionDays: number;
    count: number;
    alerts: Array<{ id: number; ts: number; at: string; source: string; kind: string; title: string; body: string; url: string | null; yt_url: string | null; ig_url: string | null }>;
  }> {
    this.pruneHubData();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const appNorm = String(appFilter ?? "all").trim() || "all";
    const rows = appNorm.toLowerCase() === "all"
      ? this.ctx.storage.sql
          .exec<{ id: number; ts: number; source: string; kind: string; title: string; body: string; url: string | null; yt_url: string | null; ig_url: string | null }>(
            "SELECT id, ts, source, kind, title, body, url, yt_url, ig_url FROM v1_alerts ORDER BY ts DESC LIMIT ?",
            safeLimit,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<{ id: number; ts: number; source: string; kind: string; title: string; body: string; url: string | null; yt_url: string | null; ig_url: string | null }>(
            "SELECT id, ts, source, kind, title, body, url, yt_url, ig_url FROM v1_alerts WHERE source = ? ORDER BY ts DESC LIMIT ?",
            appNorm,
            safeLimit,
          )
          .toArray();
    const alerts = rows.map((r) => ({ ...r, at: new Date(r.ts).toISOString() }));
    return { ok: true, app: appNorm, retentionDays: V1_RETENTION_DAYS, count: alerts.length, alerts };
  }

  async v1GetReports(days = 7, appFilter: string | null = "all", sync = false): Promise<{
    ok: boolean;
    app: string;
    retentionDays: number;
    windowDates: string[];
    appReady: boolean;
    synced: boolean;
    syncError: string | null;
    lastSyncedMs: number;
    count: number;
    reports: Array<{
      id: number;
      ts: number;
      at: string;
      date_ist: string;
      app_id: string;
      status: string;
      slot_id: string | null;
      title: string | null;
      summary: string | null;
      error: string | null;
      ig_url: string | null;
      yt_url: string | null;
      links: string[];
      metrics: Record<string, number | string | null>;
    }>;
  }> {
    this.pruneHubData();
    const windowDates = istWindowDates(days);
    const appNorm = String(appFilter ?? "all").trim() || "all";
    let appReady = false;
    let synced = false;
    let syncError: string | null = null;
    if (sync) {
      const s = await this.syncV1StudioSnapshot();
      appReady = s.appReady;
      synced = s.synced;
      syncError = s.syncError;
    } else {
      appReady = (await checkAppHealth(this.appUrl(), 1_500)).ok;
    }
    const minDate = windowDates[0];
    const rows = matchesAutomationFilter(appNorm)
      ? this.ctx.storage.sql
          .exec<{
            id: number;
            ts: number;
            date_ist: string;
            app_id: string;
            status: string;
            slot_id: string | null;
            title: string | null;
            summary: string | null;
            error: string | null;
            ig_url: string | null;
            yt_url: string | null;
            links_json: string | null;
            metrics_json: string | null;
          }>("SELECT * FROM v1_reports WHERE date_ist >= ? ORDER BY ts DESC LIMIT 200", minDate)
          .toArray()
      : [];
    const reports = rows.map((r) => {
      let links: string[] = [];
      let metrics: Record<string, number | string | null> = {};
      try { if (r.links_json) links = JSON.parse(r.links_json) as string[]; } catch {}
      try { if (r.metrics_json) metrics = JSON.parse(r.metrics_json) as Record<string, number | string | null>; } catch {}
      return {
        id: r.id,
        ts: r.ts,
        at: new Date(r.ts).toISOString(),
        date_ist: r.date_ist,
        app_id: r.app_id,
        status: r.status,
        slot_id: r.slot_id,
        title: r.title,
        summary: r.summary,
        error: r.error,
        ig_url: r.ig_url,
        yt_url: r.yt_url,
        links,
        metrics,
      };
    });
    const lastSyncedMs = this.getV1Cache<unknown>("studio_snapshot")?.updatedAt ?? 0;
    return {
      ok: true,
      app: appNorm,
      retentionDays: V1_RETENTION_DAYS,
      windowDates,
      appReady,
      synced,
      syncError,
      lastSyncedMs,
      count: reports.length,
      reports,
    };
  }

  async v1GetAnalytics(days = 7, appFilter: string | null = "all", sync = false): Promise<Record<string, unknown>> {
    const windowDates = istWindowDates(days);
    const windowSet = new Set(windowDates);
    const appNorm = String(appFilter ?? "all").trim() || "all";
    if (!matchesAutomationFilter(appNorm)) {
      return {
        ok: true,
        app: appNorm,
        retentionDays: V1_RETENTION_DAYS,
        windowDates,
        totals: emptyV1Totals(),
        daily: emptyV1Daily(windowDates),
        topPosts: [],
        byAutomation: [],
      };
    }
    const { snapshot, synced, syncError } = await this.getV1AnalyticsSnapshot(sync);
    const daily = snapshot.daily.filter((d) => windowSet.has(d.date_ist));
    const topPosts = snapshot.topPosts.filter((p) => windowSet.has(p.date_ist));
    const totals = days === V1_RETENTION_DAYS
      ? snapshot.totals
      : (() => {
          const t = emptyV1Totals();
          for (const d of daily) {
            t.posts += d.posts;
            t.views += d.views;
            t.reach += d.reach;
            t.likes += d.likes;
            t.shares += d.shares;
            t.saved += d.saved;
          }
          for (const p of topPosts) {
            t.comments += p.comments;
            t.totalInteractions += p.totalInteractions;
          }
          t.engagementRate = t.reach > 0 ? Math.round((t.totalInteractions / t.reach) * 10000) / 100 : 0;
          return t;
        })();

    return {
      ok: true,
      app: appNorm,
      retentionDays: V1_RETENTION_DAYS,
      windowDates,
      synced,
      syncError,
      lastSyncedMs: snapshot.fetchedAtMs,
      totals,
      daily,
      topPosts,
      byAutomation: [
        {
          id: AUTOMATION_ID,
          name: `${AUTOMATION_NAME} (@${snapshot.username})`,
          followers: snapshot.followers,
          mediaCount: snapshot.mediaCount,
          totals,
        },
      ],
    };
  }

  async v1GetStatus(): Promise<Record<string, unknown>> {
    const meta = this.readMeta();
    const health = await checkAppHealth(this.appUrl(), 2_000);
    const studioStatus = health.ok
      ? { phase: "RUNNING", startupPercentage: 100 }
      : await this.getStatus().catch(() => ({ phase: "SLEEPING", startupPercentage: 0 }));
    const studioState = mapStudioState(health.ok, studioStatus.phase);
    const startupPercentage = health.ok
      ? 100
      : typeof studioStatus.startupPercentage === "number"
        ? Math.max(0, Math.min(99, Math.round(studioStatus.startupPercentage)))
        : studioState === "STARTING"
          ? 40
          : 0;
    const nextEv = nextAlarmEventUtc();
    const runningJob = this.buildV1RunningJob(meta.activeSlot);
    return {
      ok: true,
      appReady: health.ok,
      studioState,
      startupPhase: studioStatus.phase || studioState,
      startupPercentage,
      nextSlotLabel: nextEv.slot.label,
      jobs: runningJob ? [{ id: AUTOMATION_ID, ...runningJob }] : [],
    };
  }

  async v1GetHub(): Promise<Record<string, unknown>> {
    this.pruneHubData();
    const meta = this.readMeta();
    const todayIst = v1IstDate();
    const [statusData, reportsData, analyticsData, alertsData] = await Promise.all([
      this.v1GetStatus(),
      this.v1GetReports(7, "all", false),
      this.v1GetAnalytics(7, "all", false),
      this.v1GetAlerts(30, "all"),
    ]);
    const nextEv = nextAlarmEventUtc();
    const cachedInv = this.getV1Cache<{ unpublishedCarousels: number; unpublishedReels: number; unusedAccounts: number }>("studio_snapshot");
    const stockSummary = meta.activeSlot?.stockSummary ?? cachedInv?.value ?? { unpublishedCarousels: 0, unpublishedReels: 0, unusedAccounts: 0 };
    const queueReady = Math.min(stockSummary.unpublishedCarousels, Math.floor(stockSummary.unpublishedReels / 3)) + stockSummary.unpublishedReels;
    const igTodayIst = reportsData.reports
      .filter((r) => r.date_ist === todayIst)
      .reduce((sum, r) => sum + (Number(r.metrics?.published ?? 0) || (r.ig_url ? 1 : 0)), 0);
    const runningJob = this.buildV1RunningJob(meta.activeSlot);
    const lastSyncedAtMs = Math.max(
      Number(cachedInv?.updatedAt ?? 0),
      Number((analyticsData as { lastSyncedMs?: number }).lastSyncedMs ?? 0),
    );
    const analyticsTotals = (analyticsData as { totals: ReturnType<typeof emptyV1Totals> }).totals;

    const automation = {
      id: AUTOMATION_ID,
      name: `${AUTOMATION_NAME} (@${this.targetIgUsername()})`,
      enabled: meta.enabled,
      queueReady,
      postedToday: igTodayIst,
      ytTodayIst: 0,
      igTodayIst,
      isRunning: Boolean(runningJob),
      runningJob,
      pendingJob: meta.pendingAsins.length > 0 ? { kind: "queued_asins", count: meta.pendingAsins.length, asins: meta.pendingAsins } : null,
      ytLimit: 0,
      reportsCount7d: reportsData.count,
      analytics7d: analyticsTotals,
      lastSyncedAtMs,
    };

    return {
      ok: true,
      retentionDays: V1_RETENTION_DAYS,
      server: {
        studioState: statusData.studioState,
        appReady: statusData.appReady,
        startupPhase: statusData.startupPhase,
        startupPercentage: statusData.startupPercentage,
        nextSlotLabel: nextEv.slot.label,
        nextSlotWakeMs: Date.parse(nextEv.nextWakeAt),
      },
      automations: [automation],
      totals: {
        automations: 1,
        queueReady,
        postedToday: igTodayIst,
        ytTodayIst: 0,
        igTodayIst,
        reportsCount7d: reportsData.count,
        analytics7d: analyticsTotals,
      },
      alerts: alertsData.alerts,
    };
  }

  async v1UpdateSettings(patch: Record<string, unknown>): Promise<{ ok: boolean; settings: Record<string, unknown> }> {
    const existing = this.getV1Cache<Record<string, unknown>>("automation_settings")?.value ?? {};
    const next: Record<string, unknown> = { ...existing };
    for (const key of ["dailyPrepIst", "maxReelsPerSlot", "maxCarouselsPerSlot", "allowPartial"]) {
      if (patch[key] !== undefined) next[key] = patch[key];
    }
    this.setV1Cache("automation_settings", next);
    if (Array.isArray(patch.pendingAsins)) {
      const cleaned = extractAsinsFromText(patch.pendingAsins.join(" "));
      this.writeMeta({ pendingAsins: cleaned });
    }
    if (typeof patch.enabled === "boolean") {
      await this.setScheduleEnabled(patch.enabled);
    }
    return { ok: true, settings: next };
  }

  private getHubConfig(key: string): string {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM hub_config WHERE key = ?", key)
      .toArray()[0];
    return row?.value ?? "";
  }

  private setHubConfig(key: string, value: string): void {
    if (!value) {
      this.ctx.storage.sql.exec("DELETE FROM hub_config WHERE key = ?", key);
      return;
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO hub_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private async dispatchWebhook(event: Record<string, unknown>): Promise<boolean> {
    const url = this.getHubConfig("webhook_url").trim();
    if (!url || !url.startsWith("https://")) return false;
    const secret = this.getHubConfig("webhook_secret").trim();
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "aureon-hub-api/1.0" };
    if (secret) headers["x-hub-secret"] = secret;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(6_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private recordHubAlert(
    level: "info" | "warn" | "error",
    category: string,
    title: string,
    body: string,
    meta?: Record<string, unknown>,
  ): { id: number; ts: number; level: string; category: string; title: string; body: string; meta: Record<string, unknown> | null } {
    const ts = Date.now();
    this.pruneHubData(ts);
    const metaJson = meta ? JSON.stringify(meta) : null;
    this.ctx.storage.sql.exec(
      "INSERT INTO hub_alerts (ts, level, category, title, body, meta_json) VALUES (?, ?, ?, ?, ?, ?)",
      ts,
      level,
      category,
      title.slice(0, 180),
      body.slice(0, 1200),
      metaJson,
    );
    const lastId = this.ctx.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    this.upsertDailyReport({ alertsDelta: 1, ts });
    return { id: lastId, ts, level, category, title, body, meta: meta ?? null };
  }

  private readDailyReport(reportDate: string): HubDailyReportData {
    const row = this.ctx.storage.sql
      .exec<{ data_json: string }>("SELECT data_json FROM hub_daily_reports WHERE report_date = ?", reportDate)
      .toArray()[0];
    if (row?.data_json) {
      try {
        return JSON.parse(row.data_json) as HubDailyReportData;
      } catch {
        // Fall back to fresh object
      }
    }
    return {
      reportDateIst: reportDate,
      slotsRun: 0,
      published: 0,
      failed: 0,
      prepReminders: 0,
      alertsCount: 0,
      links: [],
      analyticsTotals: null,
      lastUpdatedAt: new Date().toISOString(),
    };
  }

  private upsertDailyReport(patch: {
    slotsDelta?: number;
    publishedDelta?: number;
    failedDelta?: number;
    prepDelta?: number;
    alertsDelta?: number;
    links?: string[];
    analyticsTotals?: HubAnalyticsPayload["totals"] | null;
    ts?: number;
  }): void {
    const nowMs = patch.ts ?? Date.now();
    const reportDate = istDateString(nowMs);
    const cur = this.readDailyReport(reportDate);
    const mergedLinks = patch.links?.length ? [...new Set([...cur.links, ...patch.links])].slice(0, 40) : cur.links;
    const next: HubDailyReportData = {
      reportDateIst: reportDate,
      slotsRun: cur.slotsRun + (patch.slotsDelta ?? 0),
      published: cur.published + (patch.publishedDelta ?? 0),
      failed: cur.failed + (patch.failedDelta ?? 0),
      prepReminders: cur.prepReminders + (patch.prepDelta ?? 0),
      alertsCount: cur.alertsCount + (patch.alertsDelta ?? 0),
      links: mergedLinks,
      analyticsTotals: patch.analyticsTotals ?? cur.analyticsTotals,
      lastUpdatedAt: new Date(nowMs).toISOString(),
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO hub_daily_reports (report_date, ts, data_json)
       VALUES (?, ?, ?)
       ON CONFLICT(report_date) DO UPDATE SET ts = excluded.ts, data_json = excluded.data_json`,
      reportDate,
      nowMs,
      JSON.stringify(next),
    );
    this.pruneHubData(nowMs);
  }

  async getHubAlerts(sinceMs = 0, limit = 50): Promise<{
    items: Array<{ id: number; at: string; ts: number; level: string; category: string; title: string; body: string; meta: string | null }>;
    retentionDays: number;
    cursorTs: number;
  }> {
    this.pruneHubData();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const rows = sinceMs > 0
      ? this.ctx.storage.sql
          .exec<HubAlertRow>("SELECT id, ts, level, category, title, body, meta_json FROM hub_alerts WHERE ts > ? ORDER BY ts DESC LIMIT ?", sinceMs, safeLimit)
          .toArray()
      : this.ctx.storage.sql
          .exec<HubAlertRow>("SELECT id, ts, level, category, title, body, meta_json FROM hub_alerts ORDER BY ts DESC LIMIT ?", safeLimit)
          .toArray();
    const items = rows.map((r) => ({
      id: r.id,
      at: new Date(r.ts).toISOString(),
      ts: r.ts,
      level: r.level,
      category: r.category,
      title: r.title,
      body: r.body,
      meta: r.meta_json,
    }));
    const cursorTs = rows.reduce((max, r) => Math.max(max, r.ts), sinceMs || 0);
    return { items, retentionDays: 7, cursorTs };
  }

  async getHubReports(): Promise<{ items: HubDailyReportData[]; retentionDays: number }> {
    this.pruneHubData();
    const rows = this.ctx.storage.sql
      .exec<{ data_json: string }>("SELECT data_json FROM hub_daily_reports ORDER BY report_date DESC LIMIT 7")
      .toArray();
    const items: HubDailyReportData[] = [];
    for (const r of rows) {
      try { items.push(JSON.parse(r.data_json) as HubDailyReportData); } catch {}
    }
    return { items, retentionDays: 7 };
  }

  async getHubAnalytics(forceRefresh = false): Promise<HubAnalyticsPayload> {
    const graphVersion = (this.env.META_GRAPH_VERSION || "v23.0").trim();
    const primaryUsername = this.targetIgUsername();
    const emptyTotals = { pages: 0, followers: 0, mediaCount: 0, reachDay: 0, profileViewsDay: 0, accountsEngagedDay: 0 };

    if (!forceRefresh) {
      const cachedRow = this.ctx.storage.sql
        .exec<{ fetched_at: number; payload_json: string }>("SELECT fetched_at, payload_json FROM analytics_cache WHERE id = 1")
        .toArray()[0];
      if (cachedRow && Date.now() - cachedRow.fetched_at < ANALYTICS_CACHE_TTL_MS) {
        try {
          const parsed = JSON.parse(cachedRow.payload_json) as HubAnalyticsPayload;
          return { ...parsed, cached: true };
        } catch {}
      }
    }

    const token = (this.env.META_ACCESS_TOKEN ?? "").trim();
    if (!token) {
      return {
        ok: false,
        configured: false,
        fetchedAt: null,
        cached: false,
        graphVersion,
        primaryUsername,
        totals: emptyTotals,
        pages: [],
        error: "META_ACCESS_TOKEN secret is not configured on this Worker.",
      };
    }

    const headers = { authorization: `Bearer ${token}` };
    try {
      const accRes = await fetch(
        `https://graph.facebook.com/${encodeURIComponent(graphVersion)}/me/accounts?fields=id,name,instagram_business_account{id,username,followers_count,follows_count,media_count}`,
        { headers, signal: AbortSignal.timeout(12_000) },
      );
      if (!accRes.ok) {
        const errText = (await accRes.text().catch(() => "")).slice(0, 200);
        return {
          ok: false,
          configured: true,
          fetchedAt: new Date().toISOString(),
          cached: false,
          graphVersion,
          primaryUsername,
          totals: emptyTotals,
          pages: [],
          error: `Meta /me/accounts HTTP ${accRes.status}: ${errText}`,
        };
      }
      const accJson = (await accRes.json()) as {
        data?: Array<{
          id?: string;
          name?: string;
          instagram_business_account?: {
            id?: string;
            username?: string;
            followers_count?: number;
            follows_count?: number;
            media_count?: number;
          };
        }>;
      };
      const pages: HubPageAnalytics[] = [];
      for (const p of accJson.data ?? []) {
        const ig = p.instagram_business_account;
        if (!ig?.id) continue;
        let reachDay: number | null = null;
        let profileViewsDay: number | null = null;
        let accountsEngagedDay: number | null = null;
        let pageErr: string | undefined;
        try {
          const insRes = await fetch(
            `https://graph.facebook.com/${encodeURIComponent(graphVersion)}/${encodeURIComponent(ig.id)}/insights?metric=reach,profile_views,accounts_engaged&metric_type=total_value&period=day`,
            { headers, signal: AbortSignal.timeout(10_000) },
          );
          if (insRes.ok) {
            const insJson = (await insRes.json()) as {
              data?: Array<{ name?: string; total_value?: { value?: number } }>;
            };
            for (const m of insJson.data ?? []) {
              const v = typeof m.total_value?.value === "number" ? m.total_value.value : null;
              if (m.name === "reach") reachDay = v;
              if (m.name === "profile_views") profileViewsDay = v;
              if (m.name === "accounts_engaged") accountsEngagedDay = v;
            }
          } else {
            pageErr = `insights HTTP ${insRes.status}`;
          }
        } catch (err) {
          pageErr = err instanceof Error ? err.message : String(err);
        }
        pages.push({
          pageId: String(p.id ?? ""),
          pageName: String(p.name ?? ""),
          igUserId: String(ig.id),
          username: String(ig.username ?? ""),
          followers: typeof ig.followers_count === "number" ? ig.followers_count : null,
          follows: typeof ig.follows_count === "number" ? ig.follows_count : null,
          mediaCount: typeof ig.media_count === "number" ? ig.media_count : null,
          reachDay,
          profileViewsDay,
          accountsEngagedDay,
          ...(pageErr ? { error: pageErr } : {}),
        });
      }

      const totals = pages.reduce(
        (acc, p) => ({
          pages: acc.pages + 1,
          followers: acc.followers + (p.followers ?? 0),
          mediaCount: acc.mediaCount + (p.mediaCount ?? 0),
          reachDay: acc.reachDay + (p.reachDay ?? 0),
          profileViewsDay: acc.profileViewsDay + (p.profileViewsDay ?? 0),
          accountsEngagedDay: acc.accountsEngagedDay + (p.accountsEngagedDay ?? 0),
        }),
        { ...emptyTotals },
      );

      const nowMs = Date.now();
      const payload: HubAnalyticsPayload = {
        ok: true,
        configured: true,
        fetchedAt: new Date(nowMs).toISOString(),
        cached: false,
        graphVersion,
        primaryUsername,
        totals,
        pages,
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO analytics_cache (id, fetched_at, payload_json)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET fetched_at = excluded.fetched_at, payload_json = excluded.payload_json`,
        nowMs,
        JSON.stringify(payload),
      );
      this.upsertDailyReport({ analyticsTotals: totals, ts: nowMs });
      return payload;
    } catch (err) {
      return {
        ok: false,
        configured: true,
        fetchedAt: new Date().toISOString(),
        cached: false,
        graphVersion,
        primaryUsername,
        totals: emptyTotals,
        pages: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async setHubWebhook(input: { url?: string; secret?: string }): Promise<{ ok: boolean; webhookConfigured: boolean; webhookUrl: string | null }> {
    const rawUrl = String(input.url ?? "").trim();
    if (rawUrl && !rawUrl.startsWith("https://")) {
      throw new Error("Webhook URL must start with https:// (or empty string to remove)");
    }
    this.setHubConfig("webhook_url", rawUrl);
    if (input.secret !== undefined) {
      this.setHubConfig("webhook_secret", String(input.secret ?? "").trim());
    }
    return {
      ok: true,
      webhookConfigured: Boolean(rawUrl),
      webhookUrl: rawUrl || null,
    };
  }

  async getHubSummary(): Promise<Record<string, unknown>> {
    this.pruneHubData();
    const appUrl = this.appUrl();
    const [health, schedule, analytics, alerts, reports] = await Promise.all([
      checkAppHealth(appUrl, 2_500),
      this.getScheduleSnapshot(),
      this.getHubAnalytics(false),
      this.getHubAlerts(0, 20),
      this.getHubReports(),
    ]);
    const studio = health.ok
      ? { ok: true, phase: "RUNNING", startupPercentage: 100 }
      : await this.getStatus().catch((err) => ({ ok: false, phase: "UNKNOWN", startupPercentage: null, error: String(err) }));
    const webhookUrl = this.getHubConfig("webhook_url").trim();
    return {
      ok: true,
      schemaVersion: "hub-v1",
      automation: {
        id: "aureon-content-studio",
        name: "Aureon Content Studio",
        handle: `@${this.targetIgUsername()}`,
        platform: "instagram",
        compute: "lightning-cpu-4",
        workerUrl: DEFAULT_WORKER_BASE,
        appUrl,
        productRadarUrl: `${appUrl}/product-research`,
      },
      studio: {
        awake: health.ok,
        healthStatus: health.status,
        phase: studio.phase,
        startupPercentage: studio.startupPercentage ?? null,
      },
      schedule: {
        enabled: schedule.enabled,
        alarmArmedAt: schedule.alarmArmedAt,
        dailyPrepIst: schedule.dailyPrepIst,
        slots: schedule.slots,
        nextSlot: schedule.nextSlot,
        nextAlarm: schedule.nextAlarm,
        activeSlot: schedule.activeSlot,
        pendingAsins: schedule.pendingAsins,
        pendingAccountsQueued: schedule.pendingAccountsQueued,
        history: schedule.history,
      },
      analytics,
      alerts,
      reports,
      notifications: {
        webPushDevices: schedule.pushSubscriptionCount,
        webhookConfigured: Boolean(webhookUrl),
        webhookUrl: webhookUrl || null,
      },
      retentionDays: 7,
      updatedAt: new Date().toISOString(),
    };
  }

  private async sendPhoneAlert(
    title: string,
    message: string,
    options: { force?: boolean; workerBase?: string; priority?: string; path?: string; tag?: string } = {},
  ): Promise<{ sent: boolean; delivered: number; failed: number; reason?: string }> {
    const level: "info" | "warn" | "error" =
      /fail|error|cooldown|timeout/i.test(`${title} ${message}`)
        ? "warn"
        : "info";
    const recorded = this.recordHubAlert(level, options.tag || "aureon-alert", title, message, {
      path: options.path || "/app#restock",
      priority: options.priority || "default",
    });
    const v1Kind = normalizeAlertKind(undefined, `${title} ${message}`);
    const v1Saved = this.recordV1Alert({
      source: AUTOMATION_ID,
      kind: v1Kind,
      title,
      body: message,
      url: `${DEFAULT_WORKER_BASE}${options.path || "/app#restock"}`,
    });
    void this.dispatchWebhook({
      event: "alert",
      automationId: AUTOMATION_ID,
      ...recorded,
    });
    void forwardAlertToCentralHub(
      (this.env.CENTRAL_HUB_URL || DEFAULT_CENTRAL_HUB_URL).trim(),
      (this.env.CENTRAL_HUB_KEY ?? "").trim(),
      {
        source: AUTOMATION_ID,
        kind: v1Saved.kind,
        title: v1Saved.title,
        body: v1Saved.body,
        url: v1Saved.url,
        send_push: true,
      },
    );

    const meta = this.readMeta();
    if (!options.force && Date.now() - meta.lastAlertAt < ALERT_COOLDOWN_MS) {
      return { sent: false, delivered: 0, failed: 0, reason: "cooldown" };
    }

    const subs = this.listPushSubscriptions();
    if (subs.length === 0) {
      return {
        sent: false,
        delivered: 0,
        failed: 0,
        reason: "No phone subscribed yet — open /app → Alerts → Enable Push Alerts.",
      };
    }

    const vapid = await this.getOrCreateVapidKeys();
    const base = (options.workerBase || DEFAULT_WORKER_BASE).replace(/\/+$/, "");
    const targetUrl = `${base}${options.path || "/app#restock"}`;
    let delivered = 0;
    let failed = 0;
    let lastErr = "";

    for (const sub of subs) {
      const res = await sendWebPush(
        sub,
        { title, body: message, url: targetUrl, tag: options.tag || "aureon-restock" },
        vapid,
      );
      if (res.ok) {
        delivered++;
      } else {
        failed++;
        lastErr = res.error || `HTTP ${res.status}`;
        if (res.expired) {
          this.ctx.storage.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ?", sub.endpoint);
        }
      }
    }

    if (delivered > 0 && !options.force) {
      this.writeMeta({ lastAlertAt: Date.now() });
    }
    return {
      sent: delivered > 0,
      delivered,
      failed,
      ...(delivered === 0 ? { reason: lastErr || "Push delivery failed" } : {}),
    };
  }

  async seedLogin(raw: unknown): Promise<{
    ok: boolean;
    hasSession: boolean;
    accessExpiresAt: string;
    refreshExpiresAt: string | null;
    studio: ParsedStudioStatus;
  }> {
    const parsed = extractOAuthPayload(raw);
    const saved = this.writeSession({
      access_token: parsed.accessToken,
      refresh_token: parsed.refreshToken,
      access_expires_at: parsed.accessExpiresAt,
      refresh_expires_at: parsed.refreshExpiresAt,
      updated_at: Date.now(),
    });
    const studio = await this.getStatus();
    if (!studio.ok) {
      throw new Error(`Saved login, but Studio read check failed: ${studio.error || `HTTP ${studio.rawStatusCode}`}`);
    }
    return {
      ok: true,
      hasSession: true,
      accessExpiresAt: new Date(saved.access_expires_at).toISOString(),
      refreshExpiresAt: saved.refresh_expires_at ? new Date(saved.refresh_expires_at).toISOString() : null,
      studio,
    };
  }

  async getStatus(): Promise<ParsedStudioStatus> {
    try {
      const res = await this.lightningFetch("/codestatus", { method: "GET" });
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 240);
        return { ok: false, phase: "ERROR", startupStages: null, startupPercentage: null, computeConfig: null, rawStatusCode: res.status, error: text || `HTTP ${res.status}` };
      }
      const data = await res.json().catch(() => ({}));
      return parseCodeStatus(data, res.status);
    } catch (err) {
      return { ok: false, phase: "ERROR", startupStages: null, startupPercentage: null, computeConfig: null, rawStatusCode: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async startStudio(): Promise<{ ok: boolean; alreadyRunning?: boolean; statusCode: number; detail?: string }> {
    const res = await this.lightningFetch("/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ computeConfig: { name: "cpu-4", spot: false } }),
    });
    if (res.ok) return { ok: true, statusCode: res.status };
    const text = (await res.text().catch(() => "")).slice(0, 240);
    if (res.status === 409 || /already (running|started|starting)/i.test(text)) {
      return { ok: true, alreadyRunning: true, statusCode: res.status, detail: text || "already running" };
    }
    return { ok: false, statusCode: res.status, detail: text || `HTTP ${res.status}` };
  }

  async getScheduleSnapshot(): Promise<{
    enabled: boolean;
    alarmArmedAt: string | null;
    dailyPrepIst: string;
    slots: PeakSlotDef[];
    nextSlot: { slot: PeakSlotDef; nextWakeAt: string };
    nextAlarm: { slot: PeakSlotDef; nextWakeAt: string };
    activeSlot: ActiveSlotState | null;
    pendingAccountsQueued: boolean;
    pendingAsins: string[];
    pushSubscriptionCount: number;
    history: SlotHistoryEntry[];
  }> {
    const cur = this.readMeta();
    if (cur.enabled && !this.isSlotInFlight(cur.activeSlot) && cur.nextSlotAlarmAt <= Date.now()) {
      await this.scheduleNextPeakAlarm();
    }
    const meta = this.readMeta();
    const pushCount = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM push_subscriptions").one().c;
    return {
      enabled: meta.enabled,
      alarmArmedAt: meta.nextSlotAlarmAt > 0 ? new Date(meta.nextSlotAlarmAt).toISOString() : null,
      dailyPrepIst: DAILY_PREP_SLOT.postIst,
      slots: PEAK_SLOTS,
      nextSlot: nextSlotRunUtc(),
      nextAlarm: nextAlarmEventUtc(),
      activeSlot: meta.activeSlot,
      pendingAccountsQueued: Boolean(meta.pendingAccountsText.trim()),
      pendingAsins: meta.pendingAsins,
      pushSubscriptionCount: pushCount,
      history: meta.history,
    };
  }

  async clearQueue(): Promise<{ ok: boolean; pendingAsins: string[]; pendingAccountsQueued: boolean }> {
    this.writeMeta({ pendingAccountsText: null, pendingAsins: [] });
    return { ok: true, pendingAsins: [], pendingAccountsQueued: false };
  }

  async resetState(): Promise<{ ok: boolean; cleared: string[]; preserved: string[]; alarmArmedAt: string | null }> {
    this.ctx.storage.sql.exec("DELETE FROM hub_alerts");
    this.ctx.storage.sql.exec("DELETE FROM hub_daily_reports");
    this.ctx.storage.sql.exec("DELETE FROM v1_alerts");
    this.ctx.storage.sql.exec("DELETE FROM v1_reports");
    this.writeMeta({
      activeSlot: null,
      pendingAccountsText: null,
      pendingAsins: [],
      history: [],
      lastAlertAt: 0,
      nextSlotAlarmAt: 0,
      nextSlotId: null,
    });
    await this.scheduleNextPeakAlarm();
    const m = this.readMeta();
    return {
      ok: true,
      cleared: ["active_slot", "pending_accounts", "pending_asins", "history", "last_alert_at", "hub_alerts", "hub_daily_reports", "v1_alerts", "v1_reports"],
      preserved: ["oauth_session", "vapid_keys", "push_subscriptions", "enabled", "hub_config"],
      alarmArmedAt: m.nextSlotAlarmAt > 0 ? new Date(m.nextSlotAlarmAt).toISOString() : null,
    };
  }

  async setScheduleEnabled(enabled: boolean): Promise<{ ok: boolean; enabled: boolean; alarmArmedAt: string | null }> {
    this.writeMeta({ enabled });
    await this.scheduleNextPeakAlarm();
    const m = this.readMeta();
    return { ok: true, enabled, alarmArmedAt: m.nextSlotAlarmAt > 0 ? new Date(m.nextSlotAlarmAt).toISOString() : null };
  }

  async sendTestAlert(workerBase?: string): Promise<{ sent: boolean; delivered: number; failed: number; reason?: string }> {
    return this.sendPhoneAlert(
      "Aureon Studio Alerts Connected",
      "You'll get an instant push here whenever Pixii accounts run low. Tap to open the Restock tab.",
      { force: true, workerBase, priority: "default", path: "/app#restock", tag: "aureon-test" },
    );
  }

  async startScheduledSlot(
    slotId: string,
    trigger: "cron" | "manual" | "restock",
    options: { allowPartial?: boolean } = {},
  ): Promise<{ ok: boolean; activeSlot: ActiveSlotState | null; skipped?: string }> {
    const meta = this.readMeta();
    if (trigger === "cron" && !meta.enabled) {
      return { ok: true, activeSlot: meta.activeSlot, skipped: "scheduler_disabled" };
    }
    const def = PEAK_SLOTS.find((s) => s.id === slotId) ?? PEAK_SLOTS[0];
    const now = Date.now();
    const slot: ActiveSlotState = {
      slotId: def.id,
      label: trigger === "manual" ? `${def.label} (Manual)` : trigger === "restock" ? `${def.label} (Restocked)` : def.label,
      trigger,
      phase: "waking",
      startedAt: now,
      updatedAt: now,
      wakeDeadlineAt: now + WAKE_TIMEOUT_MS,
      genStartedAt: null,
      genAsin: null,
      queue: [],
      lastMessage: "Waking Lightning Studio (cpu-4)…",
    };

    const health = await checkAppHealth(this.appUrl(), 2_500);
    if (health.ok) {
      slot.phase = "checking_stock";
      slot.wakeDeadlineAt = null;
      slot.lastMessage = "Studio awake — checking unpublished stock & Pixii accounts…";
      this.writeMeta({ activeSlot: slot });
      await this.advanceSlot(options.allowPartial === true);
      return { ok: true, activeSlot: this.readMeta().activeSlot };
    }

    this.writeMeta({ activeSlot: slot });
    const started = await this.startStudio().catch((err) => ({ ok: false, statusCode: 0, detail: String(err) }));
    if (!started.ok) {
      slot.phase = "error";
      slot.lastMessage = `Could not wake Studio: ${started.detail || started.statusCode}`;
      this.writeMeta({ activeSlot: slot });
        await this.finishSlot(slot, "error");
      await this.sendPhoneAlert("Aureon: Studio wake failed", slot.lastMessage, { priority: "high" });
      return { ok: false, activeSlot: slot };
    }

    await this.ctx.storage.setAlarm(Date.now() + 20_000);
    return { ok: true, activeSlot: slot };
  }

  async submitRestock(input: {
    accountsText?: string;
    asinsText?: string;
    postPartialNow?: boolean;
    queueOnly?: boolean;
  }): Promise<{ ok: boolean; queuedLocally: boolean; addedSummary: string; activeSlot: ActiveSlotState | null; pendingAsins: string[] }> {
    const meta = this.readMeta();
    const rawAccounts = (input.accountsText ?? "").trim();
    const newAsins = extractAsinsFromText(input.asinsText ?? "");
    const mergedAsins = [...new Set([...meta.pendingAsins, ...newAsins])];
    const combinedAccounts = rawAccounts
      ? [meta.pendingAccountsText.trim(), rawAccounts].filter(Boolean).join("\n")
      : meta.pendingAccountsText;

    this.writeMeta({ pendingAccountsText: combinedAccounts || null, pendingAsins: mergedAsins });

    if (input.queueOnly === true) {
      const parts: string[] = [];
      if (newAsins.length > 0) parts.push(`${newAsins.length} ASIN(s) added (${mergedAsins.length} total)`);
      if (rawAccounts) parts.push("Pixii accounts saved in queue");
      return {
        ok: true,
        queuedLocally: true,
        addedSummary: parts.length ? `Queued for tomorrow: ${parts.join(" · ")}. Will run automatically at 10:30 AM, 1:30 PM & 8:30 PM IST.` : "No new ASINs or accounts entered.",
        activeSlot: this.readMeta().activeSlot,
        pendingAsins: mergedAsins,
      };
    }

    let addedSummary = "";
    let queuedLocally = Boolean(rawAccounts);
    const health = await checkAppHealth(this.appUrl(), 2_500);
    if (health.ok && combinedAccounts.trim()) {
      const res = await this.studioApi<{ added?: unknown[]; updated?: unknown[]; skipped?: unknown[]; error?: string }>("/api/accounts", {
        body: { bulk: combinedAccounts },
      });
      if (res.ok) {
        this.writeMeta({ pendingAccountsText: null });
        queuedLocally = false;
        const addedCount = Array.isArray(res.data?.added) ? res.data!.added.length : 0;
        const updatedCount = Array.isArray(res.data?.updated) ? res.data!.updated.length : 0;
        addedSummary = `Synced to Studio: ${addedCount} added${updatedCount > 0 ? `, ${updatedCount} password updated` : ""}.`;
      } else {
        addedSummary = `Saved in Worker queue (Studio sync pending: ${res.error || res.status}).`;
      }
    } else if (rawAccounts) {
      addedSummary = "Saved in Worker queue — waking Studio to upload accounts & resume posting…";
    } else if (newAsins.length > 0) {
      addedSummary = `Queued ${newAsins.length} ASIN(s) for generation.`;
    }

    const active = this.readMeta().activeSlot;
    const slotId = active?.slotId || nextSlotRunUtc().slot.id;
    if (input.postPartialNow || rawAccounts || newAsins.length > 0 || active?.phase === "waiting_accounts") {
      await this.startScheduledSlot(slotId, "restock", { allowPartial: input.postPartialNow === true });
    }

    return {
      ok: true,
      queuedLocally,
      addedSummary: addedSummary || "Resumed slot check.",
      activeSlot: this.readMeta().activeSlot,
      pendingAsins: this.readMeta().pendingAsins,
    };
  }

  async alarm(): Promise<void> {
    const meta = this.readMeta();
    if (this.isSlotInFlight(meta.activeSlot)) {
      await this.advanceSlot(false);
      // If advanceSlot just completed/paused/errored, arm the next scheduled event alarm.
      await this.scheduleNextPeakAlarm();
      return;
    }
    if (meta.enabled && meta.nextSlotAlarmAt > 0 && Date.now() >= meta.nextSlotAlarmAt - 30_000) {
      const slotId = meta.nextSlotId || nextAlarmEventUtc().slot.id;
      this.writeMeta({ nextSlotAlarmAt: 0, nextSlotId: null });
      if (slotId === DAILY_PREP_SLOT.id) {
        await this.runDailyPrepReminder();
        await this.scheduleNextPeakAlarm();
        return;
      }
      await this.startScheduledSlot(slotId, "cron");
    }
    await this.scheduleNextPeakAlarm();
  }

  private async flushPendingAccounts(): Promise<boolean> {
    const meta = this.readMeta();
    const pending = meta.pendingAccountsText.trim();
    if (!pending) return true;
    const res = await this.studioApi("/api/accounts", { body: { bulk: pending } });
    if (res.ok) {
      this.writeMeta({ pendingAccountsText: null });
      return true;
    }
    return false;
  }

  private async fetchInventory(): Promise<StockInventory | null> {
    const [runsRes, stateRes, scrapesRes] = await Promise.all([
      this.studioApi<StudioRunRecord[]>("/api/results"),
      this.studioApi<{ accounts?: { accounts?: Array<{ enabled?: boolean; status?: string; canRun?: boolean }> } }>("/api/state"),
      this.studioApi<Array<{ asin?: string }>>("/api/scrapes"),
    ]);
    if (!runsRes.ok || !stateRes.ok) return null;
    return buildStockInventory(
      Array.isArray(runsRes.data) ? runsRes.data : [],
      stateRes.data ?? {},
      scrapesRes.ok && Array.isArray(scrapesRes.data) ? scrapesRes.data : [],
    );
  }

  private async publishOneQueueItem(item: SlotQueueItem): Promise<{ ok: boolean; permalink?: string | null; error?: string }> {
    const capRes = await this.studioApi<{ text?: string }>("/api/caption", {
      body: {
        asin: item.asin,
        runId: item.runId,
        mode: item.mode,
        count: item.mode === "reel" ? 1 : Math.max(1, item.files.length),
        useApify: false,
        targetUsername: this.targetIgUsername(),
      },
      timeoutMs: 45_000,
    });
    const fallbackCap =
      item.mode === "reel"
        ? `Check out this find on @${this.targetIgUsername()}! DM "link" or comment "link" to get the product link!\n\n#${this.targetIgUsername()} #amazonfinds #indiafinds`
        : `Swipe through this find on @${this.targetIgUsername()}! DM "link" or comment "link" to get the product link!\n\n#${this.targetIgUsername()} #amazonfinds #indiafinds`;
    const caption = capRes.ok && capRes.data?.text?.trim() ? capRes.data.text.trim() : fallbackCap;

    const pubRes = await this.studioApi<{ permalink?: string | null; error?: string }>("/api/instagram/publish", {
      body: {
        runId: item.runId,
        mode: item.mode,
        files: item.files,
        caption,
        platforms: ["instagram"],
        targetUsername: this.targetIgUsername(),
      },
      timeoutMs: 180_000,
    });

    if (!pubRes.ok) {
      return { ok: false, error: pubRes.error || `HTTP ${pubRes.status}` };
    }
    return { ok: true, permalink: pubRes.data?.permalink ?? null };
  }

  private async finishSlot(slot: ActiveSlotState, statusOverride?: SlotHistoryEntry["status"]): Promise<void> {
    const doneItems = slot.queue.filter((q) => q.status === "done");
    const failedItems = slot.queue.filter((q) => q.status === "error");
    const links = doneItems.map((q) => q.permalink).filter((x): x is string => Boolean(x));
    const finalStatus: SlotHistoryEntry["status"] =
      statusOverride ??
      (slot.phase === "waiting_accounts"
        ? "waiting_accounts"
        : doneItems.length > 0 && failedItems.length === 0
          ? "done"
          : doneItems.length > 0
            ? "partial"
            : "error");

    slot.updatedAt = Date.now();
    this.writeMeta({ activeSlot: slot });
    this.pushHistory({
      at: new Date().toISOString(),
      slotId: slot.slotId,
      label: slot.label,
      trigger: slot.trigger,
      status: finalStatus,
      published: doneItems.length,
      failed: failedItems.length,
      summary: slot.lastMessage,
      links,
    });
    this.upsertDailyReport({
      slotsDelta: 1,
      publishedDelta: doneItems.length,
      failedDelta: failedItems.length,
      links,
    });
    const firstIg = links.find((l) => l.includes("instagram.com")) ?? null;
    const firstErr = failedItems.find((q) => q.error)?.error ?? null;
    this.recordV1Report({
      app_id: AUTOMATION_ID,
      status: finalStatus,
      slot_id: slot.slotId,
      title: slot.label,
      summary: slot.lastMessage,
      error: firstErr,
      ig_url: firstIg,
      links,
      metrics: { published: doneItems.length, failed: failedItems.length },
    });
    if (doneItems.length > 0) {
      const v1Posted = this.recordV1Alert({
        source: AUTOMATION_ID,
        kind: "posted",
        title: `Aureon posted ${doneItems.length} item(s)`,
        body: slot.lastMessage,
        url: firstIg ?? `${DEFAULT_WORKER_BASE}/app`,
        ig_url: firstIg,
      });
      void this.dispatchWebPushOnly(v1Posted.title, v1Posted.body, {
        force: true,
        path: "/app#alerts",
        tag: "aureon-posted",
      });
      void forwardAlertToCentralHub(
        (this.env.CENTRAL_HUB_URL || DEFAULT_CENTRAL_HUB_URL).trim(),
        (this.env.CENTRAL_HUB_KEY ?? "").trim(),
        {
          source: AUTOMATION_ID,
          kind: "posted",
          title: v1Posted.title,
          body: v1Posted.body,
          url: v1Posted.url,
          ig_url: firstIg,
          send_push: true,
        },
      );
    } else if (finalStatus === "error" && failedItems.length > 0 && !slot.cooldownHit) {
      const v1Err = this.recordV1Alert({
        source: AUTOMATION_ID,
        kind: "error",
        title: `Aureon: ${slot.label} failed`,
        body: slot.lastMessage,
        url: `${DEFAULT_WORKER_BASE}/app#alerts`,
      });
      void this.dispatchWebPushOnly(v1Err.title, v1Err.body, {
        force: true,
        path: "/app#alerts",
        tag: "aureon-error",
      });
      void forwardAlertToCentralHub(
        (this.env.CENTRAL_HUB_URL || DEFAULT_CENTRAL_HUB_URL).trim(),
        (this.env.CENTRAL_HUB_KEY ?? "").trim(),
        {
          source: AUTOMATION_ID,
          kind: "error",
          title: v1Err.title,
          body: v1Err.body,
          url: v1Err.url,
          send_push: true,
        },
      );
    }
    void this.dispatchWebhook({
      event: "slot_finished",
      automationId: AUTOMATION_ID,
      slotId: slot.slotId,
      label: slot.label,
      status: finalStatus,
      published: doneItems.length,
      failed: failedItems.length,
      summary: slot.lastMessage,
      links,
      at: new Date().toISOString(),
    });
    await this.scheduleNextPeakAlarm();
  }

  private async advanceSlot(allowPartial = false): Promise<void> {
    const meta = this.readMeta();
    const slot = meta.activeSlot;
    if (!slot || slot.phase === "idle" || slot.phase === "done" || slot.phase === "error" || slot.phase === "waiting_accounts") {
      return;
    }

    const now = Date.now();

    if (slot.phase === "waking") {
      const health = await checkAppHealth(this.appUrl(), 3_000);
      if (health.ok) {
        slot.phase = "checking_stock";
        slot.wakeDeadlineAt = null;
        slot.lastMessage = "Studio awake — syncing accounts & checking stock…";
        slot.updatedAt = now;
        this.writeMeta({ activeSlot: slot });
      } else if (slot.wakeDeadlineAt && now >= slot.wakeDeadlineAt) {
        slot.phase = "error";
        slot.lastMessage = "Studio did not respond healthy within 10 minutes.";
        await this.finishSlot(slot, "error");
        await this.sendPhoneAlert("Aureon: Wake timeout", slot.lastMessage, { priority: "high" });
        return;
      } else {
        const st = await this.getStatus();
        slot.lastMessage = `Waking Studio (${st.phase}${typeof st.startupPercentage === "number" ? ` ${Math.round(st.startupPercentage)}%` : ""})…`;
        slot.updatedAt = now;
        this.writeMeta({ activeSlot: slot });
        await this.ctx.storage.setAlarm(now + 20_000);
        return;
      }
    }

    // Ensure pending accounts pasted from mobile are flushed into Lightning before checking stock.
    await this.flushPendingAccounts();

    if (slot.phase === "checking_stock") {
      const inv = await this.fetchInventory();
      if (!inv) {
        slot.phase = "error";
        slot.lastMessage = "Could not reach Studio APIs (check APP_ACCESS_PIN secret on wake-worker).";
        await this.finishSlot(slot, "error");
        await this.sendPhoneAlert("Aureon: Studio API error", slot.lastMessage, { priority: "high" });
        return;
      }
      slot.stockSummary = {
        unpublishedCarousels: inv.unpublishedCarousels.length,
        unpublishedReels: inv.unpublishedReels.length,
        unusedAccounts: inv.unusedAccounts,
      };

      const hasFullStock = inv.unpublishedCarousels.length >= SLOT_CAROUSELS_TARGET && inv.unpublishedReels.length >= SLOT_REELS_TARGET;
      const hasAnyStock = inv.unpublishedCarousels.length > 0 || inv.unpublishedReels.length > 0;

      if (hasFullStock || (allowPartial && hasAnyStock)) {
        slot.queue = buildPacedQueue(inv, now, allowPartial);
        slot.phase = "publishing";
        slot.lastMessage = `Scheduled ${slot.queue.length} spaced IG post(s) (6–8 min apart) to avoid Meta cooldown.`;
        slot.updatedAt = now;
        this.writeMeta({ activeSlot: slot });
      } else {
        // Pick an ASIN to generate if unused Pixii accounts are available.
        const queuedAsin = meta.pendingAsins[0] ?? null;
        const freshCachedAsin = inv.cachedAsins.find((a) => !inv.allRunAsins.has(a)) ?? inv.cachedAsins[0] ?? null;
        const nextAsin = queuedAsin || freshCachedAsin;

        if (inv.unusedAccounts > 0 && nextAsin) {
          const genRes = await this.studioApi("/api/run", {
            body: {
              items: [nextAsin],
              concurrency: 1,
              autoVerify: true,
              galleryImageCount: 0,
              videoFormats: ["Talking UGC", "Talking UGC", "Listing Video"],
              reelCtaOverlayEnabled: true,
              reelCtaOverlayText: 'Comment "DM" for Link',
              targetUsername: this.targetIgUsername(),
            },
          });
          if (genRes.ok) {
            if (queuedAsin) {
              this.writeMeta({ pendingAsins: meta.pendingAsins.slice(1) });
            }
            slot.phase = "generating";
            slot.genStartedAt = now;
            slot.genAsin = nextAsin;
            slot.lastMessage = `Low stock (${inv.unpublishedCarousels.length} carousel, ${inv.unpublishedReels.length} reel) — generating ${nextAsin} (default images + 3 Hindi Reels)…`;
            slot.updatedAt = now;
            this.writeMeta({ activeSlot: slot });
            await this.ctx.storage.setAlarm(now + 30_000);
            return;
          }
          slot.lastMessage = `Could not start generation for ${nextAsin}: ${genRes.error || genRes.status}`;
        }

        // No unused Pixii accounts (or no ASIN queued) -> pause & notify user's phone!
        slot.phase = "waiting_accounts";
        slot.lastMessage = `Need Pixii accounts for ${slot.label}: have ${inv.unpublishedCarousels.length}/${SLOT_CAROUSELS_TARGET} carousel, ${inv.unpublishedReels.length}/${SLOT_REELS_TARGET} reels, ${inv.unusedAccounts} unused account(s).`;
        await this.finishSlot(slot, "waiting_accounts");
        await this.sendPhoneAlert(
          "Aureon: Give Pixii accounts",
          `${slot.label} is short on stock (${inv.unpublishedCarousels.length} carousel / ${inv.unpublishedReels.length} reel ready, ${inv.unusedAccounts} unused Pixii account). Tap to paste accounts from your phone and resume posting!`,
          { priority: "high" },
        );
        return;
      }
    }

    if (slot.phase === "generating") {
      const stateRes = await this.studioApi<{ running?: boolean; jobs?: Array<{ asin?: string; phase?: string; error?: string; note?: string }> }>("/api/state");
      if (!stateRes.ok) {
        const retries = Number(slot.wakeRetries ?? 0);
        const transientSleep = stateRes.status === 503 || stateRes.status === 502 || stateRes.status === 0;
        if (transientSleep && retries < 2) {
          slot.wakeRetries = retries + 1;
          slot.phase = "waking";
          slot.wakeDeadlineAt = now + WAKE_TIMEOUT_MS;
          slot.lastMessage = `Studio slept or disconnected during generation (attempt ${slot.wakeRetries}/2) — re-waking Lightning & resuming…`;
          slot.updatedAt = now;
          this.writeMeta({ activeSlot: slot });
          await this.startStudio().catch(() => {});
          await this.ctx.storage.setAlarm(now + 20_000);
          return;
        }
        slot.phase = "error";
        slot.lastMessage = `Lost connection while generating ${slot.genAsin}: ${stateRes.error || stateRes.status}`;
        await this.finishSlot(slot, "error");
        await this.sendPhoneAlert("Aureon: Generation error", slot.lastMessage, { priority: "high" });
        return;
      }
      if (slot.wakeRetries) slot.wakeRetries = 0;
      if (stateRes.data?.running) {
        if (slot.genStartedAt && now - slot.genStartedAt > GENERATE_TIMEOUT_MS) {
          slot.phase = "checking_stock";
          slot.lastMessage = `Generation timed out for ${slot.genAsin} — checking whatever assets were saved…`;
          slot.updatedAt = now;
          this.writeMeta({ activeSlot: slot });
        } else {
          const activeJob = (stateRes.data.jobs ?? []).find((j) => j.phase === "running");
          slot.lastMessage = `Generating ${slot.genAsin || "listing"}: ${activeJob?.note || "working…"}`;
          slot.updatedAt = now;
          this.writeMeta({ activeSlot: slot });
          await this.ctx.storage.setAlarm(now + 30_000);
          return;
        }
      } else {
        // Generation finished -> re-evaluate stock & continue publishing!
        slot.phase = "checking_stock";
        slot.genStartedAt = null;
        slot.lastMessage = `Finished generating ${slot.genAsin || "listing"} — checking ready stock…`;
        slot.updatedAt = now;
        this.writeMeta({ activeSlot: slot });
        // Recurse once via allowPartial=true if we ran out of credits on a 3rd reel so ready media still posts.
        await this.advanceSlot(true);
        return;
      }
    }

    if (slot.phase === "publishing") {
      const nextDue = slot.queue.find((q) => q.status === "pending");
      if (!nextDue) {
        const doneCount = slot.queue.filter((q) => q.status === "done").length;
        const failCount = slot.queue.filter((q) => q.status === "error").length;
        slot.phase = "done";
        slot.lastMessage = `Slot complete: ${doneCount} published${failCount > 0 ? `, ${failCount} failed` : ""}. Studio will auto-sleep after idle.`;
        await this.finishSlot(slot);
        return;
      }

      if (nextDue.dueAt > now + 2_000) {
        slot.lastMessage = `Next post (${nextDue.mode} · ${nextDue.asin}) scheduled at ${new Date(nextDue.dueAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST.`;
        slot.updatedAt = now;
        this.writeMeta({ activeSlot: slot });
        await this.ctx.storage.setAlarm(nextDue.dueAt);
        return;
      }

      nextDue.status = "publishing";
      slot.lastMessage = `Publishing ${nextDue.mode} (${nextDue.asin}) to @${this.targetIgUsername()}…`;
      slot.updatedAt = now;
      this.writeMeta({ activeSlot: slot });

      const pub = await this.publishOneQueueItem(nextDue);
      if (pub.ok) {
        nextDue.status = "done";
        nextDue.permalink = pub.permalink ?? null;
        slot.lastMessage = `Published ${nextDue.mode} (${nextDue.asin})${pub.permalink ? ` → ${pub.permalink}` : ""}`;
      } else {
        nextDue.status = "error";
        nextDue.error = pub.error || "Publish failed";
        slot.lastMessage = `Failed ${nextDue.mode} (${nextDue.asin}): ${nextDue.error}`;
        if (isMetaCooldownError(nextDue.error)) {
          slot.cooldownHit = true;
          for (const rem of slot.queue) {
            if (rem.status === "pending") rem.status = "skipped";
          }
          slot.phase = "error";
          slot.lastMessage = `Paused slot due to Meta cooldown (2207051): ${nextDue.error}`;
          await this.finishSlot(slot, "partial");
          await this.sendPhoneAlert("Aureon: Instagram cooldown", slot.lastMessage, { priority: "high" });
          return;
        }
      }

      slot.updatedAt = Date.now();
      this.writeMeta({ activeSlot: slot });

      const remaining = slot.queue.find((q) => q.status === "pending");
      if (!remaining) {
        const doneCount = slot.queue.filter((q) => q.status === "done").length;
        const failCount = slot.queue.filter((q) => q.status === "error").length;
        slot.phase = "done";
        slot.lastMessage = `Slot complete: ${doneCount} published${failCount > 0 ? `, ${failCount} failed` : ""}. Studio will auto-sleep after idle.`;
        await this.finishSlot(slot);
        return;
      }

      await this.ctx.storage.setAlarm(Math.max(Date.now() + 5_000, remaining.dueAt));
    }
  }
}

function renderPinPage(nextPath = "/", error = ""): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#0b1220" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <link rel="apple-touch-icon" href="/icon.svg" />
  <title>Aureon Studio</title>
  <style>
    body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b1220; color:#f8fafc; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:20px; }
    .card { width:100%; max-width:360px; background:#111c31; border:1px solid #243350; border-radius:16px; padding:26px 22px; box-shadow:0 20px 60px rgba(0,0,0,.5); }
    h1 { margin:0 0 6px; font-size:20px; }
    p { margin:0 0 18px; color:#94a3b8; font-size:13.5px; line-height:1.45; }
    input { width:100%; box-sizing:border-box; padding:11px 13px; border-radius:10px; border:1px solid #334155; background:#0b1220; color:#fff; font-size:15px; }
    button { margin-top:12px; width:100%; padding:11px; border:0; border-radius:10px; background:#3b82f6; color:#fff; font-weight:600; font-size:14.5px; cursor:pointer; }
    .err { margin-bottom:12px; padding:8px 10px; border-radius:8px; background:rgba(239,68,68,.15); color:#fca5a5; font-size:13px; }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/api/wake-login">
    <h1>Aureon Studio</h1>
    <p>Enter your Wake PIN to wake the Studio or manage the 3×/day Instagram schedule &amp; Pixii restock queue.</p>
    ${error ? `<div class="err">${esc(error)}</div>` : ""}
    <input type="hidden" name="next" value="${esc(nextPath)}" />
    <input type="password" name="pin" placeholder="Wake PIN" autofocus required />
    <button type="submit">Unlock</button>
  </form>
</body>
</html>`;
}

function renderWakeProgressPage(appUrl: string): string {
  const safeUrl = JSON.stringify(appUrl);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Waking Aureon Studio…</title>
  <style>
    body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b1220; color:#f8fafc; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:20px; }
    .card { width:100%; max-width:420px; background:#111c31; border:1px solid #243350; border-radius:16px; padding:28px 24px; box-shadow:0 20px 60px rgba(0,0,0,.5); }
    h1 { margin:0 0 8px; font-size:20px; }
    p { margin:0 0 14px; color:#94a3b8; font-size:13.5px; line-height:1.45; }
    .bar { height:8px; border-radius:999px; background:#1e293b; overflow:hidden; margin:16px 0 10px; }
    .fill { height:100%; width:12%; background:linear-gradient(90deg,#3b82f6,#38bdf8); transition:width .4s ease; }
    .meta { font-size:12.5px; color:#cbd5e1; display:flex; justify-content:space-between; }
    .err { margin-top:12px; color:#fca5a5; font-size:13px; }
    .link { display:inline-block; margin-top:16px; color:#60a5fa; font-size:13px; text-decoration:none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Waking Aureon Studio…</h1>
    <p id="msg">Starting your free Lightning CPU Studio (cpu-4). This tab will redirect automatically once ready (~2–3.5 min).</p>
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div class="meta"><span id="phase">STARTING</span><span id="pct">12%</span></div>
    <div class="err" id="err" hidden></div>
    <a class="link" href="/app">Open Mobile App (Schedule &amp; Restock) →</a>
  </div>
  <script>
    const APP_URL = ${safeUrl};
    let woke = false;
    async function triggerWake() {
      if (woke) return;
      woke = true;
      try {
        const res = await fetch('/api/wake', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          document.getElementById('err').hidden = false;
          document.getElementById('err').textContent = data.error || data.detail || 'Wake failed';
        }
      } catch (e) {
        document.getElementById('err').hidden = false;
        document.getElementById('err').textContent = String(e);
      }
    }
    async function poll() {
      try {
        const res = await fetch('/api/status', { cache: 'no-store' });
        const data = await res.json();
        if (data.appHealthy) {
          document.getElementById('phase').textContent = 'READY';
          document.getElementById('pct').textContent = '100%';
          document.getElementById('fill').style.width = '100%';
          location.replace(APP_URL);
          return;
        }
        const phase = data.studio?.phase || 'STARTING';
        const pct = typeof data.studio?.startupPercentage === 'number'
          ? Math.max(12, Math.min(95, Math.round(data.studio.startupPercentage)))
          : phase === 'RUNNING' ? 88 : phase === 'PENDING' ? 35 : 15;
        document.getElementById('phase').textContent = phase;
        document.getElementById('pct').textContent = pct + '%';
        document.getElementById('fill').style.width = pct + '%';
        if (data.studio?.error) {
          document.getElementById('err').hidden = false;
          document.getElementById('err').textContent = data.studio.error;
        }
        if (phase === 'STOPPED' || phase === 'SLEEPING') {
          woke = false;
          void triggerWake();
        }
      } catch {}
      setTimeout(poll, 3000);
    }
    triggerWake().then(poll);
  </script>
</body>
</html>`;
}

function renderRestockPage(appUrl: string): string {
  const safeAppUrl = JSON.stringify(appUrl);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Aureon Schedule &amp; Restock</title>
  <style>
    :root { --bg:#0b1220; --card:#111c31; --line:#243350; --text:#f8fafc; --muted:#94a3b8; --accent:#3b82f6; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:16px; }
    .wrap { max-width:560px; margin:0 auto; display:grid; gap:14px; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:18px; }
    h1 { margin:0 0 4px; font-size:20px; }
    h2 { margin:0 0 10px; font-size:15px; }
    p, .muted { color:var(--muted); font-size:13px; margin:4px 0; line-height:1.45; }
    .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; justify-content:space-between; }
    .pill { display:inline-block; padding:3px 9px; border-radius:999px; font-size:12px; font-weight:600; background:#1e293b; color:#cbd5e1; }
    .pill.ok { background:rgba(34,197,94,.16); color:#4ade80; }
    .pill.warn { background:rgba(245,158,11,.16); color:#fbbf24; }
    .pill.err { background:rgba(239,68,68,.16); color:#f87171; }
    textarea, input { width:100%; border-radius:10px; border:1px solid #334155; background:#0b1220; color:#fff; padding:10px 12px; font:inherit; font-size:13.5px; }
    textarea { min-height:110px; resize:vertical; margin-top:6px; }
    .btn { border:0; border-radius:10px; padding:10px 14px; font-weight:600; font-size:13.5px; cursor:pointer; background:#1e293b; color:#fff; text-decoration:none; display:inline-block; }
    .btn.primary { background:var(--accent); }
    .btn.small { padding:7px 11px; font-size:12.5px; }
    .slots { display:grid; gap:6px; margin-top:8px; }
    .slot { display:flex; justify-content:space-between; padding:8px 10px; border-radius:10px; background:#0b1220; border:1px solid var(--line); font-size:13px; }
    .msg { font-size:13px; margin-top:8px; color:#cbd5e1; }
    .qitem { padding:6px 10px; border-radius:8px; background:#0b1220; border:1px solid var(--line); font-size:12.5px; display:flex; justify-content:space-between; gap:8px; }
    a { color:#60a5fa; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="row">
        <div>
          <h1>Aureon Auto-Post &amp; Restock</h1>
          <p class="muted">Instagram only · 3 Reels + 1 Carousel per slot (spaced 6–8m apart)</p>
        </div>
        <a class="btn small" id="openStudio" href="#">Open Studio</a>
      </div>
      <div class="row" style="margin-top:10px;">
        <span class="pill" id="schedBadge">Loading…</span>
        <div class="row">
          <button class="btn small" id="toggleBtn" type="button">Toggle</button>
          <button class="btn small primary" id="runNowBtn" type="button">Run slot now</button>
        </div>
      </div>
      <p id="nextInfo" style="margin-top:8px;"></p>
    </div>

    <div class="card">
      <h2>Add Pixii Accounts (Phone Restock)</h2>
      <p>Paste <code>email:password</code> lines (or emails + <code>all these accounts with same pass : ...</code>). If Studio is sleeping, this wakes it, uploads accounts, generates missing content, and resumes posting automatically.</p>
      <textarea id="accBox" placeholder="user1@domain.com:Pass123&#10;user2@domain.com:Pass123&#10;all these accounts with same pass : MyPass123"></textarea>
      <input id="asinBox" type="text" placeholder="Optional ASINs to queue (e.g. B0HM9MTP19 B0HQ1BM77L)" style="margin-top:8px;" />
      <div class="row" style="margin-top:10px; justify-content:flex-start;">
        <button class="btn primary" id="restockBtn" type="button">Save &amp; Resume Posting</button>
        <button class="btn" id="partialBtn" type="button">Post ready stock now</button>
      </div>
      <div class="msg" id="restockMsg"></div>
    </div>

    <div class="card">
      <div class="row">
        <h2>Current Slot Status</h2>
        <span class="pill" id="phaseBadge">idle</span>
      </div>
      <p id="activeMsg">No active slot right now.</p>
      <div class="slots" id="queueList"></div>
    </div>

    <div class="card">
      <h2>Peak IST Schedule &amp; Phone Alerts</h2>
      <div class="slots" id="slotList"></div>
      <div class="row" style="margin-top:10px; justify-content:flex-start;">
        <button class="btn small" id="testAlertBtn" type="button">Send test phone alert</button>
        <a class="btn small" id="ntfyLink" href="#" target="_blank" rel="noopener" hidden>Open ntfy.sh topic</a>
      </div>
      <p class="msg" id="alertMsg"></p>
    </div>

    <div class="card">
      <h2>Recent Slot History</h2>
      <div class="slots" id="histList"><p class="muted">No runs recorded yet.</p></div>
    </div>
  </div>
  <script>
    const APP_URL = ${safeAppUrl};
    document.getElementById('openStudio').href = APP_URL;
    let enabled = true;

    async function load() {
      const res = await fetch('/api/schedule', { cache: 'no-store' });
      if (res.status === 401) { location.href = '/?next=/restock'; return; }
      const d = await res.json();
      enabled = Boolean(d.enabled);
      const sb = document.getElementById('schedBadge');
      sb.textContent = enabled ? 'Scheduler ON' : 'Scheduler OFF';
      sb.className = 'pill ' + (enabled ? 'ok' : 'warn');
      document.getElementById('toggleBtn').textContent = enabled ? 'Pause' : 'Enable';
      const nextDt = new Date(d.nextSlot.nextWakeAt);
      document.getElementById('nextInfo').textContent =
        'Next: ' + d.nextSlot.slot.label + ' — wakes ' + nextDt.toLocaleTimeString('en-IN', { timeZone:'Asia/Kolkata', hour:'2-digit', minute:'2-digit' }) + ' IST (posts ' + d.nextSlot.slot.postIst + ')' +
        (d.pendingAccountsQueued ? ' · ⏳ accounts queued for sync' : '');

      const sl = document.getElementById('slotList');
      sl.textContent = '';
      for (const s of d.slots || []) {
        const div = document.createElement('div');
        div.className = 'slot';
        const left = document.createElement('span');
        const strong = document.createElement('strong');
        strong.textContent = s.label;
        left.appendChild(strong);
        const right = document.createElement('span');
        right.textContent = s.postIst + ' (wake ' + s.wakeIst + ')';
        div.append(left, right);
        sl.appendChild(div);
      }

      const ntfy = document.getElementById('ntfyLink');
      if (d.ntfySubscribeUrl) { ntfy.href = d.ntfySubscribeUrl; ntfy.hidden = false; }

      const a = d.activeSlot;
      const pb = document.getElementById('phaseBadge');
      pb.textContent = a ? a.phase : 'idle';
      pb.className = 'pill ' + (a?.phase === 'done' ? 'ok' : a?.phase === 'waiting_accounts' ? 'warn' : a?.phase === 'error' ? 'err' : '');
      document.getElementById('activeMsg').textContent = a ? a.lastMessage : 'Idle — waiting for the next peak IST slot.';

      const ql = document.getElementById('queueList');
      ql.textContent = '';
      for (const q of a?.queue || []) {
        const row = document.createElement('div');
        row.className = 'qitem';
        const left = document.createElement('span');
        left.textContent = q.mode.toUpperCase() + ' · ' + q.asin;
        const right = document.createElement('span');
        if (q.permalink) {
          const link = document.createElement('a');
          link.href = q.permalink; link.target = '_blank'; link.rel = 'noopener';
          link.textContent = 'LIVE ↗';
          right.appendChild(link);
        } else {
          right.textContent = q.status + (q.error ? ': ' + q.error.slice(0, 40) : '');
        }
        row.append(left, right);
        ql.appendChild(row);
      }

      const hl = document.getElementById('histList');
      hl.textContent = '';
      if (!d.history?.length) {
        hl.innerHTML = '<p class="muted">No slot runs recorded yet.</p>';
      } else {
        for (const h of d.history.slice(0, 8)) {
          const div = document.createElement('div');
          div.className = 'qitem';
          const when = new Date(h.at).toLocaleString('en-IN', { timeZone:'Asia/Kolkata', day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' });
          const left = document.createElement('span');
          const strong = document.createElement('strong');
          strong.textContent = h.label;
          const br = document.createElement('br');
          const sum = document.createElement('span');
          sum.className = 'muted';
          sum.textContent = String(h.summary || '').slice(0, 90);
          left.append(strong, br, sum);
          const right = document.createElement('span');
          right.style.whiteSpace = 'nowrap';
          right.textContent = h.status + ' · ' + when;
          div.append(left, right);
          hl.appendChild(div);
        }
      }
    }

    document.getElementById('toggleBtn').onclick = async () => {
      await fetch('/api/schedule/toggle', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ enabled: !enabled }) });
      await load();
    };
    document.getElementById('runNowBtn').onclick = async () => {
      const res = await fetch('/api/schedule/run-now', { method:'POST', headers:{'content-type':'application/json'}, body: '{}' });
      const d = await res.json();
      document.getElementById('restockMsg').textContent = d.activeSlot?.lastMessage || 'Triggered!';
      await load();
    };
    document.getElementById('restockBtn').onclick = async () => {
      const btn = document.getElementById('restockBtn');
      btn.disabled = true;
      document.getElementById('restockMsg').textContent = 'Saving accounts & resuming pipeline…';
      try {
        const res = await fetch('/api/restock', {
          method:'POST',
          headers:{'content-type':'application/json'},
          body: JSON.stringify({
            accountsText: document.getElementById('accBox').value,
            asinsText: document.getElementById('asinBox').value,
          }),
        });
        const d = await res.json();
        document.getElementById('restockMsg').textContent = d.addedSummary || 'Done!';
        if (res.ok) {
          document.getElementById('accBox').value = '';
          document.getElementById('asinBox').value = '';
        }
      } finally {
        btn.disabled = false;
        await load();
      }
    };
    document.getElementById('partialBtn').onclick = async () => {
      const res = await fetch('/api/restock', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ postPartialNow: true }) });
      const d = await res.json();
      document.getElementById('restockMsg').textContent = d.activeSlot?.lastMessage || d.addedSummary || 'Started!';
      await load();
    };
    document.getElementById('testAlertBtn').onclick = async () => {
      const res = await fetch('/api/schedule/test-alert', { method:'POST' });
      const d = await res.json();
      document.getElementById('alertMsg').textContent = d.sent ? 'Test alert sent to your phone!' : ('Failed: ' + (d.reason || 'unknown'));
    };
    load();
    setInterval(load, 8000);
  </script>
</body>
</html>`;
}

function sanitizeNext(raw: string | null): string {
  const s = String(raw ?? "/").trim();
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\") || /[\r\n]/.test(s)) return "/";
  return s;
}

function isProductRadarPath(pathname: string): boolean {
  return pathname === "/product-research" || pathname.startsWith("/product-research/");
}

function joinAppPath(appUrl: string, pathAndSearch: string): string {
  const safe = sanitizeNext(pathAndSearch);
  if (safe === "/") return appUrl;
  return `${appUrl}${safe}`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const appUrl = (env.APP_URL ?? "").trim().replace(/\/+$/, "");
    const workerOrigin = url.origin;

    if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
      return new Response(renderManifestJson(), {
        status: 200,
        headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" },
      });
    }

    if (request.method === "GET" && url.pathname === "/icon.svg") {
      return new Response(renderAppIconSvg(), {
        status: 200,
        headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" },
      });
    }

    if (request.method === "GET" && url.pathname === "/sw.js") {
      return new Response(renderServiceWorkerJs(), {
        status: 200,
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
          "service-worker-allowed": "/",
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        worker: "aureon-studio-wake",
        scheduler: true,
        pwa: true,
        dailyPrepIst: DAILY_PREP_SLOT.postIst,
        slots: PEAK_SLOTS.map((s) => s.postIst),
      });
    }

    if (request.method === "POST" && url.pathname === "/api/admin/reset-state") {
      if (!(await isAuthorizedPinHeader(request, env))) {
        return Response.json({ ok: false, error: "Invalid X-Wake-Pin header" }, { status: 401 });
      }
      return Response.json(await vaultStub(env).resetState());
    }

    if (request.method === "POST" && url.pathname === "/api/admin/seed-login") {
      if (!(await isAuthorizedPinHeader(request, env))) {
        return Response.json({ ok: false, error: "Invalid X-Wake-Pin header" }, { status: 401 });
      }
      const raw = await request.json().catch(() => null);
      if (!raw) return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      try {
        return Response.json(await vaultStub(env).seedLogin(raw));
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
      }
    }

    if (request.method === "POST" && url.pathname === "/api/wake-login") {
      const form = await request.formData().catch(() => null);
      const pin = String(form?.get("pin") ?? "").trim();
      const next = sanitizeNext(String(form?.get("next") ?? "/"));
      const expected = (env.WAKE_PIN ?? "").trim();
      if (!expected || !(await safeEqualSha256(pin, expected))) {
        return new Response(renderPinPage(next, "Invalid Wake PIN."), {
          status: 401,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: next,
          "set-cookie": buildWakeCookie(await pinCookieDigest(expected), url, COOKIE_MAX_AGE_SEC),
          "cache-control": "no-store",
        },
      });
    }

    if (request.method === "POST" && url.pathname === "/api/wake-logout") {
      return new Response(null, {
        status: 302,
        headers: { location: "/", "set-cookie": buildWakeCookie("", url, 0), "cache-control": "no-store" },
      });
    }

    const authed = async () => (await isAuthorizedCookie(request, env)) || (await isAuthorizedPinHeader(request, env));

    if (request.method === "GET" && url.pathname === "/api/status") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const health = await checkAppHealth(appUrl, 2_500);
      if (health.ok) {
        return Response.json({ ok: true, appHealthy: true, appUrl, studio: { phase: "RUNNING", startupPercentage: 100 } });
      }
      const studio = await vaultStub(env).getStatus();
      return Response.json({ ok: true, appHealthy: false, appStatus: health.status, appUrl, studio });
    }

    if (request.method === "POST" && url.pathname === "/api/wake") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      try {
        const started = await vaultStub(env).startStudio();
        return Response.json(started, { status: started.ok ? 200 : 502 });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
      }
    }

    if (request.method === "GET" && url.pathname === "/api/schedule") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      return Response.json(await vaultStub(env).getScheduleSnapshot());
    }

    if (request.method === "POST" && url.pathname === "/api/schedule/toggle") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const body = (await request.json().catch(() => ({}))) as { enabled?: boolean };
      return Response.json(await vaultStub(env).setScheduleEnabled(body.enabled !== false));
    }

    if (request.method === "POST" && url.pathname === "/api/schedule/run-now") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const body = (await request.json().catch(() => ({}))) as { slotId?: string; allowPartial?: boolean };
      return Response.json(await vaultStub(env).startScheduledSlot(body.slotId || nextSlotRunUtc().slot.id, "manual", { allowPartial: body.allowPartial === true }));
    }

    if (request.method === "GET" && url.pathname === "/api/push/vapid-key") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      return Response.json(await vaultStub(env).getVapidPublicKey());
    }

    if (request.method === "POST" && url.pathname === "/api/push/subscribe") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const raw = await request.json().catch(() => null);
      if (!raw) return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      try {
        return Response.json(await vaultStub(env).savePushSubscription(raw, request.headers.get("user-agent") ?? ""));
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
    }

    if (request.method === "POST" && url.pathname === "/api/schedule/test-alert") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      return Response.json(await vaultStub(env).sendTestAlert(workerOrigin));
    }

    if (request.method === "POST" && url.pathname === "/api/restock") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      const body = (await request.json().catch(() => ({}))) as { accountsText?: string; asinsText?: string; postPartialNow?: boolean; queueOnly?: boolean };
      return Response.json(await vaultStub(env).submitRestock(body));
    }

    if (request.method === "POST" && url.pathname === "/api/schedule/clear-queue") {
      if (!(await authed())) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      return Response.json(await vaultStub(env).clearQueue());
    }

    // === UNIFIED /api/v1/* CONTRACT (shared with lavari-wake for single minimal mobile control app) ===
    if (url.pathname.startsWith("/api/v1/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: v1CorsHeaders() });
      }
      if (!(await isAuthorizedV1Request(request, env))) {
        return v1Json({ ok: false, error: "Unauthorized" }, 401);
      }
      const vault = vaultStub(env);

      try {
        if (request.method === "GET" && url.pathname === "/api/v1/hub") {
          return v1Json(await vault.v1GetHub());
        }
        if (request.method === "GET" && url.pathname === "/api/v1/status") {
          return v1Json(await vault.v1GetStatus());
        }
        if (request.method === "GET" && url.pathname === "/api/v1/reports") {
          const days = clampDays(url.searchParams.get("days"));
          const app = url.searchParams.get("app") || "all";
          const sync = url.searchParams.get("sync") === "1";
          return v1Json(await vault.v1GetReports(days, app, sync));
        }
        if (request.method === "GET" && url.pathname === "/api/v1/analytics") {
          const days = clampDays(url.searchParams.get("days"));
          const app = url.searchParams.get("app") || "all";
          const sync = url.searchParams.get("sync") === "1";
          return v1Json(await vault.v1GetAnalytics(days, app, sync));
        }
        if (request.method === "GET" && url.pathname === "/api/v1/alerts") {
          const limit = Number(url.searchParams.get("limit") ?? "50") || 50;
          const app = url.searchParams.get("app") || "all";
          return v1Json(await vault.v1GetAlerts(limit, app));
        }
        if (request.method === "POST" && url.pathname === "/api/v1/alerts/ingest") {
          const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
          if (!body) return v1Json({ ok: false, error: "Invalid JSON body" }, 400);
          return v1Json(await vault.v1IngestAlert({
            source: typeof body.source === "string" ? body.source : undefined,
            kind: typeof body.kind === "string" ? body.kind : undefined,
            title: typeof body.title === "string" ? body.title : undefined,
            body: typeof body.body === "string" ? body.body : undefined,
            url: typeof body.url === "string" ? body.url : undefined,
            yt_url: typeof body.yt_url === "string" ? body.yt_url : undefined,
            ig_url: typeof body.ig_url === "string" ? body.ig_url : undefined,
            send_push: body.send_push !== false,
          }));
        }
        if (request.method === "POST" && url.pathname === "/api/v1/server/wake") {
          const started = await vault.startStudio();
          return v1Json(started, started.ok ? 200 : 502);
        }
        if (request.method === "POST" && url.pathname === "/api/v1/server/reset") {
          return v1Json(await vault.resetState());
        }
        if (request.method === "GET" && url.pathname === "/api/v1/push/vapid-key") {
          return v1Json({ ok: true, ...(await vault.getVapidPublicKey()) });
        }
        if (request.method === "POST" && url.pathname === "/api/v1/push/subscribe") {
          const raw = await request.json().catch(() => null);
          if (!raw) return v1Json({ ok: false, error: "Invalid JSON body" }, 400);
          return v1Json(await vault.savePushSubscription(raw, request.headers.get("user-agent") ?? ""));
        }
        if (request.method === "POST" && url.pathname === "/api/v1/push/test") {
          return v1Json({ ok: true, ...(await vault.sendTestAlert(workerOrigin)) });
        }

        const autoMatch = /^\/api\/v1\/automations\/([^/]+)\/([^/]+)$/.exec(url.pathname);
        if (request.method === "POST" && autoMatch) {
          const autoId = decodeURIComponent(autoMatch[1]);
          const act = autoMatch[2];
          if (!matchesAutomationFilter(autoId)) {
            return v1Json({ ok: false, error: `Unknown automation id "${autoId}". Use "${AUTOMATION_ID}".` }, 404);
          }
          const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
          if (act === "toggle") {
            return v1Json(await vault.setScheduleEnabled(body.enabled !== false));
          }
          if (act === "settings") {
            return v1Json(await vault.v1UpdateSettings(body));
          }
          if (act === "post-now" || act === "run-now") {
            const slotId = typeof body.slotId === "string" && body.slotId ? body.slotId : nextSlotRunUtc().slot.id;
            return v1Json(await vault.startScheduledSlot(slotId, "manual", { allowPartial: body.allowPartial === true }));
          }
          if (act === "queue") {
            return v1Json(await vault.submitRestock({
              asinsText: typeof body.asinsText === "string" ? body.asinsText : Array.isArray(body.asins) ? body.asins.join(" ") : "",
              accountsText: typeof body.accountsText === "string" ? body.accountsText : "",
              queueOnly: true,
            }));
          }
          if (act === "clear-queue") {
            return v1Json(await vault.clearQueue());
          }
        }
        return v1Json({ ok: false, error: "Not found" }, 404);
      } catch (err) {
        return v1Json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    // === UNIFIED HUB API v1 (single API for your separate mobile app; CORS + Bearer/X-Hub-Key/X-Wake-Pin) ===
    if (url.pathname === "/api/hub" || url.pathname.startsWith("/api/hub/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHubHeaders() });
      }
      if (!(await isAuthorizedHubRequest(request, env))) {
        return hubJson({ ok: false, error: "Unauthorized — pass Authorization: Bearer <HUB_API_KEY|WAKE_PIN> or X-Wake-Pin" }, 401);
      }
      const vault = vaultStub(env);

      if (request.method === "GET" && (url.pathname === "/api/hub" || url.pathname === "/api/hub/summary")) {
        return hubJson(await vault.getHubSummary());
      }
      if (request.method === "GET" && url.pathname === "/api/hub/analytics") {
        const refresh = url.searchParams.get("refresh") === "1";
        return hubJson(await vault.getHubAnalytics(refresh));
      }
      if (request.method === "GET" && url.pathname === "/api/hub/alerts") {
        const since = Number(url.searchParams.get("since") ?? "0") || 0;
        const limit = Number(url.searchParams.get("limit") ?? "50") || 50;
        const res = await vault.getHubAlerts(since, limit);
        return hubJson({ ok: true, items: res.items, retentionDays: res.retentionDays, cursorTs: res.cursorTs });
      }
      if (request.method === "GET" && url.pathname === "/api/hub/reports") {
        const res = await vault.getHubReports();
        return hubJson({ ok: true, items: res.items, retentionDays: res.retentionDays });
      }
      if (request.method === "POST" && url.pathname === "/api/hub/action") {
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        const action = String(body?.action ?? "").trim().toLowerCase();
        try {
          if (action === "wake") {
            const started = await vault.startStudio();
            return hubJson(started, started.ok ? 200 : 502);
          }
          if (action === "toggle") {
            return hubJson(await vault.setScheduleEnabled(body?.enabled !== false));
          }
          if (action === "run_now") {
            const slotId = typeof body?.slotId === "string" && body.slotId ? body.slotId : nextSlotRunUtc().slot.id;
            return hubJson(await vault.startScheduledSlot(slotId, "manual", { allowPartial: body?.allowPartial === true }));
          }
          if (action === "queue") {
            return hubJson(await vault.submitRestock({
              asinsText: typeof body?.asinsText === "string" ? body.asinsText : Array.isArray(body?.asins) ? body.asins.join(" ") : "",
              accountsText: typeof body?.accountsText === "string" ? body.accountsText : "",
              queueOnly: true,
            }));
          }
          if (action === "restock") {
            return hubJson(await vault.submitRestock({
              asinsText: typeof body?.asinsText === "string" ? body.asinsText : Array.isArray(body?.asins) ? body.asins.join(" ") : "",
              accountsText: typeof body?.accountsText === "string" ? body.accountsText : "",
              postPartialNow: body?.postPartialNow === true,
              queueOnly: body?.queueOnly === true,
            }));
          }
          if (action === "clear_queue") {
            return hubJson(await vault.clearQueue());
          }
          if (action === "reset") {
            return hubJson(await vault.resetState());
          }
          if (action === "test_alert") {
            return hubJson({ ok: true, ...(await vault.sendTestAlert(workerOrigin)) });
          }
          if (action === "refresh_analytics") {
            return hubJson(await vault.getHubAnalytics(true));
          }
          if (action === "set_webhook") {
            return hubJson(await vault.setHubWebhook({
              url: typeof body?.url === "string" ? body.url : "",
              secret: typeof body?.secret === "string" ? body.secret : undefined,
            }));
          }
          return hubJson({ ok: false, error: `Unknown action "${action}". Allowed: wake, toggle, run_now, queue, restock, clear_queue, reset, test_alert, refresh_analytics, set_webhook.` }, 400);
        } catch (err) {
          return hubJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
      return hubJson({ ok: false, error: "Not found" }, 404);
    }

    if (request.method === "GET" && url.pathname === "/app") {
      if (!(await isAuthorizedCookie(request, env))) {
        return new Response(renderPinPage("/app"), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(renderMobileAppHtml(appUrl), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (request.method === "GET" && url.pathname === "/restock") {
      if (!(await isAuthorizedCookie(request, env))) {
        return new Response(renderPinPage("/app#restock"), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return Response.redirect(`${workerOrigin}/app#restock`, 302);
    }

    if (request.method === "GET" && isProductRadarPath(url.pathname)) {
      const targetPath = `${url.pathname}${url.search}`;
      const targetUrl = joinAppPath(appUrl, targetPath);
      const health = await checkAppHealth(appUrl, 3_000);
      if (health.ok) return Response.redirect(targetUrl, 302);
      if (!(await isAuthorizedCookie(request, env))) {
        return new Response(renderPinPage(targetPath), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(renderWakeProgressPage(targetUrl), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (request.method === "GET" && url.pathname === "/") {
      const next = sanitizeNext(url.searchParams.get("next") || "/");
      if (next === "/app" || next === "/restock") {
        const dest = next === "/restock" ? "/app#restock" : "/app";
        if (!(await isAuthorizedCookie(request, env))) {
          return new Response(renderPinPage(dest), {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          });
        }
        return Response.redirect(`${workerOrigin}${dest}`, 302);
      }
      const destUrl = joinAppPath(appUrl, next);
      const health = await checkAppHealth(appUrl, 3_000);
      if (health.ok) return Response.redirect(destUrl, 302);
      if (!(await isAuthorizedCookie(request, env))) {
        return new Response(renderPinPage(next), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(renderWakeProgressPage(destUrl), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
