/**
 * Local web UI for the automation: open/sign-in the browser, type a prompt,
 * watch the run live, and browse what was downloaded.
 *
 *   bun run ui   ->  http://127.0.0.1:4173
 *
 * Node's http server on purpose, so it needs no extra dependencies.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { copyFile, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "playwright";
import {
  addAccount,
  addAccountsBulk,
  canAccountLoginOrRun,
  classifyAccountError,
  extendContextCookies25Years,
  getAccount,
  hasFailedAuthWithoutFix,
  hasSavedSession,
  importDefaultProfile,
  loadPool,
  pickAccount,
  poolSnapshot,
  recordAccountUsage,
  removeAccount,
  removeUsedAccounts,
  resolveProfileDir,
  rotateAccount,
  setActiveAccount,
  setRotateAfterNewGeneration,
  updateAccount,
} from "./accounts";
import {
  DEFAULT_GALLERY_PROMPT,
  DEFAULT_REEL_CTA_OVERLAY,
  DEFAULT_VIDEO_PROMPT,
  configProblems,
  loadConfig,
  saveConfig,
  type SiteConfig,
} from "./config";
import { applyReelCtaOverlay, normalizeBrandProfile, type IgBrandProfile } from "./branding";
import {
  asinFolderName,
  dedupeAsinGenerations,
  ensurePixiiLogin,
  generateOne,
  launch,
  migrateLegacyOutputs,
  PROFILE_DIR,
  repairRunFromMetaUrls,
  type ProgressEvent,
  type RunVerification,
  verifyRunCompleteness,
} from "./run";
import { writeCaption, writeDmReplies } from "./captions";
import { amazonDomain, deleteScrape, extractAsin, hasApifyToken, listScrapes, loadScrape, saveManualScrape, scrapeAsin, type ScrapeRecord } from "./amazon";
import {
  checkDmCapabilities,
  checkFacebookPageCapabilities,
  exchangeLongLivedToken,
  fetchPublishedReels,
  fetchReelComments,
  mapWithConcurrency,
  publishToFacebookPage,
  publishToInstagram,
  replyToComment,
  resolveAccount,
  resolveAllAccounts,
  resolveLinkedFacebookPage,
  searchIgAudio,
  sendCommentPrivateReply,
  type DmCapabilities,
  type FacebookPageInfo,
  type FacebookPublishResult,
  type FbPublishCapabilities,
  type PublishedReel,
  type PublishMedia,
  type PublishTarget,
} from "./instagram";
import { publicUrl, toJpegs } from "./mediahost";
import {
  deleteUploadedAudio,
  findFfmpeg,
  INSTRUMENTAL_PRESETS,
  listUploadedAudio,
  readMusicAsset,
  renderCarouselSlideshowVideo,
  renderCoverSlideWithAudio,
  resolveMusicAudioPath,
  saveUploadedAudio,
  type CarouselMusicOption,
} from "./audio";
import { runChatTurn, type AgentDeps, type ChatMessage, type PublishMode, type PublishResult } from "./agent";
import {
  clearAutoDmHistory,
  clearAutoDmLogs,
  deleteAutoDmRule,
  extractAsinFromText,
  loadAutoDmState,
  processAutoDmRules,
  resolveProductLink,
  setAutoDmDefaultLink,
  setAutoDmPolling,
  unarchiveAutoDmMedia,
  upsertAutoDmRule,
} from "./autodm";
import { getLanUrls, startCloudflareTunnel, type TunnelHandle } from "./tunnel";
import { syncLocalStateToCloud } from "./cloud-sync";

const PORT = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 4173;
const HOST = "127.0.0.1";
const LISTEN_HOST = (process.env.HOST ?? "0.0.0.0").trim() || "0.0.0.0";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_ROOT = path.join(ROOT, "out");
const UI_ROOT = path.join(ROOT, "ui");

// ---------------------------------------------------------------- live log

type LogLine = { level: "info" | "ok" | "warn" | "error"; text: string; at: string };

const clients = new Set<http.ServerResponse>();
const logBuffer: LogLine[] = [];

function sse(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function broadcast(event: string, data: unknown = null) {
  const payload = sse(event, data);
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

function log(level: LogLine["level"], text: string) {
  const line: LogLine = { level, text, at: new Date().toISOString() };
  logBuffer.push(line);
  if (logBuffer.length > 300) logBuffer.shift();
  broadcast("log", line);
}

// Forward anything the runner prints (console.log/warn from run.ts) to the UI too.
const consoleTarget = console as unknown as Record<string, (...args: unknown[]) => void>;
for (const method of ["log", "info", "warn", "error"] as const) {
  const original = consoleTarget[method].bind(console);
  const level: LogLine["level"] = method === "warn" ? "warn" : method === "error" ? "error" : "info";
  consoleTarget[method] = (...args: unknown[]) => {
    original(...args);
    const text = args
      .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)))
      .join(" ");
    log(level, text);
  };
}

// ---------------------------------------------------------------- state & parallel job pool

type StepState = "pending" | "active" | "done" | "skipped";
type Step = { id: string; label: string; state: StepState };
type Progress = {
  phase: "idle" | "running" | "done" | "error";
  item: string | null;
  steps: Step[];
  note: string;
  startedAt: string | null;
  finishedAt: string | null;
  runId: string | null;
  fileCount: number;
  error: string | null;
};

export type GenerationJob = {
  id: string;
  item: string;
  asin: string;
  country: string;
  prompt: string;
  galleryPrompt: string;
  galleryImageCount: number | null;
  videoFormats: string[] | null;
  videoPrompt: string;
  reelCtaOverlayEnabled: boolean | null;
  reelCtaOverlayText: string | null;
  targetIgUserId: string | null;
  targetUsername: string | null;
  brandName: string | null;
  phase: "queued" | "running" | "done" | "error";
  accountId: string | null;
  accountLabel: string | null;
  accountEmail: string | null;
  steps: Step[];
  note: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: number;
  runId: string | null;
  fileCount: number;
  error: string | null;
  autoVerify: boolean;
  forceFresh: boolean;
  resumeExisting?: boolean;
  autoRerunUsed: number;
  verified: boolean | null;
  missingSummary: string | null;
};

function clampConcurrency(raw: unknown, fallback = 5): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.max(1, Math.min(5, Math.round(n)));
}

const openContexts = new Map<string, { ctx: BrowserContext; profileDir: string; accountId: string | null }>();
const inFlightAccountIds = new Set<string>();
const inFlightProfileDirs = new Set<string>();
const jobWaiters = new Map<string, Array<(job: GenerationJob) => void>>();

let lastBrowserProfile: string | null = null;
let lastBrowserAccountId: string | null = null;
let maxConcurrency = clampConcurrency(process.env.PIXII_CONCURRENCY, 5);
let activeWorkers = 0;
let jobSeq = 0;
let jobs: GenerationJob[] = [];
let primaryJobId: string | null = null;

function isAnyRunning(): boolean {
  return activeWorkers > 0 || jobs.some((j) => j.phase === "queued" || j.phase === "running");
}

function parseVideoFormatsInput(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    return raw.map((f) => String(f ?? "").trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^(?:none|skip|off|0)$/i.test(trimmed)) return [];
    return trimmed
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
  }
  return undefined;
}

function buildSteps(
  cfg: SiteConfig,
  galleryCountOverride?: number | null,
  videoFormatsOverride?: string[] | null,
): Step[] {
  const extraCount =
    typeof galleryCountOverride === "number" && Number.isFinite(galleryCountOverride)
      ? Math.max(0, Math.min(6, Math.round(galleryCountOverride)))
      : Math.max(0, cfg.galleryImageCount ?? 0);
  const formats = Array.isArray(videoFormatsOverride) ? videoFormatsOverride : cfg.videoFormats;
  return [
    { id: "open", label: "Opening Pixii", state: "pending" },
    { id: "images", label: "Generating default listing images", state: "pending" },
    ...Array.from({ length: extraCount }, (_, i) => ({
      id: `gallery-${i + 1}`,
      label: `High-conversion image ${i + 1}/${extraCount} · prompt shot`,
      state: "pending" as StepState,
    })),
    ...formats.map((format, i) => ({
      id: `video-${i + 1}`,
      label: `Video ${i + 1}/${formats.length} · ${format} (Hindi DM link)`,
      state: "pending" as StepState,
    })),
    { id: "save", label: formats.length > 0 ? "Saving images & reels" : "Saving the images", state: "pending" },
  ];
}

const TIMING_RECORDS_FILE = path.join(OUT_ROOT, ".timing-records.json");

type LocalTimingRecord = {
  jobId: string;
  asin: string;
  mode: "pc" | "cloud";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
};

function loadTimingRecords(): LocalTimingRecord[] {
  if (!existsSync(TIMING_RECORDS_FILE)) return [];
  try {
    const raw = JSON.parse(readFileSync(TIMING_RECORDS_FILE, "utf8"));
    return Array.isArray(raw)
      ? raw.filter((r) => r && typeof r.durationMs === "number" && r.durationMs >= 10_000 && r.durationMs <= 3_600_000)
      : [];
  } catch {
    return [];
  }
}

function recordLocalGenerationTiming(job: GenerationJob) {
  if (job.phase !== "done" || !job.startedAt || !job.finishedAt) return;
  const startMs = Date.parse(job.startedAt);
  const endMs = Date.parse(job.finishedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return;
  const durationMs = endMs - startMs;
  if (durationMs < 10_000 || durationMs > 3_600_000) return;

  const existing = loadTimingRecords().filter((r) => r.jobId !== job.id);
  existing.push({
    jobId: job.id,
    asin: job.asin,
    mode: "pc",
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs,
  });
  try {
    mkdirSync(OUT_ROOT, { recursive: true });
    writeFileSync(TIMING_RECORDS_FILE, `${JSON.stringify(existing.slice(-40), null, 2)}\n`, "utf8");
  } catch {
    // ignore cache write issues
  }
}

function computeLocalTimingStats() {
  const recs = loadTimingRecords();
  if (recs.length === 0) {
    return {
      sampleCount: 0,
      avgDurationMs: null as number | null,
      minDurationMs: null as number | null,
      maxDurationMs: null as number | null,
      pcSampleCount: 0,
      pcAvgMs: null as number | null,
      cloudSampleCount: 0,
      cloudAvgMs: null as number | null,
      baselinePcMs: 240_000,
      baselineCloudMs: 300_000,
    };
  }
  const durations = recs.map((r) => r.durationMs);
  const avg = Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
  return {
    sampleCount: recs.length,
    avgDurationMs: avg,
    minDurationMs: Math.min(...durations),
    maxDurationMs: Math.max(...durations),
    pcSampleCount: recs.length,
    pcAvgMs: avg,
    cloudSampleCount: 0,
    cloudAvgMs: null as number | null,
    baselinePcMs: 240_000,
    baselineCloudMs: 300_000,
  };
}

function toPublicJob(job: GenerationJob, stats = computeLocalTimingStats()) {
  const startMs = job.startedAt ? Date.parse(job.startedAt) : NaN;
  const endMs = job.finishedAt ? Date.parse(job.finishedAt) : NaN;
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
  const estimatedTotalMs = stats.pcAvgMs ?? stats.baselinePcMs;
  return {
    id: job.id,
    item: job.item,
    asin: job.asin,
    phase: job.phase,
    accountId: job.accountId,
    accountLabel: job.accountLabel,
    accountEmail: job.accountEmail,
    targetIgUserId: job.targetIgUserId,
    targetUsername: job.targetUsername,
    brandName: job.brandName,
    steps: job.steps,
    note: job.note,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs,
    estimatedTotalMs,
    estimateSource: stats.pcSampleCount > 0 ? "records" : "baseline",
    estimateSamples: stats.pcSampleCount,
    runId: job.runId,
    fileCount: job.fileCount,
    error: job.error,
    autoVerify: job.autoVerify,
    forceFresh: job.forceFresh,
    autoRerunUsed: job.autoRerunUsed,
    verified: job.verified,
    missingSummary: job.missingSummary,
  };
}

function pickPrimaryJob(): GenerationJob | null {
  const runningJobs = jobs.filter((j) => j.phase === "running");
  if (primaryJobId) {
    const chosen = jobs.find((j) => j.id === primaryJobId);
    if (chosen && (chosen.phase === "running" || runningJobs.length === 0)) return chosen;
  }
  if (runningJobs.length > 0) return runningJobs[runningJobs.length - 1];
  const queued = jobs.find((j) => j.phase === "queued");
  if (queued) return queued;
  if (jobs.length === 0) return null;
  return [...jobs].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

function currentProgress(): Progress {
  const target = pickPrimaryJob();
  if (!target) {
    return {
      phase: "idle",
      item: null,
      steps: [],
      note: "",
      startedAt: null,
      finishedAt: null,
      runId: null,
      fileCount: 0,
      error: null,
    };
  }
  return {
    phase: target.phase === "queued" ? "running" : target.phase,
    item: target.item,
    steps: target.steps,
    note: target.note,
    startedAt: target.startedAt,
    finishedAt: target.finishedAt,
    runId: target.runId,
    fileCount: target.fileCount,
    error: target.error,
  };
}

function applyJobProgress(job: GenerationJob, event: ProgressEvent) {
  job.updatedAt = Date.now();
  if (event.kind === "note") {
    job.note = event.detail;
  } else {
    const step = job.steps.find((s) => s.id === event.step);
    if (step) {
      if (event.kind === "step") {
        for (const other of job.steps) if (other.state === "active" && other.id !== step.id) other.state = "done";
        step.state = "active";
      } else if (event.kind === "finish") {
        step.state = "done";
      } else {
        step.state = "skipped";
      }
    }
    if (event.detail) job.note = event.detail;
    else if (event.kind === "step") job.note = `${step?.label ?? "Working"}…`;
  }
  broadcast("progress", currentProgress());
  broadcast("state", snapshotState());
}

function ensureUnauthenticatedSessionMarkerIfMissing(profileDir: string) {
  const sessionPath = path.join(profileDir, "session.json");
  if (existsSync(sessionPath)) return;
  const hasCookiesDb =
    existsSync(path.join(profileDir, "Default", "Network", "Cookies")) ||
    existsSync(path.join(profileDir, "Default", "Cookies"));
  if (!hasCookiesDb) return;
  try {
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(sessionPath, `${JSON.stringify({ cookies: [], origins: [] }, null, 2)}\n`, "utf8");
  } catch {
    // ignore marker write errors
  }
}

async function closeContextEntry(resolvedDir: string, options: { forceUnauthenticated?: boolean } = {}) {
  const key = path.resolve(resolvedDir);
  const entry = openContexts.get(key) ?? openContexts.get(resolvedDir);
  if (!entry) return;
  openContexts.delete(key);
  openContexts.delete(resolvedDir);
  const onLoginPage = await Promise.all(
    entry.ctx.pages().map(async (p) => {
      try {
        return /\/login/i.test(p.url()) || (await p.locator('input[type="password"]').count().catch(() => 0)) > 0;
      } catch {
        return false;
      }
    }),
  )
    .then((arr) => arr.some(Boolean))
    .catch(() => false);
  const unauthenticated = Boolean(options.forceUnauthenticated || onLoginPage);
  if (!unauthenticated) {
    await extendContextCookies25Years(entry.ctx, entry.profileDir);
  } else {
    // Persist raw unauthenticated storageState without extending cookies to 25y so
    // Default/Network/Cookies tracking SQLite does not fool hasSavedSession.
    await mkdir(entry.profileDir, { recursive: true }).catch(() => {});
    await entry.ctx.storageState({ path: path.join(entry.profileDir, "session.json") }).catch(() => {});
    ensureUnauthenticatedSessionMarkerIfMissing(entry.profileDir);
  }
  await entry.ctx.close().catch(() => {});
  if (entry.accountId) {
    const acc = getAccount(entry.accountId);
    if (acc && acc.enabled && !unauthenticated && hasSavedSession(acc) && acc.status === "needs_login") {
      updateAccount(entry.accountId, { status: "ready", lastError: null });
    } else if (acc && acc.enabled && unauthenticated && !hasSavedSession(acc) && acc.status === "ready") {
      updateAccount(entry.accountId, { status: "needs_login" });
    }
  }
}

async function closeAllContexts() {
  for (const resolvedDir of [...openContexts.keys()]) {
    if (!inFlightProfileDirs.has(resolvedDir)) {
      await closeContextEntry(resolvedDir);
    }
  }
}

async function closeAccountContextIfIdle(accountId: string) {
  for (const [resolvedDir, entry] of openContexts.entries()) {
    if (entry.accountId === accountId && !inFlightProfileDirs.has(resolvedDir)) {
      await closeContextEntry(resolvedDir);
    }
  }
}

async function ensureContext(visible: boolean, profileDir = PROFILE_DIR, accountId: string | null = null) {
  const resolved = path.resolve(profileDir);
  lastBrowserProfile = resolved;
  lastBrowserAccountId = accountId;
  const existing = openContexts.get(resolved);
  if (existing) {
    existing.accountId = accountId;
    return existing.ctx;
  }
  const ctx = await launch(visible, 1440, 900, resolved);
  openContexts.set(resolved, { ctx, profileDir: resolved, accountId });
  ctx.on("close", () => {
    openContexts.delete(resolved);
    broadcastState();
  });
  return ctx;
}

function snapshotState() {
  const cfg = loadConfig();
  const runningCount = jobs.filter((j) => j.phase === "running").length;
  const queuedCount = jobs.filter((j) => j.phase === "queued").length;
  const timingStats = computeLocalTimingStats();
  return {
    site: { name: cfg.name, url: cfg.url, country: cfg.country },
    galleryImageCount: cfg.galleryImageCount,
    galleryPrompt: cfg.galleryPrompt,
    defaultGalleryPrompt: DEFAULT_GALLERY_PROMPT,
    videoFormats: cfg.videoFormats,
    videoPrompt: cfg.videoPrompt,
    defaultVideoPrompt: DEFAULT_VIDEO_PROMPT,
    reelCtaOverlayEnabled: cfg.reelCtaOverlayEnabled,
    reelCtaOverlayText: cfg.reelCtaOverlayText,
    defaultReelCtaOverlay: DEFAULT_REEL_CTA_OVERLAY,
    selectors: cfg.selectors,
    problems: configProblems(cfg),
    browser: {
      open: openContexts.size > 0,
      count: openContexts.size,
      profile: lastBrowserProfile ?? PROFILE_DIR,
      accountId: lastBrowserAccountId,
    },
    accounts: poolSnapshot(),
    running: isAnyRunning(),
    runningCount,
    queuedCount,
    concurrency: maxConcurrency,
    timingStats,
    jobs: jobs.map((j) => toPublicJob(j, timingStats)),
    progress: currentProgress(),
    publishConcurrency: maxPublishConcurrency,
    publishActiveCount: publishJobs.filter((j) => j.phase === "running").length,
    publishQueuedCount: publishJobs.filter((j) => j.phase === "queued").length,
    publishJobs: publishJobs.map(toPublicPublishJob),
  };
}

function broadcastState() {
  broadcast("state", snapshotState());
}

// ---------------------------------------------------------------- results

const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const VIDEO_EXT = new Set([".mp4", ".webm", ".mov"]);

type PublishedEntry = {
  publishedAt: string;
  mode: "carousel" | "reel";
  username: string;
  igUserId?: string;
  mediaId: string;
  permalink: string | null;
  files: string[];
  caption: string;
  musicTitle?: string | null;
  musicDelivery?: string | null;
  platforms?: PublishTarget[];
  fbPageId?: string | null;
  fbPageName?: string | null;
  fbPostId?: string | null;
  fbPermalink?: string | null;
  fbError?: string | null;
};

type FileInfo = {
  name: string;
  label: string;
  url: string;
  size: number;
  kind: "image" | "video" | "file";
  target: "carousel" | "reel" | "other";
  source?: "default" | "prompt";
};

type RunInfo = {
  id: string;
  asin: string;
  generationId: string;
  item: string | null;
  prompt: string | null;
  galleryPromptUsed?: string | null;
  defaultImageCount?: number;
  extraImageCount?: number;
  savedAt: string | null;
  site: string | null;
  targetIgUserId: string | null;
  targetUsername: string | null;
  brandName: string | null;
  watermarkApplied: boolean;
  watermarkedFor: string | null;
  reelCtaOverlayApplied: boolean;
  reelCtaOverlayText: string | null;
  reelCtaOverlayFiles: Record<string, string>;
  reelCtaOverlayUpdatedAt: number | null;
  carousels: FileInfo[];
  reels: FileInfo[];
  files: FileInfo[];
  published: PublishedEntry[];
  verification: RunVerification;
};

type AsinLibraryEntry = {
  asin: string;
  generationCount: number;
  totalCarousels: number;
  totalReels: number;
  latestSavedAt: string | null;
  generations: Array<{
    runId: string;
    generationId: string;
    savedAt: string | null;
    prompt: string | null;
    carousels: FileInfo[];
    reels: FileInfo[];
    published: PublishedEntry[];
    verification: RunVerification;
    targetIgUserId?: string | null;
    targetUsername?: string | null;
  }>;
};

async function readPublished(dir: string): Promise<PublishedEntry[]> {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, "published.json"), "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function classifyMediaFile(
  relName: string,
  size: number,
  runId: string,
  forcedTarget?: "carousel" | "reel",
): FileInfo {
  const ext = path.extname(relName).toLowerCase();
  const isVideo = VIDEO_EXT.has(ext);
  const isImage = IMAGE_EXT.has(ext);
  const kind: FileInfo["kind"] = isVideo ? "video" : isImage ? "image" : "file";
  const target: FileInfo["target"] =
    forcedTarget === "reel" && isVideo
      ? "reel"
      : forcedTarget === "carousel" && isImage
        ? "carousel"
        : isVideo
          ? "reel"
          : isImage && path.basename(relName) !== "debug.png"
            ? "carousel"
            : "other";

  return {
    name: relName,
    label: path.basename(relName),
    url: `/api/media?p=${encodeURIComponent(`${runId}/${relName}`)}`,
    size,
    kind,
    target,
  };
}

async function scanSubfolder(
  baseDir: string,
  subdir: "carousels" | "reels",
  runId: string,
): Promise<FileInfo[]> {
  const dir = path.join(baseDir, subdir);
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: FileInfo[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || /\.ig\.jpg$/i.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile()) continue;
    const classified = classifyMediaFile(`${subdir}/${entry.name}`, info.size, runId, subdir === "reels" ? "reel" : "carousel");
    // Enforce strict type separation: videos in reels/, images in carousels/
    if (subdir === "reels" && classified.kind !== "video") continue;
    if (subdir === "carousels" && classified.kind !== "image") continue;
    out.push(classified);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

async function readGenerationRun(
  dir: string,
  id: string,
  fallbackAsin?: string,
  fallbackGenId?: string,
  cfg: SiteConfig = loadConfig(),
): Promise<RunInfo> {
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
  } catch {
    // Older or partial run; list whatever files exist.
  }

  const carousels = await scanSubfolder(dir, "carousels", id);
  const extraSet = new Set(
    Array.isArray(meta.extraImages) ? meta.extraImages.filter((x): x is string => typeof x === "string") : [],
  );
  const hasSourceSplit = Array.isArray(meta.defaultImages) || extraSet.size > 0;
  if (hasSourceSplit) {
    for (const c of carousels) {
      c.source = extraSet.has(c.name) ? "prompt" : "default";
    }
  }
  const reels = await scanSubfolder(dir, "reels", id);
  const files: FileInfo[] = [...carousels, ...reels];

  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (
      name === "meta.json" ||
      name === "published.json" ||
      /\.ig\.jpg$/i.test(name) ||
      /^(?:missing-|debug-|error-|timeout-|failed-)/i.test(name)
    ) {
      continue;
    }
    const info = await stat(path.join(dir, name)).catch(() => null);
    if (!info?.isFile()) continue;
    const classified = classifyMediaFile(name, info.size, id);
    files.push(classified);
    if (classified.target === "carousel") carousels.push(classified);
    else if (classified.target === "reel") reels.push(classified);
  }

  carousels.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  reels.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const item = typeof meta.input === "string" && meta.input.trim() ? meta.input.trim() : fallbackAsin ?? null;
  const legacySlug = /^\d{8}-\d{6}-(.+)$/.exec(path.basename(dir))?.[1];
  const rawAsin =
    typeof meta.asin === "string" && meta.asin.trim()
      ? meta.asin.trim()
      : item ?? fallbackAsin ?? legacySlug ?? path.basename(dir);
  const asin = asinFolderName(rawAsin);
  const generationId =
    typeof meta.generationId === "string" && meta.generationId.trim()
      ? meta.generationId.trim()
      : fallbackGenId ?? (/^(\d{8}-\d{6})/.exec(path.basename(dir))?.[1] || path.basename(dir));

  const published = await readPublished(dir);
  const firstPub = published[0];
  const targetIgUserId =
    typeof meta.targetIgUserId === "string" && meta.targetIgUserId.trim()
      ? meta.targetIgUserId.trim()
      : firstPub?.igUserId ?? null;
  const targetUsername =
    typeof meta.targetUsername === "string" && meta.targetUsername.trim()
      ? meta.targetUsername.trim().replace(/^@+/, "")
      : firstPub?.username?.replace(/^@+/, "") ?? null;

  return {
    id,
    asin,
    generationId,
    item,
    prompt: typeof meta.prompt === "string" ? meta.prompt : null,
    galleryPromptUsed: typeof meta.galleryPromptUsed === "string" ? meta.galleryPromptUsed : null,
    ...(hasSourceSplit
      ? {
          defaultImageCount: carousels.filter((c) => c.source !== "prompt").length,
          extraImageCount: carousels.filter((c) => c.source === "prompt").length,
        }
      : {}),
    savedAt: typeof meta.savedAt === "string" ? meta.savedAt : null,
    site: typeof meta.site === "string" ? meta.site : null,
    targetIgUserId,
    targetUsername,
    brandName: typeof meta.brandName === "string" && meta.brandName.trim() ? meta.brandName.trim() : null,
    watermarkApplied: meta.watermarkApplied === true,
    watermarkedFor: typeof meta.watermarkedFor === "string" && meta.watermarkedFor.trim() ? meta.watermarkedFor.trim() : null,
    reelCtaOverlayApplied: meta.reelCtaOverlayApplied === true,
    reelCtaOverlayText:
      typeof meta.reelCtaOverlayText === "string" && meta.reelCtaOverlayText.trim()
        ? meta.reelCtaOverlayText.trim()
        : null,
    reelCtaOverlayFiles:
      meta.reelCtaOverlayFiles && typeof meta.reelCtaOverlayFiles === "object"
        ? (meta.reelCtaOverlayFiles as Record<string, string>)
        : {},
    reelCtaOverlayUpdatedAt:
      typeof meta.reelCtaOverlayUpdatedAt === "number" && Number.isFinite(meta.reelCtaOverlayUpdatedAt)
        ? meta.reelCtaOverlayUpdatedAt
        : null,
    carousels,
    reels,
    files,
    published,
    verification: await verifyRunCompleteness(dir, cfg),
  };
}

async function listRuns(): Promise<RunInfo[]> {
  if (!existsSync(OUT_ROOT)) return [];
  if (!isAnyRunning()) {
    const cleaned = await dedupeAsinGenerations(OUT_ROOT).catch(() => []);
    for (const d of cleaned) {
      log("info", `Kept latest generation for ${d.asin} (${d.kept}); removed ${d.removed.length} older duplicate(s).`);
    }
  }

  const cfg = loadConfig();
  const entries = await readdir(OUT_ROOT, { withFileTypes: true });
  const runs: RunInfo[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "scrape" || entry.name.startsWith(".")) continue;
    const topDir = path.join(OUT_ROOT, entry.name);
    const children = await readdir(topDir, { withFileTypes: true }).catch(() => []);

    const subDirs = children.filter(
      (c) => c.isDirectory() && !c.name.startsWith(".") && c.name !== "carousels" && c.name !== "reels",
    );
    const hasTopRunContent = children.some(
      (c) =>
        (c.isFile() && c.name !== ".DS_Store") ||
        (c.isDirectory() && (c.name === "carousels" || c.name === "reels")),
    );

    if (subDirs.length > 0 && !hasTopRunContent) {
      for (const sub of subDirs) {
        const genDir = path.join(topDir, sub.name);
        runs.push(await readGenerationRun(genDir, `${entry.name}/${sub.name}`, entry.name, sub.name, cfg));
      }
    } else {
      runs.push(await readGenerationRun(topDir, entry.name, undefined, undefined, cfg));
    }
  }

  return runs.sort((a, b) => {
    const ka = `${a.savedAt ?? ""}|${a.generationId}|${a.id}`;
    const kb = `${b.savedAt ?? ""}|${b.generationId}|${b.id}`;
    return kb.localeCompare(ka);
  });
}

function buildLibrary(runs: RunInfo[]): AsinLibraryEntry[] {
  const byAsin = new Map<string, AsinLibraryEntry>();
  for (const run of runs) {
    if (run.carousels.length === 0 && run.reels.length === 0) continue;
    let group = byAsin.get(run.asin);
    if (!group) {
      group = {
        asin: run.asin,
        generationCount: 0,
        totalCarousels: 0,
        totalReels: 0,
        latestSavedAt: run.savedAt,
        generations: [],
      };
      byAsin.set(run.asin, group);
    }
    group.generationCount += 1;
    group.totalCarousels += run.carousels.length;
    group.totalReels += run.reels.length;
    if ((run.savedAt ?? "") > (group.latestSavedAt ?? "")) group.latestSavedAt = run.savedAt;
    group.generations.push({
      runId: run.id,
      generationId: run.generationId,
      savedAt: run.savedAt,
      prompt: run.prompt,
      carousels: run.carousels,
      reels: run.reels,
      published: run.published,
      verification: run.verification,
      ...(run.targetIgUserId ? { targetIgUserId: run.targetIgUserId } : {}),
      ...(run.targetUsername ? { targetUsername: run.targetUsername } : {}),
    });
  }
  return [...byAsin.values()];
}

// ---------------------------------------------------------------- instagram

const ENV_FILE = path.join(ROOT, ".env");
const MAX_CAROUSEL = 10;

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type IgStatus = {
  connected: boolean;
  username: string | null;
  igUserId: string | null;
  brand: string;
  error: string | null;
  fbPage?: FbPublishCapabilities | null;
};

const brandName = () => (process.env.IG_BRAND ?? "").trim().replace(/^@/, "") || "aureonclips";

let igCache: { at: number; status: IgStatus } | null = null;
let dmCapCache: { at: number; caps: DmCapabilities } | null = null;
let fbCapCache: { at: number; igUserId: string; caps: FbPublishCapabilities } | null = null;
let reelsCache: { at: number; igUserId: string; reels: PublishedReel[] } | null = null;
let dmRunning = false;

type PublishJob = {
  id: string;
  runId: string;
  runDir: string;
  asin: string;
  mode: "carousel" | "reel";
  effectiveMode: "carousel" | "reel";
  platforms: PublishTarget[];
  files: string[];
  caption: string;
  autoCaption: boolean;
  igUserId: string | null;
  targetAccount: string | null;
  music: CarouselMusicOption | null;
  autoDmEnabled: boolean;
  phase: "queued" | "running" | "done" | "error";
  stage: string;
  error: string | null;
  mediaId: string | null;
  permalink: string | null;
  username: string | null;
  fbPageId: string | null;
  fbPageName: string | null;
  fbPostId: string | null;
  fbPermalink: string | null;
  fbError: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

let maxPublishConcurrency = 3;
let publishJobs: PublishJob[] = [];
const activePublishKeys = new Set<string>();
const publishWaiters = new Map<string, Array<(job: PublishJob) => void>>();
const runDirLocks = new Map<string, Promise<unknown>>();

function toPublicPublishJob(job: PublishJob) {
  return {
    id: job.id,
    runId: job.runId,
    asin: job.asin,
    mode: job.mode,
    effectiveMode: job.effectiveMode,
    platforms: job.platforms,
    files: job.files,
    musicTitle: job.music && job.music.source !== "none" ? job.music.title || job.music.presetId || job.music.uploadName || "Instrumental" : null,
    musicDelivery: job.music && job.music.source !== "none" ? job.music.delivery : null,
    phase: job.phase,
    stage: job.stage,
    error: job.error,
    mediaId: job.mediaId,
    permalink: job.permalink,
    username: job.username,
    igUserId: job.igUserId,
    fbPageId: job.fbPageId,
    fbPageName: job.fbPageName,
    fbPostId: job.fbPostId,
    fbPermalink: job.fbPermalink,
    fbError: job.fbError,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function broadcastPublishJobs() {
  broadcast("publishJobs", {
    publishConcurrency: maxPublishConcurrency,
    activeCount: publishJobs.filter((j) => j.phase === "running").length,
    queuedCount: publishJobs.filter((j) => j.phase === "queued").length,
    jobs: publishJobs.map(toPublicPublishJob),
  });
}

function withRunDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = runDirLocks.get(dir) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  runDirLocks.set(dir, next);
  return next.finally(() => {
    if (runDirLocks.get(dir) === next) runDirLocks.delete(dir);
  });
}

async function igStatus(refresh = false): Promise<IgStatus> {
  const token = (process.env.META_ACCESS_TOKEN ?? "").trim();
  const knownId = (process.env.META_IG_USER_ID ?? "").trim() || null;
  const base: IgStatus = { connected: false, username: null, igUserId: knownId, brand: brandName(), error: null, fbPage: null };

  if (!token) return { ...base, error: "No Instagram token saved yet — connect an account below." };
  const ttl = igCache?.status.connected ? 60_000 : 10_000;
  if (!refresh && igCache && Date.now() - igCache.at < ttl) return igCache.status;

  try {
    const account = await resolveAccount(token, knownId ?? undefined);
    let fbPage: FbPublishCapabilities | null = null;
    if (!token.startsWith("IG")) {
      const fbTtl = 60_000;
      if (!refresh && fbCapCache && fbCapCache.igUserId === account.igUserId && Date.now() - fbCapCache.at < fbTtl) {
        fbPage = fbCapCache.caps;
      } else {
        fbPage = await checkFacebookPageCapabilities(token, account.igUserId).catch(() => null);
        if (fbPage) fbCapCache = { at: Date.now(), igUserId: account.igUserId, caps: fbPage };
      }
    }
    const status: IgStatus = { ...base, connected: true, username: account.username, igUserId: account.igUserId, fbPage };
    igCache = { at: Date.now(), status };
    return status;
  } catch (err) {
    const status: IgStatus = { ...base, error: (err as Error).message };
    igCache = { at: Date.now(), status };
    return status;
  }
}

/** Writes one KEY=value line into .env, leaving every other line alone. */
async function setEnvValue(name: string, value: string | null) {
  let text = "";
  try {
    text = await readFile(ENV_FILE, "utf8");
  } catch {
    // First write creates the file.
  }
  const line = `${name}=${value ?? ""}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  if (pattern.test(text)) text = text.replace(pattern, () => line);
  else text = `${text.replace(/\s*$/, "")}\n${line}\n`;
  await writeFile(ENV_FILE, text.replace(/^\n+/, ""), "utf8");

  if (value) process.env[name] = value;
  else delete process.env[name];
}

const IG_ACCOUNTS_FILE = path.join(ROOT, "ig-accounts.local.json");

type StoredIgAccount = {
  igUserId: string;
  username: string;
  token: string;
  loginType: "facebook" | "instagram";
  addedAt: string;
  brandProfile?: Partial<IgBrandProfile> | null;
};

type IgAccountsStore = {
  activeIgUserId: string | null;
  accounts: StoredIgAccount[];
};

function loadIgAccountsStore(): IgAccountsStore {
  try {
    if (!existsSync(IG_ACCOUNTS_FILE)) return { activeIgUserId: null, accounts: [] };
    const parsed = JSON.parse(readFileSync(IG_ACCOUNTS_FILE, "utf8")) as Partial<IgAccountsStore>;
    const accounts = Array.isArray(parsed.accounts)
      ? parsed.accounts.filter((a): a is StoredIgAccount => Boolean(a && typeof a.igUserId === "string" && typeof a.token === "string"))
      : [];
    return {
      activeIgUserId: typeof parsed.activeIgUserId === "string" ? parsed.activeIgUserId : null,
      accounts,
    };
  } catch {
    return { activeIgUserId: null, accounts: [] };
  }
}

function saveIgAccountsStore(store: IgAccountsStore) {
  writeFileSync(IG_ACCOUNTS_FILE, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

function upsertStoredIgAccounts(
  entries: Array<{ igUserId: string; username: string; token: string; brandProfile?: Partial<IgBrandProfile> | null }>,
  activeIgUserId?: string,
) {
  const store = loadIgAccountsStore();
  for (const e of entries) {
    const loginType: "facebook" | "instagram" = e.token.startsWith("IG") ? "instagram" : "facebook";
    const idx = store.accounts.findIndex((a) => a.igUserId === e.igUserId);
    const prevBrand = idx >= 0 ? store.accounts[idx].brandProfile : undefined;
    const record: StoredIgAccount = {
      igUserId: e.igUserId,
      username: e.username,
      token: e.token,
      loginType,
      addedAt: idx >= 0 ? store.accounts[idx].addedAt : new Date().toISOString(),
      brandProfile: e.brandProfile
        ? normalizeBrandProfile(e.brandProfile, e.username)
        : prevBrand
          ? normalizeBrandProfile(prevBrand, e.username)
          : normalizeBrandProfile(null, e.username),
    };
    if (idx >= 0) store.accounts[idx] = record;
    else store.accounts.push(record);
  }
  if (activeIgUserId) store.activeIgUserId = activeIgUserId;
  else if (!store.activeIgUserId && store.accounts[0]) store.activeIgUserId = store.accounts[0].igUserId;
  saveIgAccountsStore(store);
  return store;
}

async function igAccountsSnapshot(currentIg?: IgStatus) {
  const status = currentIg ?? (await igStatus().catch(() => ({ connected: false, username: null, igUserId: null, brand: brandName(), error: null })));
  const store = loadIgAccountsStore();
  const envToken = (process.env.META_ACCESS_TOKEN ?? "").trim();
  const merged = [...store.accounts];
  if (status.connected && status.igUserId && envToken && !merged.some((a) => a.igUserId === status.igUserId)) {
    merged.unshift({
      igUserId: status.igUserId,
      username: status.username || "instagram",
      token: envToken,
      loginType: envToken.startsWith("IG") ? "instagram" : "facebook",
      addedAt: new Date().toISOString(),
      brandProfile: normalizeBrandProfile(null, status.username || brandName()),
    });
  }
  const activeId = status.igUserId || store.activeIgUserId || merged[0]?.igUserId || null;
  return {
    activeIgUserId: activeId,
    accounts: merged.map((a) => ({
      igUserId: a.igUserId,
      username: a.username,
      loginType: a.loginType,
      active: Boolean(activeId && a.igUserId === activeId),
      addedAt: a.addedAt,
      brandProfile: normalizeBrandProfile(a.brandProfile, a.username),
    })),
  };
}

function resolveIgCredentials(target?: string | null): {
  token: string;
  igUserId: string | undefined;
  username: string | null;
  brandProfile: IgBrandProfile;
} {
  const q = (target ?? "").trim().replace(/^@/, "");
  const store = loadIgAccountsStore();
  if (q) {
    const match = store.accounts.find(
      (a) => a.igUserId === q || a.username.toLowerCase() === q.toLowerCase(),
    );
    if (match) {
      return {
        token: match.token,
        igUserId: match.igUserId,
        username: match.username,
        brandProfile: normalizeBrandProfile(match.brandProfile, match.username),
      };
    }
    const envToken = (process.env.META_ACCESS_TOKEN ?? "").trim();
    const envId = (process.env.META_IG_USER_ID ?? "").trim();
    const cachedUser = (igCache?.status.username ?? "").trim();
    if (envToken && (q === envId || cachedUser.toLowerCase() === q.toLowerCase())) {
      const uname = cachedUser || brandName();
      return {
        token: envToken,
        igUserId: envId || undefined,
        username: uname,
        brandProfile: normalizeBrandProfile(null, uname),
      };
    }
    throw new HttpError(400, `Instagram account "${target}" is not connected — check Settings -> Instagram Accounts.`);
  }
  const activeId = (process.env.META_IG_USER_ID ?? "").trim() || store.activeIgUserId || "";
  const storedActive = store.accounts.find((a) => a.igUserId === activeId) ?? store.accounts[0];
  const envToken = (process.env.META_ACCESS_TOKEN ?? "").trim();
  const envId = (process.env.META_IG_USER_ID ?? "").trim();
  if (storedActive && (!envId || storedActive.igUserId === envId)) {
    return {
      token: envToken || storedActive.token,
      igUserId: envId || storedActive.igUserId,
      username: storedActive.username,
      brandProfile: normalizeBrandProfile(storedActive.brandProfile, storedActive.username),
    };
  }
  if (envToken) {
    const uname = (igCache?.status.username ?? "").trim() || storedActive?.username || brandName();
    return {
      token: envToken,
      igUserId: envId || undefined,
      username: uname,
      brandProfile: normalizeBrandProfile(storedActive?.brandProfile, uname),
    };
  }
  if (storedActive) {
    return {
      token: storedActive.token,
      igUserId: storedActive.igUserId,
      username: storedActive.username,
      brandProfile: normalizeBrandProfile(storedActive.brandProfile, storedActive.username),
    };
  }
  throw new HttpError(400, "Connect an Instagram account first");
}

function tryResolveOptionalIgTarget(target?: string | null): {
  igUserId: string | null;
  username: string | null;
  brandProfile: IgBrandProfile | null;
} {
  const clean = (target ?? "").trim();
  try {
    const c = resolveIgCredentials(clean || undefined);
    return { igUserId: c.igUserId ?? null, username: c.username, brandProfile: c.brandProfile };
  } catch (err) {
    if (clean) throw err;
    return { igUserId: null, username: null, brandProfile: null };
  }
}

function sameLocalIgPage(
  a?: { igUserId?: string | null; username?: string | null },
  b?: { igUserId?: string | null; username?: string | null },
): boolean {
  const idA = (a?.igUserId ?? "").trim();
  const idB = (b?.igUserId ?? "").trim();
  if (idA && idB) return idA === idB;
  const uA = (a?.username ?? "").trim().replace(/^@+/, "").toLowerCase();
  const uB = (b?.username ?? "").trim().replace(/^@+/, "").toLowerCase();
  return Boolean(uA && uB && uA === uB);
}

function resolveLocalRunOwner(run: RunInfo): { igUserId: string | null; username: string | null } {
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

function assertLocalExclusiveProductPage(
  runs: RunInfo[],
  asin: string,
  targetRun: RunInfo | null,
  target: { igUserId?: string | null; username?: string | null },
  allowCrossPost = false,
): void {
  if (allowCrossPost || (!target.igUserId && !target.username)) return;
  if (targetRun) {
    const owner = resolveLocalRunOwner(targetRun);
    if ((owner.igUserId || owner.username) && !sameLocalIgPage(owner, target)) {
      const label = owner.username ? `@${owner.username}` : owner.igUserId;
      throw new HttpError(409, `${asin} is locked to ${label} (1 product = 1 page). Publish to ${label} or reassign it first.`);
    }
  }
  const cleanAsin = asin.trim().toUpperCase();
  for (const r of runs) {
    if (r.asin.trim().toUpperCase() !== cleanAsin) continue;
    for (const p of r.published ?? []) {
      const pAcc = { igUserId: p.igUserId ?? null, username: p.username ?? null };
      if ((pAcc.igUserId || pAcc.username) && !sameLocalIgPage(pAcc, target)) {
        const label = p.username ? `@${p.username}` : p.igUserId;
        throw new HttpError(409, `${cleanAsin} was already published on ${label} (1 product = 1 page).`);
      }
    }
  }
}

async function updateLocalIgBrandProfile(input: Record<string, unknown>) {
  const q = String(input.igUserId ?? input.username ?? "").trim().replace(/^@+/, "");
  const snap = await igAccountsSnapshot();
  const targetMeta = q
    ? snap.accounts.find((a) => a.igUserId === q || a.username.toLowerCase() === q.toLowerCase())
    : snap.accounts.find((a) => a.active) ?? snap.accounts[0];
  if (!targetMeta) throw new HttpError(404, "Instagram account not found");

  const store = loadIgAccountsStore();
  let idx = store.accounts.findIndex((a) => a.igUserId === targetMeta.igUserId);
  if (idx < 0) {
    const envToken = (process.env.META_ACCESS_TOKEN ?? "").trim();
    if (!envToken) throw new HttpError(404, "Instagram account not found");
    store.accounts.unshift({
      igUserId: targetMeta.igUserId,
      username: targetMeta.username,
      token: envToken,
      loginType: envToken.startsWith("IG") ? "instagram" : "facebook",
      addedAt: new Date().toISOString(),
    });
    idx = 0;
  }
  const cur = store.accounts[idx];
  const nextProfile = normalizeBrandProfile({ ...(cur.brandProfile ?? {}), ...input }, cur.username);
  store.accounts[idx] = { ...cur, brandProfile: nextProfile };
  saveIgAccountsStore(store);
  broadcastState();
  triggerBackgroundCloudSync();
  return {
    ok: true,
    igUserId: cur.igUserId,
    username: cur.username,
    brandProfile: nextProfile,
    igAccounts: await igAccountsSnapshot(),
  };
}

function resolveSafeSubpath(baseDir: string, rel: string, minSegments = 1, maxSegments = 3): string | null {
  const normalized = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return null;
  const parts = normalized.split("/");
  if (parts.length < minSegments || parts.length > maxSegments) return null;
  if (parts.some((p) => !p || p === "." || p === ".." || !/^[A-Za-z0-9._-]{1,120}$/.test(p))) {
    return null;
  }
  const resolved = path.resolve(baseDir, ...parts);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  return resolved;
}

const HINT_STOPWORDS = new Set([
  "the", "and", "for", "with", "your", "from", "this", "that", "here", "just", "now", "pack",
  "pcs", "set", "new", "gift", "home", "tool", "tools", "item", "product", "amazon", "india",
  "aureon", "aurnecom", "seconds", "minutes", "perfect", "easy", "best", "all", "into", "out",
  "off", "use", "using", "white", "black", "multicolor", "portable", "design", "style", "pro",
]);

function extractHintTokens(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const unique: string[] = [];
  for (const w of words) {
    if (HINT_STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    if (!unique.includes(w)) unique.push(w);
    if (unique.length >= 24) break;
  }
  return unique;
}

async function resolveReelContext(runDir: string, runId: string, caption = "") {
  let metaAsin = "";
  let metaCountry = "";
  try {
    const raw = await readFile(path.join(runDir, "meta.json"), "utf8");
    const parsed = JSON.parse(raw) as { asin?: string; country?: string };
    metaAsin = String(parsed.asin ?? "").trim().toUpperCase();
    metaCountry = String(parsed.country ?? "").trim().toUpperCase();
  } catch {}
  const asin = metaAsin || extractAsinFromText(runId) || extractAsinFromText(caption) || null;
  const market = metaCountry || loadConfig().country || "IN";
  const scraped = asin ? await loadScrape(asin).catch(() => null) : null;
  const domain = amazonDomain(market);
  const link = scraped?.summary?.url || (asin ? resolveProductLink({ link: "", asin }, domain) : "");
  return { asin, market, scraped, link };
}

function parseMusicOption(raw: unknown): CarouselMusicOption | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const srcRaw = String(obj.source ?? "none").trim().toLowerCase();
  if (srcRaw !== "ig" && srcRaw !== "preset" && srcRaw !== "upload") return null;
  const delivery = obj.delivery === "slideshow_reel" ? "slideshow_reel" : "carousel_slide1";
  const audioId = typeof obj.audioId === "string" && obj.audioId.trim() ? obj.audioId.trim() : null;
  const presetId = typeof obj.presetId === "string" && obj.presetId.trim() ? obj.presetId.trim() : null;
  const uploadName = typeof obj.uploadName === "string" && obj.uploadName.trim() ? obj.uploadName.trim() : null;
  const downloadUrl = typeof obj.downloadUrl === "string" && obj.downloadUrl.trim() ? obj.downloadUrl.trim() : null;
  const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : null;
  const artist = typeof obj.artist === "string" && obj.artist.trim() ? obj.artist.trim() : null;
  const slideDurationSec =
    typeof obj.slideDurationSec === "number" && Number.isFinite(obj.slideDurationSec)
      ? Math.max(1.8, Math.min(8, obj.slideDurationSec))
      : undefined;
  return {
    source: srcRaw,
    delivery,
    audioId,
    presetId,
    uploadName,
    downloadUrl,
    title,
    artist,
    slideDurationSec,
  };
}

function notifyPublishWaiters(job: PublishJob) {
  const arr = publishWaiters.get(job.id);
  if (!arr) return;
  publishWaiters.delete(job.id);
  for (const resolve of arr) resolve(job);
}

function waitForPublishJob(jobId: string): Promise<PublishJob> {
  const cur = publishJobs.find((j) => j.id === jobId);
  if (cur && (cur.phase === "done" || cur.phase === "error")) {
    return Promise.resolve(cur);
  }
  return new Promise((resolve) => {
    const arr = publishWaiters.get(jobId) ?? [];
    arr.push(resolve);
    publishWaiters.set(jobId, arr);
  });
}

function trimPublishJobs() {
  const active = publishJobs.filter((j) => j.phase === "queued" || j.phase === "running");
  const finished = publishJobs.filter((j) => j.phase === "done" || j.phase === "error").slice(-24);
  publishJobs = [...finished, ...active];
}

async function autoEnableReelAutoDm(params: {
  runDir: string;
  runId: string;
  caption: string;
  mediaId: string;
  permalink: string | null;
  username: string;
}) {
  reelsCache = null;
  const ctx = await resolveReelContext(params.runDir, params.runId, params.caption);
  const currentState = loadAutoDmState(OUT_ROOT);
  const resolvedLink = ctx.link || currentState.defaultLink || "";
  try {
    const existing = currentState.rules[params.mediaId];
    if (!existing) {
      upsertAutoDmRule(OUT_ROOT, {
        mediaId: params.mediaId,
        permalink: params.permalink ?? null,
        asin: ctx.asin,
        ...(resolvedLink ? { link: resolvedLink, defaultLink: resolvedLink } : {}),
        country: ctx.market,
        enabled: true,
      });
      if (ctx.asin && resolvedLink) {
        const draft = await writeDmReplies({
          asin: ctx.asin,
          product: ctx.scraped?.summary?.title ?? undefined,
          reelCaption: params.caption,
          brand: params.username || brandName(),
          marketplace: ctx.market,
          scrape: ctx.scraped,
          count: 2,
        }).catch(() => null);
        if (draft) {
          upsertAutoDmRule(OUT_ROOT, {
            mediaId: params.mediaId,
            permalink: params.permalink ?? null,
            asin: ctx.asin,
            link: resolvedLink,
            defaultLink: resolvedLink,
            country: ctx.market,
            variations: draft.variations,
            commentReplies: draft.commentReplies,
            enabled: true,
          });
        }
      }
      log("info", `Auto-DM enabled for new Reel ${params.mediaId}${ctx.asin ? ` (${ctx.asin} → ${resolvedLink})` : resolvedLink ? ` (${resolvedLink})` : " (ready for comments)"}`);
    }
  } catch (dmErr) {
    log("warn", `Auto-DM rule creation failed: ${(dmErr as Error).message}`);
  }
  void autoDmPayload().then((payload) => broadcast("autodm", payload)).catch(() => {});
  await syncAutoDmToCloud().catch(() => {});
}

function parsePublishTargets(raw: unknown, publishToFacebook?: unknown): PublishTarget[] {
  const out: PublishTarget[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      const s = String(v ?? "").trim().toLowerCase();
      if (s === "instagram" || s === "ig") {
        if (!out.includes("instagram")) out.push("instagram");
      } else if (s === "facebook" || s === "fb") {
        if (!out.includes("facebook")) out.push("facebook");
      } else if (s === "both") {
        if (!out.includes("instagram")) out.push("instagram");
        if (!out.includes("facebook")) out.push("facebook");
      }
    }
  } else if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "both") return ["instagram", "facebook"];
    if (s === "facebook" || s === "fb") return ["facebook"];
    if (s === "instagram" || s === "ig") return ["instagram"];
  }
  if (publishToFacebook === true && !out.includes("facebook")) {
    if (out.length === 0) out.push("instagram");
    out.push("facebook");
  }
  return out.length > 0 ? out : ["instagram"];
}

async function executePublishJob(job: PublishJob) {
  const creds = resolveIgCredentials(job.igUserId || job.targetAccount);
  const account = await resolveAccount(creds.token, creds.igUserId).catch((err) => {
    throw new HttpError(400, (err as Error).message);
  });
  const token = creds.token;
  job.igUserId = account.igUserId;
  job.username = account.username;

  const targets = job.platforms.length > 0 ? job.platforms : (["instagram"] as PublishTarget[]);
  const wantIg = targets.includes("instagram");
  const wantFb = targets.includes("facebook");

  const setStage = (stage: string) => {
    job.stage = stage;
    broadcast("publish", { jobId: job.id, asin: job.asin, mode: job.mode, text: `[${job.asin}] ${stage}` });
    broadcastPublishJobs();
  };

  if (!job.caption.trim() && job.autoCaption) {
    setStage(`Writing caption for @${account.username}…`);
    const capMode: "carousel" | "reel" =
      job.mode === "carousel" && job.music && job.music.source !== "none" && job.music.delivery === "slideshow_reel"
        ? "reel"
        : job.mode;
    const drafted = await draftCaption({
      asin: job.asin,
      runId: job.runId,
      count: job.files.length,
      mode: capMode,
      useApify: true,
      igUserId: account.igUserId,
      targetAccount: account.username,
    });
    job.caption = drafted.text.trim();
  }
  if (!job.caption.trim()) throw new HttpError(400, "Add a caption before posting");

  const resolvedFiles: { file: string; isVideo: boolean }[] = [];
  for (const name of job.files) {
    const file = resolveSafeSubpath(job.runDir, name, 1, 2);
    if (!file) throw new HttpError(400, `Bad file name: ${name}`);
    if (!existsSync(file)) throw new HttpError(404, `Missing file ${name}`);
    resolvedFiles.push({ file, isVideo: VIDEO_EXT.has(path.extname(name).toLowerCase()) });
  }

  const imageFiles = resolvedFiles.filter((r) => !r.isVideo).map((r) => r.file);
  let preparedImages: string[] = [];
  if (imageFiles.length > 0) {
    setStage(`Preparing ${imageFiles.length} image(s)`);
    preparedImages = await toJpegs(imageFiles);
  }

  let igMedia: PublishMedia[] = [];
  let fbMedia: PublishMedia[] = [];
  let effectiveMode: "carousel" | "reel" = job.mode;
  let attachAudioId: string | null = null;
  const music = job.music;
  const hasPublicBase = Boolean((process.env.PUBLIC_MEDIA_BASE ?? "").trim());
  const hasMockGraph = Boolean((process.env.META_GRAPH_ORIGIN ?? "").trim());

  if (job.mode === "carousel" && music && music.source !== "none") {
    const label = music.title || music.presetId || music.uploadName || "Instrumental";
    const audioPath = await resolveMusicAudioPath(OUT_ROOT, music);
    if (!audioPath && !(music.delivery === "slideshow_reel" && music.source === "ig" && music.audioId)) {
      throw new HttpError(400, `Could not load audio track "${label}"`);
    }

    if (music.delivery === "slideshow_reel") {
      setStage(`Rendering musical slideshow Reel with "${label}"`);
      const videoFile = await renderCarouselSlideshowVideo({
        outRoot: OUT_ROOT,
        imagePaths: preparedImages,
        audioPath,
        slideSec: music.slideDurationSec,
      });
      const canDirectResumable = !token.startsWith("IG") && !hasMockGraph && !hasPublicBase;
      if (canDirectResumable) {
        const directItem: PublishMedia = {
          url: "",
          kind: "video",
          localFile: videoFile,
          fallbackUrl: () => publicUrl(videoFile, job.runId, OUT_ROOT, { preferWorker: true, verify: true }),
        };
        igMedia = [directItem];
        fbMedia = [directItem];
      } else {
        setStage("Uploading slideshow Reel to public host");
        const url = await publicUrl(videoFile, job.runId, OUT_ROOT, { preferWorker: true, verify: true });
        igMedia = [{ url, kind: "video" }];
        fbMedia = [{ url, kind: "video" }];
      }
      effectiveMode = "reel";
      job.effectiveMode = "reel";
      if (music.source === "ig" && music.audioId && !token.startsWith("IG")) {
        attachAudioId = music.audioId;
      }
    } else {
      if (!audioPath) {
        throw new HttpError(400, "Selected IG track has no preview stream available — pick another track or Built-in Instrumental.");
      }
      setStage(`Mixing "${label}" into slide 1 of Carousel`);
      const coverVideo = await renderCoverSlideWithAudio({
        outRoot: OUT_ROOT,
        imagePath: preparedImages[0],
        audioPath,
        durationSec: 8,
      });
      if (wantIg) {
        const uploadTargets: Array<{ file: string; kind: "image" | "video" }> = [
          { file: coverVideo, kind: "video" },
          ...preparedImages.slice(1).map((img) => ({ file: img, kind: "image" as const })),
        ];
        let uploaded = 0;
        setStage(`Uploading ${uploadTargets.length} carousel items in parallel`);
        igMedia = await mapWithConcurrency(uploadTargets, 4, async (item) => {
          const url = await publicUrl(item.file, job.runId, OUT_ROOT, { preferWorker: true, verify: true });
          uploaded += 1;
          setStage(`Uploaded ${uploaded}/${uploadTargets.length} items to public host`);
          return { url, kind: item.kind, localFile: item.file };
        });
      }
      fbMedia = preparedImages.map((img, i) => ({
        url: i > 0 ? (igMedia[i]?.url ?? "") : "",
        kind: "image",
        localFile: img,
      }));
    }
  } else {
    let imgIdx = 0;
    const uploadTargets = resolvedFiles.map((entry) => ({
      file: entry.isVideo ? entry.file : preparedImages[imgIdx++],
      kind: (entry.isVideo ? "video" : "image") as "image" | "video",
    }));
    const canDirectResumableReel =
      uploadTargets.length === 1 &&
      uploadTargets[0].kind === "video" &&
      !token.startsWith("IG") &&
      !hasMockGraph &&
      !hasPublicBase;
    if (canDirectResumableReel) {
      const targetVideo = uploadTargets[0].file;
      const directItem: PublishMedia = {
        url: "",
        kind: "video",
        localFile: targetVideo,
        fallbackUrl: () => publicUrl(targetVideo, job.runId, OUT_ROOT, { preferWorker: true, verify: true }),
      };
      igMedia = [directItem];
      fbMedia = [directItem];
    } else if (!wantIg && wantFb && !hasPublicBase && !hasMockGraph && uploadTargets.every((u) => u.kind === "image")) {
      fbMedia = uploadTargets.map((item) => ({ url: "", kind: "image", localFile: item.file }));
    } else {
      let uploaded = 0;
      if (uploadTargets.length > 1) {
        setStage(`Uploading ${uploadTargets.length} items to public host in parallel`);
      } else {
        setStage("Uploading media to public host");
      }
      const hosted = await mapWithConcurrency(uploadTargets, 4, async (item) => {
        const url = await publicUrl(item.file, job.runId, OUT_ROOT, { preferWorker: true, verify: true });
        uploaded += 1;
        setStage(`Uploaded ${uploaded}/${uploadTargets.length} item(s) to public host`);
        return { url, kind: item.kind, localFile: item.file };
      });
      igMedia = hosted;
      fbMedia = hosted;
    }
  }

  let linkedFbPage: FacebookPageInfo | undefined;
  let igError: string | null = null;
  let fbError: string | null = null;

  if (wantFb) {
    try {
      linkedFbPage = await resolveLinkedFacebookPage(token, account.igUserId);
      job.fbPageId = linkedFbPage.pageId;
      job.fbPageName = linkedFbPage.pageName;
    } catch (err) {
      fbError = (err as Error).message;
      job.fbError = fbError;
      if (!wantIg) throw err;
    }
  }

  const runIg = async (): Promise<{ mediaId: string; permalink: string | null }> => {
    try {
      return await publishToInstagram({
        token,
        igUserId: account.igUserId,
        caption: job.caption,
        media: igMedia,
        audioId: attachAudioId,
        audioVolume: 100,
        videoVolume: 0,
        onStage: setStage,
      });
    } catch (err) {
      const msg = (err as Error).message;
      if (/\(190|expired|session|OAuth/i.test(msg)) {
        igCache = null;
        fbCapCache = null;
      }
      // If Meta rejects native audio_configuration on a slideshow video, fall back to the muxed video audio seamlessly.
      if (attachAudioId && /audio|100|2207|parameter|not supported/i.test(msg)) {
        log("warn", `[${job.asin}] IG audio_configuration fallback to embedded audio: ${msg}`);
        return await publishToInstagram({
          token,
          igUserId: account.igUserId,
          caption: job.caption,
          media: igMedia,
          onStage: setStage,
        });
      }
      throw err;
    }
  };

  const runFb = async (): Promise<FacebookPublishResult> => {
    if (fbError) throw new Error(fbError);
    return await publishToFacebookPage({
      token,
      igUserId: account.igUserId,
      page: linkedFbPage,
      caption: job.caption,
      media: fbMedia,
      onStage: wantIg ? undefined : setStage,
    });
  };

  const [igResult, fbResult] = await Promise.all([
    wantIg ? runIg().catch((e) => { igError = (e as Error).message; return null; }) : Promise.resolve(null),
    wantFb ? runFb().catch((e) => { fbError = (e as Error).message; return null; }) : Promise.resolve(null),
  ]);

  if (wantIg && !igResult && (!wantFb || !fbResult)) {
    const combined = wantFb && fbError ? `IG: ${igError} | FB: ${fbError}` : (igError || "Instagram publish failed");
    throw new HttpError(500, combined);
  }
  if (wantFb && !wantIg && !fbResult) {
    throw new HttpError(500, fbError || "Facebook Page publish failed");
  }

  job.fbPageId = fbResult?.pageId ?? linkedFbPage?.pageId ?? null;
  job.fbPageName = fbResult?.pageName ?? linkedFbPage?.pageName ?? null;
  job.fbPostId = fbResult?.postId ?? null;
  job.fbPermalink = fbResult?.permalink ?? null;
  job.fbError = fbError;

  const musicLabel = music && music.source !== "none" ? music.title || music.presetId || music.uploadName || "Instrumental" : null;
  const succeededTargets: PublishTarget[] = [];
  if (igResult) succeededTargets.push("instagram");
  if (fbResult) succeededTargets.push("facebook");

  await withRunDirLock(job.runDir, async () => {
    const history = await readPublished(job.runDir);
    history.unshift({
      publishedAt: new Date().toISOString(),
      mode: effectiveMode,
      username: account.username,
      igUserId: account.igUserId,
      mediaId: igResult?.mediaId ?? fbResult?.postId ?? "",
      permalink: igResult?.permalink ?? fbResult?.permalink ?? null,
      files: job.files,
      caption: job.caption.slice(0, 2200),
      platforms: succeededTargets,
      ...(fbResult
        ? {
            fbPageId: fbResult.pageId,
            fbPageName: fbResult.pageName,
            fbPostId: fbResult.postId,
            fbPermalink: fbResult.permalink,
          }
        : {}),
      ...(fbError ? { fbError } : {}),
      ...(musicLabel ? { musicTitle: musicLabel, musicDelivery: music?.delivery ?? null } : {}),
    });
    await writeFile(path.join(job.runDir, "published.json"), `${JSON.stringify(history, null, 2)}\n`, "utf8").catch(() => {});

    // Bind legacy neutral runs to the account that published them first
    try {
      const metaPath = path.join(job.runDir, "meta.json");
      if (existsSync(metaPath)) {
        const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
        if (!meta.targetIgUserId && !meta.targetUsername) {
          meta.targetIgUserId = account.igUserId;
          meta.targetUsername = account.username;
          await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8").catch(() => {});
        }
      }
    } catch {
      // ignore meta update failure
    }
  });

  broadcast("results");
  const activeAutoDmIgId = (process.env.META_IG_USER_ID ?? "").trim();
  if (igResult && effectiveMode === "reel" && job.autoDmEnabled && (!activeAutoDmIgId || account.igUserId === activeAutoDmIgId)) {
    await autoEnableReelAutoDm({
      runDir: job.runDir,
      runId: job.runId,
      caption: job.caption,
      mediaId: igResult.mediaId,
      permalink: igResult.permalink,
      username: account.username,
    });
  }

  job.mediaId = igResult?.mediaId ?? fbResult?.postId ?? "";
  job.permalink = igResult?.permalink ?? fbResult?.permalink ?? null;
  job.username = account.username;
  job.phase = "done";

  const fbName = fbResult?.pageName || linkedFbPage?.pageName || "Facebook Page";
  if (igResult && fbResult) {
    job.stage = `Posted ${effectiveMode} to @${account.username} & FB ${fbName} ✓`;
  } else if (igResult && fbError) {
    job.stage = `Posted ${effectiveMode} to @${account.username} ✓ (FB skipped: ${fbError})`;
  } else if (fbResult && igError) {
    job.stage = `Posted ${effectiveMode} to FB ${fbName} ✓ (IG failed: ${igError})`;
  } else if (fbResult) {
    job.stage = `Posted ${effectiveMode} to FB ${fbName} ✓`;
  } else {
    job.stage = `Posted ${effectiveMode} to @${account.username} ✓`;
  }
  job.finishedAt = new Date().toISOString();
  log("ok", `${job.stage}${job.permalink ? ` → ${job.permalink}` : ""}${fbResult?.permalink ? ` | FB → ${fbResult.permalink}` : ""}`);
  broadcastPublishJobs();
}

function pumpPublishQueue() {
  while (publishJobs.filter((j) => j.phase === "running").length < maxPublishConcurrency) {
    const next = publishJobs.find((j) => j.phase === "queued");
    if (!next) break;
    next.phase = "running";
    next.startedAt = new Date().toISOString();
    next.stage = "Starting publish worker…";
    broadcastPublishJobs();

    const key = `${next.runId}:${next.mode}:${next.igUserId || next.targetAccount || "default"}:${next.platforms.join("+")}`;
    void executePublishJob(next)
      .catch((err) => {
        next.phase = "error";
        next.error = (err as Error).message;
        next.stage = next.error;
        next.finishedAt = new Date().toISOString();
        log("error", `Publish ${next.asin} (${next.mode}) failed: ${next.error}`);
      })
      .finally(() => {
        activePublishKeys.delete(key);
        trimPublishJobs();
        broadcastPublishJobs();
        notifyPublishWaiters(next);
        pumpPublishQueue();
      });
  }
}

function enqueuePublishJob(body: Record<string, unknown>, runsSnapshot?: RunInfo[]): PublishJob {
  const runId = String(body.runId ?? "").trim();
  const names = Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === "string") : [];
  const caption = String(body.caption ?? "").trim();
  const autoCaption = body.autoCaption === true;
  const requestedIgUserId = typeof body.igUserId === "string" && body.igUserId.trim() ? body.igUserId.trim() : null;
  const requestedTarget = typeof body.targetAccount === "string" && body.targetAccount.trim() ? body.targetAccount.trim() : null;
  const mode: "carousel" | "reel" = body.mode === "reel" ? "reel" : "carousel";
  const platforms = parsePublishTargets(body.platforms, body.publishToFacebook);
  const music = mode === "carousel" ? parseMusicOption(body.music) : null;

  const runDir = resolveSafeSubpath(OUT_ROOT, runId, 1, 2);
  if (!runDir) throw new HttpError(400, "Pick a generation first");
  if (names.length === 0) throw new HttpError(400, mode === "reel" ? "Pick a reel video first" : "Pick at least one carousel image");
  if (mode === "reel") {
    if (names.length !== 1 || !VIDEO_EXT.has(path.extname(names[0]).toLowerCase())) {
      throw new HttpError(400, "Reel mode publishes generated video reels only");
    }
  } else {
    if (names.length > MAX_CAROUSEL) {
      throw new HttpError(400, `Instagram carousels hold at most ${MAX_CAROUSEL} items`);
    }
    if (names.some((name) => !IMAGE_EXT.has(path.extname(name).toLowerCase()))) {
      throw new HttpError(400, "Carousel mode publishes generated images only — use Reel mode for videos");
    }
  }
  if (!caption && !autoCaption) throw new HttpError(400, "Add a caption before posting");

  let runOwnerId: string | null = null;
  let runOwnerUsername: string | null = null;
  const asin = String(body.asin ?? "").trim().toUpperCase() || extractAsinFromText(runId) || path.basename(path.dirname(runDir)) || runId;
  if (runsSnapshot) {
    const targetRun = runsSnapshot.find((r) => r.id === runId) ?? null;
    if (targetRun) {
      const owner = resolveLocalRunOwner(targetRun);
      runOwnerId = owner.igUserId;
      runOwnerUsername = owner.username;
    }
  } else {
    try {
      const metaPath = path.join(runDir, "meta.json");
      if (existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
        if (typeof meta.targetIgUserId === "string" && meta.targetIgUserId.trim()) runOwnerId = meta.targetIgUserId.trim();
        if (typeof meta.targetUsername === "string" && meta.targetUsername.trim()) runOwnerUsername = meta.targetUsername.trim().replace(/^@+/, "");
      }
      const pubPath = path.join(runDir, "published.json");
      if (existsSync(pubPath)) {
        const pub = JSON.parse(readFileSync(pubPath, "utf8")) as PublishedEntry[];
        if (Array.isArray(pub) && pub[0]) {
          if (pub[0].igUserId) runOwnerId = pub[0].igUserId;
          if (pub[0].username) runOwnerUsername = pub[0].username;
        }
      }
    } catch {
      // ignore meta read errors
    }
  }

  const creds = resolveIgCredentials(requestedIgUserId || requestedTarget || runOwnerId || runOwnerUsername);
  if (runsSnapshot) {
    const targetRun = runsSnapshot.find((r) => r.id === runId) ?? null;
    assertLocalExclusiveProductPage(runsSnapshot, asin, targetRun, creds, body.allowCrossPost === true);
  } else if (body.allowCrossPost !== true && (runOwnerId || runOwnerUsername)) {
    const owner = { igUserId: runOwnerId, username: runOwnerUsername };
    if (!sameLocalIgPage(owner, creds)) {
      const label = runOwnerUsername ? `@${runOwnerUsername}` : runOwnerId;
      throw new HttpError(409, `${asin} is locked to ${label} (1 product = 1 page). Publish to ${label} or reassign it first.`);
    }
  }

  const resolvedAccountKey = creds.igUserId || requestedIgUserId || requestedTarget || "default";
  const key = `${runId}:${mode}:${resolvedAccountKey}:${platforms.join("+")}`;
  if (activePublishKeys.has(key)) {
    throw new HttpError(409, `${runId} (${mode}) is already queued or publishing`);
  }

  const job: PublishJob = {
    id: `pub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    runId,
    runDir,
    asin,
    mode,
    effectiveMode: music && music.source !== "none" && music.delivery === "slideshow_reel" ? "reel" : mode,
    platforms,
    files: names,
    caption,
    autoCaption,
    igUserId: creds.igUserId ?? requestedIgUserId,
    targetAccount: requestedTarget,
    music,
    autoDmEnabled: body.autoDmEnabled !== false,
    phase: "queued",
    stage: autoCaption && !caption ? "Queued (auto-writing caption)…" : `Queued (${platforms.join(" + ")})…`,
    error: null,
    mediaId: null,
    permalink: null,
    username: null,
    fbPageId: null,
    fbPageName: null,
    fbPostId: null,
    fbPermalink: null,
    fbError: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
  };

  activePublishKeys.add(key);
  publishJobs.push(job);
  trimPublishJobs();
  broadcastPublishJobs();
  pumpPublishQueue();
  return job;
}

/** Queues & awaits a post publish to Instagram; supports concurrent parallel calls across ASINs & modes. */
async function publishPost(body: Record<string, unknown>) {
  const runsSnapshot = await listRuns().catch(() => undefined);
  const job = enqueuePublishJob(body, runsSnapshot);
  const done = await waitForPublishJob(job.id);
  if (done.phase === "error") {
    throw new HttpError(500, done.error || "Instagram publish failed");
  }
  return {
    mediaId: done.mediaId!,
    permalink: done.permalink,
    mode: done.effectiveMode,
    requestedMode: done.mode,
    username: done.username!,
    platforms: done.platforms,
    fbPageId: done.fbPageId,
    fbPageName: done.fbPageName,
    fbPostId: done.fbPostId,
    fbPermalink: done.fbPermalink,
    fbError: done.fbError,
    jobId: done.id,
  };
}

type BatchPublishInputItem = {
  runId?: string;
  asin?: string;
  mode?: PublishMode;
  platforms?: PublishTarget[] | string;
  files?: string[];
  caption?: string;
  useApify?: boolean;
  music?: CarouselMusicOption | null;
  targetAccount?: string;
};

/** Queues multiple ASINs / modes onto the parallel publishing pool (up to 5 concurrently). */
async function publishBatchQueue(params: {
  items: BatchPublishInputItem[];
  concurrency?: unknown;
  defaultMusic?: CarouselMusicOption | null;
  defaultPlatforms?: unknown;
  useApify?: boolean;
  targetAccount?: string;
}) {
  if (params.concurrency !== undefined) {
    maxPublishConcurrency = clampConcurrency(params.concurrency, maxPublishConcurrency);
  }
  resolveIgCredentials(params.targetAccount);

  const runsList = await listRuns();
  const library = buildLibrary(runsList);
  const byRunId = new Map<string, { asin: string; carousels: FileInfo[]; reels: FileInfo[] }>();
  const latestByAsin = new Map<string, { runId: string; asin: string; carousels: FileInfo[]; reels: FileInfo[] }>();
  for (const entry of library) {
    const first = entry.generations[0];
    if (first) {
      latestByAsin.set(entry.asin.toUpperCase(), {
        runId: first.runId,
        asin: entry.asin,
        carousels: first.carousels,
        reels: first.reels,
      });
    }
    for (const gen of entry.generations) {
      byRunId.set(gen.runId, { asin: entry.asin, carousels: gen.carousels, reels: gen.reels });
    }
  }

  const skipped: Array<{ asin: string; reason: string }> = [];
  const preparedSpecs: Array<{
    runId: string;
    asin: string;
    mode: PublishMode;
    platforms: PublishTarget[];
    files: string[];
    caption: string;
    music: CarouselMusicOption | null;
    useApify: boolean;
    targetAccount?: string;
  }> = [];

  for (const raw of params.items) {
    const mode: PublishMode = raw.mode === "reel" ? "reel" : "carousel";
    const platforms = parsePublishTargets(raw.platforms ?? params.defaultPlatforms);
    const asinKey = String(raw.asin ?? "").trim().toUpperCase();
    const resolved =
      (raw.runId ? byRunId.get(raw.runId.trim()) : undefined) ??
      (asinKey ? latestByAsin.get(asinKey) : undefined);
    const runId = raw.runId?.trim() || resolved?.asin ? (raw.runId?.trim() || (latestByAsin.get(asinKey)?.runId ?? "")) : "";
    const asin = resolved?.asin || asinKey || extractAsinFromText(runId) || "POST";
    if (!runId) {
      skipped.push({ asin, reason: "No generated content found" });
      continue;
    }
    const files =
      Array.isArray(raw.files) && raw.files.length > 0
        ? raw.files
        : mode === "reel"
          ? resolved?.reels[0]?.name
            ? [resolved.reels[0].name]
            : []
          : (resolved?.carousels ?? []).slice(0, MAX_CAROUSEL).map((c) => c.name);
    if (files.length === 0) {
      skipped.push({ asin, reason: `No ${mode === "reel" ? "reel video" : "carousel images"} found` });
      continue;
    }
    const music = mode === "carousel" ? raw.music ?? params.defaultMusic ?? null : null;
    preparedSpecs.push({
      runId,
      asin,
      mode,
      platforms,
      files,
      caption: typeof raw.caption === "string" ? raw.caption.trim() : "",
      music,
      useApify: raw.useApify ?? params.useApify ?? true,
      targetAccount: raw.targetAccount ?? params.targetAccount,
    });
  }

  // Generate any missing captions concurrently (up to 3 in parallel) before queueing IG uploads.
  const captionJobs = await mapWithConcurrency(preparedSpecs, 3, async (spec) => {
    if (spec.caption) return spec;
    const targetMode: PublishMode = spec.mode === "carousel" && spec.music?.source !== "none" && spec.music?.delivery === "slideshow_reel" ? "reel" : spec.mode;
    const cap = await draftCaption({
      asin: spec.asin,
      runId: spec.runId,
      count: spec.files.length,
      mode: targetMode,
      useApify: spec.useApify,
      ...(spec.targetAccount ? { targetAccount: spec.targetAccount } : {}),
    });
    return { ...spec, caption: cap.text };
  });

  const queuedJobs: PublishJob[] = [];
  for (const spec of captionJobs) {
    try {
      const job = enqueuePublishJob({
        runId: spec.runId,
        asin: spec.asin,
        mode: spec.mode,
        platforms: spec.platforms,
        files: spec.files,
        caption: spec.caption,
        music: spec.music,
        ...(spec.targetAccount ? { targetAccount: spec.targetAccount } : {}),
      }, runsList);
      queuedJobs.push(job);
    } catch (err) {
      skipped.push({ asin: spec.asin, reason: (err as Error).message });
    }
  }

  return {
    queuedCount: queuedJobs.length,
    concurrency: maxPublishConcurrency,
    skipped,
    jobs: queuedJobs.map(toPublicPublishJob),
    allJobs: publishJobs.map(toPublicPublishJob),
  };
}

async function pruneHostedCache(shouldDeleteKey?: (key: string) => boolean) {
  const hostedPath = path.join(OUT_ROOT, ".hosted.json");
  if (!existsSync(hostedPath)) return;
  if (!shouldDeleteKey) {
    await rm(hostedPath, { force: true }).catch(() => {});
    return;
  }
  try {
    const raw = JSON.parse(await readFile(hostedPath, "utf8")) as Record<string, unknown>;
    let changed = false;
    for (const k of Object.keys(raw)) {
      if (shouldDeleteKey(k)) {
        delete raw[k];
        changed = true;
      }
    }
    if (changed) await writeFile(hostedPath, JSON.stringify(raw, null, 2), "utf8");
  } catch {
    // Ignore corrupt hosted cache.
  }
}

async function deleteRunsOrMedia(opts: {
  all?: boolean;
  asin?: string;
  runId?: string;
  includeAutoDm?: boolean;
  includeChat?: boolean;
}) {
  if (opts.all) {
    if (isAnyRunning() || publishJobs.some((j) => j.phase === "running" || j.phase === "queued")) {
      throw new HttpError(409, "Wait for active generation/publish jobs to finish before clearing all media");
    }
    if (existsSync(OUT_ROOT)) {
      for (const entry of await readdir(OUT_ROOT, { withFileTypes: true })) {
        if (entry.name === "scrape") continue;
        if (entry.name === ".auto-dm.json" && !opts.includeAutoDm) continue;
        if (entry.name === ".chat.json" && !opts.includeChat) continue;
        await rm(path.join(OUT_ROOT, entry.name), { recursive: true, force: true });
      }
    }
    await pruneHostedCache();
    jobs.splice(0, jobs.length);
    publishJobs.splice(0, publishJobs.length);
    if (opts.includeChat) {
      chatMessages = [];
      broadcast("chat", { messages: chatMessages, busy: chatBusy, pipeline: activePipeline });
    }
    if (opts.includeAutoDm) {
      void autoDmPayload().then((p) => broadcast("autodm", p)).catch(() => {});
    }
    log("info", "Cleared all generated media & run history (kept scraped ASINs)");
    broadcast("results");
    broadcast("publishJobs", {
      publishConcurrency: maxPublishConcurrency,
      activeCount: 0,
      queuedCount: 0,
      jobs: [],
    });
    broadcastState();
    return { clearedAll: true };
  }

  if (opts.runId) {
    const cleanId = opts.runId.trim();
    const runDir = resolveSafeSubpath(OUT_ROOT, cleanId, 1, 2);
    if (!runDir) throw new HttpError(400, "Invalid generation id");
    if (jobs.some((j) => (j.phase === "running" || j.phase === "queued") && j.runId === cleanId)) {
      throw new HttpError(409, "Wait for active job on this generation to finish");
    }
    await rm(runDir, { recursive: true, force: true });
    const parent = path.dirname(runDir);
    if (parent !== OUT_ROOT && existsSync(parent)) {
      const rest = await readdir(parent).catch(() => []);
      if (rest.length === 0) await rm(parent, { recursive: true, force: true }).catch(() => {});
    }
    await pruneHostedCache((k) => k.startsWith(`${cleanId}/`) || k === cleanId);
    log("info", `Deleted generation ${cleanId}`);
    broadcast("results");
    return { deletedRunId: cleanId };
  }

  if (opts.asin) {
    const cleanAsin = asinFolderName(extractAsin(opts.asin) ?? opts.asin);
    if (!cleanAsin || cleanAsin === "SCRAPE") throw new HttpError(400, "Invalid ASIN");
    if (jobs.some((j) => (j.phase === "running" || j.phase === "queued") && j.asin === cleanAsin)) {
      throw new HttpError(409, `Wait for active job on ${cleanAsin} to finish`);
    }
    const existingRuns = (await listRuns()).filter((r) => r.asin === cleanAsin);
    for (const r of existingRuns) {
      const dir = resolveSafeSubpath(OUT_ROOT, r.id, 1, 2);
      if (dir) await rm(dir, { recursive: true, force: true });
      await pruneHostedCache((k) => k.startsWith(`${r.id}/`));
    }
    const asinDir = resolveSafeSubpath(OUT_ROOT, cleanAsin, 1, 1);
    if (asinDir && existsSync(asinDir)) {
      await rm(asinDir, { recursive: true, force: true });
    }
    await pruneHostedCache((k) => k.startsWith(`${cleanAsin}/`));
    log("info", `Deleted ASIN ${cleanAsin} and all its generated media`);
    broadcast("results");
    return { deletedAsin: cleanAsin };
  }

  throw new HttpError(400, "Provide all=true, asin, or runId");
}

async function deleteSingleMediaFile(runId: string, relFile: string) {
  const runDir = resolveSafeSubpath(OUT_ROOT, runId, 1, 2);
  if (!runDir) throw new HttpError(400, "Invalid generation id");
  const target = resolveSafeSubpath(runDir, relFile, 1, 2);
  if (!target || !existsSync(target)) throw new HttpError(404, "Media file not found");

  await unlink(target);
  const igDerivative = target.replace(/\.[^.]+$/, "") + ".ig.jpg";
  if (igDerivative !== target && existsSync(igDerivative)) {
    await unlink(igDerivative).catch(() => {});
  }
  await pruneHostedCache((k) => k.startsWith(`${runId}/${relFile}`) || k.startsWith(`${runId}/${relFile.replace(/\.[^.]+$/, "")}`));

  const metaPath = path.join(runDir, "meta.json");
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, any>;
      if (Array.isArray(meta.carousels)) meta.carousels = meta.carousels.filter((x: string) => x !== relFile);
      if (Array.isArray(meta.reels)) meta.reels = meta.reels.filter((x: string) => x !== relFile);
      if (Array.isArray(meta.files)) meta.files = meta.files.filter((x: string) => x !== relFile);
      if (meta.savedByUrl && typeof meta.savedByUrl === "object") {
        for (const [u, savedPath] of Object.entries(meta.savedByUrl)) {
          if (savedPath === relFile) delete meta.savedByUrl[u];
        }
      }
      await writeFile(metaPath, JSON.stringify(meta, null, 2), "utf8");
    } catch {}
  }
  log("info", `Deleted ${runId}/${relFile}`);
  broadcast("results");
  return { deleted: relFile };
}

async function uploadMediaToRun(params: { runId?: string; asin?: string; filename: string; bytes: Buffer; target?: string }) {
  if (params.bytes.byteLength === 0) throw new HttpError(400, "Uploaded media file is empty");
  const ext = path.extname(params.filename.trim()).toLowerCase();
  const isImage = IMAGE_EXT.has(ext);
  const isVideo = VIDEO_EXT.has(ext);
  if (!isImage && !isVideo) {
    throw new HttpError(400, "Supported media: .jpg, .jpeg, .png, .webp, .mp4, .mov, .webm");
  }

  let runId = (params.runId ?? "").trim();
  let runDir = runId ? resolveSafeSubpath(OUT_ROOT, runId, 1, 2) : null;
  if (!runDir) {
    const cleanAsin = asinFolderName(extractAsin(params.asin) ?? (params.asin || "CUSTOM"));
    const now = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const genId = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
    runId = `${cleanAsin}/${genId}`;
    runDir = path.join(OUT_ROOT, cleanAsin, genId);
    await mkdir(path.join(runDir, "carousels"), { recursive: true });
    await mkdir(path.join(runDir, "reels"), { recursive: true });
    await writeFile(
      path.join(runDir, "meta.json"),
      JSON.stringify({ asin: cleanAsin, input: cleanAsin, generationId: genId, savedAt: now.toISOString(), carousels: [], reels: [], files: [] }, null, 2),
      "utf8",
    );
  }

  const subdir = isVideo ? "reels" : "carousels";
  await mkdir(path.join(runDir, subdir), { recursive: true });
  const stem = path.basename(params.filename.trim(), ext).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || (isVideo ? "reel" : "carousel");
  let candidate = `${subdir}/${stem}${ext}`;
  let idx = 2;
  while (existsSync(path.join(runDir, candidate))) {
    candidate = `${subdir}/${stem}-${idx++}${ext}`;
  }
  await writeFile(path.join(runDir, candidate), params.bytes);

  const metaPath = path.join(runDir, "meta.json");
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, any>;
      if (subdir === "carousels") {
        meta.carousels = Array.isArray(meta.carousels) ? [...meta.carousels, candidate] : [candidate];
      } else {
        meta.reels = Array.isArray(meta.reels) ? [...meta.reels, candidate] : [candidate];
      }
      meta.files = Array.isArray(meta.files) ? [...meta.files, candidate] : [candidate];
      await writeFile(metaPath, JSON.stringify(meta, null, 2), "utf8");
    } catch {}
  }

  log("ok", `Uploaded ${candidate} into ${runId}`);
  broadcast("results");
  return { runId, file: candidate };
}

// ---------------------------------------------------------------- amazon scrape

// Single-flight map so concurrent requests for the same ASIN never trigger duplicate Apify runs.
const inFlightScrapes = new Map<string, Promise<ScrapeRecord>>();

async function runSingleFlightScrape(asin: string, forceRefresh = false): Promise<ScrapeRecord> {
  const existing = inFlightScrapes.get(asin);
  if (existing) return await existing;

  const task = (async () => {
    const record = await scrapeAsin(
      asin,
      (text) => broadcast("scrape", { asin, text }),
      loadConfig().country,
      { forceRefresh },
    );
    broadcast("scrapes");
    log("ok", `Scraped ${asin}${record.summary.title ? ` — ${record.summary.title.slice(0, 60)}` : ""}`);
    return record;
  })();

  inFlightScrapes.set(asin, task);
  try {
    return await task;
  } finally {
    if (inFlightScrapes.get(asin) === task) inFlightScrapes.delete(asin);
  }
}

async function scrapeOne(body: Record<string, unknown>) {
  const raw = String(body.asin ?? "").trim().toUpperCase();
  const asin = extractAsin(raw) ?? raw;
  const refresh = body.refresh === true;

  if (!/^[A-Z0-9]{10}$/.test(asin)) throw new HttpError(400, "Enter a 10-character Amazon ASIN");

  if (!refresh) {
    const cached = await loadScrape(asin);
    if (cached) return { ...cached, cached: true };
    const inflight = inFlightScrapes.get(asin);
    if (inflight) {
      const record = await inflight;
      return { ...record, cached: true };
    }
  }

  const inflight = inFlightScrapes.get(asin);
  if (inflight) {
    const record = await inflight;
    return { ...record, cached: true };
  }

  const record = await runSingleFlightScrape(asin, refresh);
  return { ...record, cached: false };
}

// ---------------------------------------------------------------- http helpers

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(payload);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error("Request body too large");
  }
  if (!body.trim()) return {};
  return JSON.parse(body) as Record<string, unknown>;
}

async function readRawBytes(req: http.IncomingMessage, maxBytes = 26 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new HttpError(413, `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function serveFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string) {
  try {
    const info = await stat(file);
    if (!info.isFile()) return sendJson(res, 404, { error: "Not found" });

    const size = info.size;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (m) {
        const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2] || 0));
        const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
        if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end < size) {
          res.writeHead(206, {
            "content-type": type,
            "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${size}`,
            "accept-ranges": "bytes",
            "cache-control": "no-store",
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(file, { start, end }).pipe(res);
          return;
        }
      }
      res.writeHead(416, { "content-range": `bytes */${size}` });
      res.end();
      return;
    }

    res.writeHead(200, {
      "content-type": type,
      "content-length": String(size),
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

// ---------------------------------------------------------------- actions

async function connectInstagramWithToken(input: {
  token: string;
  igUserId?: string;
  appId?: string;
  appSecret?: string;
}) {
  let token = input.token.trim();
  const hint = (input.igUserId ?? "").trim();
  const appId = (input.appId ?? "").trim();
  const appSecret = (input.appSecret ?? "").trim();
  if (!token) throw new HttpError(400, "Paste an access token first");

  if (appId) await setEnvValue("META_APP_ID", appId);
  if (appSecret) await setEnvValue("META_APP_SECRET", appSecret);

  let days: number | null = null;
  try {
    const exchanged = await exchangeLongLivedToken(token, { appId: appId || undefined, appSecret: appSecret || undefined });
    if (exchanged?.accessToken) {
      token = exchanged.accessToken;
      if (exchanged.expiresIn) days = Math.round(exchanged.expiresIn / 86_400);
    }
  } catch (err) {
    log("warn", `Could not exchange for 60-day token (${(err as Error).message}) — using original token`);
  }

  const accounts = await resolveAllAccounts(token, hint || undefined).catch((err) => {
    throw new HttpError(400, (err as Error).message);
  });
  const primary = accounts[0];
  upsertStoredIgAccounts(
    accounts.map((a) => ({ igUserId: a.igUserId, username: a.username, token })),
    primary.igUserId,
  );
  await setEnvValue("META_ACCESS_TOKEN", token);
  await setEnvValue("META_IG_USER_ID", primary.igUserId);
  igCache = null;
  dmCapCache = null;
  reelsCache = null;
  fbCapCache = null;
  const ig = await igStatus(true);
  const igAccounts = await igAccountsSnapshot(ig);
  broadcastState();
  triggerBackgroundCloudSync();
  log("ok", `Instagram connected as @${primary.username}${accounts.length > 1 ? ` (+${accounts.length - 1} more)` : ""}${days ? ` (${days}-day token)` : ""}`);
  return { ig, igAccounts, days };
}

async function openBrowser(accountId?: string, autoLogin = false): Promise<{ loginError: string | null }> {
  const cfg = loadConfig();
  const account = accountId ? getAccount(accountId) : pickAccount();
  const profileDir = account ? resolveProfileDir(account) : PROFILE_DIR;
  const ctx = await ensureContext(true, profileDir, account?.id ?? null);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  let loginError: string | null = null;

  if (cfg.url.startsWith("http") && !cfg.url.includes("example.com")) {
    await page.goto(cfg.url, { waitUntil: "domcontentloaded" }).catch((err: Error) => {
      log("warn", `Could not open ${cfg.url}: ${err.message}`);
    });
    if (autoLogin && account?.email && account?.password) {
      try {
        await ensurePixiiLogin(page, cfg.url, account, cfg.selectors.listingsTile);
        await extendContextCookies25Years(ctx, profileDir);
        updateAccount(account.id, { status: "ready", lastError: null });
        log("ok", `Signed in and saved 25-year session for ${account.label}.`);
      } catch (err) {
        const msg = (err as Error).message;
        loginError = msg;
        await mkdir(profileDir, { recursive: true }).catch(() => {});
        await ctx.storageState({ path: path.join(profileDir, "session.json") }).catch(() => {});
        ensureUnauthenticatedSessionMarkerIfMissing(profileDir);
        updateAccount(account.id, { status: "needs_login", lastError: msg });
        log("warn", msg);
      }
    } else {
      log("info", `Browser open at ${cfg.url}${account ? ` (${account.label})` : ""}`);
    }
  } else {
    log("warn", "Site URL is not set yet — open Settings and paste the listings page.");
  }

  if (!autoLogin) log("info", "Sign in in that window, then press “Save & close”.");
  broadcastState();
  return { loginError };
}

async function closeBrowser() {
  if (openContexts.size === 0) return;
  await closeAllContexts();
  log("ok", "Session saved (25-year cookies). The next run reuses it.");
  broadcastState();
}

async function resolveAsinForCaption(rawAsin: unknown, runId?: string): Promise<string> {
  const direct = extractAsin(rawAsin);
  if (direct) return direct;
  if (runId) {
    const runDir = resolveSafeSubpath(OUT_ROOT, runId, 1, 2);
    if (runDir) {
      try {
        const meta = JSON.parse(await readFile(path.join(runDir, "meta.json"), "utf8")) as { asin?: string; input?: string };
        const fromMeta = extractAsin(meta.asin) ?? extractAsin(meta.input);
        if (fromMeta) return fromMeta;
      } catch {}
    }
    const fromRunId = extractAsin(runId);
    if (fromRunId) return fromRunId;
  }
  return String(rawAsin ?? "").trim().toUpperCase();
}

async function resolveScrapeForAsin(asin: string, useApify = true, runId = "") {
  const clean = await resolveAsinForCaption(asin, runId);
  const market = loadConfig().country;

  // Always reuse cached out/scrape/<ASIN>.json first before any Apify call.
  let scraped = clean ? await loadScrape(clean) : null;
  let cached = Boolean(scraped);

  if (!scraped && /^[A-Z0-9]{10}$/.test(clean)) {
    const inflight = inFlightScrapes.get(clean);
    if (inflight) {
      try {
        scraped = await inflight;
        cached = true;
      } catch (err) {
        log("warn", `Apify lookup skipped for ${clean}: ${(err as Error).message}`);
      }
    } else if (useApify && hasApifyToken()) {
      try {
        broadcast("scrape", { asin: clean, text: "Scraping Amazon product data via Apify…" });
        scraped = await runSingleFlightScrape(clean);
        cached = false;
      } catch (err) {
        log("warn", `Apify lookup skipped for ${clean}: ${(err as Error).message}`);
      }
    }
  }
  return { asin: clean, scraped, market, cached };
}

async function draftCaption(body: Record<string, unknown>) {
  const rawAsin = String(body.asin ?? "").trim().toUpperCase();
  const runId = typeof body.runId === "string" ? body.runId.trim() : "";
  let product = String(body.product ?? "").trim();
  const count = Number(body.count) || 1;
  const mode: "carousel" | "reel" = body.mode === "reel" ? "reel" : "carousel";
  const useApify = body.useApify !== false;
  if (!rawAsin && !runId) throw new HttpError(400, "Open a generation from History first");

  const { asin, scraped, market, cached } = await resolveScrapeForAsin(rawAsin, useApify, runId);
  const effectiveAsin = asin || rawAsin;
  if (!effectiveAsin) throw new HttpError(400, "Open a generation from History first");

  if (!product && scraped?.summary?.title) product = scraped.summary.title;

  const targetHint =
    (typeof body.igUserId === "string" && body.igUserId.trim()) ||
    (typeof body.targetAccount === "string" && body.targetAccount.trim()) ||
    "";
  let targetCreds = tryResolveOptionalIgTarget(targetHint || undefined);
  if (!targetHint && runId) {
    const runDir = resolveSafeSubpath(OUT_ROOT, runId, 1, 2);
    if (runDir && existsSync(path.join(runDir, "meta.json"))) {
      try {
        const meta = JSON.parse(readFileSync(path.join(runDir, "meta.json"), "utf8")) as Record<string, unknown>;
        const ownerHint = (typeof meta.targetIgUserId === "string" && meta.targetIgUserId) || (typeof meta.targetUsername === "string" && meta.targetUsername) || "";
        if (ownerHint) targetCreds = tryResolveOptionalIgTarget(ownerHint);
      } catch {
        // ignore
      }
    }
  }
  const explicitBrand = typeof body.brand === "string" ? body.brand.trim().replace(/^@+/, "") : "";
  const resolvedBrand = explicitBrand || targetCreds.username || brandName();

  const caption = await writeCaption({
    asin: effectiveAsin,
    product,
    brand: resolvedBrand,
    brandProfile: targetCreds.brandProfile,
    count,
    marketplace: market,
    mode,
    scrape: scraped,
  });
  log(
    "info",
    `Caption (${mode}${caption.usedScrape ? (cached ? " · cached ASIN data" : " · Apify scrape saved") : ""}) written with ${caption.provider}`,
  );
  return { ...caption, scrape: scraped ?? null, scrapeCached: cached };
}

async function draftAutoDmVariations(body: Record<string, unknown>) {
  const mediaId = String(body.mediaId ?? "").trim();
  if (!mediaId) throw new HttpError(400, "Missing Reel mediaId");
  const catalog = await publishedReelsCatalog();
  const publishedReel = catalog.find((r) => r.mediaId === mediaId);
  if (!publishedReel) throw new HttpError(404, "Only published Reels can generate Auto-DM replies");

  const asin = String(body.asin ?? publishedReel.asin ?? "").trim().toUpperCase();
  const useApify = body.useApify !== false;
  const count: 1 | 2 = Number(body.count) === 1 ? 1 : 2;
  const { scraped, market } = await resolveScrapeForAsin(asin, useApify);
  const ig = await igStatus();

  const generated = await writeDmReplies({
    asin: asin || null,
    product: typeof body.product === "string" ? body.product : scraped?.summary?.title ?? undefined,
    reelCaption: publishedReel.caption,
    brand: ig.username || brandName(),
    marketplace: market,
    scrape: scraped,
    count,
  });

  let payload: Awaited<ReturnType<typeof autoDmPayload>> | null = null;
  if (body.save === true) {
    upsertAutoDmRule(OUT_ROOT, {
      mediaId,
      permalink: publishedReel.permalink,
      asin: asin || publishedReel.asin,
      ...(typeof body.link === "string" ? { link: body.link } : {}),
      variations: generated.variations,
      commentReplies: generated.commentReplies,
      ...(typeof body.commentReplyEnabled === "boolean" ? { commentReplyEnabled: body.commentReplyEnabled } : {}),
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
    });
    payload = await autoDmPayload();
    broadcast("autodm", payload);
    void syncAutoDmToCloud();
  }

  log("info", `Generated ${generated.variations.length} Auto-DM variation(s) with ${generated.provider}`);
  return { ...generated, mediaId, ...(payload ?? {}) };
}

type ClaimResult =
  | { status: "claimed"; account: ReturnType<typeof pickAccount>; profileDir: string }
  | { status: "wait" }
  | { status: "none"; reason: string };

function trimFinishedJobs() {
  const active = jobs.filter((j) => j.phase === "queued" || j.phase === "running");
  const finished = jobs.filter((j) => j.phase === "done" || j.phase === "error").slice(-10);
  jobs = [...finished, ...active];
}

function parseRunItems(rawInput: unknown): string[] {
  const list = Array.isArray(rawInput)
    ? rawInput
    : typeof rawInput === "string"
      ? rawInput.split(/[\r\n,\s]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    for (const part of entry.split(/[\r\n,]+/)) {
      const tokens = /^https?:\/\//i.test(part.trim()) ? [part.trim()] : part.trim().split(/\s+/);
      for (const t of tokens) {
        const clean = t.trim();
        if (!clean || clean.startsWith("#")) continue;
        const key = asinFolderName(clean);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
      }
    }
  }
  return out;
}

function waitForJob(jobId: string): Promise<GenerationJob> {
  const current = jobs.find((j) => j.id === jobId);
  if (current && (current.phase === "done" || current.phase === "error")) {
    return Promise.resolve(current);
  }
  return new Promise((resolve) => {
    const arr = jobWaiters.get(jobId) ?? [];
    arr.push(resolve);
    jobWaiters.set(jobId, arr);
  });
}

function notifyJobWaiters(job: GenerationJob) {
  const list = jobWaiters.get(job.id);
  if (!list) return;
  jobWaiters.delete(job.id);
  for (const resolve of list) resolve(job);
}

function claimAccountForJob(triedIds: Set<string>): ClaimResult {
  const pool = loadPool();
  if (pool.accounts.length === 0) {
    const dir = path.resolve(PROFILE_DIR);
    if (inFlightProfileDirs.has(dir)) return { status: "wait" };
    inFlightProfileDirs.add(dir);
    return { status: "claimed", account: null, profileDir: dir };
  }

  const exclude = new Set<string>([...triedIds, ...inFlightAccountIds]);
  const skippedNoCreds: string[] = [];
  let candidate = pickAccount(pool, exclude);
  while (candidate) {
    if (hasFailedAuthWithoutFix(candidate)) {
      skippedNoCreds.push(candidate.email || candidate.label);
      exclude.add(candidate.id);
      candidate = pickAccount(pool, exclude);
      continue;
    }
    const dir = path.resolve(resolveProfileDir(candidate));
    if (!inFlightProfileDirs.has(dir)) {
      inFlightAccountIds.add(candidate.id);
      inFlightProfileDirs.add(dir);
      return { status: "claimed", account: candidate, profileDir: dir };
    }
    exclude.add(candidate.id);
    candidate = pickAccount(pool, exclude);
  }

  // If unused/runnable accounts exist but are currently busy in another parallel worker, wait for one to finish.
  if (
    inFlightAccountIds.size > 0 &&
    pool.accounts.some(
      (a) =>
        !triedIds.has(a.id) &&
        a.enabled &&
        a.status !== "used" &&
        a.status !== "exhausted" &&
        a.status !== "disabled" &&
        !hasFailedAuthWithoutFix(a),
    )
  ) {
    return { status: "wait" };
  }

  if (skippedNoCreds.length > 0 && triedIds.size === 0) {
    return {
      status: "none",
      reason: `Pixii account(s) need sign-in (${skippedNoCreds.join(", ")}). Send "email:password" in Assistant or click Sign in in Accounts.`,
    };
  }

  return {
    status: "none",
    reason:
      triedIds.size === 0
        ? "All Pixii accounts in pool are marked Used — add fresh accounts or mark one unused in Accounts."
        : "All remaining Pixii accounts in pool failed — check Accounts for error details.",
  };
}

function releaseClaim(accountId: string | null, profileDir: string) {
  if (accountId) inFlightAccountIds.delete(accountId);
  inFlightProfileDirs.delete(path.resolve(profileDir));
}

async function runWorkerJob(job: GenerationJob, initialClaim: Extract<ClaimResult, { status: "claimed" }>) {
  const cfg = loadConfig();
  if (job.country) cfg.country = job.country;

  const triedIds = new Set<string>();
  let claim: ClaimResult = initialClaim;
  let lastResult: Awaited<ReturnType<typeof generateOne>> | null = null;
  let lastVerification: RunVerification | null = null;
  let sameAccountRetry = false;
  let didGenerateEver = false;

  try {
    while (true) {
      if (claim.status === "wait") {
        await new Promise((r) => setTimeout(r, 800));
        claim = claimAccountForJob(triedIds);
        continue;
      }
      if (claim.status === "none") {
        if (lastResult && lastResult.files.length > 0 && lastVerification) {
          for (const step of job.steps) if (step.state === "active") step.state = "done";
          job.phase = "done";
          job.finishedAt = new Date().toISOString();
          job.updatedAt = Date.now();
          recordLocalGenerationTiming(job);
          job.runId = path.relative(OUT_ROOT, lastResult.dir).split(path.sep).join("/");
          job.fileCount = lastVerification.carouselsSaved + lastVerification.reelsSaved;
          job.verified = lastVerification.complete;
          job.missingSummary = lastVerification.reasons.join("; ") || claim.reason;
          job.note = `${job.fileCount} item(s) saved · Incomplete (${job.missingSummary})`;
          log("warn", `[${job.asin}] Could not start auto-rerun (${claim.reason}); kept partial run → ${job.runId}`);
          broadcast("progress", currentProgress());
          broadcastState();
          broadcast("results");
          return;
        }
        throw new Error(claim.reason);
      }

      const active = claim.account;
      const profileDir = claim.profileDir;
      if (active) triedIds.add(active.id);

      job.phase = "running";
      job.error = null;
      job.accountId = active?.id ?? null;
      job.accountLabel = active?.label ?? null;
      job.accountEmail = active?.email ?? null;
      job.steps = buildSteps(cfg, job.galleryImageCount, job.videoFormats);
      job.startedAt ??= new Date().toISOString();
      job.updatedAt = Date.now();
      job.note = active ? `Using Pixii account: ${active.label}` : "Starting…";
      broadcast("progress", currentProgress());
      broadcastState();
      log(
        "info",
        `[${job.asin}] Starting${sameAccountRetry ? " (same-account check & complete)" : job.autoRerunUsed > 0 ? " (auto-verify rerun)" : ""}${active ? ` · account ${active.label}` : ""}`,
      );

      try {
        const visible = process.env.PIXII_HEADLESS !== "1";
        const ctx = await ensureContext(visible, profileDir, active?.id ?? null);
        const resolvedBrand =
          job.targetIgUserId || job.targetUsername
            ? tryResolveOptionalIgTarget(job.targetIgUserId || job.targetUsername).brandProfile
            : null;
        const result = await generateOne(
          ctx,
          cfg,
          job.item,
          OUT_ROOT,
          visible,
          job.prompt,
          (e) => applyJobProgress(job, e),
          active,
          {
            skipRecentWork: sameAccountRetry || job.resumeExisting ? false : job.forceFresh || job.autoRerunUsed > 0,
            resumeExisting: sameAccountRetry || job.resumeExisting === true,
            ...(job.galleryPrompt ? { galleryPrompt: job.galleryPrompt } : {}),
            ...(typeof job.galleryImageCount === "number" ? { galleryImageCount: job.galleryImageCount } : {}),
            ...(job.videoFormats !== null ? { videoFormats: job.videoFormats } : {}),
            ...(job.videoPrompt ? { videoPrompt: job.videoPrompt } : {}),
            ...(job.reelCtaOverlayEnabled !== null ? { reelCtaOverlayEnabled: job.reelCtaOverlayEnabled } : {}),
            ...(job.reelCtaOverlayText !== null ? { reelCtaOverlayText: job.reelCtaOverlayText } : {}),
            targetIgUserId: job.targetIgUserId,
            targetUsername: job.targetUsername,
            brandProfile: resolvedBrand,
          },
        );
        await extendContextCookies25Years(ctx, profileDir);

        let verification = result.verification;
        if (!verification.complete && verification.recoverableUrls > 0) {
          const repaired = await repairRunFromMetaUrls(result.dir, cfg);
          verification = repaired.verification;
          if (repaired.repaired > 0) {
            log("info", `[${job.asin}] Recovered ${repaired.repaired} missed file(s) from saved URLs.`);
          }
        }

        didGenerateEver = didGenerateEver || result.didGenerate;
        lastResult = result;
        lastVerification = verification;

        // If the desired output is still incomplete, return to the SAME account & Recent Work first
        // (keeping it claimed and warm) to save late media or generate remaining missing content
        // before marking the account used or rotating away.
        const missingBlockedByCredits =
          (result.videoCreditExhausted === true && verification.missingCarousels === 0 && verification.failedDownloads === 0) ||
          (result.galleryCreditExhausted === true && verification.missingReels === 0 && verification.failedDownloads === 0) ||
          (result.videoCreditExhausted === true && result.galleryCreditExhausted === true);
        const canCompleteOnSameAccount =
          !verification.complete &&
          job.autoVerify &&
          job.autoRerunUsed < 1 &&
          !sameAccountRetry &&
          !missingBlockedByCredits;

        if (canCompleteOnSameAccount) {
          const reasonText = verification.reasons.join("; ");
          job.autoRerunUsed += 1;
          sameAccountRetry = true;
          job.missingSummary = reasonText;
          job.note = `Incomplete (${reasonText}) — returning to same account to complete & save…`;
          job.updatedAt = Date.now();
          log(
            "warn",
            `[${job.asin}] Verification incomplete (${reasonText}) — returning to same account (${active?.label ?? "default"}) to complete missing content & save…`,
          );
          broadcast("progress", currentProgress());
          broadcast("results");
          continue;
        }

        if (active) {
          const { rotatedTo } = recordAccountUsage(active.id, didGenerateEver);
          if (rotatedTo || getAccount(active.id)?.status === "used") {
            await closeContextEntry(profileDir);
          }
          if (rotatedTo) {
            log("info", `[${job.asin}] Marked "${active.label}" used; next account → ${rotatedTo.label}`);
          } else if (getAccount(active.id)?.status === "used") {
            log("info", `[${job.asin}] Marked "${active.label}" used.`);
          }
        }
        releaseClaim(active?.id ?? null, profileDir);

        if (!verification.complete && missingBlockedByCredits) {
          log(
            "warn",
            `[${job.asin}] Incomplete (${verification.reasons.join("; ")}) due to Pixii credit limit on "${active?.label ?? "default"}" — kept partial run without consuming another account.`,
          );
        }

        // Resolve surviving run on disk (dedupeAsinGenerations prefers more complete run).
        const asinRuns = (await listRuns()).filter((r) => r.asin === job.asin);
        const keptRun = asinRuns[0];
        const finalVerification = keptRun?.verification ?? verification;
        const finalRunId = keptRun?.id ?? path.relative(OUT_ROOT, result.dir).split(path.sep).join("/");
        const totalFiles = finalVerification.carouselsSaved + finalVerification.reelsSaved;

        for (const step of job.steps) if (step.state === "active") step.state = "done";
        job.phase = "done";
        job.finishedAt = new Date().toISOString();
        job.updatedAt = Date.now();
        recordLocalGenerationTiming(job);
        job.runId = finalRunId;
        job.fileCount = totalFiles;
        job.verified = finalVerification.complete;
        job.missingSummary = finalVerification.complete ? null : finalVerification.reasons.join("; ");
        job.note =
          totalFiles > 0
            ? finalVerification.complete
              ? `${finalVerification.carouselsSaved} imgs · ${finalVerification.reelsSaved} reels · verified`
              : `${totalFiles} item(s) · Incomplete (${finalVerification.reasons.join(", ")})`
            : "Nothing was saved";
        if (finalVerification.complete && totalFiles > 0) {
          log("ok", `[${job.asin}] Verified & saved ${finalVerification.carouselsSaved} img(s) + ${finalVerification.reelsSaved} reel(s) → ${finalRunId}`);
        } else if (totalFiles > 0) {
          log("warn", `[${job.asin}] Incomplete (${finalVerification.reasons.join("; ")}) → ${finalRunId}`);
        } else {
          log("warn", `[${job.asin}] Nothing downloaded — see debug.png`);
        }
        broadcast("progress", currentProgress());
        broadcastState();
        broadcast("results");
        triggerBackgroundCloudSync();
        return;
      } catch (err) {
        const msg = (err as Error).message;
        const errorKind = classifyAccountError(msg);
        const isLoginFailure = errorKind === "needs_login";
        const hasSavedPartialRun = Boolean(lastResult && lastResult.files.length > 0 && lastVerification);
        let shouldRetry = false;
        let nextClaim: ClaimResult = { status: "none", reason: msg };

        if (active) {
          if (sameAccountRetry && hasSavedPartialRun && errorKind !== "needs_login" && errorKind !== "exhausted") {
            const res = recordAccountUsage(active.id, didGenerateEver);
            if (res.rotatedTo || getAccount(active.id)?.status === "used") {
              await closeContextEntry(profileDir);
            }
            releaseClaim(active.id, profileDir);
          } else {
            const res = recordAccountUsage(active.id, false, msg, triedIds);
            const updatedActive = getAccount(active.id);
            if (isLoginFailure || res.rotatedTo || updatedActive?.status === "exhausted" || updatedActive?.status === "needs_login") {
              await closeContextEntry(profileDir, { forceUnauthenticated: isLoginFailure });
            }
            if (isLoginFailure) {
              ensureUnauthenticatedSessionMarkerIfMissing(profileDir);
            }
            releaseClaim(active.id, profileDir);
            if (res.failover && !(sameAccountRetry && hasSavedPartialRun)) {
              nextClaim = claimAccountForJob(triedIds);
              shouldRetry = nextClaim.status === "claimed" || nextClaim.status === "wait";
            }
          }
        } else {
          if (isLoginFailure) {
            await closeContextEntry(profileDir, { forceUnauthenticated: true });
            ensureUnauthenticatedSessionMarkerIfMissing(profileDir);
          }
          releaseClaim(null, profileDir);
        }
        broadcastState();

        if (shouldRetry) {
          const shortMsg = msg.split("\n")[0].slice(0, 110);
          job.note = `Account ${active!.label} failed — switching account…`;
          job.updatedAt = Date.now();
          broadcast("progress", currentProgress());
          log("warn", `[${job.asin}] "${active!.label}" failed (${shortMsg}); retrying on another Pixii account…`);
          claim = nextClaim;
          continue;
        }

        if (lastResult && lastResult.files.length > 0 && lastVerification) {
          for (const step of job.steps) if (step.state === "active") step.state = "done";
          job.phase = "done";
          job.finishedAt = new Date().toISOString();
          job.updatedAt = Date.now();
          recordLocalGenerationTiming(job);
          job.runId = path.relative(OUT_ROOT, lastResult.dir).split(path.sep).join("/");
          job.fileCount = lastVerification.carouselsSaved + lastVerification.reelsSaved;
          job.verified = false;
          job.missingSummary = lastVerification.reasons.join("; ") || msg;
          job.note = `${job.fileCount} item(s) saved · Incomplete (${job.missingSummary})`;
          log("warn", `[${job.asin}] Auto-rerun failed (${msg}); kept earlier run → ${job.runId}`);
          broadcast("progress", currentProgress());
          broadcastState();
          broadcast("results");
          return;
        }

        job.phase = "error";
        job.finishedAt = new Date().toISOString();
        job.updatedAt = Date.now();
        job.error = msg;
        job.note = msg;
        broadcast("progress", currentProgress());
        broadcastState();
        log("error", `[${job.asin}] ${msg}`);
        return;
      }
    }
  } catch (err) {
    const msg = (err as Error).message;
    job.phase = "error";
    job.finishedAt = new Date().toISOString();
    job.updatedAt = Date.now();
    job.error = msg;
    job.note = msg;
    broadcast("progress", currentProgress());
    broadcastState();
    log("error", `[${job.asin}] ${msg}`);
  } finally {
    notifyJobWaiters(job);
  }
}

function pumpQueue() {
  while (activeWorkers < maxConcurrency) {
    const nextJob = jobs.find(
      (j) =>
        j.phase === "queued" &&
        !jobs.some((other) => other.phase === "running" && other.asin === j.asin),
    );
    if (!nextJob) break;

    const claim = claimAccountForJob(new Set());
    if (claim.status === "wait") break;

    if (claim.status === "none") {
      nextJob.phase = "error";
      nextJob.startedAt ??= new Date().toISOString();
      nextJob.finishedAt = new Date().toISOString();
      nextJob.updatedAt = Date.now();
      nextJob.error = claim.reason;
      nextJob.note = claim.reason;
      log("error", `[${nextJob.asin}] ${claim.reason}`);
      notifyJobWaiters(nextJob);
      broadcast("progress", currentProgress());
      broadcastState();
      continue;
    }

    const cfg = loadConfig();
    if (nextJob.country) cfg.country = nextJob.country;
    nextJob.phase = "running";
    nextJob.accountId = claim.account?.id ?? null;
    nextJob.accountLabel = claim.account?.label ?? null;
    nextJob.accountEmail = claim.account?.email ?? null;
    nextJob.steps = buildSteps(cfg, nextJob.galleryImageCount, nextJob.videoFormats);
    nextJob.startedAt ??= new Date().toISOString();
    nextJob.updatedAt = Date.now();
    nextJob.note = claim.account ? `Using Pixii account: ${claim.account.label}` : "Starting…";
    if (!primaryJobId || !jobs.some((j) => j.id === primaryJobId && j.phase === "running")) {
      primaryJobId = nextJob.id;
    }

    activeWorkers += 1;
    broadcast("progress", currentProgress());
    broadcastState();

    void runWorkerJob(nextJob, claim).finally(() => {
      activeWorkers = Math.max(0, activeWorkers - 1);
      pumpQueue();
      if (!isAnyRunning()) {
        broadcastState();
        broadcast("results");
        log("info", "All queued runs finished.");
      }
    });
  }
}

async function startRun(
  items: string[],
  country: string,
  prompt: string,
  requestedConcurrency?: unknown,
  options: {
    autoVerify?: boolean;
    forceFresh?: boolean;
    resumeExisting?: boolean;
    galleryPrompt?: string;
    galleryImageCount?: number;
    videoFormats?: string[];
    videoPrompt?: string;
    reelCtaOverlayEnabled?: boolean;
    reelCtaOverlayText?: string;
    targetIgUserId?: string;
    targetUsername?: string;
    targetAccount?: string;
    allowCrossPost?: boolean;
  } = {},
): Promise<{ enqueued: GenerationJob[]; skippedActive: string[]; waitAll: Promise<GenerationJob[]> }> {
  const cfg = loadConfig();
  const problems = configProblems(cfg);
  if (problems.length) {
    throw new HttpError(400, `Config incomplete: ${problems.join("; ")}`);
  }

  const requestedTarget =
    (options.targetIgUserId ?? "").trim() ||
    (options.targetUsername ?? "").trim() ||
    (options.targetAccount ?? "").trim();
  const resolvedTarget = tryResolveOptionalIgTarget(requestedTarget || undefined);
  if (resolvedTarget.igUserId || resolvedTarget.username) {
    const existingRuns = await listRuns().catch(() => []);
    for (const rawItem of items) {
      const asin = asinFolderName(rawItem);
      assertLocalExclusiveProductPage(existingRuns, asin, null, resolvedTarget, options.allowCrossPost === true);
    }
  }

  if (requestedConcurrency !== undefined) {
    maxConcurrency = clampConcurrency(requestedConcurrency, maxConcurrency);
  }
  const cleanCountry = country || cfg.country;
  trimFinishedJobs();

  const enqueued: GenerationJob[] = [];
  const skippedActive: string[] = [];

  for (const rawItem of items) {
    const asin = asinFolderName(rawItem);
    const alreadyActive = jobs.some((j) => j.asin === asin && (j.phase === "queued" || j.phase === "running"));
    if (alreadyActive) {
      skippedActive.push(asin);
      continue;
    }
    const jobGalleryPrompt = (options.galleryPrompt ?? "").trim();
    const jobGalleryCount =
      typeof options.galleryImageCount === "number" && Number.isFinite(options.galleryImageCount)
        ? Math.max(0, Math.min(6, Math.round(options.galleryImageCount)))
        : null;
    const jobVideoFormats = Array.isArray(options.videoFormats)
      ? options.videoFormats.map((f) => String(f ?? "").trim()).filter(Boolean)
      : null;
    const jobVideoPrompt = (options.videoPrompt ?? "").trim();
    const jobReelCtaEnabled =
      typeof options.reelCtaOverlayEnabled === "boolean" ? options.reelCtaOverlayEnabled : null;
    const jobReelCtaText =
      typeof options.reelCtaOverlayText === "string" ? options.reelCtaOverlayText.trim() : null;
    const job: GenerationJob = {
      id: `job-${++jobSeq}-${Date.now().toString(36)}`,
      item: rawItem,
      asin,
      country: cleanCountry,
      prompt,
      galleryPrompt: jobGalleryPrompt,
      galleryImageCount: jobGalleryCount,
      videoFormats: jobVideoFormats,
      videoPrompt: jobVideoPrompt,
      reelCtaOverlayEnabled: jobReelCtaEnabled,
      reelCtaOverlayText: jobReelCtaText,
      targetIgUserId: resolvedTarget.igUserId,
      targetUsername: resolvedTarget.username,
      brandName: resolvedTarget.brandProfile?.brandName ?? resolvedTarget.username ?? null,
      phase: "queued",
      accountId: null,
      accountLabel: null,
      accountEmail: null,
      steps: buildSteps(cfg, jobGalleryCount, jobVideoFormats),
      note: options.forceFresh ? "Queued for fresh rerun…" : "Queued for next free Pixii worker…",
      startedAt: null,
      finishedAt: null,
      updatedAt: Date.now(),
      runId: null,
      fileCount: 0,
      error: null,
      autoVerify: options.autoVerify !== false,
      forceFresh: options.forceFresh === true,
      ...(options.resumeExisting === true ? { resumeExisting: true } : {}),
      autoRerunUsed: 0,
      verified: null,
      missingSummary: null,
    };
    jobs.push(job);
    enqueued.push(job);
  }

  if (enqueued.length > 0) {
    if (!primaryJobId || !jobs.some((j) => j.id === primaryJobId && j.phase === "running")) {
      primaryJobId = enqueued[0].id;
    }
    log("info", `Queued ${enqueued.length} ASIN(s) (max parallel: ${maxConcurrency}) · marketplace ${cleanCountry}.`);
    broadcast("progress", currentProgress());
    broadcastState();
    pumpQueue();
  }

  return {
    enqueued,
    skippedActive,
    waitAll: Promise.all(enqueued.map((j) => waitForJob(j.id))),
  };
}

/**
 * Verifies saved ASIN generations, recovers any missing `meta.json` `mediaUrls` straight over HTTP
 * without consuming Pixii accounts, and optionally queues remaining incomplete or requested ASINs for rerun.
 */
async function repairAndVerifyRuns(options: {
  onlyAsin?: string;
  autoQueue?: boolean;
  forceFresh?: boolean;
  concurrency?: unknown;
} = {}) {
  const cfg = loadConfig();
  const targetAsin = options.onlyAsin ? asinFolderName(options.onlyAsin) : null;
  let library = buildLibrary(await listRuns());
  if (targetAsin) {
    library = library.filter((entry) => entry.asin === targetAsin);
  }

  let repairedFiles = 0;
  for (const entry of library) {
    const gen = entry.generations[0];
    if (!gen || gen.verification.complete) continue;
    const runDir = path.join(OUT_ROOT, gen.runId);
    const fixed = await repairRunFromMetaUrls(runDir, cfg);
    repairedFiles += fixed.repaired;
    if (fixed.repaired > 0) {
      log("ok", `[${entry.asin}] Recovered ${fixed.repaired} missing file(s) from saved media URLs.`);
    }
  }

  const runsAfter = await listRuns();
  let libAfter = buildLibrary(runsAfter);
  if (targetAsin) libAfter = libAfter.filter((entry) => entry.asin === targetAsin);

  const incompleteAsins = libAfter
    .filter((entry) => entry.generations[0] && !entry.generations[0].verification.complete)
    .map((entry) => entry.asin);

  if (repairedFiles > 0) {
    broadcast("results");
  }

  let queuedAsins: string[] = [];
  let skippedActive: string[] = [];
  if (options.autoQueue) {
    const queueTargets =
      targetAsin && options.forceFresh
        ? [targetAsin]
        : incompleteAsins;
    if (queueTargets.length > 0) {
      const { enqueued, skippedActive: skipped } = await startRun(
        queueTargets,
        cfg.country,
        "",
        options.concurrency,
        { autoVerify: true, forceFresh: true },
      );
      queuedAsins = enqueued.map((j) => j.asin);
      skippedActive = skipped;
    }
  }

  return {
    scanned: libAfter.length,
    repairedFiles,
    incompleteAsins,
    queuedAsins,
    skippedActive,
    runs: runsAfter,
    library: buildLibrary(runsAfter),
  };
}

// ---------------------------------------------------------------- chatbot assistant

const CHAT_FILE = path.join(OUT_ROOT, ".chat.json");
let chatMessages: ChatMessage[] = [];
let chatLoaded = false;
let chatBusy = false;
let activePipeline: { asin: string; publishModes: PublishMode[]; stage: string } | null = null;

function loadChat(): ChatMessage[] {
  if (chatLoaded) return chatMessages;
  chatLoaded = true;
  if (!existsSync(CHAT_FILE)) return chatMessages;
  try {
    const raw = JSON.parse(readFileSync(CHAT_FILE, "utf8"));
    if (Array.isArray(raw)) {
      chatMessages = raw.filter((m): m is ChatMessage => Boolean(m && typeof m.text === "string" && (m.role === "user" || m.role === "assistant")));
    }
  } catch {
    chatMessages = [];
  }
  return chatMessages;
}

function saveChat() {
  if (chatMessages.length > 50) chatMessages = chatMessages.slice(-50);
  try {
    mkdirSync(OUT_ROOT, { recursive: true });
    writeFileSync(CHAT_FILE, `${JSON.stringify(chatMessages, null, 2)}\n`, "utf8");
  } catch {
    // non-fatal if out root unavailable
  }
}

function appendChatMessage(role: ChatMessage["role"], text: string, actions?: ChatMessage["actions"]): ChatMessage {
  loadChat();
  const msg: ChatMessage = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    role,
    text,
    createdAt: new Date().toISOString(),
    ...(actions?.length ? { actions } : {}),
  };
  chatMessages.push(msg);
  saveChat();
  broadcast("chat", { messages: chatMessages, busy: chatBusy, pipeline: activePipeline });
  return msg;
}

function findPoolAccount(query?: string) {
  const q = (query ?? "").trim().toLowerCase();
  const snap = poolSnapshot();
  if (!q) return null;
  return (
    snap.accounts.find((a) => a.id.toLowerCase() === q || a.email.toLowerCase() === q) ??
    snap.accounts.find((a) => a.email.toLowerCase().includes(q) || a.label.toLowerCase().includes(q)) ??
    null
  );
}

function buildAgentDeps(): AgentDeps {
  return {
    getSnapshot: async () => {
      const cfg = loadConfig();
      const runs = await listRuns();
      const library = buildLibrary(runs);
      const ig = await igStatus();
      const igAccounts = await igAccountsSnapshot(ig);
      const scrapes = await listScrapes();
      const p = currentProgress();
      return {
        country: cfg.country,
        running: isAnyRunning(),
        progress: {
          phase: p.phase,
          item: p.item,
          note: p.note,
          runId: p.runId,
        },
        accounts: poolSnapshot(),
        instagram: ig,
        igAccounts: igAccounts.accounts.map((a) => ({
          igUserId: a.igUserId,
          username: a.username,
          active: a.active,
        })),
        library,
        scrapes: scrapes.map((s) => ({
          asin: s.asin,
          title: s.summary.title ?? s.asin,
          brand: s.summary.brand,
          price: s.summary.price,
          currency: s.summary.currency,
        })),
      };
    },
    addAccounts: async ({ bulk, email, password, label }) => {
      if (bulk?.trim()) {
        const res = addAccountsBulk(bulk);
        if (res.added.length === 0 && res.skipped === 0) throw new Error("No valid email lines found");
        log(
          "ok",
          `Chat added ${res.added.length} Pixii mail(s)${res.updated ? ` · updated password for ${res.updated}` : ""}${res.skipped ? ` (${res.skipped} existing)` : ""}`,
        );
        broadcastState();
        const snap = poolSnapshot();
        const nextAcc = snap.accounts.find((a) => a.isNext);
        return {
          added: res.added.length,
          skipped: res.skipped,
          updated: res.updated,
          needsPasswordEmails: res.needsPasswordEmails,
          accounts: snap.accounts,
          nextAccountLabel: nextAcc?.email || nextAcc?.label || null,
          nextAccountCanRun: Boolean(nextAcc?.canRun),
        };
      }
      const cleanEmail = (email ?? "").trim();
      const cleanLabel = (label ?? "").trim();
      if (!cleanEmail && !cleanLabel) throw new Error("Provide at least one email address");
      const res = addAccount({ email: cleanEmail, password, label: cleanLabel });
      broadcastState();
      const snap = poolSnapshot();
      const nextAcc = snap.accounts.find((a) => a.isNext);
      const needsPw = !canAccountLoginOrRun(res.account) && res.account.email ? [res.account.email] : [];
      return {
        added: res.alreadyExisted ? 0 : 1,
        skipped: res.alreadyExisted ? 1 : 0,
        updated: res.passwordUpdated ? 1 : 0,
        needsPasswordEmails: needsPw,
        alreadyExisted: res.alreadyExisted,
        accounts: snap.accounts,
        nextAccountLabel: nextAcc?.email || nextAcc?.label || null,
        nextAccountCanRun: Boolean(nextAcc?.canRun),
      };
    },
    connectInstagram: async ({ token, igUserId }) => {
      const { ig, igAccounts, days } = await connectInstagramWithToken({ token, igUserId });
      return {
        connected: ig.connected,
        username: ig.username,
        igUserId: ig.igUserId,
        accounts: igAccounts.accounts.map((a) => ({ igUserId: a.igUserId, username: a.username, active: a.active })),
        days,
      };
    },
    manageAccount: async ({ action, accountQuery }) => {
      if (action === "list") {
        return { message: "Loaded Pixii pool.", pool: poolSnapshot() };
      }
      if (action === "rotate") {
        const { previous, next } = rotateAccount();
        if (!next) throw new Error("No unused runnable accounts remaining in the pool");
        if (previous) await closeAccountContextIfIdle(previous.id);
        broadcastState();
        return { message: `Switched Pixii account: ${previous?.label ?? "none"} → ${next.label}`, pool: poolSnapshot() };
      }
      if (action === "remove_used") {
        for (const acc of loadPool().accounts) {
          if (acc.status === "used") await closeAccountContextIfIdle(acc.id);
        }
        const { removedIds } = removeUsedAccounts(true);
        broadcastState();
        return {
          message: removedIds.length ? `Removed ${removedIds.length} used Pixii account(s).` : "No used accounts to remove.",
          pool: poolSnapshot(),
        };
      }
      const target = findPoolAccount(accountQuery) ?? (action === "mark_used" ? poolSnapshot().accounts.find((a) => a.isNext) ?? null : null);
      if (!target) throw new Error(`Could not find account matching "${accountQuery ?? ""}"`);
      if (action === "remove") {
        await closeAccountContextIfIdle(target.id);
        removeAccount(target.id);
        broadcastState();
        return { message: `Removed ${target.email || target.label} from pool.`, pool: poolSnapshot() };
      }
      const patch =
        action === "mark_used"
          ? { status: "used" as const, lastError: null }
          : action === "mark_unused"
            ? { status: (target.sessionExists ? "ready" : "needs_login") as "ready" | "needs_login", lastError: null }
            : action === "enable"
              ? { enabled: true }
              : { enabled: false };
      updateAccount(target.id, patch);
      if (action === "mark_used" || action === "disable") {
        await closeAccountContextIfIdle(target.id);
      }
      broadcastState();
      return { message: `Updated ${target.email || target.label} (${action.replace("_", " ")}).`, pool: poolSnapshot() };
    },
    scrapeAsin: async (asin, refresh = false) => scrapeOne({ asin, refresh }),
    writeCaption: async ({ asin, mode = "carousel", product, useApify = true }) => {
      const clean = extractAsin(asin) ?? asin.trim().toUpperCase();
      const library = buildLibrary(await listRuns());
      const gen = library.find((entry) => entry.asin === clean)?.generations[0];
      const count =
        mode === "reel"
          ? 1
          : Math.max(1, gen?.carousels.slice(0, MAX_CAROUSEL).length ?? 5);
      return await draftCaption({
        asin: clean,
        runId: gen?.runId,
        product,
        count,
        mode,
        useApify,
      });
    },
    startGeneration: async ({ asin, asins, country, prompt, galleryPrompt, galleryImageCount, videoFormats, videoPrompt, concurrency, autoVerify, forceFresh, targetAccount }) => {
      const list = Array.isArray(asins) && asins.length > 0 ? asins : asin ? [asin] : [];
      if (list.length === 0) throw new Error("Provide at least one 10-character Amazon ASIN");
      const cfg = loadConfig();
      const problems = configProblems(cfg);
      if (problems.length) throw new Error(`Config incomplete: ${problems.join("; ")}`);
      const pool = loadPool();
      const avail = pickAccount(pool, inFlightAccountIds);
      if (pool.accounts.length > 0 && !avail && inFlightAccountIds.size === 0) {
        throw new Error("All Pixii mails in pool are Used — add fresh mails or mark one unused first.");
      }
      if (avail && hasFailedAuthWithoutFix(avail)) {
        throw new Error(
          `Pixii account ${avail.email || avail.label} needs login credentials — send "${avail.email || avail.label}:password" in Assistant or click Sign in in Accounts.`,
        );
      }
      const parsedVideoFormats = parseVideoFormatsInput(videoFormats);
      const { enqueued, skippedActive } = await startRun(
        list,
        (country ?? "").trim().toUpperCase().slice(0, 2),
        (prompt ?? "").trim(),
        concurrency,
        {
          autoVerify: autoVerify !== false,
          forceFresh: forceFresh === true,
          ...(galleryPrompt ? { galleryPrompt } : {}),
          ...(typeof galleryImageCount === "number" ? { galleryImageCount } : {}),
          ...(parsedVideoFormats !== undefined ? { videoFormats: parsedVideoFormats } : {}),
          ...(typeof videoPrompt === "string" && videoPrompt.trim() ? { videoPrompt: videoPrompt.trim() } : {}),
          ...(targetAccount ? { targetAccount } : {}),
        },
      );
      if (enqueued.length === 0) {
        throw new Error(`${skippedActive.join(", ")} is already queued or running.`);
      }
      return {
        queued: true,
        asin: enqueued[0].asin,
        queuedAsins: enqueued.map((j) => j.asin),
        accountLabel: enqueued[0].accountLabel ?? avail?.label ?? null,
        accountEmail: enqueued[0].accountEmail ?? avail?.email ?? null,
      };
    },
    verifyOrRerunAsins: async ({ asin, autoQueue, forceFresh, concurrency }) => {
      return repairAndVerifyRuns({
        onlyAsin: asin,
        autoQueue,
        forceFresh,
        concurrency,
      });
    },
    publishAsin: async ({ asin, modes, caption, useApify = true, music = null, targetAccount, platforms }) => {
      const library = buildLibrary(await listRuns());
      const item = library.find((entry) => entry.asin === asin);
      const gen = item?.generations[0];
      if (!gen) throw new Error(`No generated content found for ${asin} yet — generate it first.`);

      resolveIgCredentials(targetAccount);

      // Publish all requested modes for this ASIN concurrently via the parallel publish pool.
      const entries = await mapWithConcurrency(modes, Math.min(maxPublishConcurrency, modes.length), async (mode) => {
        const files =
          mode === "reel"
            ? gen.reels[0]?.name
              ? [gen.reels[0].name]
              : []
            : gen.carousels.slice(0, MAX_CAROUSEL).map((c) => c.name);
        if (files.length === 0) {
          throw new Error(`No ${mode === "reel" ? "reel videos" : "carousel images"} found for ${asin} (${gen.runId}).`);
        }
        let postCaption = (caption ?? "").trim();
        let drafted: Awaited<ReturnType<typeof draftCaption>> | null = null;
        if (!postCaption) {
          const capMode: PublishMode =
            mode === "carousel" && music && music.source !== "none" && music.delivery === "slideshow_reel" ? "reel" : mode;
          drafted = await draftCaption({ asin, runId: gen.runId, count: files.length, mode: capMode, useApify });
          postCaption = drafted.text;
        }
        const res = await publishPost({
          runId: gen.runId,
          mode,
          files,
          caption: postCaption,
          asin,
          ...(targetAccount ? { targetAccount } : {}),
          ...(platforms && platforms.length > 0 ? { platforms } : {}),
          ...(mode === "carousel" && music ? { music } : {}),
        });
        return {
          published: {
            mediaId: res.mediaId,
            permalink: res.permalink,
            mode: res.mode,
            username: res.username,
            caption: postCaption,
            provider: drafted?.provider,
            platforms: res.platforms,
            fbPageName: res.fbPageName,
            fbPostId: res.fbPostId,
            fbPermalink: res.fbPermalink,
            fbError: res.fbError,
          } satisfies PublishResult,
          drafted,
        };
      });

      return {
        runId: gen.runId,
        asin,
        published: entries.map((e) => e.published),
        captions: entries.map((e) => e.drafted).filter((c): c is Awaited<ReturnType<typeof draftCaption>> => Boolean(c)),
      };
    },
    publishBatch: async ({ asins, modes, concurrency, music = null, useApify = true, targetAccount, platforms }) => {
      const library = buildLibrary(await listRuns());
      const targets =
        asins && asins.length > 0
          ? asins
          : library
              .filter((e) => e.generations[0] && modes.some((m) => (m === "reel" ? e.generations[0].reels.length > 0 : e.generations[0].carousels.length > 0)))
              .map((e) => e.asin);
      const items: BatchPublishInputItem[] = [];
      for (const a of targets) {
        for (const mode of modes) {
          items.push({
            asin: a,
            mode,
            ...(targetAccount ? { targetAccount } : {}),
            ...(platforms && platforms.length > 0 ? { platforms } : {}),
            ...(mode === "carousel" && music ? { music } : {}),
            useApify,
          });
        }
      }
      const res = await publishBatchQueue({
        items,
        concurrency,
        defaultMusic: music,
        ...(platforms && platforms.length > 0 ? { defaultPlatforms: platforms } : {}),
        useApify,
        targetAccount,
      });
      return {
        queuedCount: res.queuedCount,
        skipped: res.skipped,
        jobs: res.jobs.map((j) => ({ id: j.id, asin: j.asin, mode: j.mode, phase: j.phase })),
      };
    },
    runPipeline: async ({ asin, publishModes, country, prompt, targetAccount, platforms }) => {
      const library = buildLibrary(await listRuns());
      const existing = library.find((entry) => entry.asin === asin)?.generations[0];
      const hasAllModes =
        existing &&
        publishModes.every((m) => (m === "reel" ? existing.reels.length > 0 : existing.carousels.length > 0));

      if (hasAllModes) {
        const res = await buildAgentDeps().publishAsin({
          asin,
          modes: publishModes,
          useApify: true,
          targetAccount,
          ...(platforms && platforms.length > 0 ? { platforms } : {}),
        });
        return { stage: "published_existing", runId: res.runId, asin, published: res.published };
      }

      const cfg = loadConfig();
      const problems = configProblems(cfg);
      if (problems.length) throw new Error(`Config incomplete: ${problems.join("; ")}`);
      const pool = loadPool();
      const active = pickAccount(pool, inFlightAccountIds);
      if (pool.accounts.length > 0 && !active && inFlightAccountIds.size === 0) {
        throw new Error("All Pixii mails in pool are Used — add fresh mails or mark one unused first.");
      }
      resolveIgCredentials(targetAccount);

      const { enqueued, waitAll } = await startRun(
        [asin],
        (country ?? "").trim().toUpperCase().slice(0, 2),
        (prompt ?? "").trim(),
        undefined,
        targetAccount ? { targetAccount } : {},
      );
      const targetJob = enqueued[0] ?? jobs.find((j) => j.asin === asin && (j.phase === "queued" || j.phase === "running"));
      const activeAccountLabel = targetJob?.accountLabel ?? active?.email ?? active?.label ?? null;
      activePipeline = { asin, publishModes, stage: "generating" };
      broadcast("chat", { messages: loadChat(), busy: chatBusy, pipeline: activePipeline });

      void (async () => {
        try {
          const [finishedJob] = enqueued.length ? await waitAll : targetJob ? [await waitForJob(targetJob.id)] : [];
          if (!finishedJob || finishedJob.phase !== "done") {
            throw new Error(finishedJob?.error || "Background generation did not finish cleanly");
          }
          activePipeline = { asin, publishModes, stage: "publishing" };
          broadcast("chat", { messages: loadChat(), busy: chatBusy, pipeline: activePipeline });

          const pub = await buildAgentDeps().publishAsin({
            asin,
            modes: publishModes,
            useApify: true,
            targetAccount,
            ...(platforms && platforms.length > 0 ? { platforms } : {}),
          });
          const summaryLines = pub.published
            .map((p) => {
              const parts: string[] = [];
              if (!p.platforms || p.platforms.includes("instagram")) parts.push(`IG @${p.username}: ${p.permalink ?? p.mediaId}`);
              if (p.fbPostId) parts.push(`FB ${p.fbPageName || "Page"}: ${p.fbPermalink ?? p.fbPostId}`);
              if (p.fbError && !p.fbPostId) parts.push(`FB skipped: ${p.fbError}`);
              return `- **${p.mode.toUpperCase()}**: ${parts.join(" | ")}`;
            })
            .join("\n");
          activePipeline = null;
          appendChatMessage(
            "assistant",
            `Finished generating **${asin}** and published:\n${summaryLines}`,
            [{ tool: "run_asin_pipeline", summary: `Generated & published ${asin} (${publishModes.join(" + ")})`, ok: true }],
          );
        } catch (err) {
          activePipeline = null;
          appendChatMessage(
            "assistant",
            `Background pipeline for **${asin}** stopped: ${(err as Error).message}`,
            [{ tool: "run_asin_pipeline", summary: (err as Error).message, ok: false }],
          );
        }
      })();

      return {
        stage: "started_background",
        asin,
        accountLabel: activeAccountLabel,
        publishModes,
      };
    },
    manageReelAutoDm: async (input) => {
      if (input.action === "list") {
        const data = await autoDmPayload();
        return {
          message: `${data.reels.length} published Reel(s), ${Object.values(data.state.rules).filter((r) => r.enabled).length} active Auto-DM rule(s).`,
          reels: data.reels.map((r) => ({
            mediaId: r.mediaId,
            asin: r.asin,
            permalink: r.permalink,
            link: r.rule?.link || "",
            enabled: r.rule?.enabled ?? false,
          })),
          capabilities: data.capabilities,
        };
      }
      if (input.action === "set") {
        const reels = await publishedReelsCatalog();
        const target =
          (input.mediaId ? reels.find((r) => r.mediaId === input.mediaId) : undefined) ??
          (input.asin ? reels.find((r) => r.asin?.toUpperCase() === input.asin?.toUpperCase()) : undefined);
        const mediaId = target?.mediaId || input.mediaId || "";
        if (!mediaId) throw new Error("Specify a published Reel mediaId or an ASIN that already has a published Reel.");
        const needAutoGen = !(input.message || (target?.rule?.variations?.length ?? 0) > 0);
        const autoDraft = needAutoGen
          ? await draftAutoDmVariations({ mediaId, asin: target?.asin ?? input.asin, useApify: true })
          : null;
        const res = upsertAutoDmRule(OUT_ROOT, {
          mediaId,
          permalink: target?.permalink ?? null,
          asin: target?.asin ?? input.asin ?? null,
          link: input.link,
          defaultLink: target?.suggestedLink ?? undefined,
          country: loadConfig().country,
          message: input.message,
          ...(autoDraft ? { variations: autoDraft.variations, commentReplies: autoDraft.commentReplies } : {}),
          ...(input.commentReplies ? { commentReplies: input.commentReplies } : {}),
          ...(typeof input.commentReplyEnabled === "boolean" ? { commentReplyEnabled: input.commentReplyEnabled } : {}),
          keywords: input.keywords,
          enabled: input.enabled !== false,
        });
        const payload = await autoDmPayload();
        broadcast("autodm", payload);
        void syncAutoDmToCloud();
        return {
          message: `Saved Auto-DM link for published Reel ${res.rule.permalink || mediaId} → ${res.rule.link}`,
          rule: res.rule,
          capabilities: payload.capabilities,
        };
      }
      if (input.action === "delete") {
        if (!input.mediaId) throw new Error("Missing Reel mediaId");
        deleteAutoDmRule(OUT_ROOT, input.mediaId);
        const payload = await autoDmPayload();
        broadcast("autodm", payload);
        void syncAutoDmToCloud();
        return { message: `Removed Auto-DM rule for ${input.mediaId}` };
      }
      const report = await runAutoDmCycle({ dryRun: input.action === "test", onlyMediaId: input.mediaId });
      const payload = await autoDmPayload();
      broadcast("autodm", payload);
      return {
        message: `${report.dryRun ? "Dry-run" : "Checked"} ${report.checkedRules} rule(s), ${report.checkedComments} comment(s): ${report.matched} matched, ${report.sent} sent, ${report.failed} failed.`,
        report,
      };
    },
  };
}

// ---------------------------------------------------------------- auto-DM per published reel

function matchAsinFromScrapes(
  caption: string,
  scrapes: Awaited<ReturnType<typeof listScrapes>>,
): string | null {
  const words = new Set(caption.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  if (words.size === 0 || scrapes.length === 0) return null;
  let best: { asin: string; score: number } | null = null;
  let secondScore = 0;
  for (const s of scrapes) {
    const tokens = extractHintTokens(s.summary.title || "");
    let score = 0;
    for (const t of tokens) {
      if (words.has(t)) score += 1;
    }
    if (!best || score > best.score) {
      secondScore = best?.score ?? 0;
      best = { asin: s.asin, score };
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  if (!best || best.score < 2 || best.score === secondScore) return null;
  return best.asin;
}

async function publishedReelsCatalog(refresh = false) {
  const runs = await listRuns();
  const library = buildLibrary(runs);
  const scrapes = await listScrapes();
  const scrapeUrlByAsin = new Map(scrapes.map((s) => [s.asin, s.summary.url]));
  const country = loadConfig().country;
  const domain = amazonDomain(country);
  let dmState = loadAutoDmState(OUT_ROOT);

  const localByMedia = new Map<string, { asin: string; permalink: string | null; caption: string; publishedAt: string; thumbUrl: string | null; runId: string }>();
  for (const item of library) {
    for (const gen of item.generations) {
      const reelThumb = gen.reels[0]?.url ?? null;
      for (const pub of gen.published) {
        if (pub.mode !== "reel" || !pub.mediaId) continue;
        localByMedia.set(pub.mediaId, {
          asin: item.asin,
          permalink: pub.permalink,
          caption: pub.caption,
          publishedAt: pub.publishedAt,
          thumbUrl: reelThumb,
          runId: gen.runId,
        });
      }
    }
  }

  const ig = await igStatus();
  const token = (process.env.META_ACCESS_TOKEN ?? "").trim();
  let liveReels: PublishedReel[] = [];
  if (ig.connected && ig.igUserId && token) {
    if (!refresh && reelsCache && reelsCache.igUserId === ig.igUserId && Date.now() - reelsCache.at < 30_000) {
      liveReels = reelsCache.reels;
    } else {
      try {
        liveReels = await fetchPublishedReels(token, ig.igUserId);
        reelsCache = { at: Date.now(), igUserId: ig.igUserId, reels: liveReels };
      } catch (err) {
        log("warn", `Could not fetch live published Reels: ${(err as Error).message}`);
      }
    }
  }

  const seen = new Set<string>();
  const out: Array<{
    mediaId: string;
    permalink: string | null;
    caption: string;
    timestamp: string | null;
    thumbnailUrl: string | null;
    asin: string | null;
    suggestedLink: string | null;
    source: "instagram" | "local";
    archived: boolean;
    rule: ReturnType<typeof loadAutoDmState>["rules"][string] | null;
  }> = [];
  const archivedSet = new Set(dmState.archivedMediaIds ?? []);

  for (const reel of liveReels) {
    seen.add(reel.mediaId);
    const local = localByMedia.get(reel.mediaId);
    const asin = local?.asin ?? extractAsinFromText(reel.caption) ?? matchAsinFromScrapes(reel.caption, scrapes);
    const suggestedLink = asin
      ? resolveProductLink({ link: scrapeUrlByAsin.get(asin) ?? "", asin }, domain)
      : null;
    out.push({
      mediaId: reel.mediaId,
      permalink: reel.permalink ?? local?.permalink ?? null,
      caption: reel.caption || local?.caption || "",
      timestamp: reel.timestamp ?? local?.publishedAt ?? null,
      thumbnailUrl: reel.thumbnailUrl ?? local?.thumbUrl ?? null,
      asin,
      suggestedLink,
      source: "instagram",
      archived: archivedSet.has(reel.mediaId),
      rule: dmState.rules[reel.mediaId] ?? null,
    });
  }

  for (const [mediaId, local] of localByMedia.entries()) {
    if (seen.has(mediaId)) continue;
    seen.add(mediaId);
    const suggestedLink = resolveProductLink({ link: scrapeUrlByAsin.get(local.asin) ?? "", asin: local.asin }, domain);
    out.push({
      mediaId,
      permalink: local.permalink,
      caption: local.caption,
      timestamp: local.publishedAt,
      thumbnailUrl: local.thumbUrl,
      asin: local.asin,
      suggestedLink,
      source: "local",
      archived: archivedSet.has(mediaId),
      rule: dmState.rules[mediaId] ?? null,
    });
  }

  // Auto-enable Auto-DM + comment reply defaults for every discovered Reel unless explicitly deleted.
  const deleted = new Set(dmState.deletedRuleIds ?? []);
  let autoCreated = 0;
  for (const entry of out) {
    if (!entry.rule && !deleted.has(entry.mediaId)) {
      const resolvedLink = entry.suggestedLink || dmState.defaultLink || "";
      try {
        const res = upsertAutoDmRule(OUT_ROOT, {
          mediaId: entry.mediaId,
          permalink: entry.permalink,
          asin: entry.asin,
          ...(resolvedLink ? { link: resolvedLink, defaultLink: resolvedLink } : {}),
          country,
          enabled: true,
        });
        entry.rule = res.rule;
        autoCreated += 1;
      } catch {}
    }
  }
  if (autoCreated > 0) {
    log("info", `Auto-DM enabled automatically for ${autoCreated} published Reel(s)`);
    void syncAutoDmToCloud().catch(() => {});
  }

  return out;
}

async function fetchCloudAutoDmStatus() {
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
  const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!workerUrl) return { configured: false, ok: false, url: null, pollingEnabled: false, activeRules: 0, totalRules: 0, logs: [], lastPollAt: null, lastError: null };
  try {
    if (adminKey) {
      const res = await fetch(`${workerUrl}/api/state`, {
        headers: { authorization: `Bearer ${adminKey}` },
        signal: AbortSignal.timeout(3_500),
      });
      if (res.ok) {
        const json = (await res.json()) as { state?: any; logs?: any[]; fastPoller?: any };
        const st = json.state ?? {};
        const rules = Object.values((st.rules ?? {}) as Record<string, any>);
        return {
          configured: true,
          ok: true,
          url: workerUrl,
          pollingEnabled: st.pollingEnabled !== false,
          activeRules: rules.filter((r) => r?.enabled).length,
          totalRules: rules.length,
          defaultLink: st.defaultLink ?? null,
          logs: Array.isArray(json.logs) ? json.logs : [],
          lastPollAt: st.lastPollAt ?? null,
          lastError: st.lastError ?? null,
          fastPoller: json.fastPoller ?? null,
        };
      }
    }
    const healthRes = await fetch(`${workerUrl}/health`, { signal: AbortSignal.timeout(3_000) });
    if (healthRes.ok) {
      const h = (await healthRes.json()) as Record<string, any>;
      return {
        configured: true,
        ok: Boolean(h.ok),
        url: workerUrl,
        pollingEnabled: Boolean(h.pollingEnabled),
        activeRules: Number(h.activeRules ?? 0),
        totalRules: Number(h.totalRules ?? 0),
        defaultLink: h.defaultLink ?? null,
        logs: [],
        lastPollAt: h.lastPollAt ?? null,
        lastError: h.lastError ?? null,
      };
    }
  } catch (err) {
    return {
      configured: true,
      ok: false,
      url: workerUrl,
      pollingEnabled: false,
      activeRules: 0,
      totalRules: 0,
      logs: [],
      lastPollAt: null,
      lastError: err instanceof Error ? err.message : String(err),
    };
  }
  return { configured: true, ok: false, url: workerUrl, pollingEnabled: false, activeRules: 0, totalRules: 0, logs: [], lastPollAt: null, lastError: "Cloudflare Worker unreachable" };
}

async function autoDmPayload(refresh = false) {
  const ig = await igStatus(refresh);
  const token = (process.env.META_ACCESS_TOKEN ?? "").trim();
  let capabilities: DmCapabilities = {
    ready: false,
    loginType: token.startsWith("IG") ? "instagram" : "facebook",
    granted: [],
    missing: ["instagram_manage_comments", "pages_messaging"],
    note: ig.error || "Connect an Instagram account first.",
  };
  if (ig.connected && token) {
    if (!refresh && dmCapCache && Date.now() - dmCapCache.at < 30_000) {
      capabilities = dmCapCache.caps;
    } else {
      capabilities = await checkDmCapabilities(token);
      dmCapCache = { at: Date.now(), caps: capabilities };
    }
  }
  const [reels, cloud] = await Promise.all([publishedReelsCatalog(refresh), fetchCloudAutoDmStatus()]);
  return {
    reels,
    state: loadAutoDmState(OUT_ROOT),
    cloud,
    capabilities,
    instagram: ig,
    runningNow: dmRunning,
  };
}

async function runAutoDmCycle(options: { dryRun?: boolean; onlyMediaId?: string } = {}) {
  if (dmRunning) throw new HttpError(409, "An Auto-DM check is already in progress");
  const ig = await igStatus();
  const token = (process.env.META_ACCESS_TOKEN ?? "").trim();
  if (!ig.connected || !token) {
    throw new HttpError(400, "Connect an Instagram account first before running Auto-DM");
  }

  dmRunning = true;
  try {
    const report = await processAutoDmRules(
      OUT_ROOT,
      {
        ownUsername: ig.username,
        brand: ig.username || brandName(),
        fetchComments: (mediaId) => fetchReelComments(token, mediaId),
        sendReply: (commentId, text) =>
          sendCommentPrivateReply(token, { commentId, text, igUserId: ig.igUserId ?? undefined }),
        sendCommentReply: (commentId, text) => replyToComment(token, { commentId, text }),
      },
      options,
    );
    if (report.sent > 0 && !report.dryRun) {
      log(
        "ok",
        `Auto-DM sent ${report.sent} Private Repl${report.sent === 1 ? "y" : "ies"}${
          report.commentReplied ? ` + ${report.commentReplied} comment repl${report.commentReplied === 1 ? "y" : "ies"}` : ""
        } on Reels`,
      );
    } else if (report.failed > 0) {
      log("warn", `Auto-DM checked ${report.checkedComments} comments: ${report.failed} DM send(s) failed`);
    }
    return report;
  } finally {
    dmRunning = false;
  }
}

async function buildAsinHintsForCloud(amazonHost: string, dm?: ReturnType<typeof loadAutoDmState>) {
  const hintMap = new Map<string, { asin: string; link: string; title: string; tokens: Set<string> }>();
  const scrapes = await listScrapes().catch(() => []);
  for (const s of scrapes) {
    const asin = s.asin.trim().toUpperCase();
    if (!asin) continue;
    const title = String(s.summary?.title ?? "").trim();
    const link = s.summary?.url || `https://${amazonHost}/dp/${asin}`;
    hintMap.set(asin, { asin, link, title, tokens: new Set(extractHintTokens(title)) });
  }
  const runs = await listRuns().catch(() => []);
  for (const r of runs) {
    const asin = r.asin.trim().toUpperCase();
    if (!asin) continue;
    const hint = hintMap.get(asin) ?? {
      asin,
      link: `https://${amazonHost}/dp/${asin}`,
      title: "",
      tokens: new Set<string>(),
    };
    for (const p of r.published) {
      if (p.caption) {
        for (const t of extractHintTokens(p.caption)) hint.tokens.add(t);
      }
    }
    hintMap.set(asin, hint);
  }
  const rulesByMedia = dm?.rules ?? {};
  for (const reel of reelsCache?.reels ?? []) {
    const rule = rulesByMedia[reel.mediaId];
    const asin = (rule?.asin || extractAsinFromText(reel.caption) || "").trim().toUpperCase();
    if (!asin) continue;
    const hint = hintMap.get(asin) ?? {
      asin,
      link: rule?.link || `https://${amazonHost}/dp/${asin}`,
      title: "",
      tokens: new Set<string>(),
    };
    if (reel.caption) {
      for (const t of extractHintTokens(reel.caption)) hint.tokens.add(t);
    }
    hintMap.set(asin, hint);
  }
  return [...hintMap.values()].map((h) => ({
    asin: h.asin,
    link: h.link,
    title: h.title,
    tokens: [...h.tokens].slice(0, 24),
  }));
}

/** Best-effort background sync of Auto-DM rules to the deployed 24/7 Cloudflare Worker when configured. */
async function syncAutoDmToCloud(options: { syncPolling?: boolean; clearLogs?: boolean; clearHistory?: boolean } = {}): Promise<void> {
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
  const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!workerUrl || !adminKey) return;

  const dm = loadAutoDmState(OUT_ROOT);
  const igUserId = (process.env.META_IG_USER_ID ?? "").trim();
  const brand = (process.env.IG_BRAND || brandName()).replace(/^@+/, "");
  const domain = amazonDomain(loadConfig().country);
  const host = domain.startsWith("www.") ? domain : `www.${domain}`;
  const asinHints = await buildAsinHintsForCloud(host, dm);

  try {
    const res = await fetch(`${workerUrl}/api/sync`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminKey}`,
      },
      body: JSON.stringify({
        brand,
        igUserId,
        amazonDomain: host,
        defaultLink: dm.defaultLink ?? null,
        deletedRuleIds: dm.deletedRuleIds ?? [],
        clearLogs: options.clearLogs === true,
        clearHistory: options.clearHistory === true,
        asinHints,
        rules: dm.rules,
        repliedCommentIds: dm.repliedCommentIds,
        ...(options.syncPolling ? { pollingEnabled: dm.pollingEnabled } : {}),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      log("warn", `Cloudflare Auto-DM sync returned HTTP ${res.status}`);
    }
  } catch (err) {
    log("warn", `Cloudflare Auto-DM sync failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function clearCloudAutoDmHistory(): Promise<void> {
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
  const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!workerUrl || !adminKey) return;
  try {
    await fetch(`${workerUrl}/api/history/clear`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}` },
      signal: AbortSignal.timeout(8_000),
    });
  } catch (err) {
    log("warn", `Cloudflare history clear failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

setInterval(() => {
  const dm = loadAutoDmState(OUT_ROOT);
  if (!dm.pollingEnabled || dmRunning) return;
  const hasEnabled = Object.values(dm.rules).some((r) => r.enabled);
  if (!hasEnabled) return;
  const lastMs = dm.lastRunAt ? Date.parse(dm.lastRunAt) : 0;
  if (lastMs && Date.now() - lastMs < dm.pollIntervalSec * 1000) return;
  void runAutoDmCycle()
    .then(async () => broadcast("autodm", await autoDmPayload()))
    .catch(() => {});
}, 15_000).unref();

// ---------------------------------------------------------------- mobile remote access + bridge

let currentPort = PORT;
let currentTunnelUrl: string | null = null;
let tunnelHandle: TunnelHandle | null = null;
let bridgeBusy = false;

function remoteAccessSecret(): string {
  return (
    process.env.MOBILE_ACCESS_TOKEN ||
    process.env.CLOUDFLARE_WORKER_ADMIN_KEY ||
    process.env.ADMIN_API_KEY ||
    ""
  ).trim();
}

function safeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function cookieDigestForSecret(secret: string): string {
  return createHash("sha256").update(`aureon_mobile_cookie:${secret}`).digest("hex");
}

function parseCookieHeader(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (raw ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isDirectLoopback(req: http.IncomingMessage): boolean {
  if (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["cf-ray"]) {
    return false;
  }
  const addr = (req.socket?.remoteAddress ?? "").replace(/^::ffff:/, "");
  return addr === "127.0.0.1" || addr === "::1";
}

function isPrivateLanAddress(addrRaw: string): boolean {
  const addr = addrRaw.replace(/^::ffff:/, "");
  return (
    addr === "127.0.0.1" ||
    addr === "::1" ||
    addr.startsWith("192.168.") ||
    addr.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(addr)
  );
}

function appAccessPin(): string {
  return (process.env.APP_ACCESS_PIN ?? "").trim();
}

function pinCookieDigest(pin: string): string {
  return createHash("sha256").update(`aureon_app_pin:${pin}`).digest("hex");
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  const fwd = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  if (fwd === "https") return true;
  if (fwd === "http") return false;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

function buildPinCookie(value: string, req: http.IncomingMessage, maxAgeSec: number): string {
  const parts = [`aureon_pin=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSec}`];
  if (isHttpsRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

const PUBLIC_MEDIA_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".mp4", ".mov", ".webm"]);

function isSafePublicMediaRequest(req: http.IncomingMessage, url: URL): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (url.pathname !== "/api/media") return false;
  const rel = (url.searchParams.get("p") ?? "").trim();
  if (!rel) return false;
  if (rel.split(/[\\/]+/).some((seg) => !seg || seg.startsWith("."))) return false;
  const resolved = path.resolve(OUT_ROOT, rel);
  if (!resolved.startsWith(OUT_ROOT + path.sep)) return false;
  return PUBLIC_MEDIA_EXTS.has(path.extname(resolved).toLowerCase());
}

function sanitizeNextPath(raw: string | null | undefined): string {
  const clean = String(raw ?? "/").trim();
  if (!clean.startsWith("/") || clean.startsWith("//") || clean.includes("\\")) return "/";
  return clean;
}

function renderPinLoginHtml(nextPath: string, errorText = ""): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Aureon Studio — Unlock</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; padding: 20px; }
    .card { width: 100%; max-width: 360px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px 24px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
    h1 { margin: 0 0 6px; font-size: 20px; }
    p { margin: 0 0 18px; color: #94a3b8; font-size: 13.5px; }
    input { width: 100%; box-sizing: border-box; padding: 11px 13px; border-radius: 10px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 15px; outline: none; }
    input:focus { border-color: #3b82f6; }
    button { margin-top: 12px; width: 100%; padding: 11px 14px; border: 0; border-radius: 10px; background: #3b82f6; color: #fff; font-weight: 600; font-size: 14.5px; cursor: pointer; }
    button:hover { background: #2563eb; }
    .err { margin: 0 0 12px; padding: 8px 10px; border-radius: 8px; background: rgba(239,68,68,.15); color: #fca5a5; font-size: 13px; }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/login">
    <h1>Aureon Studio</h1>
    <p>Enter your access PIN to unlock the dashboard.</p>
    ${errorText ? `<div class="err">${esc(errorText)}</div>` : ""}
    <input type="hidden" name="next" value="${esc(nextPath)}" />
    <input type="password" name="pin" placeholder="Access PIN" autofocus required />
    <button type="submit">Unlock Studio</button>
  </form>
</body>
</html>`;
}

async function readFormParams(req: http.IncomingMessage): Promise<URLSearchParams> {
  const raw = await readRawBytes(req, 64 * 1024);
  const text = raw.toString("utf8").trim();
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const out = new URLSearchParams();
      for (const [k, v] of Object.entries(obj)) if (typeof v === "string") out.set(k, v);
      return out;
    } catch {
      // fall through to URLSearchParams
    }
  }
  return new URLSearchParams(text);
}

async function pruneMediaCacheIfEnabled(): Promise<number> {
  if (process.env.AUREON_PRUNE_CACHE !== "1" && process.env.LAVARI_PRUNE_CACHE !== "1") return 0;
  const maxAgeMs = 24 * 3600_000;
  const now = Date.now();
  let removed = 0;

  const sweepDir = async (dir: string, predicate: (name: string, ageMs: number) => boolean) => {
    if (!existsSync(dir)) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await sweepDir(full, predicate);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(full).catch(() => null);
      if (!info) continue;
      if (predicate(entry.name, now - info.mtimeMs)) {
        await unlink(full).catch(() => {});
        removed++;
      }
    }
  };

  await sweepDir(path.join(OUT_ROOT, ".cache", "music", "rendered"), (_, age) => age > maxAgeMs);
  await sweepDir(path.join(OUT_ROOT, ".cache", "reel-originals"), (_, age) => age > maxAgeMs);
  await sweepDir(OUT_ROOT, (name, age) => (/\.(part|tmp)$/i.test(name) && age > 3600_000));
  if (removed > 0) log("info", `Pruned ${removed} stale cache file(s) to stay within cloud disk limits.`);
  return removed;
}

function authorizeRequest(req: http.IncomingMessage, url: URL): { ok: boolean; setCookie?: string } {
  if (isDirectLoopback(req)) return { ok: true };
  const pin = appAccessPin();
  const secret = remoteAccessSecret();
  const cookies = parseCookieHeader(req.headers.cookie);
  const authHeader = req.headers.authorization ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";

  if (pin) {
    const headerPin = typeof req.headers["x-app-pin"] === "string" ? req.headers["x-app-pin"].trim() : "";
    const pinCookie = (cookies.aureon_pin ?? "").trim();
    const expectedPinDigest = pinCookieDigest(pin);
    if (safeTokenEqual(pinCookie, expectedPinDigest) || safeTokenEqual(headerPin, pin) || safeTokenEqual(bearer, pin)) {
      return { ok: true };
    }
    if (secret) {
      const headerToken = typeof req.headers["x-aureon-token"] === "string" ? req.headers["x-aureon-token"].trim() : "";
      const cookieDigest = (cookies.aureon_token ?? "").trim();
      const expectedDigest = cookieDigestForSecret(secret);
      if (safeTokenEqual(bearer, secret) || safeTokenEqual(headerToken, secret) || (cookieDigest && safeTokenEqual(cookieDigest, expectedDigest))) {
        return { ok: true };
      }
    }
    return { ok: false };
  }

  if (!secret) {
    const hasProxy = Boolean(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["cf-ray"]);
    return { ok: !hasProxy && isPrivateLanAddress(req.socket?.remoteAddress ?? "") };
  }

  const headerToken = typeof req.headers["x-aureon-token"] === "string" ? req.headers["x-aureon-token"].trim() : "";
  const queryToken = (url.searchParams.get("token") ?? "").trim();
  const cookieDigest = (cookies.aureon_token ?? "").trim();
  const expectedDigest = cookieDigestForSecret(secret);

  if (safeTokenEqual(bearer, secret) || safeTokenEqual(headerToken, secret)) {
    return { ok: true };
  }
  if (queryToken && safeTokenEqual(queryToken, secret)) {
    return {
      ok: true,
      setCookie: `aureon_token=${encodeURIComponent(expectedDigest)}; Path=/; HttpOnly; SameSite=Lax`,
    };
  }
  if (cookieDigest && safeTokenEqual(cookieDigest, expectedDigest)) {
    return { ok: true };
  }
  return { ok: false };
}

function findBuiltApkPath(): string | null {
  const candidates = [
    path.join(ROOT, "Aureon-Studio.apk"),
    path.join(ROOT, "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk"),
    path.join(ROOT, "android", "app", "build", "outputs", "apk", "release", "app-release.apk"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function readMobileAppVersion() {
  const manifestPath = path.join(ROOT, "mobile-version.json");
  const apkPath = findBuiltApkPath();
  const sizeBytes = apkPath ? statSync(apkPath).size : 0;
  let versionCode = 1;
  let versionName = "1.0";
  let notes = "";
  let apkUrl = "https://github.com/vrajsavanii/aureonecom/raw/main/Aureon-Studio.apk";

  try {
    if (existsSync(manifestPath)) {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      if (typeof parsed.versionCode === "number" && parsed.versionCode > 0) versionCode = Math.floor(parsed.versionCode);
      if (typeof parsed.versionName === "string" && parsed.versionName.trim()) versionName = parsed.versionName.trim();
      if (typeof parsed.notes === "string") notes = parsed.notes.trim();
      if (typeof parsed.apkUrl === "string" && parsed.apkUrl.trim()) apkUrl = parsed.apkUrl.trim();
    }
  } catch {}

  return {
    versionCode,
    versionName,
    notes,
    apkUrl,
    sizeBytes,
    apkAvailable: Boolean(apkPath),
  };
}

async function mobileOverviewPayload(includeToken = false) {
  const [runs, scrapes, ig] = await Promise.all([
    listRuns().catch(() => []),
    listScrapes().catch(() => []),
    igStatus().catch(() => ({ connected: false, username: null, igUserId: null, brand: brandName(), error: null })),
  ]);
  const igAccounts = await igAccountsSnapshot(ig).catch(() => ({ activeIgUserId: ig.igUserId ?? null, accounts: [] }));
  const snap = snapshotState();
  const pool = poolSnapshot();
  const lanUrls = getLanUrls(currentPort);
  const cloudUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "") || null;
  const secret = remoteAccessSecret();
  const appVersion = readMobileAppVersion();
  return {
    pcOnline: true,
    cloudUrl,
    tunnelUrl: currentTunnelUrl,
    lanUrl: lanUrls[0] ?? null,
    lanUrls,
    apkAvailable: appVersion.apkAvailable,
    appVersion,
    ...(includeToken && secret ? { accessToken: secret } : {}),
    snapshot: snap,
    timingStats: snap.timingStats,
    pool,
    ig,
    igAccounts,
    runs: runs.slice(0, 25),
    scrapes: scrapes.slice(0, 20),
    chat: { messages: loadChat().slice(-20), busy: chatBusy, pipeline: activePipeline },
    logs: logBuffer.slice(-30),
  };
}

async function executeChatTurnText(text: string) {
  if (chatBusy) throw new HttpError(409, "Assistant is still finishing the previous message");
  chatBusy = true;
  appendChatMessage("user", text);
  try {
    const result = await runChatTurn(loadChat(), buildAgentDeps());
    chatBusy = false;
    const reply = appendChatMessage("assistant", result.text, result.actions);
    return { messages: loadChat(), reply, provider: result.provider, pipeline: activePipeline };
  } finally {
    if (chatBusy) {
      chatBusy = false;
      broadcast("chat", { messages: loadChat(), busy: false, pipeline: activePipeline });
    }
  }
}

async function syncMobileEndpointToCloud(pcOnline = true): Promise<void> {
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
  const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!workerUrl || !adminKey) return;

  try {
    const lanUrls = getLanUrls(currentPort);
    const pool = poolSnapshot();
    const ig = await igStatus().catch(() => ({ connected: false, username: null, igUserId: null, brand: brandName(), error: null }));
    const igAccounts = await igAccountsSnapshot(ig).catch(() => ({ activeIgUserId: ig.igUserId ?? null, accounts: [] }));
    const activeJobs = jobs.filter((j) => j.phase === "queued" || j.phase === "running").length;
    const runs = await listRuns().catch(() => []);
    const res = await fetch(`${workerUrl}/api/mobile/endpoint`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminKey}`,
      },
      body: JSON.stringify({
        tunnelUrl: pcOnline ? currentTunnelUrl : null,
        lanUrl: pcOnline ? lanUrls[0] ?? null : null,
        lanUrls: pcOnline ? lanUrls : [],
        localPort: currentPort,
        pcOnline,
        igUsername: ig.username ?? null,
        poolAvailable: pool.readyCount,
        poolTotal: pool.total,
        activeJobs,
        appVersion: readMobileAppVersion(),
        snapshot: pcOnline
          ? {
              activeJobs,
              timingStats: computeLocalTimingStats(),
              jobs: jobs.slice(-8).map((j) => toPublicJob(j)),
              publishJobs: publishJobs.slice(-8).map(toPublicPublishJob),
              recentRuns: runs.slice(0, 15),
              pool,
              ig,
              igAccounts,
              logs: logBuffer.slice(-15),
              chat: loadChat().slice(-15),
            }
          : null,
      }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      log("warn", `Cloudflare mobile endpoint sync returned HTTP ${res.status}${msg ? `: ${msg.slice(0, 120)}` : ""}`);
    }
  } catch (err) {
    log("warn", `Cloudflare mobile endpoint sync failed: ${(err as Error).message}`);
  }
}

let cloudSyncTimer: NodeJS.Timeout | null = null;
function triggerBackgroundCloudSync() {
  const url = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim();
  const key = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!url || !key) return;
  if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(() => {
    cloudSyncTimer = null;
    void syncLocalStateToCloud({ extractSessions: false, maxRuns: 10, silent: true }).catch(() => {});
  }, 1_500);
}

async function handleBridgeCommand(job: { id: string; action: string; payload?: Record<string, any> }): Promise<unknown> {
  const p = job.payload ?? {};
  switch (job.action) {
    case "status":
      return await mobileOverviewPayload(false);
    case "chat": {
      const text = typeof p.message === "string" ? p.message.trim() : "";
      if (!text) throw new Error("Missing assistant message");
      return await executeChatTurnText(text);
    }
    case "chat_reset": {
      chatMessages = [];
      saveChat();
      broadcast("chat", { messages: chatMessages, busy: chatBusy, pipeline: activePipeline });
      return { reset: true };
    }
    case "generate": {
      const items = parseRunItems(p.asins ?? p.asin);
      if (items.length === 0) throw new Error("Provide one or more ASINs");
      const out = await startRun(
        items,
        typeof p.country === "string" && p.country.trim() ? p.country.trim() : loadConfig().country,
        typeof p.prompt === "string" ? p.prompt : "",
        p.concurrency,
        {
          autoVerify: p.autoVerify !== false,
          forceFresh: p.forceFresh === true,
          targetIgUserId: typeof p.targetIgUserId === "string" ? p.targetIgUserId : undefined,
          targetUsername: typeof p.targetUsername === "string" ? p.targetUsername : undefined,
          targetAccount: typeof p.targetAccount === "string" ? p.targetAccount : undefined,
          allowCrossPost: p.allowCrossPost === true,
        },
      );
      return { enqueued: out.enqueued.map((j) => ({ id: j.id, asin: j.asin, phase: j.phase })), skippedActive: out.skippedActive };
    }
    case "publish": {
      const runsSnapshot = await listRuns().catch(() => undefined);
      const jobRes = enqueuePublishJob(p, runsSnapshot);
      return { queued: true, job: toPublicPublishJob(jobRes) };
    }
    case "ig_branding":
      return await updateLocalIgBrandProfile(p);
    case "assign_run": {
      const runId = String(p.runId ?? "").trim();
      const target = String(p.igUserId ?? p.targetAccount ?? "").trim();
      if (!runId || !target) throw new Error("Missing runId or target Instagram account");
      const runDir = resolveSafeSubpath(OUT_ROOT, runId, 1, 2);
      if (!runDir || !existsSync(runDir)) throw new Error("Generated run not found");
      const pub = await readPublished(runDir);
      if (pub.length > 0) throw new Error(`Already published to @${pub[0].username} — cannot reassign.`);
      const creds = resolveIgCredentials(target);
      const metaPath = path.join(runDir, "meta.json");
      let meta: Record<string, unknown> = {};
      if (existsSync(metaPath)) {
        try {
          meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
        } catch {
          meta = {};
        }
      }
      meta.targetIgUserId = creds.igUserId ?? null;
      meta.targetUsername = creds.username ?? null;
      meta.brandName = creds.brandProfile.brandName || creds.username || null;
      await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
      broadcast("results");
      triggerBackgroundCloudSync();
      return { ok: true, targetIgUserId: meta.targetIgUserId, targetUsername: meta.targetUsername };
    }
    case "ig_select": {
      const targetId = typeof p.igUserId === "string" ? p.igUserId.trim() : "";
      const store = loadIgAccountsStore();
      const match = store.accounts.find((a) => a.igUserId === targetId);
      if (!match) throw new Error("Instagram account not found");
      store.activeIgUserId = match.igUserId;
      saveIgAccountsStore(store);
      await setEnvValue("META_ACCESS_TOKEN", match.token);
      await setEnvValue("META_IG_USER_ID", match.igUserId);
      igCache = null;
      dmCapCache = null;
      reelsCache = null;
      fbCapCache = null;
      const ig = await igStatus(true);
      broadcastState();
      return { ig, igAccounts: await igAccountsSnapshot(ig) };
    }
    case "accounts_rotate": {
      const rot = rotateAccount();
      broadcastState();
      return { pool: poolSnapshot(), activeId: rot.next?.id ?? null };
    }
    case "accounts_bulk": {
      const res = addAccountsBulk(String(p.text ?? ""));
      broadcastState();
      return { added: res.added.length, skipped: res.skipped, pool: poolSnapshot() };
    }
    case "accounts_action": {
      const id = String(p.id ?? "").trim();
      const act = String(p.operation ?? "").trim();
      if (act === "remove_used") {
        removeUsedAccounts();
      } else if (id) {
        const cur = getAccount(id);
        if (!cur) throw new Error("Pixii account not found");
        if (act === "delete") removeAccount(id);
        else if (act === "mark_unused") updateAccount(id, { status: hasSavedSession(cur) ? "ready" : "needs_login", enabled: true, lastError: null });
        else if (act === "mark_used") updateAccount(id, { status: "used" });
        else if (act === "toggle") updateAccount(id, { enabled: !cur.enabled });
      }
      broadcastState();
      return { pool: poolSnapshot() };
    }
    case "autodm_run":
      return await runAutoDmCycle({ dryRun: p.dryRun === true });
    default:
      throw new Error(`Unsupported bridge action: ${job.action}`);
  }
}

async function pollCloudBridgeOnce(): Promise<void> {
  if (bridgeBusy) return;
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
  const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!workerUrl || !adminKey) return;

  bridgeBusy = true;
  try {
    const res = await fetch(`${workerUrl}/api/bridge/next`, {
      headers: { authorization: `Bearer ${adminKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return;
    const json = (await res.json()) as { job?: { id: string; action: string; payload?: Record<string, any> } | null };
    const job = json.job;
    if (!job?.id) return;

    log("info", `Mobile bridge command received: ${job.action} (${job.id})`);
    try {
      const result = await handleBridgeCommand(job);
      await fetch(`${workerUrl}/api/bridge/complete`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminKey}` },
        body: JSON.stringify({ id: job.id, action: job.action, ok: true, result }),
      });
    } catch (err) {
      await fetch(`${workerUrl}/api/bridge/complete`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminKey}` },
        body: JSON.stringify({ id: job.id, action: job.action, ok: false, error: (err as Error).message }),
      });
    }
    void syncMobileEndpointToCloud(true);
  } catch {} finally {
    bridgeBusy = false;
  }
}

// ---------------------------------------------------------------- product radar mount

const PRODUCT_RADAR_PROXY_TIMEOUT_MS = 15_000;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export type ProductRadarTarget = {
  targetBaseUrl: string;
  label: "API" | "web";
  kind: "api" | "web";
};

export function matchProductRadarTarget(pathname: string): ProductRadarTarget | null {
  if (pathname === "/api/product-research" || pathname.startsWith("/api/product-research/")) {
    const targetBaseUrl = (process.env.PRODUCT_RADAR_API_URL || "http://127.0.0.1:8000").trim().replace(/\/+$/, "");
    return { targetBaseUrl, label: "API", kind: "api" };
  }
  if (pathname === "/product-research" || pathname.startsWith("/product-research/")) {
    const targetBaseUrl = (process.env.PRODUCT_RADAR_WEB_URL || "http://127.0.0.1:4174").trim().replace(/\/+$/, "");
    return { targetBaseUrl, label: "web", kind: "web" };
  }
  return null;
}

function collectHopByHopHeaders(headers: http.IncomingHttpHeaders): Set<string> {
  const skip = new Set(HOP_BY_HOP_HEADERS);
  const conn = headers.connection;
  const values = Array.isArray(conn) ? conn : conn ? [conn] : [];
  for (const raw of values) {
    for (const token of raw.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) skip.add(name);
    }
  }
  return skip;
}

function renderProductRadarUnavailableHtml(label: string, targetBaseUrl: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Product Radar Unavailable</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; padding: 20px; }
    .card { width: 100%; max-width: 460px; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px 24px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 12px; color: #cbd5e1; font-size: 14px; line-height: 1.5; }
    code, pre { background: #0f172a; border: 1px solid #334155; border-radius: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; color: #e2e8f0; }
    code { padding: 2px 6px; }
    pre { margin: 0 0 16px; padding: 10px 12px; overflow-x: auto; }
    a { display: inline-block; padding: 10px 14px; border-radius: 10px; background: #7F77DD; color: #fff; text-decoration: none; font-weight: 600; font-size: 14px; }
    a:hover { opacity: .92; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Product Radar ${esc(label)} is not running</h1>
    <p>Could not reach upstream at <code>${esc(targetBaseUrl)}</code>.</p>
    <p>Start the Product Radar web dashboard and API locally, then refresh:</p>
    <pre>cd product-research/apps/web &amp;&amp; npm run start
cd product-research/apps/worker &amp;&amp; uvicorn radar.api:create_app --factory --host 127.0.0.1 --port 8000</pre>
    <a href="/">Back to Content Studio</a>
  </main>
</body>
</html>`;
}

function sendProductRadarUnavailable(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  targetBaseUrl: string,
  label: string,
  isApi: boolean,
): void {
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  if (isApi) {
    const payload = JSON.stringify({ ok: false, error: `Product Radar ${label} is not running`, upstream: targetBaseUrl });
    res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : payload);
    return;
  }
  const html = renderProductRadarUnavailableHtml(label, targetBaseUrl);
  res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(req.method === "HEAD" ? undefined : html);
}

export function proxyToProductRadar(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  targetBaseUrl: string,
  label: string,
): void {
  const reqUrl = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const isApi =
    label.toLowerCase() === "api" ||
    reqUrl.pathname === "/api/product-research" ||
    reqUrl.pathname.startsWith("/api/product-research/");

  let upstream: URL;
  try {
    upstream = new URL(targetBaseUrl);
    if (upstream.protocol !== "http:" && upstream.protocol !== "https:") {
      throw new Error("Unsupported protocol");
    }
  } catch {
    sendProductRadarUnavailable(req, res, targetBaseUrl, label, isApi);
    return;
  }

  const basePath = upstream.pathname === "/" ? "" : upstream.pathname.replace(/\/+$/, "");
  const forwardPath = `${basePath}${reqUrl.pathname}${reqUrl.search}`;
  const skipReq = collectHopByHopHeaders(req.headers);
  const outHeaders: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (value === undefined || skipReq.has(lower) || lower === "host") continue;
    outHeaders[lower] = value;
  }
  outHeaders.host = upstream.host;
  if (!outHeaders["x-forwarded-proto"]) {
    outHeaders["x-forwarded-proto"] = isHttpsRequest(req) ? "https" : "http";
  }
  if (!outHeaders["x-forwarded-host"] && req.headers.host) {
    outHeaders["x-forwarded-host"] = req.headers.host;
  }
  if (req.socket?.remoteAddress) {
    const existing = outHeaders["x-forwarded-for"];
    const prior = Array.isArray(existing) ? existing.join(", ") : existing ?? "";
    outHeaders["x-forwarded-for"] = prior ? `${prior}, ${req.socket.remoteAddress}` : req.socket.remoteAddress;
  }

  const client = upstream.protocol === "https:" ? https : http;
  const proxyReq = client.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
      method: req.method ?? "GET",
      path: forwardPath,
      headers: outHeaders,
    },
    (proxyRes) => {
      const skipRes = collectHopByHopHeaders(proxyRes.headers);
      const resHeaders: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(proxyRes.headers)) {
        const lower = key.toLowerCase();
        if (value === undefined || skipRes.has(lower)) continue;
        resHeaders[lower] = value;
      }
      if (!res.headersSent) {
        res.writeHead(proxyRes.statusCode ?? 502, resHeaders);
      }
      if (req.method === "HEAD") {
        proxyRes.resume();
        res.end();
        return;
      }
      proxyRes.on("error", () => res.destroy());
      proxyRes.pipe(res);
    },
  );

  proxyReq.setTimeout(PRODUCT_RADAR_PROXY_TIMEOUT_MS, () => {
    proxyReq.destroy(new Error("Upstream request timed out"));
  });
  proxyReq.on("error", () => {
    sendProductRadarUnavailable(req, res, targetBaseUrl, label, isApi);
  });
  res.on("close", () => {
    if (!res.writableEnded) proxyReq.destroy();
  });

  if (req.method === "GET" || req.method === "HEAD") {
    proxyReq.end();
  } else {
    req.on("error", () => proxyReq.destroy());
    req.pipe(proxyReq);
  }
}

// ---------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const route = `${req.method} ${url.pathname}`;

  try {
    const radarTarget = matchProductRadarTarget(url.pathname);
    if (radarTarget) {
      proxyToProductRadar(req, res, radarTarget.targetBaseUrl, radarTarget.label);
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, workspace: "aureonecom", uptimeSec: Math.round(process.uptime()) });
    }

    if (route === "GET /login") {
      const nextPath = sanitizeNextPath(url.searchParams.get("next"));
      const body = renderPinLoginHtml(nextPath);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
      return;
    }

    if (route === "POST /login") {
      const form = await readFormParams(req);
      const nextPath = sanitizeNextPath(form.get("next"));
      const expected = appAccessPin();
      const submitted = (form.get("pin") ?? "").trim();
      if (!expected) {
        res.writeHead(302, { location: nextPath, "cache-control": "no-store" });
        res.end();
        return;
      }
      if (!safeTokenEqual(submitted, expected)) {
        const body = renderPinLoginHtml(nextPath, "Invalid access PIN.");
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(body);
        return;
      }
      res.writeHead(302, {
        location: nextPath,
        "set-cookie": buildPinCookie(pinCookieDigest(expected), req, 30 * 24 * 3600),
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (route === "GET /logout" || route === "POST /logout") {
      res.writeHead(302, {
        location: "/login",
        "set-cookie": buildPinCookie("", req, 0),
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    const publicMedia = isSafePublicMediaRequest(req, url);
    if (!publicMedia) {
      const auth = authorizeRequest(req, url);
      if (!auth.ok) {
        const wantsHtml =
          req.method === "GET" &&
          (url.pathname === "/" || url.pathname === "/index.html" || String(req.headers.accept ?? "").includes("text/html"));
        if (appAccessPin() && wantsHtml) {
          const next = sanitizeNextPath(`${url.pathname}${url.search}`);
          res.writeHead(302, { location: `/login?next=${encodeURIComponent(next)}`, "cache-control": "no-store" });
          res.end();
          return;
        }
        return sendJson(res, 401, {
          error: appAccessPin()
            ? "Unauthorized — sign in at /login or send X-App-Pin / Bearer token"
            : "Unauthorized — connect from localhost or provide Bearer mobile access token",
        });
      }
      if (auth.setCookie) {
        res.setHeader("set-cookie", auth.setCookie);
      }
    }

    if (route === "GET /api/mobile/info") {
      const info = await mobileOverviewPayload(isDirectLoopback(req));
      return sendJson(res, 200, {
        pcOnline: info.pcOnline,
        cloudUrl: info.cloudUrl,
        lanUrl: info.lanUrl,
        lanUrls: info.lanUrls,
        tunnelUrl: info.tunnelUrl,
        apkAvailable: info.apkAvailable,
        appVersion: info.appVersion,
        ...("accessToken" in info ? { accessToken: info.accessToken } : {}),
      });
    }
    if (route === "GET /api/mobile/version") {
      return sendJson(res, 200, readMobileAppVersion());
    }
    if (route === "GET /api/mobile/overview") {
      return sendJson(res, 200, await mobileOverviewPayload(false));
    }
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/mobile/apk") {
      const apkPath = findBuiltApkPath();
      if (!apkPath) return sendJson(res, 404, { error: "APK has not been built yet" });
      res.setHeader("content-disposition", 'attachment; filename="Aureon-Studio.apk"');
      return await serveFile(req, res, apkPath, "application/vnd.android.package-archive");
    }

    if (route === "GET /" || route === "GET /index.html") {
      return await serveFile(req, res, path.join(UI_ROOT, "index.html"), "text/html; charset=utf-8");
    }
    if (route === "GET /app.js") {
      return await serveFile(req, res, path.join(UI_ROOT, "app.js"), "text/javascript; charset=utf-8");
    }

    if (route === "GET /api/state") return sendJson(res, 200, snapshotState());
    if (route === "GET /api/results") return sendJson(res, 200, await listRuns());
    if (route === "GET /api/library") return sendJson(res, 200, buildLibrary(await listRuns()));
    if (route === "POST /api/organize") {
      const report = await migrateLegacyOutputs(OUT_ROOT);
      broadcast("results");
      return sendJson(res, 200, report);
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/media") {
      const rel = url.searchParams.get("p") ?? "";
      const file = path.resolve(OUT_ROOT, rel);
      if (!file.startsWith(OUT_ROOT + path.sep)) return sendJson(res, 403, { error: "Outside the output folder" });
      const type = MEDIA_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      return await serveFile(req, res, file, type);
    }

    if (route === "GET /api/scrapes") {
      return sendJson(res, 200, await listScrapes());
    }

    if (route === "GET /api/scrape") {
      const asin = url.searchParams.get("asin") ?? "";
      const record = await loadScrape(asin);
      if (!record) return sendJson(res, 404, { error: `Nothing scraped for ${asin.toUpperCase()} yet` });
      return sendJson(res, 200, record);
    }

    if (route === "POST /api/scrape") {
      const body = await readJson(req);
      return sendJson(res, 200, await scrapeOne(body));
    }

    if (route === "PUT /api/scrape" || route === "POST /api/scrape/update") {
      const body = await readJson(req);
      const features = Array.isArray(body.features)
        ? body.features.map((f) => String(f ?? "").trim()).filter(Boolean)
        : typeof body.features === "string"
          ? body.features.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
          : undefined;
      const priceVal =
        body.price === null || body.price === ""
          ? null
          : body.price !== undefined && Number.isFinite(Number(body.price))
            ? Number(body.price)
            : undefined;
      const saved = await saveManualScrape(
        {
          asin: String(body.asin ?? ""),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(body.brand !== undefined ? { brand: body.brand === null ? null : String(body.brand) } : {}),
          ...(priceVal !== undefined ? { price: priceVal } : {}),
          ...(typeof body.currency === "string" ? { currency: body.currency } : {}),
          ...(typeof body.url === "string" ? { url: body.url } : {}),
          ...(features !== undefined ? { features } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
        },
        loadConfig().country,
      );
      broadcast("scrapes");
      log("ok", `Saved product data for ${saved.asin}`);
      return sendJson(res, 200, saved);
    }

    if (route === "DELETE /api/scrape" || route === "POST /api/scrape/delete") {
      const body = req.method === "DELETE" ? {} : await readJson(req).catch(() => ({} as Record<string, unknown>));
      const asin = String(body.asin ?? url.searchParams.get("asin") ?? "").trim();
      const all = body.all === true || url.searchParams.get("all") === "1";
      const deleted = await deleteScrape(asin, all);
      broadcast("scrapes");
      log("info", all ? `Cleared ${deleted} cached ASIN scrape(s)` : `Deleted cached scrape for ${asin.toUpperCase()}`);
      return sendJson(res, 200, { deleted, scrapes: await listScrapes() });
    }

    if (route === "POST /api/runs/delete" || route === "DELETE /api/runs") {
      const body = req.method === "DELETE" ? {} : await readJson(req).catch(() => ({} as Record<string, unknown>));
      const out = await deleteRunsOrMedia({
        all: body.all === true || url.searchParams.get("all") === "1",
        asin: typeof body.asin === "string" ? body.asin : url.searchParams.get("asin") ?? undefined,
        runId: typeof body.runId === "string" ? body.runId : url.searchParams.get("runId") ?? undefined,
        includeAutoDm: body.includeAutoDm === true,
        includeChat: body.includeChat === true,
      });
      return sendJson(res, 200, out);
    }

    if (route === "POST /api/media/delete") {
      const body = await readJson(req);
      const runId = String(body.runId ?? "").trim();
      const file = String(body.file ?? "").trim();
      if (!runId || !file) return sendJson(res, 400, { error: "Missing runId or file" });
      return sendJson(res, 200, await deleteSingleMediaFile(runId, file));
    }

    if (route === "POST /api/media/upload") {
      const runId = url.searchParams.get("runId") ?? undefined;
      const asin = url.searchParams.get("asin") ?? undefined;
      const target = url.searchParams.get("target") ?? undefined;
      const filename = String(req.headers["x-filename"] ?? url.searchParams.get("name") ?? "upload.png");
      const bytes = await readRawBytes(req, 64 * 1024 * 1024);
      const saved = await uploadMediaToRun({ runId, asin, filename, bytes, target });
      return sendJson(res, 200, saved);
    }

    if (route === "GET /api/instagram") {
      return sendJson(res, 200, await igStatus(url.searchParams.get("refresh") === "1"));
    }

    if (route === "GET /api/instagram/accounts") {
      const ig = await igStatus(url.searchParams.get("refresh") === "1");
      return sendJson(res, 200, await igAccountsSnapshot(ig));
    }

    if (route === "POST /api/instagram/accounts/select") {
      const body = await readJson(req);
      const targetId = typeof body.igUserId === "string" ? body.igUserId.trim() : "";
      if (!targetId) return sendJson(res, 400, { error: "Missing igUserId" });
      const snap0 = await igAccountsSnapshot();
      const store = loadIgAccountsStore();
      const creds = resolveIgCredentials(targetId);
      if (store.accounts.some((a) => a.igUserId === targetId)) {
        store.activeIgUserId = targetId;
        saveIgAccountsStore(store);
      } else if (snap0.accounts.some((a) => a.igUserId === targetId)) {
        upsertStoredIgAccounts([{ igUserId: targetId, username: snap0.accounts.find((a) => a.igUserId === targetId)!.username, token: creds.token }], targetId);
      }
      await setEnvValue("META_ACCESS_TOKEN", creds.token);
      await setEnvValue("META_IG_USER_ID", creds.igUserId ?? targetId);
      igCache = null;
      dmCapCache = null;
      reelsCache = null;
      fbCapCache = null;
      const ig = await igStatus(true);
      broadcastState();
      triggerBackgroundCloudSync();
      return sendJson(res, 200, { ok: true, ig, igAccounts: await igAccountsSnapshot(ig) });
    }

    if (route === "POST /api/instagram/accounts/branding") {
      const body = await readJson(req);
      return sendJson(res, 200, await updateLocalIgBrandProfile(body));
    }

    if (route === "POST /api/runs/assign") {
      const body = await readJson(req);
      const runId = String(body.runId ?? "").trim();
      const target = String(body.igUserId ?? body.targetAccount ?? "").trim();
      if (!runId || !target) return sendJson(res, 400, { error: "Missing runId or target Instagram account" });
      const runDir = resolveSafeSubpath(OUT_ROOT, runId, 1, 2);
      if (!runDir || !existsSync(runDir)) return sendJson(res, 404, { error: "Generated run not found" });
      const pub = await readPublished(runDir);
      if (pub.length > 0) {
        return sendJson(res, 409, { error: `Already published to @${pub[0].username} — cannot reassign.` });
      }
      const creds = resolveIgCredentials(target);
      const metaPath = path.join(runDir, "meta.json");
      let meta: Record<string, unknown> = {};
      if (existsSync(metaPath)) {
        try {
          meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
        } catch {
          meta = {};
        }
      }
      meta.targetIgUserId = creds.igUserId ?? null;
      meta.targetUsername = creds.username ?? null;
      meta.brandName = creds.brandProfile.brandName || creds.username || null;
      await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
      broadcast("results");
      triggerBackgroundCloudSync();
      return sendJson(res, 200, { ok: true, targetIgUserId: meta.targetIgUserId, targetUsername: meta.targetUsername });
    }

    if (route === "POST /api/runs/reel-overlay") {
      const body = await readJson(req);
      const runId = String(body.runId ?? "").trim();
      const remove = body.remove === true;
      const cfg = loadConfig();
      const text =
        typeof body.text === "string"
          ? body.text.trim()
          : (cfg.reelCtaOverlayText || DEFAULT_REEL_CTA_OVERLAY).trim();
      if (!runId) return sendJson(res, 400, { error: "Missing runId" });
      if (!remove && !text) return sendJson(res, 400, { error: "Enter overlay text first" });

      const runDir = resolveSafeSubpath(OUT_ROOT, runId, 1, 2);
      if (!runDir || !existsSync(runDir)) return sendJson(res, 404, { error: "Generated run not found" });

      const runInfo = await readGenerationRun(runDir, runId, undefined, undefined, cfg);
      const availableReels = runInfo.reels.map((r) => r.name);
      if (availableReels.length === 0) return sendJson(res, 400, { error: "No Reels found in this run" });

      const requestedFiles = Array.isArray(body.files)
        ? body.files.map((f) => String(f ?? "").trim()).filter((f) => availableReels.includes(f))
        : [];
      const targetFiles = requestedFiles.length > 0 ? requestedFiles : availableReels;

      const metaPath = path.join(runDir, "meta.json");
      let meta: Record<string, unknown> = {};
      if (existsSync(metaPath)) {
        try {
          meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
        } catch {
          meta = {};
        }
      }
      const fileMap: Record<string, string> =
        meta.reelCtaOverlayFiles && typeof meta.reelCtaOverlayFiles === "object"
          ? { ...(meta.reelCtaOverlayFiles as Record<string, string>) }
          : {};

      const runKey = createHash("sha256").update(runId).digest("hex").slice(0, 16);
      const backupDir = path.join(OUT_ROOT, ".cache", "reel-originals", runKey);
      await mkdir(backupDir, { recursive: true });

      const stamped: string[] = [];
      const failed: string[] = [];
      for (const rel of targetFiles) {
        const fullPath = path.join(runDir, rel);
        if (!existsSync(fullPath)) {
          failed.push(rel);
          continue;
        }
        const backupPath = path.join(backupDir, rel.replace(/[\\/]+/g, "__"));
        if (!existsSync(backupPath)) {
          await copyFile(fullPath, backupPath);
        } else {
          // Restore clean original before stamping/removing so pills never stack.
          await copyFile(backupPath, fullPath);
        }
        if (remove) {
          delete fileMap[rel];
          stamped.push(rel);
          continue;
        }
        const ok = await applyReelCtaOverlay(fullPath, { text }).catch(() => false);
        if (ok) {
          fileMap[rel] = text;
          stamped.push(rel);
        } else {
          failed.push(rel);
        }
      }

      const activeLabels = Object.values(fileMap).filter(Boolean);
      const updatedAt = Date.now();
      meta.reelCtaOverlayApplied = activeLabels.length > 0;
      meta.reelCtaOverlayText = activeLabels.length > 0 ? (remove ? activeLabels[activeLabels.length - 1] : text) : null;
      meta.reelCtaOverlayFiles = fileMap;
      meta.reelCtaOverlayUpdatedAt = updatedAt;
      await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");

      log(
        failed.length > 0 ? "warn" : "ok",
        remove
          ? `[${runInfo.asin}] Removed CTA overlay from ${stamped.length} reel(s)`
          : `[${runInfo.asin}] Stamped "${text}" overlay onto ${stamped.length}/${targetFiles.length} reel(s)`,
      );
      broadcast("results");
      const updatedRun = await readGenerationRun(runDir, runId, undefined, undefined, cfg);
      return sendJson(res, 200, { ok: true, stamped, failed, text: meta.reelCtaOverlayText, run: updatedRun });
    }

    if (route === "POST /api/instagram/connect") {
      const body = await readJson(req);
      const { ig, igAccounts } = await connectInstagramWithToken({
        token: typeof body.token === "string" ? body.token : "",
        igUserId: typeof body.igUserId === "string" ? body.igUserId : "",
        appId: typeof body.appId === "string" ? body.appId : "",
        appSecret: typeof body.appSecret === "string" ? body.appSecret : "",
      });
      return sendJson(res, 200, { ...ig, igAccounts });
    }

    if (route === "POST /api/instagram/sync-from-cloud") {
      const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
      const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
      if (!workerUrl || !adminKey) return sendJson(res, 400, { error: "Cloudflare Worker not configured on PC" });
      const pullRes = await fetch(`${workerUrl}/api/instagram/bundle`, {
        headers: { authorization: `Bearer ${adminKey}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!pullRes.ok) throw new HttpError(502, `Cloudflare IG sync pull failed (${pullRes.status})`);
      const bundle = (await pullRes.json()) as {
        activeIgUserId?: string | null;
        accounts?: Array<{ igUserId: string; username: string; token: string; brandProfile?: Partial<IgBrandProfile> | null }>;
      };
      const incoming = (bundle.accounts ?? []).filter((a) => a?.igUserId && a?.token);
      if (incoming.length > 0) {
        const store = upsertStoredIgAccounts(incoming, bundle.activeIgUserId ?? incoming[0].igUserId);
        const active = store.accounts.find((a) => a.igUserId === store.activeIgUserId) ?? store.accounts[0];
        if (active) {
          await setEnvValue("META_ACCESS_TOKEN", active.token);
          await setEnvValue("META_IG_USER_ID", active.igUserId);
        }
        igCache = null;
        dmCapCache = null;
        reelsCache = null;
        fbCapCache = null;
        broadcastState();
      }
      const ig = await igStatus(true);
      return sendJson(res, 200, { ok: true, ig, igAccounts: await igAccountsSnapshot(ig) });
    }

    if (route === "POST /api/instagram/disconnect") {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const targetId = typeof body.igUserId === "string" ? body.igUserId.trim() : "";
      if (targetId) {
        const store = loadIgAccountsStore();
        store.accounts = store.accounts.filter((a) => a.igUserId !== targetId);
        if (store.activeIgUserId === targetId) store.activeIgUserId = store.accounts[0]?.igUserId ?? null;
        saveIgAccountsStore(store);
        const nextActive = store.accounts.find((a) => a.igUserId === store.activeIgUserId) ?? store.accounts[0] ?? null;
        if (nextActive) {
          await setEnvValue("META_ACCESS_TOKEN", nextActive.token);
          await setEnvValue("META_IG_USER_ID", nextActive.igUserId);
        } else {
          await setEnvValue("META_ACCESS_TOKEN", null);
          await setEnvValue("META_IG_USER_ID", null);
        }
      } else {
        await setEnvValue("META_ACCESS_TOKEN", null);
        await setEnvValue("META_IG_USER_ID", null);
      }
      igCache = null;
      dmCapCache = null;
      reelsCache = null;
      fbCapCache = null;
      const ig = await igStatus(true);
      broadcastState();
      triggerBackgroundCloudSync();
      log("info", targetId ? `Removed Instagram account ${targetId}` : "Instagram disconnected");
      return sendJson(res, 200, { ...ig, igAccounts: await igAccountsSnapshot(ig) });
    }

    if (route === "POST /api/caption") {
      const body = await readJson(req);
      return sendJson(res, 200, await draftCaption(body));
    }

    if (route === "POST /api/instagram/publish") {
      const body = await readJson(req);
      if (body.wait === false) {
        const runsSnapshot = await listRuns().catch(() => undefined);
        const job = enqueuePublishJob(body, runsSnapshot);
        return sendJson(res, 202, {
          queued: true,
          job: toPublicPublishJob(job),
          jobs: publishJobs.map(toPublicPublishJob),
        });
      }
      return sendJson(res, 200, await publishPost(body));
    }

    if (route === "POST /api/instagram/publish/batch") {
      const body = await readJson(req);
      const items = Array.isArray(body.items) ? (body.items as BatchPublishInputItem[]) : [];
      if (items.length === 0) return sendJson(res, 400, { error: "Select at least one ASIN post to publish in parallel" });
      const out = await publishBatchQueue({
        items,
        concurrency: body.concurrency,
        defaultMusic: parseMusicOption(body.defaultMusic),
        defaultPlatforms: body.platforms ?? body.defaultPlatforms,
        useApify: body.useApify !== false,
      });
      return sendJson(res, 202, out);
    }

    if (route === "GET /api/instagram/publish/jobs") {
      return sendJson(res, 200, {
        publishConcurrency: maxPublishConcurrency,
        activeCount: publishJobs.filter((j) => j.phase === "running").length,
        queuedCount: publishJobs.filter((j) => j.phase === "queued").length,
        jobs: publishJobs.map(toPublicPublishJob),
      });
    }

    if (route === "POST /api/instagram/publish/concurrency") {
      const body = await readJson(req);
      maxPublishConcurrency = clampConcurrency(body.concurrency, maxPublishConcurrency);
      pumpPublishQueue();
      broadcastPublishJobs();
      broadcastState();
      return sendJson(res, 200, { publishConcurrency: maxPublishConcurrency, jobs: publishJobs.map(toPublicPublishJob) });
    }

    if (route === "GET /api/audio/presets") {
      const [ffmpegPath, uploads] = await Promise.all([findFfmpeg(), listUploadedAudio(OUT_ROOT)]);
      return sendJson(res, 200, {
        ffmpegAvailable: Boolean(ffmpegPath),
        presets: INSTRUMENTAL_PRESETS.map((p) => ({
          ...p,
          url: `/api/audio/file/presets/${encodeURIComponent(`${p.id}.m4a`)}`,
        })),
        uploads,
      });
    }

    if (route === "GET /api/audio/search") {
      const q = url.searchParams.get("q") ?? "instrumental";
      const ig = await igStatus();
      const token = (process.env.META_ACCESS_TOKEN ?? "").trim();
      if (!ig.connected || !ig.igUserId || !token) {
        return sendJson(res, 200, {
          tracks: [],
          supported: false,
          note: "Connect Instagram first to search Instagram's music catalog.",
        });
      }
      const resAudio = await searchIgAudio(token, ig.igUserId, q, 18);
      return sendJson(res, 200, resAudio);
    }

    if (route === "POST /api/audio/upload") {
      const filename = String(req.headers["x-filename"] ?? url.searchParams.get("name") ?? "track.mp3");
      const bytes = await readRawBytes(req);
      const saved = await saveUploadedAudio(OUT_ROOT, filename, bytes);
      log("ok", `Uploaded instrumental audio track ${saved.name}`);
      return sendJson(res, 200, saved);
    }

    if (route === "POST /api/audio/delete") {
      const body = await readJson(req);
      const name = String(body.name ?? "").trim();
      if (!name) return sendJson(res, 400, { error: "Missing upload file name" });
      const deleted = await deleteUploadedAudio(OUT_ROOT, name);
      if (!deleted) return sendJson(res, 404, { error: "Audio file not found" });
      log("info", `Deleted uploaded audio track ${name}`);
      return sendJson(res, 200, { deleted: name, uploads: await listUploadedAudio(OUT_ROOT) });
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/audio/file/")) {
      const tail = url.pathname.slice("/api/audio/file/".length);
      const parts = tail.split("/").map((p) => decodeURIComponent(p));
      if (parts.length !== 2 || (parts[0] !== "presets" && parts[0] !== "uploads")) {
        return sendJson(res, 404, { error: "Not found" });
      }
      const asset = await readMusicAsset(OUT_ROOT, parts[0], parts[1]);
      if (!asset) return sendJson(res, 404, { error: "Audio track not found" });
      res.writeHead(200, {
        "content-type": asset.mime,
        "content-length": String(asset.bytes.byteLength),
        "accept-ranges": "bytes",
        "cache-control": "no-store",
      });
      res.end(asset.bytes);
      return;
    }

    if (route === "GET /api/accounts") {
      return sendJson(res, 200, poolSnapshot());
    }

    if (route === "POST /api/accounts") {
      const body = await readJson(req);
      if (typeof body.bulk === "string" && body.bulk.trim()) {
        const { added, skipped, updated, needsPasswordEmails } = addAccountsBulk(body.bulk);
        if (added.length === 0 && skipped === 0) return sendJson(res, 400, { error: "No valid account lines found" });
        const parts: string[] = [`Added ${added.length} Pixii account(s)`];
        if (updated > 0) parts.push(`updated password for ${updated}`);
        if (skipped > 0) parts.push(`${skipped} existing kept`);
        if (needsPasswordEmails.length > 0) parts.push(`${needsPasswordEmails.length} need password or Sign in`);
        log("ok", parts.join(" · "));
        broadcastState();
        return sendJson(res, 200, poolSnapshot());
      }
      const email = typeof body.email === "string" ? body.email.trim() : "";
      const password = typeof body.password === "string" ? body.password.trim() : "";
      const label = typeof body.label === "string" ? body.label.trim() : "";
      if (!email && !label) return sendJson(res, 400, { error: "Enter an email or label" });
      const { account, alreadyExisted, passwordUpdated } = addAccount({ email, password, label });
      log(
        alreadyExisted && !passwordUpdated ? "info" : "ok",
        alreadyExisted
          ? passwordUpdated
            ? `Updated password for "${account.email || account.label}" (${account.status})`
            : `Mail "${account.email || account.label}" is already in the pool (${account.status})`
          : `Added Pixii account "${account.label}"`,
      );
      broadcastState();
      return sendJson(res, 200, poolSnapshot());
    }

    if (route === "POST /api/accounts/import-default") {
      const body = await readJson(req);
      const email = typeof body.email === "string" ? body.email.trim() : "";
      const label = typeof body.label === "string" ? body.label.trim() : "Default Pixii Profile";
      const { account, alreadyExisted } = importDefaultProfile(email, label);
      log("info", alreadyExisted ? `Default profile already in pool as ${account.label}` : `Imported .browser-profile as ${account.label}`);
      broadcastState();
      return sendJson(res, 200, poolSnapshot());
    }

    if (route === "POST /api/accounts/rotate") {
      const body = await readJson(req);
      const targetId = typeof body.id === "string" ? body.id.trim() : "";
      if (targetId) {
        const prev = pickAccount();
        const { account } = setActiveAccount(targetId);
        if (!account) return sendJson(res, 404, { error: "Account not found" });
        if (prev && prev.id !== account.id) await closeAccountContextIfIdle(prev.id);
        log("info", `Active Pixii account set to ${account.label}`);
      } else {
        const { previous, next } = rotateAccount();
        if (!next) return sendJson(res, 400, { error: "No enabled accounts in pool" });
        if (previous && previous.id !== next.id) await closeAccountContextIfIdle(previous.id);
        log("info", `Switched Pixii account → ${next.label}`);
      }
      broadcastState();
      return sendJson(res, 200, poolSnapshot());
    }

    if (route === "POST /api/accounts/toggle-rotate") {
      const body = await readJson(req);
      setRotateAfterNewGeneration(body.enabled !== false);
      broadcastState();
      return sendJson(res, 200, poolSnapshot());
    }

    if (route === "POST /api/accounts/update") {
      const body = await readJson(req);
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) return sendJson(res, 400, { error: "Missing account id" });
      const { account } = updateAccount(id, {
        ...(typeof body.label === "string" ? { label: body.label } : {}),
        ...(typeof body.email === "string" ? { email: body.email } : {}),
        ...(typeof body.password === "string" ? { password: body.password } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.status === "string" ? { status: body.status as any } : {}),
        ...(body.lastError === null ? { lastError: null } : {}),
      });
      if (!account) return sendJson(res, 404, { error: "Account not found" });
      if (!account.enabled || account.status === "used" || account.status === "exhausted") {
        await closeAccountContextIfIdle(account.id);
      }
      broadcastState();
      return sendJson(res, 200, poolSnapshot());
    }

    if (route === "POST /api/accounts/delete") {
      const body = await readJson(req);
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) return sendJson(res, 400, { error: "Missing account id" });
      await closeAccountContextIfIdle(id);
      const { removed } = removeAccount(id, body.deleteProfile === true);
      if (!removed) return sendJson(res, 404, { error: "Account not found" });
      log("info", `Removed Pixii account ${id}`);
      broadcastState();
      return sendJson(res, 200, poolSnapshot());
    }

    if (route === "POST /api/accounts/delete-used") {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      for (const acc of loadPool().accounts) {
        if (acc.status === "used") await closeAccountContextIfIdle(acc.id);
      }
      const { removedIds } = removeUsedAccounts(body.deleteProfile !== false);
      if (removedIds.length > 0) log("info", `Removed ${removedIds.length} used Pixii account(s)`);
      broadcastState();
      return sendJson(res, 200, { removedCount: removedIds.length, removedIds, ...poolSnapshot() });
    }

    if (route === "POST /api/accounts/login") {
      const body = await readJson(req);
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const autoLogin = body.autoLogin === true;
      const { loginError } = await openBrowser(id || undefined, autoLogin);
      return sendJson(res, 200, { ...snapshotState(), loginError });
    }

    if (route === "POST /api/browser/open") {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const id = typeof body.accountId === "string" ? body.accountId.trim() : undefined;
      await openBrowser(id, false);
      return sendJson(res, 200, snapshotState());
    }

    if (route === "POST /api/browser/close") {
      await closeBrowser();
      return sendJson(res, 200, snapshotState());
    }

    if (route === "POST /api/run") {
      const body = await readJson(req);
      const items = parseRunItems(body.items ?? body.asins ?? body.asin);
      if (items.length === 0) return sendJson(res, 400, { error: "Add at least one ASIN or product URL" });

      const country = typeof body.country === "string" ? body.country.trim().toUpperCase().slice(0, 2) : "";
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const galleryPrompt = typeof body.galleryPrompt === "string" ? body.galleryPrompt.trim() : "";
      const galleryImageCount =
        body.galleryImageCount !== undefined && body.galleryImageCount !== null && body.galleryImageCount !== ""
          ? Number(body.galleryImageCount)
          : undefined;
      const videoFormats = parseVideoFormatsInput(body.videoFormats);
      const videoPrompt = typeof body.videoPrompt === "string" ? body.videoPrompt.trim() : "";
      const reelCtaOverlayEnabled =
        typeof body.reelCtaOverlayEnabled === "boolean" ? body.reelCtaOverlayEnabled : undefined;
      const reelCtaOverlayText =
        typeof body.reelCtaOverlayText === "string" ? body.reelCtaOverlayText.trim() : undefined;
      const { enqueued, skippedActive } = await startRun(items, country, prompt, body.concurrency, {
        autoVerify: body.autoVerify !== false,
        forceFresh: body.forceFresh === true,
        ...(body.resumeExisting === true ? { resumeExisting: true } : {}),
        ...(galleryPrompt ? { galleryPrompt } : {}),
        ...(typeof galleryImageCount === "number" && Number.isFinite(galleryImageCount) ? { galleryImageCount } : {}),
        ...(videoFormats !== undefined ? { videoFormats } : {}),
        ...(videoPrompt ? { videoPrompt } : {}),
        ...(reelCtaOverlayEnabled !== undefined ? { reelCtaOverlayEnabled } : {}),
        ...(reelCtaOverlayText !== undefined ? { reelCtaOverlayText } : {}),
        targetIgUserId: typeof body.targetIgUserId === "string" ? body.targetIgUserId : undefined,
        targetUsername: typeof body.targetUsername === "string" ? body.targetUsername : undefined,
        targetAccount: typeof body.targetAccount === "string" ? body.targetAccount : undefined,
        allowCrossPost: body.allowCrossPost === true,
      });
      if (enqueued.length === 0) {
        return sendJson(res, 409, { error: `${skippedActive.join(", ")} is already queued or running` });
      }
      return sendJson(res, 202, {
        queued: enqueued.length,
        skippedActive,
        concurrency: maxConcurrency,
        jobs: enqueued.map((j) => toPublicJob(j)),
      });
    }

    if (route === "POST /api/concurrency") {
      const body = await readJson(req);
      maxConcurrency = clampConcurrency(body.concurrency, maxConcurrency);
      pumpQueue();
      broadcastState();
      return sendJson(res, 200, snapshotState());
    }

    if (route === "POST /api/runs/verify") {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const onlyAsin = typeof body.asin === "string" ? body.asin.trim() : undefined;
      const report = await repairAndVerifyRuns({
        onlyAsin: onlyAsin || undefined,
        autoQueue: body.autoQueue === true,
        forceFresh: body.forceFresh === true,
        concurrency: body.concurrency,
      });
      return sendJson(res, 200, { ok: true, ...report });
    }

    if (route === "POST /api/run/focus") {
      const body = await readJson(req);
      const jobId = typeof body.jobId === "string" ? body.jobId.trim() : "";
      const found = jobs.find((j) => j.id === jobId);
      if (!found) return sendJson(res, 404, { error: "Job not found" });
      primaryJobId = found.id;
      broadcast("progress", currentProgress());
      broadcastState();
      return sendJson(res, 200, snapshotState());
    }

    if (route === "PUT /api/config") {
      const body = await readJson(req);
      const cfg = loadConfig();
      if (typeof body.url === "string") cfg.url = body.url.trim();
      if (typeof body.name === "string" && body.name.trim()) cfg.name = body.name.trim();
      if (typeof body.country === "string" && body.country.trim()) {
        cfg.country = body.country.trim().toUpperCase().slice(0, 2);
      }
      const selectors = body.selectors as Record<string, unknown> | undefined;
      if (selectors) {
        const keys = [
          "listingsTile",
          "amazonTile",
          "recentWorkItem",
          "productInput",
          "countryTrigger",
          "countryOption",
          "continueButton",
          "promptInput",
          "submitButton",
          "visualsButton",
          "resultMedia",
          "readyMarker",
          "downloadButton",
          "galleryTile",
          "galleryIdeaBox",
          "galleryGenerateButton",
          "videoTile",
          "videoFormatOption",
          "videoIdeaBox",
          "videoGenerateButton",
        ] as const;
        for (const key of keys) {
          const value = selectors[key];
          if (typeof value === "string") cfg.selectors[key] = value.trim();
        }
      }
      if (body.galleryImageCount !== undefined && body.galleryImageCount !== null && body.galleryImageCount !== "") {
        const n = Number(body.galleryImageCount);
        if (Number.isFinite(n)) cfg.galleryImageCount = Math.max(0, Math.min(6, Math.round(n)));
      }
      if (typeof body.galleryPrompt === "string") {
        cfg.galleryPrompt = body.galleryPrompt.trim();
      }
      if (Array.isArray(body.videoFormats)) {
        cfg.videoFormats = body.videoFormats
          .filter((f): f is string => typeof f === "string")
          .map((f) => f.trim())
          .filter(Boolean);
      } else if (typeof body.videoFormats === "string") {
        cfg.videoFormats = body.videoFormats
          .split(",")
          .map((f) => f.trim())
          .filter(Boolean);
      }
      if (typeof body.videoPrompt === "string") {
        cfg.videoPrompt = body.videoPrompt.trim();
      }
      if (typeof body.reelCtaOverlayEnabled === "boolean") {
        cfg.reelCtaOverlayEnabled = body.reelCtaOverlayEnabled;
      }
      if (typeof body.reelCtaOverlayText === "string") {
        cfg.reelCtaOverlayText = body.reelCtaOverlayText.trim();
      }

      saveConfig(cfg);
      log("ok", "Settings saved to config.local.json");
      broadcastState();
      return sendJson(res, 200, snapshotState());
    }

    if (route === "GET /api/autodm") {
      return sendJson(res, 200, await autoDmPayload(url.searchParams.get("refresh") === "1"));
    }

    if (route === "POST /api/autodm/rule") {
      const body = await readJson(req);
      const mediaId = String(body.mediaId ?? "").trim();
      if (!mediaId) return sendJson(res, 400, { error: "Missing Reel mediaId" });
      if (body.delete === true) {
        deleteAutoDmRule(OUT_ROOT, mediaId);
        const payload = await autoDmPayload();
        broadcast("autodm", payload);
        void syncAutoDmToCloud();
        log("info", `Removed Auto-DM rule for Reel ${mediaId}`);
        return sendJson(res, 200, payload);
      }
      const catalog = await publishedReelsCatalog();
      const publishedReel = catalog.find((r) => r.mediaId === mediaId);
      if (!publishedReel) {
        return sendJson(res, 404, { error: "Only published Reels can be mapped — sync published Reels first." });
      }
      const variations = Array.isArray(body.variations)
        ? body.variations.filter((v): v is string => typeof v === "string")
        : undefined;
      const commentReplies =
        Array.isArray(body.commentReplies) || typeof body.commentReplies === "string"
          ? (body.commentReplies as string | string[])
          : undefined;
      const { rule } = upsertAutoDmRule(OUT_ROOT, {
        mediaId,
        permalink: publishedReel.permalink,
        asin: typeof body.asin === "string" ? body.asin.trim() || publishedReel.asin : publishedReel.asin,
        link: typeof body.link === "string" ? body.link : undefined,
        defaultLink: publishedReel.suggestedLink ?? undefined,
        country: loadConfig().country,
        message: typeof body.message === "string" ? body.message : undefined,
        ...(variations ? { variations } : {}),
        ...(commentReplies !== undefined ? { commentReplies } : {}),
        ...(typeof body.commentReplyEnabled === "boolean" ? { commentReplyEnabled: body.commentReplyEnabled } : {}),
        keywords: Array.isArray(body.keywords) || typeof body.keywords === "string" ? (body.keywords as string | string[]) : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      });
      const payload = await autoDmPayload();
      broadcast("autodm", payload);
      void syncAutoDmToCloud();
      log("ok", `Saved Auto-DM link for Reel ${rule.permalink ?? mediaId}${rule.enabled ? " (ON)" : " (OFF)"}`);
      return sendJson(res, 200, payload);
    }

    if (route === "POST /api/autodm/generate") {
      const body = await readJson(req);
      return sendJson(res, 200, await draftAutoDmVariations(body));
    }

    if (route === "POST /api/autodm/toggle") {
      const body = await readJson(req);
      setAutoDmPolling(
        OUT_ROOT,
        body.pollingEnabled === true,
        typeof body.pollIntervalSec === "number" ? body.pollIntervalSec : undefined,
      );
      const payload = await autoDmPayload();
      broadcast("autodm", payload);
      void syncAutoDmToCloud({ syncPolling: true });
      log("info", `Auto-DM background polling ${payload.state.pollingEnabled ? "enabled" : "paused"}`);
      return sendJson(res, 200, payload);
    }

    if (route === "POST /api/autodm/logs/clear") {
      clearAutoDmLogs(OUT_ROOT);
      await syncAutoDmToCloud({ clearLogs: true });
      const payload = await autoDmPayload();
      broadcast("autodm", payload);
      log("info", "Cleared Auto-DM activity log");
      return sendJson(res, 200, payload);
    }

    if (route === "POST /api/autodm/history/clear") {
      const catalog = await publishedReelsCatalog().catch(() => []);
      clearAutoDmHistory(
        OUT_ROOT,
        catalog.map((r) => r.mediaId),
      );
      await clearCloudAutoDmHistory();
      await syncAutoDmToCloud({ clearHistory: true, clearLogs: true });
      const payload = await autoDmPayload();
      broadcast("autodm", payload);
      log("ok", "Cleared Auto-DM Reels page history locally & on 24/7 Cloudflare Worker");
      return sendJson(res, 200, payload);
    }

    if (route === "POST /api/autodm/settings") {
      const body = await readJson(req);
      if (body.defaultLink !== undefined) {
        try {
          setAutoDmDefaultLink(OUT_ROOT, typeof body.defaultLink === "string" ? body.defaultLink : null);
        } catch (err) {
          return sendJson(res, 400, { error: (err as Error).message });
        }
      }
      if (body.unarchiveAll === true) {
        unarchiveAutoDmMedia(OUT_ROOT);
      } else if (typeof body.unarchiveMediaId === "string" && body.unarchiveMediaId.trim()) {
        unarchiveAutoDmMedia(OUT_ROOT, body.unarchiveMediaId.trim());
      }
      await syncAutoDmToCloud();
      const payload = await autoDmPayload();
      broadcast("autodm", payload);
      return sendJson(res, 200, payload);
    }

    if (route === "POST /api/autodm/run") {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const report = await runAutoDmCycle({
        dryRun: body.dryRun === true,
        onlyMediaId: typeof body.mediaId === "string" && body.mediaId.trim() ? body.mediaId.trim() : undefined,
      });
      if (!report.dryRun && (report.sent > 0 || report.failed > 0)) {
        void syncAutoDmToCloud();
      }
      const payload = await autoDmPayload();
      broadcast("autodm", payload);
      return sendJson(res, 200, { report, ...payload });
    }

    if (route === "GET /api/chat") {
      return sendJson(res, 200, { messages: loadChat(), busy: chatBusy, pipeline: activePipeline });
    }

    if (route === "POST /api/chat/reset") {
      chatMessages = [];
      saveChat();
      broadcast("chat", { messages: chatMessages, busy: chatBusy, pipeline: activePipeline });
      return sendJson(res, 200, { messages: chatMessages, pipeline: activePipeline });
    }

    if (route === "POST /api/chat") {
      const body = await readJson(req);
      const text = typeof body.message === "string" ? body.message.trim() : "";
      if (!text) return sendJson(res, 400, { error: "Type a message or paste an ASIN / account list" });
      return sendJson(res, 200, await executeChatTurnText(text));
    }

    if (route === "GET /api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      for (const line of logBuffer) res.write(sse("log", line));
      res.write(sse("state", snapshotState()));
      res.write(
        sse("publishJobs", {
          publishConcurrency: maxPublishConcurrency,
          activeCount: publishJobs.filter((j) => j.phase === "running").length,
          queuedCount: publishJobs.filter((j) => j.phase === "queued").length,
          jobs: publishJobs.map(toPublicPublishJob),
        }),
      );
      res.write(sse("chat", { messages: loadChat(), busy: chatBusy, pipeline: activePipeline }));
      clients.add(res);

      const keepAlive = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          clients.delete(res);
        }
      }, 25_000);

      req.on("close", () => {
        clearInterval(keepAlive);
        clients.delete(res);
      });
      return;
    }

    sendJson(res, 404, { error: `No route for ${route}` });
  } catch (err) {
    sendJson(res, err instanceof HttpError ? err.status : 500, { error: (err as Error).message });
  }
});

const isMainModule = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolvedEntry = path.resolve(entry);
  const resolvedSelf = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32"
    ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
    : resolvedEntry === resolvedSelf;
})();

if (isMainModule) {
  server.listen(PORT, LISTEN_HOST, () => {
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : PORT;
    currentPort = actualPort;
    const lanUrls = getLanUrls(actualPort);
    console.log(`\nContent Studio running at http://${HOST}:${actualPort}`);
    if (lanUrls[0]) console.log(`Mobile LAN URL: ${lanUrls[0]}`);
    console.log(`Results folder: ${OUT_ROOT}`);
    console.log("Press Ctrl+C to stop.\n");

    void pruneMediaCacheIfEnabled().catch(() => {});

    const hasCloudSync = Boolean((process.env.CLOUDFLARE_WORKER_URL ?? "").trim() && (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim());
    if ((process.env.META_ACCESS_TOKEN ?? "").trim() && (process.env.CLOUDFLARE_WORKER_URL ?? "").trim()) {
      setTimeout(() => {
        void autoDmPayload(true).then(() => syncAutoDmToCloud()).catch(() => {});
      }, 2500).unref();
    }

    const publicUrlOverride =
      (process.env.CLOUD_PUBLIC_URL || process.env.PUBLIC_STUDIO_URL || "").trim().replace(/\/+$/, "") || undefined;
    const tunnelDisabled = process.env.DISABLE_TUNNEL === "1" || process.env.INSTAFORGE_AUTO_TUNNEL === "0";
    if (publicUrlOverride && tunnelDisabled) {
      currentTunnelUrl = publicUrlOverride;
    }

    if (hasCloudSync) {
      const namedTunnelToken = (process.env.CLOUDFLARED_TUNNEL_TOKEN ?? "").trim() || undefined;
      if (!tunnelDisabled) {
        tunnelHandle = startCloudflareTunnel(actualPort, {
          publicUrl: publicUrlOverride,
          tunnelToken: namedTunnelToken,
          onUrl: (tunnelUrl) => {
            currentTunnelUrl = tunnelUrl;
            void syncMobileEndpointToCloud(true);
          },
          onLog: (level, text) => log(level, text),
        });
      } else if (publicUrlOverride) {
        currentTunnelUrl = publicUrlOverride;
      }
      void syncMobileEndpointToCloud(true);
      setInterval(() => void syncMobileEndpointToCloud(true), 45_000).unref();
      setInterval(() => void pollCloudBridgeOnce(), 3_500).unref();
    }
  });

  const handleShutdown = () => {
    tunnelHandle?.stop();
    void syncMobileEndpointToCloud(false).finally(() => process.exit(0));
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Port ${PORT} is already in use. Close the other process or run: PORT=4174 bun run ui`);
    } else {
      console.error(err.message);
    }
    process.exit(1);
  });
}
