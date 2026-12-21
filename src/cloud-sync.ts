/**
 * One-command PC -> Cloudflare Cloud Studio sync.
 *
 * Exports local state to Cloudflare Workers KV so the PC can be shut off
 * completely (Zero-PC mode):
 *   1. Pixii account pool + emails/passwords + portable `session.json`
 *   2. Connected Instagram Graph accounts & active selection
 *   3. Generated `out/` Carousels (JPEG) & Reels uploaded to permanent HTTPS
 *      hosts (`catbox.moe` via publicUrl permanent mode)
 *
 * Run via: `bun run cloud:sync`
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extendContextCookies25Years,
  hasSavedSession,
  loadPool,
  resolveProfileDir,
} from "./accounts";
import { mapWithConcurrency } from "./instagram";
import { publicMediaAsset, toJpeg } from "./mediahost";
import type { IgBrandProfile } from "./branding";
import type { GDriveConfig } from "./gdrive";
import { launch } from "./run";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_ROOT = path.join(ROOT, "out");
const IG_ACCOUNTS_FILE = path.join(ROOT, "ig-accounts.local.json");
const TIMING_RECORDS_FILE = path.join(OUT_ROOT, ".timing-records.json");

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".webm"]);

export type SyncedMediaItem = {
  name: string;
  label: string;
  url: string;
  size: number;
  kind: "image" | "video" | "other";
  driveFileId?: string;
  driveViewUrl?: string;
  driveUrl?: string;
};

export type SyncedRunRecord = {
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
  carousels: SyncedMediaItem[];
  reels: SyncedMediaItem[];
  published: Array<{
    publishedAt: string;
    mode: "carousel" | "reel";
    username: string;
    igUserId?: string;
    mediaId: string;
    permalink: string | null;
    caption: string;
  }>;
};

type SyncedIgAccount = {
  igUserId: string;
  username: string;
  token: string;
  loginType: "facebook" | "instagram";
  addedAt: string;
  brandProfile?: Partial<IgBrandProfile> | null;
};

function readDotEnvFallback(): void {
  const envPath = path.join(ROOT, ".env");
  if (!existsSync(envPath)) return;
  try {
    const raw = readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#")) continue;
      const eq = clean.indexOf("=");
      if (eq <= 0) continue;
      const key = clean.slice(0, eq).trim();
      let val = clean.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  } catch {
    // ignore
  }
}

export function readSessionJson(profileDir: string): unknown | undefined {
  const sessionPath = path.join(profileDir, "session.json");
  if (!existsSync(sessionPath)) return undefined;
  try {
    if (statSync(sessionPath).size < 10) return undefined;
    return JSON.parse(readFileSync(sessionPath, "utf8"));
  } catch {
    return undefined;
  }
}

async function collectFilesInDir(baseDir: string, subdir: "carousels" | "reels"): Promise<string[]> {
  const dir = path.join(baseDir, subdir);
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => {
      if (!e.isFile() || /\.ig\.jpg$/i.test(e.name)) return false;
      const ext = path.extname(e.name).toLowerCase();
      return subdir === "reels" ? VIDEO_EXT.has(ext) : IMAGE_EXT.has(ext);
    })
    .map((e) => `${subdir}/${e.name}`)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

type LocalRunCandidate = {
  id: string;
  asin: string;
  generationId: string;
  dir: string;
  item: string | null;
  savedAt: string;
  targetIgUserId: string | null;
  targetUsername: string | null;
  brandName: string | null;
  watermarkApplied: boolean;
  watermarkedFor: string | null;
  carouselFiles: string[];
  reelFiles: string[];
  published: SyncedRunRecord["published"];
};

async function readLocalRunCandidate(
  dir: string,
  id: string,
  fallbackAsin?: string,
  fallbackGenId?: string,
): Promise<LocalRunCandidate | null> {
  let meta: Record<string, any> = {};
  try {
    meta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as Record<string, any>;
  } catch {
    // ignore missing meta.json
  }

  const carouselFiles = await collectFilesInDir(dir, "carousels");
  const reelFiles = await collectFilesInDir(dir, "reels");

  // Also include flat media files directly under dir (legacy layout)
  const topFiles = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const f of topFiles) {
    if (!f.isFile()) continue;
    if (f.name === "meta.json" || f.name === "published.json" || f.name === "debug.png" || /\.ig\.jpg$/i.test(f.name)) {
      continue;
    }
    const ext = path.extname(f.name).toLowerCase();
    if (IMAGE_EXT.has(ext)) carouselFiles.push(f.name);
    else if (VIDEO_EXT.has(ext)) reelFiles.push(f.name);
  }

  if (carouselFiles.length === 0 && reelFiles.length === 0) return null;

  let published: SyncedRunRecord["published"] = [];
  try {
    const rawPub = JSON.parse(await readFile(path.join(dir, "published.json"), "utf8"));
    if (Array.isArray(rawPub)) published = rawPub;
  } catch {
    // ignore
  }

  const rawAsin =
    typeof meta.asin === "string" && meta.asin.trim()
      ? meta.asin.trim()
      : typeof meta.input === "string" && meta.input.trim()
        ? meta.input.trim()
        : fallbackAsin || path.basename(dir);
  const asin = rawAsin.toUpperCase();
  const generationId =
    typeof meta.generationId === "string" && meta.generationId.trim()
      ? meta.generationId.trim()
      : fallbackGenId || path.basename(dir);

  const dirStat = await stat(dir).catch(() => null);
  const savedAt =
    typeof meta.savedAt === "string" && meta.savedAt.trim()
      ? meta.savedAt
      : dirStat
        ? new Date(dirStat.mtimeMs).toISOString()
        : new Date().toISOString();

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
    dir,
    item: typeof meta.input === "string" && meta.input.trim() ? meta.input.trim() : asin,
    savedAt,
    targetIgUserId,
    targetUsername,
    brandName: typeof meta.brandName === "string" && meta.brandName.trim() ? meta.brandName.trim() : null,
    watermarkApplied: meta.watermarkApplied === true,
    watermarkedFor: typeof meta.watermarkedFor === "string" && meta.watermarkedFor.trim() ? meta.watermarkedFor.trim() : null,
    carouselFiles,
    reelFiles,
    published,
  };
}

async function scanLocalRunCandidates(maxRuns: number): Promise<LocalRunCandidate[]> {
  if (!existsSync(OUT_ROOT)) return [];
  const entries = await readdir(OUT_ROOT, { withFileTypes: true }).catch(() => []);
  const out: LocalRunCandidate[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "scrape" || entry.name.startsWith(".")) continue;
    const topDir = path.join(OUT_ROOT, entry.name);
    const children = await readdir(topDir, { withFileTypes: true }).catch(() => []);
    const subDirs = children.filter((c) => c.isDirectory() && !c.name.startsWith(".") && c.name !== "carousels" && c.name !== "reels");
    const hasTopMedia = children.some(
      (c) => (c.isDirectory() && (c.name === "carousels" || c.name === "reels")) || (c.isFile() && IMAGE_EXT.has(path.extname(c.name).toLowerCase())),
    );

    if (subDirs.length > 0 && !hasTopMedia) {
      for (const sub of subDirs) {
        const cand = await readLocalRunCandidate(path.join(topDir, sub.name), `${entry.name}/${sub.name}`, entry.name, sub.name);
        if (cand) out.push(cand);
      }
    } else {
      const cand = await readLocalRunCandidate(topDir, entry.name);
      if (cand) out.push(cand);
    }
  }

  return out
    .sort((a, b) => `${b.savedAt}|${b.generationId}`.localeCompare(`${a.savedAt}|${a.generationId}`))
    .slice(0, maxRuns);
}

function loadLocalIgAccounts(): { activeIgUserId: string | null; accounts: SyncedIgAccount[] } {
  const accounts: SyncedIgAccount[] = [];
  let activeIgUserId: string | null = null;
  if (existsSync(IG_ACCOUNTS_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(IG_ACCOUNTS_FILE, "utf8")) as {
        activeIgUserId?: string | null;
        accounts?: SyncedIgAccount[];
      };
      if (Array.isArray(raw.accounts)) {
        for (const a of raw.accounts) {
          if (a?.igUserId && a?.token) accounts.push(a);
        }
      }
      if (typeof raw.activeIgUserId === "string") activeIgUserId = raw.activeIgUserId;
    } catch {
      // ignore parse failure
    }
  }

  const envToken = (process.env.META_ACCESS_TOKEN ?? "").trim();
  const envIgId = (process.env.META_IG_USER_ID ?? "").trim();
  if (envToken && envIgId && !accounts.some((a) => a.igUserId === envIgId)) {
    accounts.unshift({
      igUserId: envIgId,
      username: (process.env.IG_BRAND || "aurnecom").replace(/^@+/, ""),
      token: envToken,
      loginType: envToken.startsWith("IG") ? "instagram" : "facebook",
      addedAt: new Date().toISOString(),
    });
  }
  if (!activeIgUserId && accounts[0]) activeIgUserId = accounts[0].igUserId;
  return { activeIgUserId, accounts };
}

export async function buildCloudRunRecord(
  candidate: LocalRunCandidate,
  maxCarousels = 6,
  maxReels = 3,
  gdrive?: Partial<GDriveConfig> | null,
): Promise<SyncedRunRecord> {
  const carousels: SyncedMediaItem[] = [];
  const reels: SyncedMediaItem[] = [];

  const imgList = candidate.carouselFiles.slice(0, maxCarousels);
  await mapWithConcurrency(imgList, 2, async (rel) => {
    const full = path.join(candidate.dir, rel);
    const jpeg = await toJpeg(full).catch(() => full);
    const asset = await publicMediaAsset(jpeg, candidate.id, OUT_ROOT, { permanent: true, gdrive, verify: true });
    const size = (await stat(full).catch(() => ({ size: 0 }))).size;
    carousels.push({
      name: rel,
      label: path.basename(rel),
      url: asset.url,
      size,
      kind: "image",
      ...(asset.driveFileId ? { driveFileId: asset.driveFileId, driveViewUrl: asset.driveViewUrl, driveUrl: asset.driveUrl } : {}),
    });
  });

  const vidList = candidate.reelFiles.slice(0, maxReels);
  await mapWithConcurrency(vidList, 2, async (rel) => {
    const full = path.join(candidate.dir, rel);
    const asset = await publicMediaAsset(full, candidate.id, OUT_ROOT, { permanent: true, gdrive, verify: true });
    const size = (await stat(full).catch(() => ({ size: 0 }))).size;
    reels.push({
      name: rel,
      label: path.basename(rel),
      url: asset.url,
      size,
      kind: "video",
      ...(asset.driveFileId ? { driveFileId: asset.driveFileId, driveViewUrl: asset.driveViewUrl, driveUrl: asset.driveUrl } : {}),
    });
  });

  carousels.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  reels.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return {
    id: candidate.id,
    asin: candidate.asin,
    generationId: candidate.generationId,
    item: candidate.item,
    savedAt: candidate.savedAt,
    targetIgUserId: candidate.targetIgUserId,
    targetUsername: candidate.targetUsername,
    brandName: candidate.brandName,
    watermarkApplied: candidate.watermarkApplied,
    watermarkedFor: candidate.watermarkedFor,
    carousels,
    reels,
    published: candidate.published,
  };
}

export async function syncLocalStateToCloud(options: {
  extractSessions?: boolean;
  maxRuns?: number;
  silent?: boolean;
} = {}): Promise<{ ok: boolean; syncedRuns: number; pixiiCount: number; sessionCount: number; igCount: number }> {
  readDotEnvFallback();
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
  const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!workerUrl || !adminKey) {
    throw new Error("CLOUDFLARE_WORKER_URL and CLOUDFLARE_WORKER_ADMIN_KEY must be set in .env");
  }

  const log = (...args: unknown[]) => {
    if (!options.silent) console.log(...args);
  };

  // 1. Export Pixii pool (+ extract portable session.json from SQLite Chrome profiles when missing)
  const pool = loadPool();
  const syncedAccounts = [];
  let sessionCount = 0;

  for (const acc of pool.accounts) {
    const dir = resolveProfileDir(acc);
    let sessionJson = readSessionJson(dir);
    if (!sessionJson && options.extractSessions !== false && hasSavedSession(acc)) {
      try {
        log(`  · extracting portable session.json for ${acc.email || acc.label}…`);
        const ctx = await launch(false, 1280, 800, dir);
        await extendContextCookies25Years(ctx, dir);
        await ctx.close();
        sessionJson = readSessionJson(dir);
      } catch (err) {
        log(`  ! skipped browser extract for ${acc.label}: ${(err as Error).message}`);
      }
    }
    const hasSess = Boolean(sessionJson) || hasSavedSession(acc);
    if (sessionJson) sessionCount++;
    syncedAccounts.push({
      id: acc.id,
      label: acc.label,
      email: acc.email,
      ...(acc.password ? { password: acc.password } : {}),
      enabled: acc.enabled,
      status: acc.status,
      generations: acc.generations,
      lastUsedAt: acc.lastUsedAt,
      lastError: acc.lastError,
      sessionExists: hasSess,
      ...(sessionJson ? { sessionJson } : {}),
    });
  }

  // 2. IG Accounts
  const igAccounts = loadLocalIgAccounts();

  let remoteGDrive: Partial<GDriveConfig> | null = null;
  try {
    const bRes = await fetch(`${workerUrl}/api/cloud/runner-bundle`, {
      headers: { authorization: `Bearer ${adminKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (bRes.ok) {
      const bundleJson = (await bRes.json()) as { gdrive?: Partial<GDriveConfig> | null };
      if (bundleJson?.gdrive) remoteGDrive = bundleJson.gdrive;
    }
  } catch {
    // ignore runner-bundle lookup failures during local sync
  }

  let timingRecords: Array<Record<string, unknown>> = [];
  if (existsSync(TIMING_RECORDS_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(TIMING_RECORDS_FILE, "utf8"));
      if (Array.isArray(parsed)) timingRecords = parsed;
    } catch {
      // ignore invalid timing cache
    }
  }

  // 3. Out/ gallery runs uploaded permanently (plus Google Drive if configured)
  const candidates = await scanLocalRunCandidates(options.maxRuns ?? 15);
  const runs: SyncedRunRecord[] = [];
  for (const cand of candidates) {
    try {
      log(`  · uploading/caching permanent media for ${cand.asin} (${cand.carouselFiles.length} img, ${cand.reelFiles.length} vid)…`);
      runs.push(await buildCloudRunRecord(cand, 6, 3, remoteGDrive));
    } catch (err) {
      log(`  ! media sync skipped for ${cand.id}: ${(err as Error).message}`);
    }
  }

  let appVersion: Record<string, unknown> | undefined;
  try {
    const mvPath = path.join(ROOT, "mobile-version.json");
    if (existsSync(mvPath)) {
      appVersion = JSON.parse(readFileSync(mvPath, "utf8")) as Record<string, unknown>;
    }
  } catch {
    // ignore
  }

  // 4. Push everything cleanly to Cloudflare KV
  const res = await fetch(`${workerUrl}/api/cloud/sync-state`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${adminKey}`,
    },
    body: JSON.stringify({
      runs,
      ...(timingRecords.length > 0 ? { timingRecords } : {}),
      pixiiPool: {
        rotateAfterNewGeneration: pool.rotateAfterNewGeneration,
        cursor: pool.cursor,
        accounts: syncedAccounts,
      },
      igAccounts,
      ...(appVersion ? { appVersion } : {}),
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Cloud sync failed (${res.status}): ${errText.slice(0, 200)}`);
  }

  const out = (await res.json().catch(() => ({}))) as { ok?: boolean; syncedRuns?: number };
  return {
    ok: Boolean(out.ok ?? true),
    syncedRuns: out.syncedRuns ?? runs.length,
    pixiiCount: syncedAccounts.length,
    sessionCount,
    igCount: igAccounts.accounts.length,
  };
}

const isCliEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCliEntry) {
  const skipBrowser = process.argv.includes("--no-extract-sessions");
  const maxIdx = process.argv.indexOf("--max-runs");
  const maxRuns = maxIdx >= 0 ? Math.max(1, Number(process.argv[maxIdx + 1]) || 15) : 15;
  console.log("Syncing Aureon Studio local state -> Cloudflare Cloud Studio…");
  syncLocalStateToCloud({ extractSessions: !skipBrowser, maxRuns, silent: false })
    .then((r) => {
      console.log(
        `Sync complete: ${r.syncedRuns} gallery run(s), ${r.pixiiCount} Pixii account(s) (${r.sessionCount} with portable session.json), ${r.igCount} Instagram account(s).`,
      );
    })
    .catch((err) => {
      console.error("Cloud sync failed:", (err as Error).message);
      process.exitCode = 1;
    });
}
