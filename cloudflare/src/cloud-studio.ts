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
  ADMIN_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  APIFY_TOKEN?: string;
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  GITHUB_WORKFLOW_ID?: string;
  META_APP_ID?: string;
  META_IG_APP_ID?: string;
  META_IG_APP_SECRET?: string;
  GDRIVE_SCRIPT_URL?: string;
  GDRIVE_CLIENT_ID?: string;
  GDRIVE_CLIENT_SECRET?: string;
  GDRIVE_REFRESH_TOKEN?: string;
  GDRIVE_FOLDER_ID?: string;
};

export type CloudMediaItem = {
  name: string;
  label: string;
  url: string;
  size: number;
  kind: "image" | "video" | "other";
  driveFileId?: string;
  driveViewUrl?: string;
  driveUrl?: string;
  proxyUrl?: string;
  downloadUrl?: string;
};

export type CloudTimingRecord = {
  jobId: string;
  asin: string;
  mode: "cloud" | "pc";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
};

export type CloudTimingStats = {
  sampleCount: number;
  avgDurationMs: number | null;
  minDurationMs: number | null;
  maxDurationMs: number | null;
  cloudSampleCount: number;
  cloudAvgMs: number | null;
  pcSampleCount: number;
  pcAvgMs: number | null;
  baselineCloudMs: number;
  baselinePcMs: number;
};

export type CloudGDriveConfig = {
  scriptUrl?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  folderId?: string;
  updatedAt?: string;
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

export type CloudWatermarkPosition = "bottom-right" | "bottom-left" | "top-right" | "top-left";

export type CloudIgBrandProfile = {
  brandName: string;
  niche: string;
  visualStyle: string;
  watermarkText: string;
  watermarkEnabled: boolean;
  watermarkPosition: CloudWatermarkPosition;
  videoBrandNote: string;
  hashtags: string;
};

export type CloudRunRecord = {
  id: string;
  asin: string;
  generationId: string;
  item: string | null;
  savedAt: string;
  targetIgUserId?: string | null;
  targetUsername?: string | null;
  brandName?: string | null;
  watermarkApplied?: boolean;
  watermarkedFor?: string | null;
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
  targetIgUserId?: string | null;
  targetUsername?: string | null;
  brandName?: string | null;
  startedAt: string;
  finishedAt: string | null;
  runId: string | null;
  fileCount: number;
  error: string | null;
  ghRunUrl?: string | null;
  durationMs?: number | null;
  estimatedTotalMs?: number;
  estimateSource?: "records" | "baseline";
  estimateSamples?: number;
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
  brandProfile?: Partial<CloudIgBrandProfile> | null;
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
const KV_TIMING_RECORDS = "cloud:timing_records";
const KV_GDRIVE_CONFIG = "cloud:gdrive:config";

const DEFAULT_DM_CTA = 'DM "link" or comment "link" to get the direct link of the product!';

function defaultPixiiSteps(): CloudJobStep[] {
  return [
    { id: "boot", label: "Launch Cloud Runner & Chromium", state: "pending" },
    { id: "login", label: "Sign in to Pixii", state: "pending" },
    { id: "setup", label: "Configure Amazon India ASIN", state: "pending" },
    { id: "images", label: "Generate Default Listing Images", state: "pending" },
    { id: "gallery", label: "Generate 3 High-Conversion Prompt Images", state: "pending" },
    { id: "videos", label: "Render 3 Hindi DM-Link Reels", state: "pending" },
    { id: "upload", label: "Upload Images & Reels to Cloud Gallery", state: "pending" },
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
  // Seed env fallback only before KV store has ever been initialized, so disconnected accounts stay removed.
  if (raw === null && envToken && envIgId && !accounts.some((a) => a.igUserId === envIgId)) {
    accounts.unshift({
      igUserId: envIgId,
      username: (env.BRAND_HANDLE || "aureonvendor").replace(/^@+/, ""),
      token: envToken,
      loginType: envToken.startsWith("IG") ? "instagram" : "facebook",
      addedAt: new Date().toISOString(),
    });
  }
  if (!activeIgUserId && accounts[0]) activeIgUserId = accounts[0].igUserId;
  return { activeIgUserId, accounts };
}

const VALID_WM_POS = new Set<CloudWatermarkPosition>(["bottom-right", "bottom-left", "top-right", "top-left"]);

export function normalizeCloudBrandProfile(raw: unknown, username?: string | null): CloudIgBrandProfile {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const handle = String(username ?? "").trim().replace(/^@+/, "");
  const rawBrand = typeof obj.brandName === "string" ? obj.brandName.trim() : "";
  const rawWm = typeof obj.watermarkText === "string" ? obj.watermarkText.trim() : "";
  const rawPos = typeof obj.watermarkPosition === "string" ? obj.watermarkPosition.trim().toLowerCase() : "";
  const pos: CloudWatermarkPosition = VALID_WM_POS.has(rawPos as CloudWatermarkPosition)
    ? (rawPos as CloudWatermarkPosition)
    : "bottom-right";
  return {
    brandName: rawBrand || handle,
    niche: typeof obj.niche === "string" ? obj.niche.trim() : "",
    visualStyle: typeof obj.visualStyle === "string" ? obj.visualStyle.trim() : "",
    watermarkText: rawWm || (handle ? `@${handle}` : rawBrand || ""),
    watermarkEnabled: obj.watermarkEnabled !== false,
    watermarkPosition: pos,
    videoBrandNote: typeof obj.videoBrandNote === "string" ? obj.videoBrandNote.trim() : "",
    hashtags: typeof obj.hashtags === "string" ? obj.hashtags.trim() : "",
  };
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
      brandProfile: normalizeCloudBrandProfile(a.brandProfile, a.username),
    })),
  };
}

function resolveCloudIgCredentials(
  store: CloudIgStore,
  env: CloudEnv,
  target?: string | null,
): { token: string; igUserId: string; username: string; brandProfile: CloudIgBrandProfile } {
  const q = (target ?? "").trim().replace(/^@+/, "");
  if (q) {
    const match = store.accounts.find((a) => a.igUserId === q || a.username.toLowerCase() === q.toLowerCase());
    if (match) {
      return {
        token: match.token,
        igUserId: match.igUserId,
        username: match.username,
        brandProfile: normalizeCloudBrandProfile(match.brandProfile, match.username),
      };
    }
    throw new Error(`Instagram account "${target}" is not connected — check Settings -> Instagram Accounts.`);
  }
  const active = store.accounts.find((a) => a.igUserId === store.activeIgUserId) ?? store.accounts[0];
  if (active) {
    return {
      token: active.token,
      igUserId: active.igUserId,
      username: active.username,
      brandProfile: normalizeCloudBrandProfile(active.brandProfile, active.username),
    };
  }
  const envToken = (env.META_ACCESS_TOKEN ?? "").trim();
  const envIgId = (env.META_IG_USER_ID ?? "").trim();
  if (envToken && envIgId) {
    const username = (env.BRAND_HANDLE || "aureonvendor").replace(/^@+/, "");
    return {
      token: envToken,
      igUserId: envIgId,
      username,
      brandProfile: normalizeCloudBrandProfile(null, username),
    };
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
    const existingBrand = idx >= 0 ? store.accounts[idx].brandProfile : undefined;
    const entry: StoredCloudIgAccount = {
      igUserId: acc.igUserId,
      username: acc.username,
      token: input.token.trim(),
      loginType: acc.loginType,
      addedAt: idx >= 0 ? store.accounts[idx].addedAt : new Date().toISOString(),
      brandProfile: existingBrand ?? normalizeCloudBrandProfile(null, acc.username),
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

export async function updateCloudIgBrandProfile(
  kv: KVNamespace,
  env: CloudEnv,
  input: Record<string, unknown>,
) {
  const store = await loadCloudIgStore(kv, env);
  const q = String(input.igUserId ?? input.username ?? store.activeIgUserId ?? "").trim().replace(/^@+/, "");
  const idx = store.accounts.findIndex((a) => a.igUserId === q || a.username.toLowerCase() === q.toLowerCase());
  if (idx < 0) throw new Error("Instagram account not found");

  const target = store.accounts[idx];
  const merged = normalizeCloudBrandProfile(
    { ...(target.brandProfile ?? {}), ...input },
    target.username,
  );
  store.accounts[idx] = { ...target, brandProfile: merged };
  await kv.put(KV_IG, JSON.stringify(store));
  return {
    ok: true,
    igUserId: target.igUserId,
    username: target.username,
    brandProfile: merged,
    igAccounts: await publicIgAccountsSnapshot(kv, env),
  };
}

export async function assignCloudRunAccount(
  kv: KVNamespace,
  env: CloudEnv,
  input: { runId?: string; igUserId?: string; targetAccount?: string },
) {
  const runId = String(input.runId ?? "").trim();
  if (!runId) throw new Error("Missing runId");
  const runs = await loadCloudRuns(kv);
  const idx = runs.findIndex((r) => r.id === runId);
  if (idx < 0) throw new Error("Generated run not found");
  const run = runs[idx];
  if (run.published.length > 0) {
    const pub = run.published[0];
    throw new Error(`${run.asin} is already published to @${pub.username} and cannot be reassigned.`);
  }
  const igStore = await loadCloudIgStore(kv, env);
  const creds = resolveCloudIgCredentials(igStore, env, input.igUserId || input.targetAccount);
  runs[idx] = {
    ...run,
    targetIgUserId: creds.igUserId,
    targetUsername: creds.username,
    brandName: creds.brandProfile.brandName || creds.username,
  };
  await saveCloudRuns(kv, runs);
  return { ok: true, run: runs[idx] };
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
      : `https://www.facebook.com/${encodeURIComponent(version)}/dialog/oauth?client_id=${encodeURIComponent(creds.fbAppId)}&redirect_uri=${encodeURIComponent(availability.redirectUri)}&response_type=code&scope=${encodeURIComponent("instagram_basic,instagram_content_publish,instagram_manage_comments,instagram_manage_messages,pages_messaging,pages_show_list,pages_read_engagement,pages_manage_posts")}&state=${encodeURIComponent(state)}`;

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
  input: {
    asin: string;
    mode: "carousel" | "reel";
    count: number;
    product?: string;
    brand?: string;
    brandProfile?: Partial<CloudIgBrandProfile> | null;
  },
): Promise<{ text: string; provider: string }> {
  const scrape = await scrapeAsinInCloud(kv, env, input.asin).catch(() => null);
  const product = scrape?.title || input.product || "Featured product";
  const brand = (input.brand || env.BRAND_HANDLE || "aurnecom").replace(/^@+/, "");
  const displayBrand = String(input.brandProfile?.brandName ?? "").trim();
  const niche = String(input.brandProfile?.niche ?? "").trim();
  const extraTags = String(input.brandProfile?.hashtags ?? "")
    .split(/[\s,;]+/)
    .map((t) => t.trim().replace(/^#+/, "").replace(/[^a-z0-9_]/gi, ""))
    .filter((t) => t.length > 1 && !/^b0[a-z0-9]{8}$/i.test(t))
    .slice(0, 6)
    .map((t) => `#${t}`);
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

  const brandMeta = [
    displayBrand && displayBrand.toLowerCase() !== brand.toLowerCase() ? `Page display name: ${displayBrand}` : "",
    niche ? `Page niche & voice: ${niche}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const prompt = `Write one Instagram caption for @${brand}.
${brandMeta ? `${brandMeta}\n` : ""}Product: ${product}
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
    const rawTags = Array.isArray(parsed.hashtags) ? parsed.hashtags : [];
    const tags = [
      ...new Set([
        ...extraTags,
        ...rawTags.map((t: unknown) => `#${String(t).replace(/^#+/, "").replace(/[^a-z0-9_]/gi, "")}`),
      ]),
    ]
      .filter((t) => t.length > 1 && !/^#b0[a-z0-9]{8}$/i.test(t))
      .slice(0, 10);
    return {
      text: [parsed.caption.trim(), cta, (tags.length > 0 ? tags : ["#amazonfinds", `#${brand}`]).join(" ")].filter(Boolean).join("\n\n").slice(0, 2200),
      provider,
    };
  }

  const fallbackTags = [...new Set([...extraTags, "#amazonfinds", "#musthaves", `#${brand.toLowerCase()}`])].slice(0, 10);
  return {
    text: `${product}\n\n${DEFAULT_DM_CTA}\n\n${fallbackTags.join(" ")}`,
    provider: "template",
  };
}

function sameIgPage(a?: { igUserId?: string | null; username?: string | null }, b?: { igUserId?: string | null; username?: string | null }): boolean {
  const idA = (a?.igUserId ?? "").trim();
  const idB = (b?.igUserId ?? "").trim();
  if (idA && idB) return idA === idB;
  const uA = (a?.username ?? "").trim().replace(/^@+/, "").toLowerCase();
  const uB = (b?.username ?? "").trim().replace(/^@+/, "").toLowerCase();
  return Boolean(uA && uB && uA === uB);
}

function resolveRunAssignedAccount(run: CloudRunRecord): { igUserId: string | null; username: string | null } {
  const pub = run.published?.[0];
  if (pub) {
    return {
      igUserId: pub.igUserId ?? run.targetIgUserId ?? null,
      username: pub.username ?? run.targetUsername ?? null,
    };
  }
  return {
    igUserId: run.targetIgUserId ?? null,
    username: run.targetUsername ?? null,
  };
}

function assertExclusiveProductPage(
  runs: CloudRunRecord[],
  asin: string,
  targetRun: CloudRunRecord | null,
  target: { igUserId: string; username: string },
  allowCrossPost = false,
): void {
  if (allowCrossPost) return;
  if (targetRun) {
    const owner = resolveRunAssignedAccount(targetRun);
    if ((owner.igUserId || owner.username) && !sameIgPage(owner, target)) {
      const label = owner.username ? `@${owner.username}` : owner.igUserId;
      throw new Error(`${asin} is locked to ${label} (1 product = 1 page). Publish to ${label} or reassign it first.`);
    }
  }
  const cleanAsin = asin.trim().toUpperCase();
  for (const r of runs) {
    if (r.asin.trim().toUpperCase() !== cleanAsin) continue;
    for (const p of r.published ?? []) {
      const pAcc = { igUserId: p.igUserId ?? null, username: p.username ?? null };
      if ((pAcc.igUserId || pAcc.username) && !sameIgPage(pAcc, target)) {
        const label = p.username ? `@${p.username}` : p.igUserId;
        throw new Error(`${cleanAsin} was already published on ${label} (1 product = 1 page).`);
      }
    }
  }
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
  const explicitTarget = String(body.igUserId ?? body.targetAccount ?? "").trim();
  const fallbackOwner = !explicitTarget ? resolveRunAssignedAccount(targetRun) : null;
  const creds = resolveCloudIgCredentials(igStore, env, explicitTarget || fallbackOwner?.igUserId || fallbackOwner?.username || "");
  assertExclusiveProductPage(runs, targetRun.asin, targetRun, creds, body.allowCrossPost === true);
  const version = env.META_GRAPH_VERSION || "v23.0";

  let caption = typeof body.caption === "string" ? body.caption.trim() : "";
  if (!caption) {
    const drafted = await writeCloudCaption(kv, env, {
      asin: targetRun.asin,
      mode,
      count: selected.length,
      product: targetRun.item ?? undefined,
      brand: creds.username,
      brandProfile: creds.brandProfile,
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

        // Record into cloud:runs and lock product owner if neutral
        const runs = await loadCloudRuns(kv);
        const run = runs.find((r) => r.id === job.runId);
        if (run) {
          if (!run.targetIgUserId) run.targetIgUserId = creds.igUserId;
          if (!run.targetUsername) run.targetUsername = creds.username;
          if (!run.brandName) run.brandName = creds.brandProfile.brandName || creds.username;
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

        // Only auto-enable 24/7 Auto-DM rule when the Reel was published on the configured primary Auto-DM account
        if (job.mode === "reel") {
          const defaultBrand = (env.BRAND_HANDLE || "aurnecom").replace(/^@+/, "");
          const dmState = await loadWorkerState(kv, { brand: defaultBrand, igUserId: env.META_IG_USER_ID || "" }).catch(() => null);
          const primaryAutoDmId = (dmState?.igUserId || env.META_IG_USER_ID || "").trim();
          if (primaryAutoDmId && creds.igUserId === primaryAutoDmId) {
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
  input: {
    asins: string[];
    country?: string;
    prompt?: string;
    galleryPrompt?: string;
    videoFormats?: string;
    videoPrompt?: string;
    targetIgUserId?: string;
    targetUsername?: string;
    allowCrossPost?: boolean;
  },
): Promise<{ enqueued: CloudGenJob[]; ghDispatched: boolean }> {
  const ghToken = (env.GITHUB_TOKEN ?? "").trim();
  if (!ghToken) {
    throw new Error("GITHUB_TOKEN secret is not configured in Cloudflare Worker yet — add a GitHub PAT with Actions access.");
  }
  const repo = (env.GITHUB_REPO || "vrajsavanii/aureonecom").trim();
  const workflowId = (env.GITHUB_WORKFLOW_ID || "generate.yml").trim();
  const asins = parseAsinList(input.asins);
  if (asins.length === 0) throw new Error("Provide at least one valid Amazon ASIN (e.g. B0HS9XKTQT).");

  const [igStore, runs, existingJobs] = await Promise.all([
    loadCloudIgStore(kv, env),
    loadCloudRuns(kv),
    loadCloudJobs(kv),
  ]);
  const explicitTarget = String(input.targetIgUserId ?? input.targetUsername ?? "").trim();
  const targetCreds =
    explicitTarget || igStore.accounts.length > 0
      ? resolveCloudIgCredentials(igStore, env, explicitTarget || undefined)
      : null;

  if (targetCreds && !input.allowCrossPost) {
    for (const asin of asins) {
      assertExclusiveProductPage(runs, asin, null, targetCreds, false);
    }
  }

  const now = new Date().toISOString();
  const created: CloudGenJob[] = asins.map((asin) => ({
    id: `gh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    asin,
    item: asin,
    phase: "running",
    note: targetCreds
      ? `Starting Cloud Runner for @${targetCreds.username}…`
      : "Starting GitHub 7 GB Ubuntu runner…",
    steps: defaultPixiiSteps().map((s, idx) => (idx === 0 ? { ...s, state: "active" } : s)),
    accountLabel: "Cloud Runner",
    targetIgUserId: targetCreds?.igUserId ?? null,
    targetUsername: targetCreds?.username ?? null,
    brandName: targetCreds?.brandProfile.brandName ?? targetCreds?.username ?? null,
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
        galleryPrompt: input.galleryPrompt || "",
        videoFormats: input.videoFormats || "",
        videoPrompt: input.videoPrompt || "",
        jobIds: created.map((j) => j.id).join(","),
        targetIgUserId: targetCreds?.igUserId ?? "",
        targetUsername: targetCreds?.username ?? "",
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
  const isResuming = body.phase === "running" || body.phase === "queued";
  jobs[idx] = {
    ...prev,
    ...(body.phase ? { phase: body.phase } : {}),
    ...(isResuming && body.error === undefined ? { error: null } : {}),
    ...(isResuming && body.finishedAt === undefined ? { finishedAt: null } : {}),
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
  if (jobs[idx].phase === "done") {
    await recordJobTiming(kv, jobs[idx]).catch(() => {});
  }
  return jobs[idx];
}

// -------------------------------- Historical Timing Calculations

export async function loadCloudTimingRecords(kv: KVNamespace): Promise<CloudTimingRecord[]> {
  const raw = await kv.get<CloudTimingRecord[]>(KV_TIMING_RECORDS, "json").catch(() => null);
  return Array.isArray(raw)
    ? raw.filter((r) => r && typeof r.durationMs === "number" && r.durationMs >= 10_000 && r.durationMs <= 3_600_000)
    : [];
}

export async function upsertCloudTimingRecords(
  kv: KVNamespace,
  incoming: CloudTimingRecord[],
): Promise<CloudTimingRecord[]> {
  const current = await loadCloudTimingRecords(kv);
  const byId = new Map<string, CloudTimingRecord>();
  for (const r of current) byId.set(r.jobId, r);
  for (const r of incoming) {
    if (!r?.jobId || typeof r.durationMs !== "number" || r.durationMs < 10_000 || r.durationMs > 3_600_000) continue;
    byId.set(r.jobId, r);
  }
  const merged = [...byId.values()]
    .sort((a, b) => (a.finishedAt || "").localeCompare(b.finishedAt || ""))
    .slice(-40);
  await kv.put(KV_TIMING_RECORDS, JSON.stringify(merged));
  return merged;
}

async function recordJobTiming(kv: KVNamespace, job: CloudGenJob): Promise<void> {
  if (!job.startedAt || !job.finishedAt) return;
  const start = Date.parse(job.startedAt);
  const end = Date.parse(job.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  const durationMs = end - start;
  if (durationMs < 10_000 || durationMs > 3_600_000) return;
  await upsertCloudTimingRecords(kv, [
    {
      jobId: job.id,
      asin: job.asin,
      mode: job.id.startsWith("gh_") ? "cloud" : "pc",
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs,
    },
  ]);
}

export function computeCloudTimingStats(records: CloudTimingRecord[], jobs: CloudGenJob[]): CloudTimingStats {
  const byId = new Map<string, CloudTimingRecord>();
  for (const r of records) byId.set(r.jobId, r);
  for (const j of jobs) {
    if (j.phase !== "done" || !j.startedAt || !j.finishedAt || byId.has(j.id)) continue;
    const s = Date.parse(j.startedAt);
    const e = Date.parse(j.finishedAt);
    if (Number.isFinite(s) && Number.isFinite(e) && e - s >= 10_000 && e - s <= 3_600_000) {
      byId.set(j.id, {
        jobId: j.id,
        asin: j.asin,
        mode: j.id.startsWith("gh_") ? "cloud" : "pc",
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        durationMs: e - s,
      });
    }
  }
  const all = [...byId.values()];
  const avgOf = (list: CloudTimingRecord[]) =>
    list.length > 0 ? Math.round(list.reduce((sum, r) => sum + r.durationMs, 0) / list.length) : null;
  const cloudRecs = all.filter((r) => r.mode === "cloud");
  const pcRecs = all.filter((r) => r.mode === "pc");
  const durations = all.map((r) => r.durationMs);
  return {
    sampleCount: all.length,
    avgDurationMs: avgOf(all),
    minDurationMs: durations.length > 0 ? Math.min(...durations) : null,
    maxDurationMs: durations.length > 0 ? Math.max(...durations) : null,
    cloudSampleCount: cloudRecs.length,
    cloudAvgMs: avgOf(cloudRecs),
    pcSampleCount: pcRecs.length,
    pcAvgMs: avgOf(pcRecs),
    baselineCloudMs: 300_000,
    baselinePcMs: 240_000,
  };
}

function enrichJobTiming(job: CloudGenJob, stats: CloudTimingStats): CloudGenJob {
  const start = Date.parse(job.startedAt);
  const end = job.finishedAt ? Date.parse(job.finishedAt) : NaN;
  const durationMs = Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
  const isCloud = job.id.startsWith("gh_");
  const estimatedTotalMs = isCloud
    ? stats.cloudAvgMs ?? (stats.pcAvgMs ? stats.pcAvgMs + 60_000 : stats.baselineCloudMs)
    : stats.pcAvgMs ?? stats.avgDurationMs ?? stats.baselinePcMs;
  const estimateSamples = isCloud
    ? stats.cloudSampleCount > 0
      ? stats.cloudSampleCount
      : stats.sampleCount
    : stats.pcSampleCount > 0
      ? stats.pcSampleCount
      : stats.sampleCount;
  return {
    ...job,
    durationMs,
    estimatedTotalMs,
    estimateSource: estimateSamples > 0 ? "records" : "baseline",
    estimateSamples,
  };
}

// -------------------------------- Live GitHub Cold-Start Progress Sync

let lastGhColdStartPollMs = 0;

async function refreshBootingGithubJobs(kv: KVNamespace, env: CloudEnv, jobs: CloudGenJob[]): Promise<CloudGenJob[]> {
  const ghToken = (env.GITHUB_TOKEN ?? "").trim();
  if (!ghToken) return jobs;
  const nowMs = Date.now();
  const booting = jobs.filter(
    (j) =>
      j.id.startsWith("gh_") &&
      (j.phase === "queued" || (j.phase === "running" && j.steps[0]?.state !== "done")) &&
      Number.isFinite(Date.parse(j.startedAt)) &&
      nowMs - Date.parse(j.startedAt) < 12 * 60_000,
  );
  if (booting.length === 0 || nowMs - lastGhColdStartPollMs < 7_000) return jobs;
  lastGhColdStartPollMs = nowMs;

  const repo = (env.GITHUB_REPO || "vrajsavanii/aureonecom").trim();
  const workflowId = (env.GITHUB_WORKFLOW_ID || "generate.yml").trim();
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${ghToken}`,
    "user-agent": "aureon-cloud-studio",
  };
  try {
    const runsRes = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflowId}/runs?event=workflow_dispatch&per_page=3`,
      { headers, signal: AbortSignal.timeout(3_500) },
    );
    if (!runsRes.ok) return jobs;
    const runsJson = (await runsRes.json()) as {
      workflow_runs?: Array<{ id: number; status: string; conclusion: string | null; created_at: string; html_url: string }>;
    };
    const runsList = runsJson.workflow_runs ?? [];
    if (runsList.length === 0) return jobs;

    let changed = false;
    const nextJobs = await Promise.all(
      jobs.map(async (job) => {
        if (!booting.some((b) => b.id === job.id)) return job;
        const jobStart = Date.parse(job.startedAt);
        const ownedByOthers = new Set(jobs.filter((other) => other.id !== job.id && other.ghRunUrl).map((other) => other.ghRunUrl!));
        const match =
          (job.ghRunUrl ? runsList.find((r) => r.html_url === job.ghRunUrl) : undefined) ??
          runsList.find((r) => {
            if (ownedByOthers.has(r.html_url)) return false;
            const createdMs = Date.parse(r.created_at);
            return Number.isFinite(createdMs) && createdMs >= jobStart - 15_000 && createdMs <= jobStart + 120_000;
          });
        if (!match) return job;

        let nextNote = job.note;
        let nextPhase: CloudGenJob["phase"] = "running";
        let nextErr = job.error;
        let nextFin = job.finishedAt;

        if (match.status === "queued") {
          nextNote = "Waiting for free 7 GB Ubuntu runner on GitHub…";
          nextErr = null;
          nextFin = null;
        } else if (match.status === "in_progress") {
          nextErr = null;
          nextFin = null;
          const jRes = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${match.id}/jobs`, {
            headers,
            signal: AbortSignal.timeout(3_000),
          }).catch(() => null);
          const jJson = jRes?.ok
            ? ((await jRes.json().catch(() => ({}))) as {
                jobs?: Array<{ steps?: Array<{ name: string; status: string; conclusion: string | null }> }>;
              })
            : null;
          const activeStep = jJson?.jobs?.[0]?.steps?.find((s) => s.status === "in_progress");
          if (activeStep?.name) {
            if (/chromium|ffmpeg/i.test(activeStep.name)) nextNote = "Installing Chromium & FFmpeg on Cloud VM…";
            else if (/runner|generator/i.test(activeStep.name)) nextNote = "Starting Cloud ASIN Generator script…";
            else if (/checkout|bun|dependencies/i.test(activeStep.name)) nextNote = `${activeStep.name} on Cloud VM…`;
            else nextNote = `Cloud VM: ${activeStep.name}…`;
          }
        } else if (match.status === "completed" && match.conclusion && match.conclusion !== "success" && nowMs - jobStart > 12_000) {
          nextPhase = "error";
          nextErr = `GitHub runner stopped (${match.conclusion})`;
          nextNote = nextErr;
          nextFin = new Date().toISOString();
        }

        if (nextNote !== job.note || nextPhase !== job.phase || match.html_url !== job.ghRunUrl) {
          changed = true;
          return {
            ...job,
            phase: nextPhase,
            note: nextNote,
            error: nextErr,
            finishedAt: nextFin,
            ghRunUrl: match.html_url,
          };
        }
        return job;
      }),
    );

    if (changed) await saveCloudJobs(kv, nextJobs);
    return nextJobs;
  } catch {
    return jobs;
  }
}

// -------------------------------- Google Drive Storage + Edge Media Proxy

export async function getGDriveRunnerBundle(kv: KVNamespace, env: CloudEnv): Promise<CloudGDriveConfig | null> {
  const stored = await kv.get<CloudGDriveConfig>(KV_GDRIVE_CONFIG, "json").catch(() => null);
  const scriptUrl = (stored?.scriptUrl ?? env.GDRIVE_SCRIPT_URL ?? "").trim();
  const clientId = (stored?.clientId ?? env.GDRIVE_CLIENT_ID ?? "").trim();
  const clientSecret = (stored?.clientSecret ?? env.GDRIVE_CLIENT_SECRET ?? "").trim();
  const refreshToken = (stored?.refreshToken ?? env.GDRIVE_REFRESH_TOKEN ?? "").trim();
  const folderId = (stored?.folderId ?? env.GDRIVE_FOLDER_ID ?? "").trim();
  if (!scriptUrl && !(clientId && clientSecret && refreshToken)) return null;
  return {
    ...(scriptUrl ? { scriptUrl } : {}),
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(folderId ? { folderId } : {}),
  };
}

export async function getGDriveStatus(kv: KVNamespace, env: CloudEnv, originUrl: string) {
  const stored = await kv.get<CloudGDriveConfig>(KV_GDRIVE_CONFIG, "json").catch(() => null);
  const scriptUrl = (stored?.scriptUrl ?? env.GDRIVE_SCRIPT_URL ?? "").trim();
  const clientId = (stored?.clientId ?? env.GDRIVE_CLIENT_ID ?? "").trim();
  const clientSecret = (stored?.clientSecret ?? env.GDRIVE_CLIENT_SECRET ?? "").trim();
  const refreshToken = (stored?.refreshToken ?? env.GDRIVE_REFRESH_TOKEN ?? "").trim();
  const folderId = (stored?.folderId ?? env.GDRIVE_FOLDER_ID ?? "").trim();

  const hasScript = Boolean(scriptUrl && /^https:\/\/script\.google\.com\//i.test(scriptUrl));
  const oauthConnected = Boolean(clientId && clientSecret && refreshToken);
  return {
    connected: hasScript || oauthConnected,
    mode: hasScript ? "apps_script" : oauthConnected ? "oauth" : "none",
    hasScriptUrl: hasScript,
    oauthReady: Boolean(clientId && clientSecret),
    oauthConnected,
    folderId: folderId || null,
    redirectUri: `${originUrl.replace(/\/+$/, "")}/auth/gdrive/callback`,
  };
}

export async function saveGDriveConfig(
  kv: KVNamespace,
  env: CloudEnv,
  originUrl: string,
  body: Partial<CloudGDriveConfig> & { clear?: boolean },
) {
  if (body.clear) {
    await kv.delete(KV_GDRIVE_CONFIG);
    return getGDriveStatus(kv, env, originUrl);
  }
  const prev = (await kv.get<CloudGDriveConfig>(KV_GDRIVE_CONFIG, "json").catch(() => null)) ?? {};
  const next: CloudGDriveConfig = {
    ...prev,
    ...(typeof body.scriptUrl === "string" ? { scriptUrl: body.scriptUrl.trim() || undefined } : {}),
    ...(typeof body.clientId === "string" ? { clientId: body.clientId.trim() || undefined } : {}),
    ...(typeof body.clientSecret === "string" ? { clientSecret: body.clientSecret.trim() || undefined } : {}),
    ...(typeof body.refreshToken === "string" ? { refreshToken: body.refreshToken.trim() || undefined } : {}),
    ...(typeof body.folderId === "string" ? { folderId: body.folderId.trim() || undefined } : {}),
    updatedAt: new Date().toISOString(),
  };
  await kv.put(KV_GDRIVE_CONFIG, JSON.stringify(next));
  return getGDriveStatus(kv, env, originUrl);
}

export async function startCloudGDriveOAuth(
  kv: KVNamespace,
  env: CloudEnv,
  originUrl: string,
  returnUri = "aureonstudio://gdrive-auth",
) {
  const stored = await kv.get<CloudGDriveConfig>(KV_GDRIVE_CONFIG, "json").catch(() => null);
  const clientId = (stored?.clientId ?? env.GDRIVE_CLIENT_ID ?? "").trim();
  const clientSecret = (stored?.clientSecret ?? env.GDRIVE_CLIENT_SECRET ?? "").trim();
  const redirectUri = `${originUrl.replace(/\/+$/, "")}/auth/gdrive/callback`;
  if (!clientId || !clientSecret) {
    throw new Error(`Add Google Drive OAuth Client ID & Secret first (Redirect URI: ${redirectUri}).`);
  }
  const state = crypto.randomUUID().replace(/-/g, "");
  await kv.put(
    `${KV_OAUTH_STATE_PREFIX}gd_${state}`,
    JSON.stringify({ returnUri, createdAt: new Date().toISOString() }),
    { expirationTtl: 600 },
  );
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.searchParams.set("client_id", clientId);
  auth.searchParams.set("redirect_uri", redirectUri);
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", "https://www.googleapis.com/auth/drive.file");
  auth.searchParams.set("access_type", "offline");
  auth.searchParams.set("prompt", "consent");
  auth.searchParams.set("state", state);
  return { ok: true, authorizeUrl: auth.toString(), redirectUri };
}

export async function handleCloudGDriveOAuthCallback(
  kv: KVNamespace,
  env: CloudEnv,
  originUrl: string,
  url: URL,
): Promise<Response> {
  const state = (url.searchParams.get("state") ?? "").trim();
  const key = state ? `${KV_OAUTH_STATE_PREFIX}gd_${state}` : "";
  const saved = key ? await kv.get<{ returnUri?: string }>(key, "json").catch(() => null) : null;
  if (key) await kv.delete(key).catch(() => {});

  const baseReturn = saved?.returnUri || "aureonstudio://gdrive-auth";
  const makeLink = (p: Record<string, string>) => {
    const q = new URLSearchParams(p).toString();
    return `${baseReturn}${baseReturn.includes("?") ? "&" : "?"}${q}`;
  };

  const errParam = (url.searchParams.get("error_description") || url.searchParams.get("error") || "").trim();
  if (!saved || errParam) {
    const msg = errParam || "Google Drive login expired or cancelled.";
    return oauthResultHtml(false, "Google Drive Sign-In", msg, makeLink({ ok: "0", error: msg }));
  }
  const code = (url.searchParams.get("code") ?? "").trim();
  if (!code) {
    return oauthResultHtml(false, "Google Drive Sign-In", "No code returned.", makeLink({ ok: "0", error: "Missing code" }));
  }
  try {
    const stored = (await kv.get<CloudGDriveConfig>(KV_GDRIVE_CONFIG, "json").catch(() => null)) ?? {};
    const clientId = (stored.clientId ?? env.GDRIVE_CLIENT_ID ?? "").trim();
    const clientSecret = (stored.clientSecret ?? env.GDRIVE_CLIENT_SECRET ?? "").trim();
    const redirectUri = `${originUrl.replace(/\/+$/, "")}/auth/gdrive/callback`;
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }).toString(),
    });
    const tokJson = (await res.json().catch(() => ({}))) as { refresh_token?: string; error_description?: string };
    const refreshToken = (tokJson.refresh_token ?? stored.refreshToken ?? "").trim();
    if (!res.ok || !refreshToken) {
      throw new Error(tokJson.error_description || "Google did not return a refresh_token (ensure prompt=consent).");
    }
    await saveGDriveConfig(kv, env, originUrl, { refreshToken });
    return oauthResultHtml(
      true,
      "Google Drive Connected",
      "Aureon Studio can now back up Carousels and Reels to your Google Drive automatically.",
      makeLink({ ok: "1" }),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return oauthResultHtml(false, "Google Drive Error", msg, makeLink({ ok: "0", error: msg }));
  }
}

async function computeHmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isAllowedMediaProxyHost(rawUrl: string): URL | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (
      host === "files.catbox.moe" ||
      host === "uguu.se" ||
      host.endsWith(".uguu.se") ||
      host === "tmpfiles.org" ||
      host.endsWith(".tmpfiles.org") ||
      host === "drive.google.com" ||
      host === "drive.usercontent.google.com" ||
      host.endsWith(".googleusercontent.com") ||
      host.endsWith(".r2.dev") ||
      host === "raw.githubusercontent.com"
    ) {
      return u;
    }
    return null;
  } catch {
    return null;
  }
}

async function signMediaProxyUrl(
  originUrl: string,
  secret: string,
  targetUrl: string,
  fileName: string,
  download = false,
): Promise<string | undefined> {
  if (!secret || !isAllowedMediaProxyHost(targetUrl)) return undefined;
  const exp = String(Math.floor(Date.now() / 1000) + 7 * 86_400);
  const sig = await computeHmacHex(secret, `${targetUrl}|${exp}`);
  const out = new URL(`${originUrl.replace(/\/+$/, "")}/media/proxy`);
  out.searchParams.set("u", targetUrl);
  out.searchParams.set("exp", exp);
  out.searchParams.set("sig", sig);
  if (fileName) out.searchParams.set("name", fileName);
  if (download) out.searchParams.set("dl", "1");
  return out.toString();
}

export async function handleMediaProxyRequest(request: Request, env: CloudEnv, url: URL): Promise<Response> {
  const targetRaw = (url.searchParams.get("u") ?? "").trim();
  const targetUrl = isAllowedMediaProxyHost(targetRaw);
  if (!targetUrl) {
    return Response.json({ error: "Unsupported or invalid media URL" }, { status: 400 });
  }

  const secret = (env.ADMIN_API_KEY ?? "").trim();
  const auth = request.headers.get("authorization") ?? "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const exp = (url.searchParams.get("exp") ?? "").trim();
  const sig = (url.searchParams.get("sig") ?? "").trim().toLowerCase();

  let authorized = Boolean(secret && bearer && bearer === secret);
  if (!authorized && secret && exp && sig) {
    const expSec = Number(exp);
    if (Number.isFinite(expSec) && expSec >= Math.floor(Date.now() / 1000)) {
      const expectedSig = await computeHmacHex(secret, `${targetRaw}|${exp}`);
      if (expectedSig.length === sig.length) {
        let diff = 0;
        for (let i = 0; i < expectedSig.length; i++) diff |= expectedSig.charCodeAt(i) ^ sig.charCodeAt(i);
        authorized = diff === 0;
      }
    }
  }
  if (!authorized) {
    return Response.json({ error: "Unauthorized media proxy request" }, { status: 401 });
  }

  const reqHeaders = new Headers();
  const range = request.headers.get("range");
  if (range) reqHeaders.set("range", range);
  reqHeaders.set("user-agent", "AureonStudio-MediaProxy/1.0");

  const upstream = await fetch(targetUrl.toString(), {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: reqHeaders,
    redirect: "follow",
  });

  if (!upstream.ok && upstream.status !== 206) {
    return Response.json({ error: `Upstream media error (${upstream.status})` }, { status: upstream.status });
  }

  const outHeaders = new Headers();
  const ct = upstream.headers.get("content-type");
  const cl = upstream.headers.get("content-length");
  const cr = upstream.headers.get("content-range");
  const ar = upstream.headers.get("accept-ranges");
  if (ct) outHeaders.set("content-type", ct);
  if (cl) outHeaders.set("content-length", cl);
  if (cr) outHeaders.set("content-range", cr);
  if (ar) outHeaders.set("accept-ranges", ar);
  outHeaders.set("cache-control", "public, max-age=86400");
  outHeaders.set("access-control-allow-origin", "*");

  const cleanName = (url.searchParams.get("name") ?? "aureon-media").replace(/[^A-Za-z0-9._-]/g, "_");
  if (url.searchParams.get("dl") === "1") {
    outHeaders.set("content-disposition", `attachment; filename="${cleanName}"`);
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}

const TEMP_MEDIA_PREFIX = "temp:media:";
const MAX_TEMP_MEDIA_BYTES = 24 * 1024 * 1024;

type TempMediaMeta = {
  contentType?: string;
  filename?: string;
  size?: number;
};

/** Stores verified image/video bytes in KV briefly (24h default) so Instagram fetches raw bytes reliably. */
export async function handleTempMediaUpload(
  request: Request,
  kv: KVNamespace,
  url: URL,
): Promise<Response> {
  const rawName = (url.searchParams.get("name") || request.headers.get("x-media-name") || "media.bin").trim();
  const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "media.bin";
  const contentType = (request.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
  if (!/^(image\/(jpeg|jpg|png|webp|gif|avif|heic)|video\/(mp4|quicktime|webm)|application\/octet-stream)$/i.test(contentType)) {
    return Response.json({ error: `Unsupported media content-type: ${contentType}` }, { status: 400 });
  }

  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) {
    return Response.json({ error: "Empty media body" }, { status: 400 });
  }
  if (buf.byteLength > MAX_TEMP_MEDIA_BYTES) {
    return Response.json({ error: `Media exceeds ${Math.round(MAX_TEMP_MEDIA_BYTES / (1024 * 1024))} MiB KV limit` }, { status: 413 });
  }

  const ttlRaw = Number(url.searchParams.get("ttl") || 86_400);
  const ttl = Number.isFinite(ttlRaw) ? Math.max(300, Math.min(604_800, Math.round(ttlRaw))) : 86_400;
  const id = crypto.randomUUID().replace(/-/g, "");

  await kv.put(`${TEMP_MEDIA_PREFIX}${id}`, buf, {
    expirationTtl: ttl,
    metadata: { contentType, filename: safeName, size: buf.byteLength } satisfies TempMediaMeta,
  });

  return Response.json({
    ok: true,
    id,
    size: buf.byteLength,
    ttl,
    url: `${url.origin}/media/temp/${id}/${encodeURIComponent(safeName)}`,
  });
}

/** Serves temporary KV-stored media with exact MIME type, Content-Length, and HTTP Range 206 support. */
export async function handleTempMediaServe(
  request: Request,
  kv: KVNamespace,
  mediaId: string,
): Promise<Response> {
  const id = mediaId.trim().toLowerCase();
  if (!/^[a-f0-9]{16,64}$/.test(id)) {
    return Response.json({ error: "Invalid media id" }, { status: 400 });
  }
  const { value, metadata } = await kv.getWithMetadata<TempMediaMeta>(`${TEMP_MEDIA_PREFIX}${id}`, {
    type: "arrayBuffer",
  });
  if (!value) {
    return Response.json({ error: "Media expired or not found" }, { status: 404 });
  }

  const total = value.byteLength;
  const contentType = metadata?.contentType || "application/octet-stream";
  const baseHeaders: Record<string, string> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=86400",
    "access-control-allow-origin": "*",
  };

  const rangeHeader = (request.headers.get("range") || "").trim();
  const rangeMatch = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
  if (rangeMatch) {
    const startRaw = rangeMatch[1];
    const endRaw = rangeMatch[2];
    let start = startRaw ? Number(startRaw) : 0;
    let end = endRaw ? Number(endRaw) : total - 1;
    if (!startRaw && endRaw) {
      const suffix = Number(endRaw);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "content-range": `bytes */${total}` },
      });
    }
    end = Math.min(end, total - 1);
    const slice = value.slice(start, end + 1);
    return new Response(request.method === "HEAD" ? null : slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "content-length": String(slice.byteLength),
        "content-range": `bytes ${start}-${end}/${total}`,
      },
    });
  }

  return new Response(request.method === "HEAD" ? null : value, {
    status: 200,
    headers: {
      ...baseHeaders,
      "content-length": String(total),
    },
  });
}

export async function upsertCloudRuns(kv: KVNamespace, incomingRuns: CloudRunRecord[]): Promise<CloudRunRecord[]> {
  const current = await loadCloudRuns(kv);
  const byId = new Map<string, CloudRunRecord>();
  for (const r of current) byId.set(r.id, r);
  for (const r of incomingRuns) {
    if (!r?.id || !r?.asin) continue;
    const prev = byId.get(r.id);
    const mergedPublished = prev && r.published.length === 0 ? prev.published : r.published ?? [];
    byId.set(r.id, {
      ...prev,
      ...r,
      targetIgUserId: r.targetIgUserId ?? prev?.targetIgUserId ?? mergedPublished[0]?.igUserId ?? null,
      targetUsername: r.targetUsername ?? prev?.targetUsername ?? mergedPublished[0]?.username ?? null,
      brandName: r.brandName ?? prev?.brandName ?? null,
      watermarkApplied: r.watermarkApplied ?? prev?.watermarkApplied ?? false,
      watermarkedFor: r.watermarkedFor ?? prev?.watermarkedFor ?? null,
      published: mergedPublished,
    });
  }
  const sorted = [...byId.values()].sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
  await saveCloudRuns(kv, sorted);
  return sorted;
}

// -------------------------------- Cloud Overview & Assistant Chat

export const BUNDLED_APP_VERSION = {
  versionCode: 8,
  versionName: "3.5",
  notes:
    "Multi-page Instagram manager: per-page Brand Profiles, Pixii branding + @handle watermarks on Reels & Carousels, Page filters in Gallery, and 1-product-to-1-page lock.",
  apkUrl: "https://github.com/vrajsavanii/aureonecom/raw/main/Aureon-Studio.apk",
  minSupportedVersion: 1,
};

export function resolveLatestAppVersion(stored: unknown) {
  const s = stored && typeof stored === "object" ? (stored as { versionCode?: number }) : null;
  if (s && typeof s.versionCode === "number" && s.versionCode > BUNDLED_APP_VERSION.versionCode) {
    return s;
  }
  return BUNDLED_APP_VERSION;
}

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
  const [runs, scrapes, rawJobs, pubJobs, igAccounts, pool, chat, dmState, igOAuth, timingRecords, gdrive] = await Promise.all([
    loadCloudRuns(kv),
    loadCloudScrapes(kv),
    loadCloudJobs(kv),
    loadCloudPublishJobs(kv),
    publicIgAccountsSnapshot(kv, env),
    publicPixiiPoolSnapshot(await loadCloudPixiiPool(kv)),
    loadCloudChat(kv),
    loadWorkerState(kv, defaults),
    getIgOAuthAvailability(kv, env, originUrl),
    loadCloudTimingRecords(kv),
    getGDriveStatus(kv, env, originUrl),
  ]);
  const activeIg = igAccounts.accounts.find((a) => a.active) ?? igAccounts.accounts[0] ?? null;
  const refreshedJobs = await refreshBootingGithubJobs(kv, env, rawJobs);
  const timingStats = computeCloudTimingStats(timingRecords, refreshedJobs);
  const jobs = refreshedJobs.map((j) => enrichJobTiming(j, timingStats));

  const signingSecret = (env.ADMIN_API_KEY ?? "").trim();
  const signItem = async (item: CloudMediaItem): Promise<CloudMediaItem> => {
    const primaryUrl = item.url || item.driveUrl || "";
    if (!primaryUrl || !signingSecret) return item;
    const [proxyUrl, downloadUrl] = await Promise.all([
      signMediaProxyUrl(originUrl, signingSecret, primaryUrl, item.label || "media", false),
      signMediaProxyUrl(originUrl, signingSecret, item.driveUrl || primaryUrl, item.label || "media", true),
    ]);
    return {
      ...item,
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(downloadUrl ? { downloadUrl } : {}),
    };
  };
  const signedRuns = await Promise.all(
    runs.map(async (r) => ({
      ...r,
      carousels: await Promise.all((r.carousels ?? []).map(signItem)),
      reels: await Promise.all((r.reels ?? []).map(signItem)),
    })),
  );

  return {
    pcOnline: Boolean(rawEndpoint?.pcOnline),
    cloudStudioEnabled: true,
    hasGithubRunner: Boolean((env.GITHUB_TOKEN ?? "").trim()),
    tunnelUrl: rawEndpoint?.tunnelUrl ?? null,
    lanUrl: rawEndpoint?.lanUrl ?? null,
    appVersion: resolveLatestAppVersion(rawEndpoint?.appVersion),
    timingStats,
    gdrive,
    snapshot: {
      concurrency: 3,
      timingStats,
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
    runs: signedRuns,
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
      const forceRefresh = /\b(re-?scrape|refresh|force)\b/i.test(lower);
      const sc = await scrapeAsinInCloud(kv, env, asins[0], "IN", forceRefresh);
      actions.push({ tool: "scrape_asin", summary: sc ? `${forceRefresh ? "Refreshed" : "Loaded"} ${sc.title}` : `Could not scrape ${asins[0]}`, ok: Boolean(sc) });
      replyText = sc ? `${forceRefresh ? "Refreshed" : "Saved"} **${sc.asin}**: ${sc.title}${sc.price ? ` (${sc.currency ?? ""}${sc.price})` : ""}` : `Scrape failed — verify APIFY_TOKEN in Cloudflare secrets.`;
    } else if (asins.length > 0 && (wantsGen || asins.length >= 1)) {
      const targetMatch = /(?:^|\s)@([A-Za-z0-9._]{2,40})\b/.exec(text);
      const targetAcc = targetMatch ? targetMatch[1] : undefined;
      const gen = await dispatchGithubGeneration(kv, env, { asins, ...(targetAcc ? { targetUsername: targetAcc } : {}) });
      const pageLabel = gen.enqueued[0]?.targetUsername ? ` for **@${gen.enqueued[0].targetUsername}** (branded + watermarked)` : "";
      actions.push({ tool: "dispatch_github_generation", summary: `Dispatched Cloud generation for ${asins.join(", ")}`, ok: true });
      replyText = `Started Cloud Runner (GitHub 7 GB Ubuntu) for **${asins.join(", ")}**${pageLabel}! Open the **Studio** tab to watch live step progress — media will appear automatically in **Gallery** when finished.`;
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
