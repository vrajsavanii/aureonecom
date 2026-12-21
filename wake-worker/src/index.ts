import { DurableObject } from "cloudflare:workers";
import type { Env } from "../cloudflare.config";

const WAKE_COOKIE_NAME = "wake_pin";
const COOKIE_MAX_AGE_SEC = 30 * 24 * 3600;
const TOKEN_SAFETY_BUFFER_MS = 90_000;
const textEncoder = new TextEncoder();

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

  return {
    ok: true,
    phase,
    startupStages,
    startupPercentage,
    computeConfig,
    rawStatusCode: statusCode,
  };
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
        )
      `);
    });
  }

  private apiBase(): string {
    return (this.env.LIGHTNING_API_BASE || "https://platform.lightning.ai").trim().replace(/\/+$/, "");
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

  private async getValidAccessToken(forceRefresh = false): Promise<string> {
    const session = this.readSession();
    if (!session) {
      throw new Error("Lightning OAuth session not seeded yet — run link-lightning.ps1");
    }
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
    const saved = this.writeSession({
      access_token: accessToken,
      refresh_token: refreshToken,
      access_expires_at: now + Math.max(60, expiresInSec) * 1000,
      refresh_expires_at: refreshExpiresInSec > 0 ? now + refreshExpiresInSec * 1000 : current.refresh_expires_at,
      updated_at: now,
    });
    return saved;
  }

  private studioPath(): string {
    const projectId = (this.env.LIGHTNING_PROJECT_ID ?? "").trim();
    const studioId = (this.env.LIGHTNING_STUDIO_ID ?? "").trim();
    if (!projectId || !studioId) {
      throw new Error("LIGHTNING_PROJECT_ID or LIGHTNING_STUDIO_ID secret is missing");
    }
    return `/v1/projects/${encodeURIComponent(projectId)}/cloudspaces/${encodeURIComponent(studioId)}`;
  }

  private async lightningFetch(pathSuffix: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getValidAccessToken(false);
    const run = (tok: string) =>
      fetch(`${this.apiBase()}${this.studioPath()}${pathSuffix}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          authorization: `Bearer ${tok}`,
        },
        signal: AbortSignal.timeout(15_000),
      });

    let res = await run(token);
    if (res.status === 401) {
      const refreshed = await this.getValidAccessToken(true);
      res = await run(refreshed);
    }
    return res;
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
        return {
          ok: false,
          phase: "ERROR",
          startupStages: null,
          startupPercentage: null,
          computeConfig: null,
          rawStatusCode: res.status,
          error: text || `HTTP ${res.status}`,
        };
      }
      const data = await res.json().catch(() => ({}));
      return parseCodeStatus(data, res.status);
    } catch (err) {
      return {
        ok: false,
        phase: "ERROR",
        startupStages: null,
        startupPercentage: null,
        computeConfig: null,
        rawStatusCode: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async startStudio(): Promise<{ ok: boolean; alreadyRunning?: boolean; statusCode: number; detail?: string }> {
    const res = await this.lightningFetch("/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ computeConfig: { name: "cpu-4", spot: false } }),
    });
    if (res.ok) {
      return { ok: true, statusCode: res.status };
    }
    const text = (await res.text().catch(() => "")).slice(0, 240);
    if (res.status === 409 || /already (running|started|starting)/i.test(text)) {
      return { ok: true, alreadyRunning: true, statusCode: res.status, detail: text || "already running" };
    }
    return { ok: false, statusCode: res.status, detail: text || `HTTP ${res.status}` };
  }
}

function renderPinPage(error = ""): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Aureon Studio Wake</title>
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
    <h1>Aureon Studio is sleeping</h1>
    <p>Enter your Wake PIN to power on the free Lightning CPU Studio (~2–3 min cold start).</p>
    ${error ? `<div class="err">${esc(error)}</div>` : ""}
    <input type="password" name="pin" placeholder="Wake PIN" autofocus required />
    <button type="submit">Wake Studio</button>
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
  </style>
</head>
<body>
  <div class="card">
    <h1>Waking Aureon Studio…</h1>
    <p id="msg">Starting your free Lightning CPU Studio (cpu-4). This tab will redirect automatically once ready (~2–3.5 min).</p>
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div class="meta"><span id="phase">STARTING</span><span id="pct">12%</span></div>
    <div class="err" id="err" hidden></div>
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const appUrl = (env.APP_URL ?? "").trim().replace(/\/+$/, "");

    if (request.method === "GET" && url.pathname === "/api/health") {
      return Response.json({ ok: true, worker: "aureon-studio-wake" });
    }

    if (request.method === "POST" && url.pathname === "/api/admin/seed-login") {
      if (!(await isAuthorizedPinHeader(request, env))) {
        return Response.json({ ok: false, error: "Invalid X-Wake-Pin header" }, { status: 401 });
      }
      const raw = await request.json().catch(() => null);
      if (!raw) return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      try {
        const vault = vaultStub(env);
        const result = await vault.seedLogin(raw);
        return Response.json(result);
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          { status: 502 },
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/api/wake-login") {
      const form = await request.formData().catch(() => null);
      const pin = String(form?.get("pin") ?? "").trim();
      const expected = (env.WAKE_PIN ?? "").trim();
      if (!expected || !(await safeEqualSha256(pin, expected))) {
        return new Response(renderPinPage("Invalid Wake PIN."), {
          status: 401,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "set-cookie": buildWakeCookie(await pinCookieDigest(expected), url, COOKIE_MAX_AGE_SEC),
          "cache-control": "no-store",
        },
      });
    }

    if (request.method === "POST" && url.pathname === "/api/wake-logout") {
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "set-cookie": buildWakeCookie("", url, 0),
          "cache-control": "no-store",
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/api/status") {
      if (!(await isAuthorizedCookie(request, env)) && !(await isAuthorizedPinHeader(request, env))) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      const health = await checkAppHealth(appUrl, 2_500);
      if (health.ok) {
        return Response.json({ ok: true, appHealthy: true, appUrl, studio: { phase: "RUNNING", startupPercentage: 100 } });
      }
      const vault = vaultStub(env);
      const studio = await vault.getStatus();
      return Response.json({ ok: true, appHealthy: false, appStatus: health.status, appUrl, studio });
    }

    if (request.method === "POST" && url.pathname === "/api/wake") {
      if (!(await isAuthorizedCookie(request, env)) && !(await isAuthorizedPinHeader(request, env))) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      try {
        const vault = vaultStub(env);
        const started = await vault.startStudio();
        return Response.json(started, { status: started.ok ? 200 : 502 });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          { status: 502 },
        );
      }
    }

    if (request.method === "GET" && url.pathname === "/") {
      const health = await checkAppHealth(appUrl, 3_000);
      if (health.ok) {
        return Response.redirect(appUrl, 302);
      }
      if (!(await isAuthorizedCookie(request, env))) {
        return new Response(renderPinPage(), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(renderWakeProgressPage(appUrl), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
