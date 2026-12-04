/**
 * 100% Zero-PC Cloud Studio Engine for Cloudflare Free Workers + Workers KV + GitHub Actions.
 *
 * When the user's home PC is offline, the Worker directly powers:
 * - Assistant chat (Groq -> Gemini -> deterministic router with tool execution)
 * - Amazon ASIN scraping via Apify (cached in KV)
 * - Grounded DM-"link" AI captions (Gemini -> Groq -> template)
 * - Multi-Instagram account storage & async Carousel/Reel publishing (advanced by AutoDmPoller DO)
 * - Live Pixii generation dispatch to GitHub Actions (7 GB RAM Ubuntu + Chromium + FFmpeg)
 * - Gallery run catalog backed by permanent HTTPS media URLs (`catbox.moe`)
 */
import type { Env } from "../cloudflare.config";
import { loadWorkerLogs, loadWorkerState, runWorkerPollCycle, syncStateFromLocal } from "./engine";
import {
  createIgMediaContainer,
  fetchIgPermalink,
  getIgContainerStatus,
  publishIgContainer,
  resolveIgAccountsForToken,
} from "./meta";

export type CloudEnv = Env & {
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  APIFY_TOKEN?: string;
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  GITHUB_WORKFLOW_ID?: string;
  META_APP_ID?: string;
  META_IG_APP_ID?: string;
  META_IG_APP_SECRET?: string;
};

export type CloudMediaItem = {
  name: string;
  label: string;
  url: string;
  size: number;
  kind: "image" | "video" | "other";
};

export type CloudPublishedItem = {
  publishedAt: string;
  mode: "carousel" | "reel";
  username: string;
  igUserId?: string;
  mediaId: string;
  permalink: string | null;
  caption: string;
};

export type CloudRunRecord = {
  id: string;
  asin: string;
  generationId: string;
  item: string | null;
  savedAt: string;
  carousels: CloudMediaItem[];
  reels: CloudMediaItem[];
  published: CloudPublishedItem[];
};

export type CloudJobStep = { id: string; label: string; state: "pending" | "active" | "done" | "skipped" };

export type CloudGenJob = {
  id: string;
  asin: string;
  item: string;
  phase: "queued" | "running" | "done" | "error";
  note: string;
  steps: CloudJobStep[];
  accountLabel: string | null;
  startedAt: string;
  finishedAt: string | null;
  runId: string | null;
  fileCount: number;
  error: string | null;
  ghRunUrl?: string | null;
};

export type CloudPublishJob = {
  id: string;
  runId: string;
  asin: string;
  mode: "carousel" | "reel";
  files: string[];
  mediaUrls: string[];
  caption: string;
  igUserId: string;
  username: string;
  phase: "running" | "done" | "error";
  stage: string;
  childContainerIds?: string[];
  parentContainerId?: string | null;
  mediaId: string | null;
  permalink: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

export type StoredCloudIgAccount = {
  igUserId: string;
  username: string;
  token: string;
  loginType: "facebook" | "instagram";
  addedAt: string;
};

export type CloudIgStore = {
  activeIgUserId: string | null;
  accounts: StoredCloudIgAccount[];
};

export type StoredCloudPixiiAccount = {
  id: string;
  label: string;
  email: string;
  password?: string;
  enabled: boolean;
  status: "ready" | "needs_login" | "used" | "exhausted" | string;
  generations: number;
  lastUsedAt: string | null;
  lastError: string | null;
  sessionExists: boolean;
  isNext?: boolean;
  sessionJson?: unknown;
};

export type CloudPixiiPool = {
  rotateAfterNewGeneration: boolean;
  cursor: number;
  accounts: StoredCloudPixiiAccount[];
};

export type CloudScrapeRecord = {
  asin: string;
  title: string;
  brand: string | null;
  price: number | null;
  currency: string | null;
  features: string[];
  description: string;
  market: string;
  scrapedAt: string;
};

export type CloudChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  actions?: Array<{ tool: string; summary: string; ok: boolean }>;
};

const KV_RUNS = "cloud:runs";
const KV_JOBS = "cloud:jobs";
const KV_PUB_JOBS = "cloud:publish_jobs";
const KV_SCRAPES = "cloud:scrapes";
const KV_IG = "cloud:ig:accounts";
const KV_IG_OAUTH = "cloud:ig:oauth_config";
const KV_OAUTH_STATE_PREFIX = "oauth:state:";
const KV_PIXII = "cloud:pixii:pool";
const KV_CHAT = "cloud:chat";

const DEFAULT_DM_CTA = 'DM "link" or comment "link" to get the direct link of the product!';

function defaultPixiiSteps(): CloudJobStep[] {
  return [
    { id: "boot", label: "Launch Cloud Runner & Chromium", state: "pending" },
    { id: "login", label: "Sign in to Pixii", state: "pending" },
    { id: "setup", label: "Configure Amazon India ASIN", state: "pending" },
    { id: "images", label: "Generate Carousel Images", state: "pending" },
    { id: "videos", label: "Render Hindi Product Reels", state: "pending" },
    { id: "upload", label: "Upload Media to Cloud Gallery", state: "pending" },
  ];
}

export function extractAsinClean(input: string): string | null {
  const pathMatch = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i.exec(input);
  if (pathMatch) return pathMatch[1].toUpperCase();
  const bareMatch = /\b(B0[A-Z0-9]{8})\b/i.exec(input);
  return bareMatch ? bareMatch[1].toUpperCase() : null;
}

export function parseAsinList(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(/[\s,;]+/) : [];
  const out: string[] = [];
  for (const token of arr) {
    const clean = extractAsinClean(token) ?? (/^[A-Z0-9]{10}$/i.test(token.trim()) ? token.trim().toUpperCase() : null);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

// -------------------------------- KV Loaders & Savers

export async function loadCloudRuns(kv: KVNamespace): Promise<CloudRunRecord[]> {
  const raw = await kv.get<CloudRunRecord[]>(KV_RUNS, "json").catch(() => null);
  return Array.isArray(raw) ? raw : [];
}

async function saveCloudRuns(kv: KVNamespace, runs: CloudRunRecord[]): Promise<void> {
  await kv.put(KV_RUNS, JSON.stringify(runs.slice(0, 35)));
}

export async function loadCloudJobs(kv: KVNamespace): Promise<CloudGenJob[]> {
  const raw = await kv.get<CloudGenJob[]>(KV_JOBS, "json").catch(() => null);
  return Array.isArray(raw) ? raw : [];
}

async function saveCloudJobs(kv: KVNamespace, jobs: CloudGenJob[]): Promise<void> {
  await kv.put(KV_JOBS, JSON.stringify(jobs.slice(-20)));
}

export async function loadCloudPublishJobs(kv: KVNamespace): Promise<CloudPublishJob[]> {
  const raw = await kv.get<CloudPublishJob[]>(KV_PUB_JOBS, "json").catch(() => null);
  return Array.isArray(raw) ? raw : [];
}

async function saveCloudPublishJobs(kv: KVNamespace, jobs: CloudPublishJob[]): Promise<void> {
  await kv.put(KV_PUB_JOBS, JSON.stringify(jobs.slice(-20)));
}

async function loadCloudScrapes(kv: KVNamespace): Promise<CloudScrapeRecord[]> {
  const raw = await kv.get<CloudScrapeRecord[]>(KV_SCRAPES, "json").catch(() => null);
  return Array.isArray(raw) ? raw : [];
}

async function saveCloudScrape(kv: KVNamespace, rec: CloudScrapeRecord): Promise<void> {
  const list = (await loadCloudScrapes(kv)).filter((s) => s.asin !== rec.asin);
  list.unshift(rec);
  await kv.put(KV_SCRAPES, JSON.stringify(list.slice(0, 40)));
}

export async function loadCloudIgStore(kv: KVNamespace, env: CloudEnv): Promise<CloudIgStore> {
  const raw = await kv.get<CloudIgStore>(KV_IG, "json").catch(() => null);
  const accounts = Array.isArray(raw?.accounts) ? [...raw!.accounts] : [];
  let activeIgUserId = raw?.activeIgUserId ?? null;

  const envToken = (env.META_ACCESS_TOKEN ?? "").trim();
  const envIgId = (env.META_IG_USER_ID ?? "").trim();
  if (envToken && envIgId && !accounts.some((a) => a.igUserId === envIgId)) {
    accounts.unshift({
      igUserId: envIgId,
      username: (env.BRAND_HANDLE || "aurnecom").replace(/^@+/, ""),
      token: envToken,
      loginType: envToken.startsWith("IG") ? "instagram" : "facebook",
      addedAt: new Date().toISOString(),
    });
  }
  if (!activeIgUserId && accounts[0]) activeIgUserId = accounts[0].igUserId;
  return { activeIgUserId, accounts };
}

export async function publicIgAccountsSnapshot(kv: KVNamespace, env: CloudEnv) {
  const store = await loadCloudIgStore(kv, env);
  return {
    activeIgUserId: store.activeIgUserId,
    accounts: store.accounts.map((a) => ({
      igUserId: a.igUserId,
      username: a.username,
      loginType: a.loginType,
      active: Boolean(store.activeIgUserId && a.igUserId === store.activeIgUserId),
      addedAt: a.addedAt,
    })),
  };
}

function resolveCloudIgCredentials(store: CloudIgStore, env: CloudEnv, target?: string | null): { token: string; igUserId: string; username: string } {
  const q = (target ?? "").trim().replace(/^@+/, "");
  if (q) {
    const match = store.accounts.find((a) => a.igUserId === q || a.username.toLowerCase() === q.toLowerCase());
    if (match) return { token: match.token, igUserId: match.igUserId, username: match.username };
    throw new Error(`Instagram account "${target}" is not connected — check Settings -> Instagram Accounts.`);
  }
  const active = store.accounts.find((a) => a.igUserId === store.activeIgUserId) ?? store.accounts[0];
  if (active) return { token: active.token, igUserId: active.igUserId, username: active.username };
  const envToken = (env.META_ACCESS_TOKEN ?? "").trim();
  const envIgId = (env.META_IG_USER_ID ?? "").trim();
  if (envToken && envIgId) {
    return { token: envToken, igUserId: envIgId, username: (env.BRAND_HANDLE || "aurnecom").replace(/^@+/, "") };
  }
  throw new Error("Connect an Instagram account first before publishing.");
}

export async function loadCloudPixiiPool(kv: KVNamespace): Promise<CloudPixiiPool> {
  const raw = await kv.get<CloudPixiiPool>(KV_PIXII, "json").catch(() => null);
  return {
    rotateAfterNewGeneration: raw?.rotateAfterNewGeneration ?? true,
    cursor: Number(raw?.cursor ?? 0) || 0,
    accounts: Array.isArray(raw?.accounts) ? raw!.accounts : [],
  };
}

export function publicPixiiPoolSnapshot(pool: CloudPixiiPool) {
  const runnable = (a: StoredCloudPixiiAccount) => a.enabled && a.status !== "used" && a.status !== "exhausted";
  const next = pool.accounts.find((a) => runnable(a) && a.sessionExists) ?? pool.accounts.find(runnable) ?? null;
  const accounts = pool.accounts.map((a) => ({
    id: a.id,
    label: a.label,
    email: a.email,
    enabled: a.enabled,
    status: a.status,
    generations: a.generations,
    lastUsedAt: a.lastUsedAt,
    lastError: a.lastError,
    hasPassword: Boolean(a.password),
    sessionExists: Boolean(a.sessionExists || a.sessionJson),
    isNext: next?.id === a.id,
  }));
  return {
    rotateAfterNewGeneration: pool.rotateAfterNewGeneration,
    cursor: pool.cursor,
    total: accounts.length,
    enabledCount: accounts.filter((a) => a.enabled).length,
    readyCount: accounts.filter((a) => runnable(a) && a.sessionExists).length,
    usedCount: accounts.filter((a) => a.status === "used").length,
    activeAccountId: next?.id ?? null,
    accounts,
  };
}

export async function loadCloudChat(kv: KVNamespace): Promise<CloudChatMessage[]> {
  const raw = await kv.get<CloudChatMessage[]>(KV_CHAT, "json").catch(() => null);
  return Array.isArray(raw) ? raw : [];
}

async function saveCloudChat(kv: KVNamespace, msgs: CloudChatMessage[]): Promise<void> {
  await kv.put(KV_CHAT, JSON.stringify(msgs.slice(-40)));
}

// -------------------------------- Instagram Multi-Account Actions

export async function connectCloudIgToken(
  kv: KVNamespace,
  env: CloudEnv,
  input: { token: string; igUserId?: string },
) {
  const version = env.META_GRAPH_VERSION || "v23.0";
  const accounts = await resolveIgAccountsForToken(input.token, version, input.igUserId);
  const store = await loadCloudIgStore(kv, env);
  for (const acc of accounts) {
    const idx = store.accounts.findIndex((a) => a.igUserId === acc.igUserId);
    const entry: StoredCloudIgAccount = {
      igUserId: acc.igUserId,
      username: acc.username,
      token: input.token.trim(),
      loginType: acc.loginType,
      addedAt: idx >= 0 ? store.accounts[idx].addedAt : new Date().toISOString(),
    };
    if (idx >= 0) store.accounts[idx] = entry;
    else store.accounts.push(entry);
  }
  store.activeIgUserId = accounts[0].igUserId;
  await kv.put(KV_IG, JSON.stringify(store));
  return {
    connected: true,
    username: accounts[0].username,
    igUserId: accounts[0].igUserId,
    igAccounts: await publicIgAccountsSnapshot(kv, env),
  };
}

export async function selectCloudIgAccount(kv: KVNamespace, env: CloudEnv, igUserId: string) {
  const store = await loadCloudIgStore(kv, env);
  const target = store.accounts.find((a) => a.igUserId === igUserId.trim());
  if (!target) throw new Error("Instagram account not found");
  store.activeIgUserId = target.igUserId;
  await kv.put(KV_IG, JSON.stringify(store));
  return {
    ok: true,
    ig: { connected: true, username: target.username, igUserId: target.igUserId, brand: target.username, error: null },
    igAccounts: await publicIgAccountsSnapshot(kv, env),
  };
}

export async function removeCloudIgAccount(kv: KVNamespace, env: CloudEnv, igUserId?: string) {
  const store = await loadCloudIgStore(kv, env);
  if (igUserId?.trim()) {
    store.accounts = store.accounts.filter((a) => a.igUserId !== igUserId.trim());
    if (store.activeIgUserId === igUserId.trim()) store.activeIgUserId = store.accounts[0]?.igUserId ?? null;
  } else {
    store.accounts = [];
    store.activeIgUserId = null;
  }
  await kv.put(KV_IG, JSON.stringify(store));
  return publicIgAccountsSnapshot(kv, env);
}

// -------------------------------- Instagram / Meta OAuth 2.0 (Android Direct Login)

type StoredOAuthConfig = {
  igAppId?: string;
  igAppSecret?: string;
  fbAppId?: string;
  fbAppSecret?: string;
};

type OAuthStateRecord = {
  provider: "instagram" | "facebook";
  createdAt: string;
  returnUri: string;
};

export type IgOAuthAvailability = {
  instagramReady: boolean;
  facebookReady: boolean;
  redirectUri: string;
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function resolveOAuthCreds(kv: KVNamespace, env: CloudEnv) {
  const stored = await kv.get<StoredOAuthConfig>(KV_IG_OAUTH, "json").catch(() => null);
  return {
    igAppId: (env.META_IG_APP_ID ?? stored?.igAppId ?? "").trim(),
    igAppSecret: (env.META_IG_APP_SECRET ?? stored?.igAppSecret ?? "").trim(),
    fbAppId: (env.META_APP_ID ?? stored?.fbAppId ?? "").trim(),
    fbAppSecret: (env.META_APP_SECRET ?? stored?.fbAppSecret ?? "").trim(),
  };
}

export async function getIgOAuthAvailability(
  kv: KVNamespace,
  env: CloudEnv,
  originUrl: string,
): Promise<IgOAuthAvailability> {
  const creds = await resolveOAuthCreds(kv, env);
  return {
    instagramReady: Boolean(creds.igAppId && creds.igAppSecret),
    facebookReady: Boolean(creds.fbAppId && creds.fbAppSecret),
    redirectUri: `${originUrl.replace(/\/+$/, "")}/auth/instagram/callback`,
  };
}

export async function saveIgOAuthConfig(
  kv: KVNamespace,
  env: CloudEnv,
  originUrl: string,
  input: StoredOAuthConfig,
): Promise<IgOAuthAvailability> {
  const prev = (await kv.get<StoredOAuthConfig>(KV_IG_OAUTH, "json").catch(() => null)) ?? {};
  const next: StoredOAuthConfig = {
    ...(input.igAppId?.trim() ? { igAppId: input.igAppId.trim() } : prev.igAppId ? { igAppId: prev.igAppId } : {}),
    ...(input.igAppSecret?.trim()
      ? { igAppSecret: input.igAppSecret.trim() }
      : prev.igAppSecret
        ? { igAppSecret: prev.igAppSecret }
        : {}),
    ...(input.fbAppId?.trim() ? { fbAppId: input.fbAppId.trim() } : prev.fbAppId ? { fbAppId: prev.fbAppId } : {}),
    ...(input.fbAppSecret?.trim()
      ? { fbAppSecret: input.fbAppSecret.trim() }
      : prev.fbAppSecret
        ? { fbAppSecret: prev.fbAppSecret }
        : {}),
  };
  await kv.put(KV_IG_OAUTH, JSON.stringify(next));
  return getIgOAuthAvailability(kv, env, originUrl);
}

export async function startCloudIgOAuth(
  kv: KVNamespace,
  env: CloudEnv,
  originUrl: string,
  input: { provider?: "instagram" | "facebook" | "auto"; returnUri?: string } = {},
) {
  const creds = await resolveOAuthCreds(kv, env);
  const availability = await getIgOAuthAvailability(kv, env, originUrl);
  const reqProvider = input.provider || "auto";
  const provider: "instagram" | "facebook" =
    reqProvider === "instagram"
      ? "instagram"
      : reqProvider === "facebook"
        ? "facebook"
        : availability.instagramReady
          ? "instagram"
          : "facebook";

  if (provider === "instagram" && !availability.instagramReady) {
    throw new Error(
      `Instagram direct login requires META_IG_APP_ID & META_IG_APP_SECRET from Meta App Dashboard -> Instagram -> API setup with Instagram login (Redirect URI: ${availability.redirectUri}).`,
    );
  }
  if (provider === "facebook" && !availability.facebookReady) {
    throw new Error(
      `Meta Facebook login requires META_APP_ID & META_APP_SECRET (Redirect URI: ${availability.redirectUri}).`,
    );
  }

  const state = crypto.randomUUID().replace(/-/g, "");
  const returnUri = (input.returnUri || "aureonstudio://ig-auth").trim();
  const stateRecord: OAuthStateRecord = {
    provider,
    createdAt: new Date().toISOString(),
    returnUri,
  };
  await kv.put(`${KV_OAUTH_STATE_PREFIX}${state}`, JSON.stringify(stateRecord), { expirationTtl: 600 });

  const version = (env.META_GRAPH_VERSION || "v23.0").trim() || "v23.0";
  const authorizeUrl =
    provider === "instagram"
      ? `https://api.instagram.com/oauth/authorize?enable_fb_login=0&force_authentication=1&client_id=${encodeURIComponent(creds.igAppId)}&redirect_uri=${encodeURIComponent(availability.redirectUri)}&response_type=code&scope=${encodeURIComponent("instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_messages")}&state=${encodeURIComponent(state)}`
      : `https://www.facebook.com/${encodeURIComponent(version)}/dialog/oauth?client_id=${encodeURIComponent(creds.fbAppId)}&redirect_uri=${encodeURIComponent(availability.redirectUri)}&response_type=code&scope=${encodeURIComponent("instagram_basic,instagram_content_publish,instagram_manage_comments,instagram_manage_messages,pages_show_list,pages_read_engagement")}&state=${encodeURIComponent(state)}`;

  return {
    ok: true,
    provider,
    authorizeUrl,
    redirectUri: availability.redirectUri,
    availability,
  };
}

function oauthResultHtml(ok: boolean, title: string, detail: string, deepLinkUrl: string): Response {
  const accent = ok ? "#2563EB" : "#111827";
  const safeDeepLinkJson = JSON.stringify(deepLinkUrl);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#F8FAFC;color:#111827;margin:0;padding:24px;display:flex;min-height:100vh;align-items:center;justify-content:center;box-sizing:border-box}.card{max-width:440px;width:100%;background:#fff;border:1px solid #E5E7EB;border-radius:18px;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{font-size:14px;color:#4B5563;line-height:1.5;margin:0 0 20px}.btn{display:inline-block;background:${accent};color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:12px}</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p><a class="btn" href="${escapeHtml(deepLinkUrl)}">Return to Aureon Studio</a></div><script>setTimeout(function(){window.location.href=${safeDeepLinkJson};},350);</script></body></html>`,
    { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export async function handleCloudIgOAuthCallback(
  kv: KVNamespace,
  env: CloudEnv,
  originUrl: string,
  url: URL,
): Promise<Response> {
  const state = (url.searchParams.get("state") ?? "").trim();
  const stateKey = state ? `${KV_OAUTH_STATE_PREFIX}${state}` : "";
  const saved = stateKey ? await kv.get<OAuthStateRecord>(stateKey, "json").catch(() => null) : null;
  if (stateKey) await kv.delete(stateKey).catch(() => {});

  const baseReturn = saved?.returnUri || "aureonstudio://ig-auth";
  const makeDeepLink = (params: Record<string, string>) => {
    const q = new URLSearchParams(params).toString();
    return `${baseReturn}${baseReturn.includes("?") ? "&" : "?"}${q}`;
  };

  const oauthError = (url.searchParams.get("error_description") || url.searchParams.get("error_reason") || url.searchParams.get("error") || "").trim();
  if (!saved) {
    const msg = oauthError || "Login session expired or already used — go back to Aureon Studio and try again.";
    return oauthResultHtml(false, "Login Expired", msg, makeDeepLink({ ok: "0", error: msg }));
  }
  if (oauthError) {
    return oauthResultHtml(false, "Instagram Login Cancelled", oauthError, makeDeepLink({ ok: "0", error: oauthError }));
  }

  const code = (url.searchParams.get("code") ?? "").trim();
  if (!code) {
    const msg = "No authorization code was returned by Instagram/Meta.";
    return oauthResultHtml(false, "Login Incomplete", msg, makeDeepLink({ ok: "0", error: msg }));
  }

  try {
    const creds = await resolveOAuthCreds(kv, env);
    const redirectUri = `${originUrl.replace(/\/+$/, "")}/auth/instagram/callback`;
    const version = (env.META_GRAPH_VERSION || "v23.0").trim() || "v23.0";
    let finalToken = "";

    if (saved.provider === "instagram") {
      if (!creds.igAppId || !creds.igAppSecret) {
        throw new Error("Instagram App credentials are missing on the server.");
      }
      const form = new URLSearchParams({
        client_id: creds.igAppId,
        client_secret: creds.igAppSecret,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code,
      });
      const shortRes = await fetch("https://api.instagram.com/oauth/access_token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const shortJson = (await shortRes.json().catch(() => ({}))) as Record<string, any>;
      const shortToken = String(shortJson.access_token || shortJson.data?.[0]?.access_token || "").trim();
      if (!shortRes.ok || !shortToken) {
        throw new Error(shortJson.error_message || shortJson.error?.message || `Instagram code exchange failed (${shortRes.status})`);
      }

      // Upgrade 1-hour short-lived token to a 60-day long-lived IG token
      const llUrl = new URL("https://graph.instagram.com/access_token");
      llUrl.searchParams.set("grant_type", "ig_exchange_token");
      llUrl.searchParams.set("client_secret", creds.igAppSecret);
      llUrl.searchParams.set("access_token", shortToken);
      const llRes = await fetch(llUrl.toString(), { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      const llJson = llRes ? ((await llRes.json().catch(() => ({}))) as Record<string, any>) : {};
      finalToken = String(llJson.access_token || shortToken).trim();
    } else {
      if (!creds.fbAppId || !creds.fbAppSecret) {
        throw new Error("Meta Facebook App credentials are missing on the server.");
      }
      const tokUrl = new URL(`https://graph.facebook.com/${encodeURIComponent(version)}/oauth/access_token`);
      tokUrl.searchParams.set("client_id", creds.fbAppId);
      tokUrl.searchParams.set("redirect_uri", redirectUri);
      tokUrl.searchParams.set("client_secret", creds.fbAppSecret);
      tokUrl.searchParams.set("code", code);
      const shortRes = await fetch(tokUrl.toString(), { signal: AbortSignal.timeout(15_000) });
      const shortJson = (await shortRes.json().catch(() => ({}))) as Record<string, any>;
      const shortToken = String(shortJson.access_token || "").trim();
      if (!shortRes.ok || !shortToken) {
        throw new Error(shortJson.error?.message || `Meta code exchange failed (${shortRes.status})`);
      }

      // Upgrade short-lived Facebook user token to 60-day long-lived token
      const llUrl = new URL(`https://graph.facebook.com/${encodeURIComponent(version)}/oauth/access_token`);
      llUrl.searchParams.set("grant_type", "fb_exchange_token");
      llUrl.searchParams.set("client_id", creds.fbAppId);
      llUrl.searchParams.set("client_secret", creds.fbAppSecret);
      llUrl.searchParams.set("fb_exchange_token", shortToken);
      const llRes = await fetch(llUrl.toString(), { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      const llJson = llRes ? ((await llRes.json().catch(() => ({}))) as Record<string, any>) : {};
      finalToken = String(llJson.access_token || shortToken).trim();
    }

    const connected = await connectCloudIgToken(kv, env, { token: finalToken });
    const count = connected.igAccounts.accounts.length;
    const msg = `Connected @${connected.username} — ready to publish Carousels, Reels & Auto-DM.`;
    return oauthResultHtml(
      true,
      `Connected @${connected.username}`,
      msg,
      makeDeepLink({
        ok: "1",
        username: connected.username,
        igUserId: connected.igUserId,
        count: String(count),
      }),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return oauthResultHtml(false, "Instagram Login Failed", msg, makeDeepLink({ ok: "0", error: msg }));
  }
}

// -------------------------------- Pixii Pool Management in Cloud

export async function mutateCloudPixiiPool(
  kv: KVNamespace,
  op: "add_bulk" | "rotate" | "mark_unused" | "mark_used" | "delete" | "remove_used",
  payload: { text?: string; id?: string } = {},
) {
  const pool = await loadCloudPixiiPool(kv);
  let added = 0;

  if (op === "add_bulk" && payload.text) {
    for (const line of payload.text.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#")) continue;
      const sep = clean.includes(":") ? ":" : clean.includes(",") ? "," : clean.includes("|") ? "|" : "";
      const email = (sep ? clean.split(sep)[0] : clean).trim().toLowerCase();
      const password = sep ? clean.slice(clean.indexOf(sep) + 1).trim() : "";
      if (!email.includes("@")) continue;
      if (pool.accounts.some((a) => a.email.toLowerCase() === email)) continue;
      pool.accounts.push({
        id: `px_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        label: email.split("@")[0],
        email,
        ...(password ? { password } : {}),
        enabled: true,
        status: "needs_login",
        generations: 0,
        lastUsedAt: null,
        lastError: null,
        sessionExists: false,
      });
      added += 1;
    }
  } else if (op === "rotate" && pool.accounts.length > 0) {
    const idx = pool.accounts.findIndex((a) => a.enabled && a.status !== "used" && a.status !== "exhausted");
    if (idx >= 0) {
      const [first] = pool.accounts.splice(idx, 1);
      pool.accounts.push(first);
    }
  } else if (op === "remove_used") {
    pool.accounts = pool.accounts.filter((a) => a.status !== "used");
  } else if (payload.id) {
    if (op === "delete") {
      pool.accounts = pool.accounts.filter((a) => a.id !== payload.id);
    } else {
      const acc = pool.accounts.find((a) => a.id === payload.id);
      if (!acc) throw new Error("Pixii account not found");
      if (op === "mark_unused") {
        acc.status = acc.sessionExists || acc.sessionJson ? "ready" : "needs_login";
        acc.enabled = true;
        acc.lastError = null;
      } else if (op === "mark_used") {
        acc.status = "used";
      }
    }
  }

  await kv.put(KV_PIXII, JSON.stringify(pool));
  return { added, pool: publicPixiiPoolSnapshot(pool) };
}

// -------------------------------- Cloud Apify Scrape & AI Captions

export async function scrapeAsinInCloud(
  kv: KVNamespace,
  env: CloudEnv,
  asin: string,
  market = "IN",
  forceRefresh = false,
): Promise<CloudScrapeRecord | null> {
  const cleanAsin = extractAsinClean(asin) ?? asin.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(cleanAsin)) return null;
  if (!forceRefresh) {
    const existing = (await loadCloudScrapes(kv)).find((s) => s.asin === cleanAsin);
    if (existing) return existing;
  }

  const apifyToken = (env.APIFY_TOKEN ?? "").trim();
  if (!apifyToken) return null;

  const countryCode = market === "UK" ? "GB" : market;
  const domain = market === "US" ? "amazon.com" : market === "UK" ? "amazon.co.uk" : market === "DE" ? "amazon.de" : "amazon.in";
  const url = `https://www.${domain}/dp/${cleanAsin}`;

  const res = await fetch(
    `https://api.apify.com/v2/acts/axesso_data~amazon-product-details-scraper/run-sync-get-dataset-items?token=${encodeURIComponent(apifyToken)}&timeout=45`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        categoryOrProductUrls: [{ url }],
        maxItemsPerStartUrl: 1,
        countryCode,
        proxyCountry: countryCode,
        scrapeProductDetails: true,
      }),
      signal: AbortSignal.timeout(45_000),
    },
  ).catch(() => null);

  if (!res?.ok) return null;
  const items = (await res.json().catch(() => null)) as Array<Record<string, any>> | null;
  const first = Array.isArray(items) ? items[0] : null;
  if (!first) return null;

  const rec: CloudScrapeRecord = {
    asin: cleanAsin,
    title: String(first.title ?? cleanAsin).trim(),
    brand: typeof first.brand === "string" && first.brand.trim() ? first.brand.trim() : null,
    price: Number(first.price?.value) || null,
    currency: typeof first.price?.currency === "string" ? first.price.currency : null,
    features: Array.isArray(first.features) ? first.features.map((f) => String(f ?? "").trim()).filter(Boolean).slice(0, 6) : [],
    description: typeof first.description === "string" ? first.description.trim().slice(0, 600) : "",
    market,
    scrapedAt: new Date().toISOString(),
  };
  await saveCloudScrape(kv, rec);
  return rec;
}

function extractJsonFromText(raw: string): Record<string, any> | null {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try {
    return JSON.parse(m[0]) as Record<string, any>;
  } catch {
    return null;
  }
}

async function callGeminiJson(key: string, prompt: string): Promise<Record<string, any> | null> {
  if (!key) return null;
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.8, responseMimeType: "application/json" },
    }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const json = (await res.json().catch(() => null)) as any;
  const text = (json?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? "").join("");
  return extractJsonFromText(text);
}

async function callGroqJson(key: string, prompt: string): Promise<Record<string, any> | null> {
  if (!key) return null;
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b",
      temperature: 0.8,
      max_completion_tokens: 1500,
      reasoning_effort: "low",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You reply with one JSON object only." },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(25_000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const json = (await res.json().catch(() => null)) as any;
  return extractJsonFromText(json?.choices?.[0]?.message?.content ?? "");
}

export async function writeCloudCaption(
  kv: KVNamespace,
  env: CloudEnv,
  input: { asin: string; mode: "carousel" | "reel"; count: number; product?: string; brand?: string },
): Promise<{ text: string; provider: string }> {
  const scrape = await scrapeAsinInCloud(kv, env, input.asin).catch(() => null);
  const product = scrape?.title || input.product || "Featured product";
  const brand = (input.brand || env.BRAND_HANDLE || "aurnecom").replace(/^@+/, "");
  const facts = scrape
    ? [
        scrape.brand ? `Brand: ${scrape.brand}` : "",
        scrape.price ? `Price: ${scrape.currency ?? ""}${scrape.price}` : "",
        scrape.features.length ? `Features:\n- ${scrape.features.join("\n- ")}` : "",
        scrape.description ? `Description: ${scrape.description}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "";

  const prompt = `Write one Instagram caption for @${brand}.
Product: ${product}
Format: ${input.mode === "reel" ? "Short-form Reel" : `${input.count}-slide Carousel`}
${facts ? `Verified facts:\n${facts}` : ""}
Rules:
- Concise, punchy copy grounded strictly in the facts above.
- Never mention any Amazon ASIN code (B0...) and never say "search Amazon".
- Include a clear friendly CTA in "cta" telling shoppers to DM "link" or comment "link" to get the direct link of the product.
- 6-9 lowercase hashtags.
Reply with JSON only: {"caption":"...","cta":"...","hashtags":["..."]}`;

  const geminiKey = (env.GEMINI_API_KEY ?? "").trim();
  const groqKey = (env.GROQ_API_KEY ?? "").trim();
  let parsed = await callGeminiJson(geminiKey, prompt);
  let provider = parsed ? "gemini" : "";
  if (!parsed) {
    parsed = await callGroqJson(groqKey, prompt);
    if (parsed) provider = "groq";
  }

  if (parsed && typeof parsed.caption === "string" && parsed.caption.trim()) {
    const cta = typeof parsed.cta === "string" && /\b(dm|link|comment)\b/i.test(parsed.cta) ? parsed.cta.trim() : DEFAULT_DM_CTA;
    const tags = Array.isArray(parsed.hashtags)
      ? [...new Set(parsed.hashtags.map((t: unknown) => `#${String(t).replace(/^#+/, "").replace(/[^a-z0-9_]/gi, "")}`))]
          .filter((t) => t.length > 1 && !/^#b0[a-z0-9]{8}$/i.test(t))
          .slice(0, 10)
      : ["#amazonfinds", `#${brand}`];
    return {
      text: [parsed.caption.trim(), cta, tags.join(" ")].filter(Boolean).join("\n\n").slice(0, 2200),
      provider,
    };
  }

  return {
    text: `${product}\n\n${DEFAULT_DM_CTA}\n\n#amazonfinds #musthaves #${brand.toLowerCase()}`,
    provider: "template",
  };
}

// -------------------------------- Async Cloud Instagram Publish + DO Finalizer

export async function startCloudPublishJob(
  kv: KVNamespace,
  env: CloudEnv,
  body: Record<string, any>,
): Promise<CloudPublishJob> {
  const runs = await loadCloudRuns(kv);
  const runId = String(body.runId ?? "").trim();
  const reqAsin = extractAsinClean(String(body.asin ?? "")) ?? String(body.asin ?? "").trim().toUpperCase();
  const targetRun = runs.find((r) => r.id === runId) ?? runs.find((r) => r.asin.toUpperCase() === reqAsin);
  if (!targetRun) throw new Error("Generated run not found in Cloud Studio yet.");

  const mode: "carousel" | "reel" = body.mode === "reel" ? "reel" : "carousel";
  const allItems = mode === "reel" ? targetRun.reels : targetRun.carousels;
  const reqFiles = Array.isArray(body.files) ? body.files.map(String) : [];
  const selected = reqFiles.length > 0 ? allItems.filter((item) => reqFiles.includes(item.name)) : mode === "reel" ? allItems.slice(0, 1) : allItems.slice(0, 10);
  if (selected.length === 0) throw new Error(`No ${mode} media files available on ${targetRun.asin}.`);

  const mediaUrls = selected.map((s) => s.url).filter((u) => /^https?:\/\//i.test(u));
  if (mediaUrls.length !== selected.length) {
    throw new Error("Media does not have a public HTTPS URL yet — run PC Cloud Sync or regenerate on Cloud Runner.");
  }

  const igStore = await loadCloudIgStore(kv, env);
  const creds = resolveCloudIgCredentials(igStore, env, String(body.igUserId ?? body.targetAccount ?? ""));
  const version = env.META_GRAPH_VERSION || "v23.0";

  let caption = typeof body.caption === "string" ? body.caption.trim() : "";
  if (!caption) {
    const drafted = await writeCloudCaption(kv, env, {
      asin: targetRun.asin,
      mode,
      count: selected.length,
      product: targetRun.item ?? undefined,
      brand: creds.username,
    });
    caption = drafted.text;
  }

  let childIds: string[] | undefined;
  let parentId: string | null = null;
  if (mode === "reel") {
    parentId = await createIgMediaContainer(creds.token, version, creds.igUserId, {
      media_type: "REELS",
      video_url: mediaUrls[0],
      share_to_feed: "true",
      caption,
    });
  } else if (mediaUrls.length === 1) {
    parentId = await createIgMediaContainer(creds.token, version, creds.igUserId, {
      image_url: mediaUrls[0],
      caption,
    });
  } else {
    childIds = await Promise.all(
      mediaUrls.map((url, idx) => {
        const itemKind = selected[idx]?.kind;
        return createIgMediaContainer(creds.token, version, creds.igUserId, {
          ...(itemKind === "video" ? { media_type: "VIDEO", video_url: url } : { image_url: url }),
          is_carousel_item: "true",
        });
      }),
    );
  }

  const job: CloudPublishJob = {
    id: `cpub_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 5)}`,
    runId: targetRun.id,
    asin: targetRun.asin,
    mode,
    files: selected.map((s) => s.name),
    mediaUrls,
    caption,
    igUserId: creds.igUserId,
    username: creds.username,
    phase: "running",
    stage: parentId ? "Processing media on Instagram…" : `Processing ${childIds?.length ?? 0} carousel slide(s)…`,
    childContainerIds: childIds,
    parentContainerId: parentId,
    mediaId: null,
    permalink: null,
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };

  const jobs = await loadCloudPublishJobs(kv);
  jobs.push(job);
  await saveCloudPublishJobs(kv, jobs);
  return job;
}

export async function advanceCloudPublishJobs(kv: KVNamespace, env: CloudEnv): Promise<{ activeRemaining: number }> {
  const jobs = await loadCloudPublishJobs(kv);
  const running = jobs.filter((j) => j.phase === "running");
  if (running.length === 0) return { activeRemaining: 0 };

  const igStore = await loadCloudIgStore(kv, env);
  const version = env.META_GRAPH_VERSION || "v23.0";
  let changed = false;

  for (const job of running) {
    try {
      const creds = resolveCloudIgCredentials(igStore, env, job.igUserId);
      if (!job.parentContainerId && job.childContainerIds && job.childContainerIds.length > 0) {
        const statuses = await Promise.all(
          job.childContainerIds.map((cid) => getIgContainerStatus(creds.token, version, cid).catch(() => ({ statusCode: "", status: "" }))),
        );
        const failed = statuses.find((s) => s.statusCode === "ERROR" || s.statusCode === "EXPIRED");
        if (failed) throw new Error(`Instagram rejected slide (${failed.status || failed.statusCode})`);
        const allReady = statuses.every((s) => !s.statusCode || s.statusCode === "FINISHED" || s.statusCode === "PUBLISHED");
        if (allReady) {
          job.parentContainerId = await createIgMediaContainer(creds.token, version, creds.igUserId, {
            media_type: "CAROUSEL",
            children: job.childContainerIds.join(","),
            caption: job.caption,
          });
          job.stage = "Assembling carousel post…";
          changed = true;
        }
        continue;
      }

      if (job.parentContainerId) {
        const st = await getIgContainerStatus(creds.token, version, job.parentContainerId).catch(() => ({ statusCode: "", status: "" }));
        if (st.statusCode === "ERROR" || st.statusCode === "EXPIRED") {
          throw new Error(`Instagram rejected media (${st.status || st.statusCode})`);
        }
        if (st.statusCode === "IN_PROGRESS") continue;

        const mediaId = await publishIgContainer(creds.token, version, creds.igUserId, job.parentContainerId);
        const permalink = await fetchIgPermalink(creds.token, version, mediaId);
        job.mediaId = mediaId;
        job.permalink = permalink;
        job.phase = "done";
        job.stage = permalink ? `Published on @${creds.username}` : `Published (${mediaId})`;
        job.finishedAt = new Date().toISOString();
        changed = true;

        // Record into cloud:runs
        const runs = await loadCloudRuns(kv);
        const run = runs.find((r) => r.id === job.runId);
        if (run) {
          run.published.unshift({
            publishedAt: job.finishedAt,
            mode: job.mode,
            username: creds.username,
            igUserId: creds.igUserId,
            mediaId,
            permalink,
            caption: job.caption,
          });
          await saveCloudRuns(kv, runs);
        }

        // Auto-enable 24/7 Auto-DM rule for newly published Reel
        if (job.mode === "reel") {
          const link = `https://www.amazon.in/dp/${job.asin}`;
          await syncStateFromLocal(kv, { brand: creds.username, igUserId: creds.igUserId }, {
            pollingEnabled: true,
            rules: {
              [mediaId]: {
                mediaId,
                permalink,
                asin: job.asin,
                link,
                variations: [
                  `Hi {name}, thanks for commenting! Grab yours directly here: {link}\n\nRegards,\n@${creds.username}`,
                  `Hey {name}! Here is your direct Amazon link: {link}\n\nRegards,\n@${creds.username}`,
                ],
                commentReplies: [
                  "Hi {name}, check your DM — just sent the link!",
                  "Sent the direct link to your inbox {name}!",
                ],
                enabled: true,
              },
            },
          }).catch(() => {});
        }
      }
    } catch (err) {
      job.phase = "error";
      job.error = err instanceof Error ? err.message : String(err);
      job.stage = job.error;
      job.finishedAt = new Date().toISOString();
      changed = true;
    }
  }

  if (changed) await saveCloudPublishJobs(kv, jobs);
  return { activeRemaining: jobs.filter((j) => j.phase === "running").length };
}

// -------------------------------- GitHub Actions Cloud Runner Dispatch

export async function dispatchGithubGeneration(
  kv: KVNamespace,
  env: CloudEnv,
  input: { asins: string[]; country?: string; prompt?: string },
): Promise<{ enqueued: CloudGenJob[]; ghDispatched: boolean }> {
  const ghToken = (env.GITHUB_TOKEN ?? "").trim();
  if (!ghToken) {
    throw new Error("GITHUB_TOKEN secret is not configured in Cloudflare Worker yet — add a GitHub PAT with Actions access.");
  }
  const repo = (env.GITHUB_REPO || "vrajsavanii/aureonecom").trim();
  const workflowId = (env.GITHUB_WORKFLOW_ID || "generate.yml").trim();
  const asins = parseAsinList(input.asins);
  if (asins.length === 0) throw new Error("Provide at least one valid Amazon ASIN (e.g. B0HS9XKTQT).");

  const existingJobs = await loadCloudJobs(kv);
  const now = new Date().toISOString();
  const created: CloudGenJob[] = asins.map((asin) => ({
    id: `gh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    asin,
    item: asin,
    phase: "queued",
    note: "Starting GitHub 7 GB Ubuntu runner…",
    steps: defaultPixiiSteps(),
    accountLabel: "Cloud Runner",
    startedAt: now,
    finishedAt: null,
    runId: null,
    fileCount: 0,
    error: null,
  }));

  const ghRes = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflowId}/dispatches`, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${ghToken}`,
      "user-agent": "aureon-cloud-studio",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: {
        asins: asins.join(","),
        country: (input.country || "IN").toUpperCase().slice(0, 2),
        prompt: input.prompt || "",
        jobIds: created.map((j) => j.id).join(","),
      },
    }),
    signal: AbortSignal.timeout(12_000),
  });

  if (!ghRes.ok) {
    const errText = await ghRes.text().catch(() => "");
    throw new Error(`GitHub Actions dispatch failed (${ghRes.status}): ${errText.slice(0, 180)}`);
  }

  await saveCloudJobs(kv, [...existingJobs, ...created]);
  return { enqueued: created, ghDispatched: true };
}

export async function applyCloudJobUpdate(
  kv: KVNamespace,
  body: Partial<CloudGenJob> & { jobId?: string },
): Promise<CloudGenJob | null> {
  const id = String(body.jobId ?? body.id ?? "").trim();
  if (!id) return null;
  const jobs = await loadCloudJobs(kv);
  const idx = jobs.findIndex((j) => j.id === id);
  if (idx < 0) return null;
  const prev = jobs[idx];
  jobs[idx] = {
    ...prev,
    ...(body.phase ? { phase: body.phase } : {}),
    ...(typeof body.note === "string" ? { note: body.note } : {}),
    ...(Array.isArray(body.steps) ? { steps: body.steps } : {}),
    ...(typeof body.accountLabel === "string" ? { accountLabel: body.accountLabel } : {}),
    ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
    ...(typeof body.fileCount === "number" ? { fileCount: body.fileCount } : {}),
    ...(body.error !== undefined ? { error: body.error } : {}),
    ...(body.finishedAt !== undefined ? { finishedAt: body.finishedAt } : {}),
    ...(body.ghRunUrl !== undefined ? { ghRunUrl: body.ghRunUrl } : {}),
  };
  await saveCloudJobs(kv, jobs);
  return jobs[idx];
}

export async function upsertCloudRuns(kv: KVNamespace, incomingRuns: CloudRunRecord[]): Promise<CloudRunRecord[]> {
  const current = await loadCloudRuns(kv);
  const byId = new Map<string, CloudRunRecord>();
  for (const r of current) byId.set(r.id, r);
  for (const r of incomingRuns) {
    if (!r?.id || !r?.asin) continue;
    const prev = byId.get(r.id);
    const mergedPublished = prev && r.published.length === 0 ? prev.published : r.published ?? [];
    byId.set(r.id, { ...r, published: mergedPublished });
  }
  const sorted = [...byId.values()].sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
  await saveCloudRuns(kv, sorted);
  return sorted;
}

// -------------------------------- Cloud Overview & Assistant Chat

export async function buildCloudOverviewPayload(
  kv: KVNamespace,
  env: CloudEnv,
  rawEndpoint: Record<string, any> | null,
  originUrl = "https://aureon-autodm.aureonecom.workers.dev",
) {
  const defaults = {
    brand: (env.BRAND_HANDLE || "aurnecom").replace(/^@+/, ""),
    igUserId: env.META_IG_USER_ID || "",
  };
  const [runs, scrapes, jobs, pubJobs, igAccounts, pool, chat, dmState, igOAuth] = await Promise.all([
    loadCloudRuns(kv),
    loadCloudScrapes(kv),
    loadCloudJobs(kv),
    loadCloudPublishJobs(kv),
    publicIgAccountsSnapshot(kv, env),
    publicPixiiPoolSnapshot(await loadCloudPixiiPool(kv)),
    loadCloudChat(kv),
    loadWorkerState(kv, defaults),
    getIgOAuthAvailability(kv, env, originUrl),
  ]);
  const activeIg = igAccounts.accounts.find((a) => a.active) ?? igAccounts.accounts[0] ?? null;

  return {
    pcOnline: Boolean(rawEndpoint?.pcOnline),
    cloudStudioEnabled: true,
    hasGithubRunner: Boolean((env.GITHUB_TOKEN ?? "").trim()),
    tunnelUrl: rawEndpoint?.tunnelUrl ?? null,
    lanUrl: rawEndpoint?.lanUrl ?? null,
    appVersion: rawEndpoint?.appVersion ?? null,
    snapshot: {
      concurrency: 3,
      jobs,
      publishJobs: pubJobs,
    },
    pool,
    ig: {
      connected: Boolean(activeIg),
      username: activeIg?.username ?? null,
      igUserId: activeIg?.igUserId ?? null,
      brand: activeIg?.username ?? dmState.brand,
      error: activeIg ? null : "No Instagram account connected",
    },
    igAccounts,
    igOAuth,
    runs,
    scrapes,
    chat: { messages: chat.slice(-25), busy: false, pipeline: null },
  };
}

export async function executeCloudChatTurn(
  kv: KVNamespace,
  env: CloudEnv,
  rawMessage: string,
  ensurePublishAlarm?: () => Promise<void>,
) {
  const text = rawMessage.trim();
  const chat = await loadCloudChat(kv);
  const now = new Date().toISOString();
  chat.push({ id: `u_${Date.now().toString(36)}`, role: "user", text, createdAt: now });

  const lower = text.toLowerCase();
  const actions: Array<{ tool: string; summary: string; ok: boolean }> = [];
  let replyText = "";

  const asins = parseAsinList(text);
  const wantsPost = /\b(post|publish|share|upload)\b|\binsta(gram)?\b/.test(lower);
  const wantsGen = /\b(generat\w*|create|make|render|build)\b/.test(lower);
  const wantsScrape = /\b(scrape|fetch|details)\b/.test(lower);
  const wantsCaption = /\b(caption|copy|hashtags?)\b/.test(lower);

  const emailLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /[^\s@]+@[^\s@]+\.[^\s@]+/.test(l) && !/https?:\/\/(www\.)?amazon\./i.test(l));

  try {
    if (emailLines.length > 0) {
      const res = await mutateCloudPixiiPool(kv, "add_bulk", { text: emailLines.join("\n") });
      actions.push({ tool: "add_accounts_pool", summary: `Added ${res.added} Pixii account(s)`, ok: true });
      replyText = `Added ${res.added} Pixii mail(s) to Cloud pool. Total: ${res.pool.total}, Ready: ${res.pool.readyCount}.`;
    } else if (asins.length > 0 && wantsPost) {
      const runs = await loadCloudRuns(kv);
      const targetRun = runs.find((r) => r.asin === asins[0]);
      const targetMatch = /(?:^|\s)@([A-Za-z0-9._]{2,40})\b/.exec(text);
      const targetAcc = targetMatch ? targetMatch[1] : undefined;
      const mode: "carousel" | "reel" = /\breel|video\b/.test(lower) ? "reel" : "carousel";
      if (!targetRun) {
        const gen = await dispatchGithubGeneration(kv, env, { asins: [asins[0]] });
        actions.push({ tool: "dispatch_github_generation", summary: `Started Cloud generation for ${asins[0]}`, ok: true });
        replyText = `${asins[0]} has not been generated yet. Dispatched GitHub Cloud Runner (${gen.enqueued[0].id}) — open Studio tab to monitor progress, then post from Gallery.`;
      } else {
        const job = await startCloudPublishJob(kv, env, {
          runId: targetRun.id,
          asin: targetRun.asin,
          mode,
          autoCaption: true,
          targetAccount: targetAcc,
        });
        if (ensurePublishAlarm) await ensurePublishAlarm();
        actions.push({ tool: "cloud_publish", summary: `Publishing ${asins[0]} (${mode}) to @${job.username}`, ok: true });
        replyText = `Writing grounded DM-link caption and publishing **${asins[0]}** (${mode}) to **@${job.username}** directly from Cloudflare! Check Studio / Gallery for the live Instagram link.`;
      }
    } else if (asins.length > 0 && wantsCaption && !wantsPost) {
      const mode: "carousel" | "reel" = /\breel|video\b/.test(lower) ? "reel" : "carousel";
      const cap = await writeCloudCaption(kv, env, { asin: asins[0], mode, count: 4 });
      actions.push({ tool: "write_caption", summary: `Drafted ${mode} caption via ${cap.provider}`, ok: true });
      replyText = `Drafted ${mode} caption for ${asins[0]} (${cap.provider}):\n\n${cap.text}`;
    } else if (asins.length > 0 && wantsScrape && !wantsGen) {
      const sc = await scrapeAsinInCloud(kv, env, asins[0], "IN", true);
      actions.push({ tool: "scrape_asin", summary: sc ? `Scraped ${sc.title}` : `Could not scrape ${asins[0]}`, ok: Boolean(sc) });
      replyText = sc ? `Scraped **${sc.asin}**: ${sc.title}${sc.price ? ` (${sc.currency ?? ""}${sc.price})` : ""}` : `Scrape failed — verify APIFY_TOKEN in Cloudflare secrets.`;
    } else if (asins.length > 0 && (wantsGen || asins.length >= 1)) {
      const gen = await dispatchGithubGeneration(kv, env, { asins });
      actions.push({ tool: "dispatch_github_generation", summary: `Dispatched Cloud generation for ${asins.join(", ")}`, ok: true });
      replyText = `Started Cloud Runner (GitHub 7 GB Ubuntu) for **${asins.join(", ")}**! Open the **Studio** tab to watch live step progress — media will appear automatically in **Gallery** when finished.`;
    } else if (/\bauto-?dm\b|\bcomments?\b|\breply\b/.test(lower)) {
      const token = (env.META_ACCESS_TOKEN ?? "").trim();
      const report = token
        ? await runWorkerPollCycle({
            kv,
            token,
            version: env.META_GRAPH_VERSION || "v23.0",
            defaults: { brand: (env.BRAND_HANDLE || "aurnecom").replace(/^@+/, ""), igUserId: env.META_IG_USER_ID || "" },
            source: "manual",
            dryRun: false,
            allRules: true,
          })
        : null;
      actions.push({ tool: "autodm_scan", summary: report ? `Scanned ${report.checkedRules} rules, sent ${report.sent} DM(s)` : "Checked Auto-DM state", ok: true });
      replyText = report
        ? `Auto-DM scan finished: checked ${report.checkedRules} Reel(s), ${report.checkedComments} comments, sent ${report.sent} DM(s).`
        : "24/7 Auto-DM engine is running in Cloudflare (add META_ACCESS_TOKEN if scanning manually).";
    } else {
      // General conversation via Groq / Gemini grounded in Cloud Studio snapshot
      const overview = await buildCloudOverviewPayload(kv, env, null);
      const contextSummary = `Studio Cloud Status:
- Pixii Pool: ${overview.pool.readyCount} ready / ${overview.pool.total} total (${overview.pool.usedCount} used)
- Default IG: ${overview.ig.username ? `@${overview.ig.username}` : "Not linked"} (${overview.igAccounts.accounts.map((a) => `@${a.username}`).join(", ") || "none"})
- Gallery ASINs: ${overview.runs.slice(0, 12).map((r) => `${r.asin} (${r.carousels.length} imgs, ${r.reels.length} reels)`).join(", ") || "none"}
- Active Jobs: ${overview.snapshot.jobs.filter((j) => j.phase === "running" || j.phase === "queued").length}`;

      const prompt = `You are Aureon Content Studio Copilot running 24/7 on Cloudflare (no PC needed).
${contextSummary}
User said: "${text}"
Reply helpfully in plain concise English (under 150 words). Tell the user what they can do (paste an ASIN to generate on Cloud Runner, ask to post a Gallery ASIN onto any @account, check Auto-DM, or paste Pixii email:password lines).
Reply with JSON: {"reply":"..."}`;

      const ai =
        (await callGeminiJson((env.GEMINI_API_KEY ?? "").trim(), prompt)) ??
        (await callGroqJson((env.GROQ_API_KEY ?? "").trim(), prompt));
      replyText =
        typeof ai?.reply === "string" && ai.reply.trim()
          ? ai.reply.trim()
          : `${contextSummary}\n\nSend an ASIN (e.g. "Generate B0HS9XKTQT"), ask to post ("Post B0... reel to @${overview.ig.username || "account"}"), or check Auto-DM anytime.`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    actions.push({ tool: "cloud_assistant", summary: msg, ok: false });
    replyText = `Could not complete request: ${msg}`;
  }

  const reply: CloudChatMessage = {
    id: `a_${Date.now().toString(36)}`,
    role: "assistant",
    text: replyText,
    createdAt: new Date().toISOString(),
    actions,
  };
  chat.push(reply);
  await saveCloudChat(kv, chat);
  return { messages: chat.slice(-25), reply };
}
