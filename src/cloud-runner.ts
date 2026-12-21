/**
 * GitHub Actions Cloud Runner for Zero-PC ASIN Generation.
 *
 * Triggered automatically via `workflow_dispatch` from the Cloudflare Worker
 * (`POST /api/cloud/generate`), runs headless Chromium on Ubuntu (7 GB RAM)
 * with Playwright + Hindi Reels + permanent `catbox.moe` uploads, streaming
 * real-time step updates and finished gallery runs back to Cloudflare KV.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extendContextCookies25Years,
  loadPool,
  pickAccount,
  recordAccountUsage,
  resolveProfileDir,
  savePool,
  type PixiiAccount,
} from "./accounts";
import { amazonDomain, scrapeAsin } from "./amazon";
import { normalizeBrandProfile, type IgBrandProfile } from "./branding";
import { readSessionJson, type SyncedMediaItem, type SyncedRunRecord } from "./cloud-sync";
import { loadConfig } from "./config";
import { mapWithConcurrency } from "./instagram";
import { publicMediaAsset, toJpeg } from "./mediahost";
import type { GDriveConfig } from "./gdrive";
import { generateOne, launch, type ProgressEvent } from "./run";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_ROOT = path.join(ROOT, "out");

type CloudJobStep = { id: string; label: string; state: "pending" | "active" | "done" | "skipped" };

type RunnerBundle = {
  gdrive?: Partial<GDriveConfig> | null;
  igAccounts?: {
    activeIgUserId?: string | null;
    accounts?: Array<{
      igUserId: string;
      username: string;
      brandProfile?: Partial<IgBrandProfile> | null;
    }>;
  };
  pixiiPool?: {
    rotateAfterNewGeneration?: boolean;
    cursor?: number;
    accounts?: Array<{
      id: string;
      label: string;
      email: string;
      password?: string;
      enabled: boolean;
      status: string;
      generations: number;
      lastUsedAt: string | null;
      lastError: string | null;
      sessionExists?: boolean;
      sessionJson?: unknown;
    }>;
  };
};

function makeInitialSteps(): CloudJobStep[] {
  return [
    { id: "boot", label: "Launch Cloud Runner & Chromium", state: "active" },
    { id: "login", label: "Sign in to Pixii", state: "pending" },
    { id: "setup", label: "Configure Amazon India ASIN", state: "pending" },
    { id: "images", label: "Generate Default Listing Images", state: "pending" },
    { id: "gallery", label: "Generate 3 High-Conversion Prompt Images", state: "pending" },
    { id: "videos", label: "Render 3 Hindi DM-Link Reels", state: "pending" },
    { id: "upload", label: "Upload Images & Reels to Cloud Gallery", state: "pending" },
  ];
}

function setStep(steps: CloudJobStep[], id: string, state: CloudJobStep["state"]) {
  const s = steps.find((item) => item.id === id);
  if (s) s.state = state;
}

function workerConfig() {
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL || "").trim().replace(/\/+$/, "");
  const adminKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  if (!workerUrl || !adminKey) {
    throw new Error("CLOUDFLARE_WORKER_URL and CLOUDFLARE_WORKER_ADMIN_KEY secrets are required in GitHub Actions.");
  }
  const ghRunUrl =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null;
  return { workerUrl, adminKey, ghRunUrl };
}

async function postJobUpdate(
  cfg: ReturnType<typeof workerConfig>,
  jobId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await fetch(`${cfg.workerUrl}/api/cloud/job-update`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.adminKey}`,
      },
      body: JSON.stringify({
        jobId,
        ...(cfg.ghRunUrl ? { ghRunUrl: cfg.ghRunUrl } : {}),
        ...payload,
      }),
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    console.warn(`  ! cloud job-update warning (${jobId}): ${(err as Error).message}`);
  }
}

async function fetchRunnerBundle(cfg: ReturnType<typeof workerConfig>): Promise<RunnerBundle> {
  const res = await fetch(`${cfg.workerUrl}/api/cloud/runner-bundle`, {
    headers: { authorization: `Bearer ${cfg.adminKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch runner bundle (${res.status}): ${await res.text().catch(() => "")}`);
  }
  return (await res.json()) as RunnerBundle;
}

function hydrateLocalPoolFromBundle(bundle: RunnerBundle): Map<string, unknown> {
  const sessionMap = new Map<string, unknown>();
  const rawAccounts = bundle.pixiiPool?.accounts ?? [];
  const mapped: PixiiAccount[] = rawAccounts.map((a) => {
    const profileDir = `.browser-profiles/${a.id}`;
    const absDir = path.resolve(ROOT, profileDir);
    if (a.sessionJson) {
      sessionMap.set(a.id, a.sessionJson);
      mkdirSync(absDir, { recursive: true });
      writeFileSync(path.join(absDir, "session.json"), `${JSON.stringify(a.sessionJson, null, 2)}\n`, "utf8");
    }
    return {
      id: a.id,
      label: a.label,
      email: a.email,
      ...(a.password ? { password: a.password } : {}),
      profileDir,
      enabled: a.enabled,
      status: (a.status as PixiiAccount["status"]) || (a.sessionJson ? "ready" : "needs_login"),
      generations: Number(a.generations ?? 0),
      lastUsedAt: a.lastUsedAt ?? null,
      lastError: a.lastError ?? null,
    };
  });

  savePool({
    rotateAfterNewGeneration: bundle.pixiiPool?.rotateAfterNewGeneration ?? true,
    cursor: Number(bundle.pixiiPool?.cursor ?? 0),
    accounts: mapped,
  });
  return sessionMap;
}

async function syncBackToWorker(
  cfg: ReturnType<typeof workerConfig>,
  runs: SyncedRunRecord[],
  sessionMap: Map<string, unknown>,
): Promise<void> {
  const pool = loadPool();
  const accounts = pool.accounts.map((a) => {
    const dir = resolveProfileDir(a);
    const updatedSess = readSessionJson(dir) ?? sessionMap.get(a.id);
    if (updatedSess) sessionMap.set(a.id, updatedSess);
    return {
      id: a.id,
      label: a.label,
      email: a.email,
      ...(a.password ? { password: a.password } : {}),
      enabled: a.enabled,
      status: a.status,
      generations: a.generations,
      lastUsedAt: a.lastUsedAt,
      lastError: a.lastError,
      sessionExists: Boolean(updatedSess) || a.status === "ready",
      ...(updatedSess ? { sessionJson: updatedSess } : {}),
    };
  });

  const res = await fetch(`${cfg.workerUrl}/api/cloud/sync-state`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.adminKey}`,
    },
    body: JSON.stringify({
      runs,
      pixiiPool: {
        rotateAfterNewGeneration: pool.rotateAfterNewGeneration,
        cursor: pool.cursor,
        accounts,
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    console.warn(`  ! sync-state warning (${res.status}): ${await res.text().catch(() => "")}`);
  }
}

async function uploadGeneratedRun(
  asin: string,
  itemTitle: string,
  generationId: string,
  dir: string,
  carousels: string[],
  reels: string[],
  gdrive?: Partial<GDriveConfig> | null,
  brandingMeta?: {
    targetIgUserId?: string | null;
    targetUsername?: string | null;
    brandName?: string | null;
    watermarkApplied?: boolean;
    watermarkedFor?: string | null;
  },
): Promise<SyncedRunRecord> {
  const runId = `${asin}/${generationId}`;
  const outCarousels: SyncedMediaItem[] = [];
  const outReels: SyncedMediaItem[] = [];

  await mapWithConcurrency(carousels, 2, async (rel) => {
    const full = path.join(dir, rel);
    const jpeg = await toJpeg(full).catch(() => full);
    const asset = await publicMediaAsset(jpeg, runId, OUT_ROOT, { permanent: true, gdrive, verify: true });
    const size = (await stat(full).catch(() => ({ size: 0 }))).size;
    outCarousels.push({
      name: rel,
      label: path.basename(rel),
      url: asset.url,
      size,
      kind: "image",
      ...(asset.driveFileId ? { driveFileId: asset.driveFileId, driveViewUrl: asset.driveViewUrl, driveUrl: asset.driveUrl } : {}),
    });
  });

  await mapWithConcurrency(reels, 2, async (rel) => {
    const full = path.join(dir, rel);
    const asset = await publicMediaAsset(full, runId, OUT_ROOT, { permanent: true, gdrive, verify: true });
    const size = (await stat(full).catch(() => ({ size: 0 }))).size;
    outReels.push({
      name: rel,
      label: path.basename(rel),
      url: asset.url,
      size,
      kind: "video",
      ...(asset.driveFileId ? { driveFileId: asset.driveFileId, driveViewUrl: asset.driveViewUrl, driveUrl: asset.driveUrl } : {}),
    });
  });

  outCarousels.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  outReels.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return {
    id: runId,
    asin,
    generationId,
    item: itemTitle,
    savedAt: new Date().toISOString(),
    targetIgUserId: brandingMeta?.targetIgUserId ?? null,
    targetUsername: brandingMeta?.targetUsername ?? null,
    brandName: brandingMeta?.brandName ?? null,
    watermarkApplied: brandingMeta?.watermarkApplied === true,
    watermarkedFor: brandingMeta?.watermarkedFor ?? null,
    carousels: outCarousels,
    reels: outReels,
    published: [],
  };
}

async function main() {
  const wCfg = workerConfig();
  const asins = (process.env.ASINS || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const jobIds = (process.env.GITHUB_JOB_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const country = (process.env.COUNTRY || "IN").trim().toUpperCase() || "IN";
  const prompt = (process.env.PROMPT || "").trim();

  if (asins.length === 0) {
    throw new Error("ASINS input is empty.");
  }

  console.log(`Cloud Runner started for ${asins.length} ASIN(s): ${asins.join(", ")}`);
  const initialBootSteps = makeInitialSteps();
  await Promise.all(
    jobIds.map((id) =>
      postJobUpdate(wCfg, id, {
        phase: "running",
        note: "Cloud Runner active — loading Pixii pool & settings…",
        steps: initialBootSteps,
      }),
    ),
  );

  const bundle = await fetchRunnerBundle(wCfg);
  const sessionMap = hydrateLocalPoolFromBundle(bundle);

  const reqTargetIgId = (process.env.TARGET_IG_USER_ID || "").trim();
  const reqTargetUsername = (process.env.TARGET_USERNAME || "").trim().replace(/^@+/, "");
  const bundleAccounts = bundle.igAccounts?.accounts ?? [];
  const matchedIg =
    (reqTargetIgId ? bundleAccounts.find((a) => a.igUserId === reqTargetIgId) : undefined) ??
    (reqTargetUsername ? bundleAccounts.find((a) => a.username.toLowerCase() === reqTargetUsername.toLowerCase()) : undefined) ??
    (!reqTargetIgId && !reqTargetUsername && bundle.igAccounts?.activeIgUserId
      ? bundleAccounts.find((a) => a.igUserId === bundle.igAccounts?.activeIgUserId)
      : undefined) ??
    (!reqTargetIgId && !reqTargetUsername ? bundleAccounts[0] : undefined);

  const targetIgUserId = matchedIg?.igUserId || reqTargetIgId || null;
  const targetUsername = matchedIg?.username || reqTargetUsername || null;
  const targetBrandProfile =
    targetIgUserId || targetUsername || matchedIg?.brandProfile
      ? normalizeBrandProfile(matchedIg?.brandProfile, targetUsername)
      : null;

  if (targetUsername) {
    console.log(
      `  · target page: @${targetUsername}${targetBrandProfile?.watermarkEnabled ? ` (watermark "${targetBrandProfile.watermarkText}")` : ""}`,
    );
  }

  const siteCfg = loadConfig();
  if (/^[A-Z]{2}$/.test(country)) siteCfg.country = country;

  let anyFailed = false;
  for (let idx = 0; idx < asins.length; idx++) {
    const asin = asins[idx];
    const jobId = jobIds[idx] || `gh_${Date.now().toString(36)}_${idx}`;
    const steps = makeInitialSteps();
    const triedIds = new Set<string>();
    let done = false;

    console.log(`\n=== [${idx + 1}/${asins.length}] Generating ${asin} (job ${jobId}) ===`);
    await postJobUpdate(wCfg, jobId, {
      phase: "running",
      note: `Fetching Amazon product details for ${asin}…`,
      steps,
    });

    // Reuse cached out/scrape/<ASIN>.json first; only scrape Apify once when missing.
    const scraped = await scrapeAsin(asin, (m) => console.log(`  · ${m}`), siteCfg.country).catch(() => null);
    const productTitle = scraped?.summary?.title?.trim() || asin;

    setStep(steps, "boot", "done");
    setStep(steps, "login", "active");
    await postJobUpdate(wCfg, jobId, {
      phase: "running",
      note: `Launching Chromium & signing in to Pixii for ${asin}…`,
      steps,
    });

    const totalAccounts = Math.max(1, loadPool().accounts.length);
    let lastError = "Generation failed";

    for (let attempt = 0; attempt < totalAccounts && !done; attempt++) {
      const currentPool = loadPool();
      const account = pickAccount(currentPool, triedIds);
      const hasPoolAccounts = currentPool.accounts.length > 0;
      if (hasPoolAccounts && !account) {
        lastError = "No runnable Pixii accounts left in Cloud Pool (all used or disabled).";
        break;
      }

      if (account) triedIds.add(account.id);
      const profileDir = account ? resolveProfileDir(account) : path.resolve(ROOT, ".browser-profile");
      const accLabel = account ? account.label || account.email : "Cloud Default";

      await postJobUpdate(wCfg, jobId, {
        phase: "running",
        accountLabel: accLabel,
        note: `Using ${accLabel} on Ubuntu runner…`,
        steps,
      });

      let lastPushAt = 0;
      const onProgress = (ev: ProgressEvent) => {
        let changed = false;
        if (ev.kind === "step") {
          if (ev.step === "open") {
            setStep(steps, "login", "active");
            changed = true;
          } else if (ev.step === "images") {
            setStep(steps, "login", "done");
            setStep(steps, "setup", "done");
            setStep(steps, "images", "active");
            changed = true;
          } else if (ev.step.startsWith("gallery")) {
            setStep(steps, "images", "done");
            setStep(steps, "gallery", "active");
            changed = true;
          } else if (ev.step === "videos" || ev.step.startsWith("video")) {
            setStep(steps, "images", "done");
            setStep(steps, "gallery", "done");
            setStep(steps, "videos", "active");
            changed = true;
          } else if (ev.step === "save") {
            setStep(steps, "gallery", "done");
            setStep(steps, "videos", "done");
            setStep(steps, "upload", "active");
            changed = true;
          }
        } else if (ev.kind === "finish") {
          if (ev.step === "open") {
            setStep(steps, "login", "done");
            setStep(steps, "setup", "active");
            changed = true;
          } else if (ev.step === "images") {
            setStep(steps, "images", "done");
            setStep(steps, "gallery", "active");
            changed = true;
          } else if (ev.step === "videos" || ev.step.startsWith("video")) {
            setStep(steps, "gallery", "done");
            setStep(steps, "videos", "done");
            changed = true;
          } else if (ev.step === "save") {
            setStep(steps, "gallery", "done");
            setStep(steps, "videos", "done");
            changed = true;
          }
        }

        const now = Date.now();
        if (changed || (ev.detail && now - lastPushAt > 3000)) {
          lastPushAt = now;
          void postJobUpdate(wCfg, jobId, {
            phase: "running",
            accountLabel: accLabel,
            ...(ev.detail ? { note: ev.detail } : {}),
            steps: steps.map((s) => ({ ...s })),
          });
        }
      };

      let context: Awaited<ReturnType<typeof launch>> | null = null;
      try {
        context = await launch(false, 1440, 900, profileDir);
        const galleryPrompt = (process.env.GALLERY_PROMPT || "").trim();
        const galleryCountRaw = process.env.GALLERY_COUNT ? Number(process.env.GALLERY_COUNT) : undefined;
        const videoFormatsRaw = (process.env.VIDEO_FORMATS || "").trim();
        const videoFormats =
          /^(?:none|skip|off|0)$/i.test(videoFormatsRaw)
            ? []
            : videoFormatsRaw
              ? videoFormatsRaw.split(",").map((s) => s.trim()).filter(Boolean)
              : undefined;
        const videoPrompt = (process.env.VIDEO_PROMPT || "").trim();
        const result = await generateOne(context, siteCfg, asin, OUT_ROOT, false, prompt, onProgress, account, {
          ...(galleryPrompt ? { galleryPrompt } : {}),
          ...(typeof galleryCountRaw === "number" && Number.isFinite(galleryCountRaw) ? { galleryImageCount: galleryCountRaw } : {}),
          ...(videoFormats !== undefined ? { videoFormats } : {}),
          ...(videoPrompt ? { videoPrompt } : {}),
          targetIgUserId,
          targetUsername,
          brandProfile: targetBrandProfile,
        });
        await extendContextCookies25Years(context, profileDir);
        await context.close();
        context = null;

        setStep(steps, "gallery", "done");
        setStep(steps, "videos", "done");
        setStep(steps, "upload", "active");
        await postJobUpdate(wCfg, jobId, {
          phase: "running",
          accountLabel: accLabel,
          note: `Uploading ${result.carousels.length} carousel(s) & ${result.reels.length} reel(s) to Cloud Gallery…`,
          steps,
        });

        const runRecord = await uploadGeneratedRun(
          result.asin,
          productTitle,
          result.generationId,
          result.dir,
          result.carousels,
          result.reels,
          bundle.gdrive,
          {
            targetIgUserId: result.targetIgUserId ?? targetIgUserId,
            targetUsername: result.targetUsername ?? targetUsername,
            brandName: result.brandName ?? targetBrandProfile?.brandName ?? null,
            watermarkApplied: result.watermarkApplied === true,
            watermarkedFor: result.watermarkedFor ?? null,
          },
        );

        if (account) {
          recordAccountUsage(account.id, result.didGenerate, null, triedIds);
        }

        await syncBackToWorker(wCfg, [runRecord], sessionMap);

        for (const s of steps) s.state = "done";
        await postJobUpdate(wCfg, jobId, {
          phase: "done",
          accountLabel: accLabel,
          runId: runRecord.id,
          fileCount: runRecord.carousels.length + runRecord.reels.length,
          note: `Ready in Cloud Gallery (${runRecord.carousels.length} posts, ${runRecord.reels.length} reels)`,
          steps,
          finishedAt: new Date().toISOString(),
        });
        console.log(`  ✓ ${asin} complete -> ${runRecord.id}`);
        done = true;
      } catch (err) {
        if (context) {
          await context.close().catch(() => {});
          context = null;
        }
        lastError = (err as Error).message || String(err);
        console.error(`  ! Attempt failed (${accLabel}): ${lastError}`);
        if (account) {
          const usage = recordAccountUsage(account.id, false, lastError, triedIds);
          await syncBackToWorker(wCfg, [], sessionMap);
          if (usage.failover) {
            console.log("  · rotating to next Pixii account in Cloud Pool…");
            continue;
          }
        }
        break;
      }
    }

    if (!done) {
      anyFailed = true;
      await postJobUpdate(wCfg, jobId, {
        phase: "error",
        error: lastError,
        note: lastError,
        steps,
        finishedAt: new Date().toISOString(),
      });
    }
  }

  if (anyFailed) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Fatal cloud runner error:", err);
  process.exitCode = 1;
});
