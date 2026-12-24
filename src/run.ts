import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { chromium, type BrowserContext, type Locator, type Page, type Response } from "playwright";
import { hydrateContextFromSession, type PixiiAccount } from "./accounts";
import {
  applyBrandingToRunMedia,
  applyReelCtaOverlay,
  buildBrandedVideoPrompt,
  buildPixiiVisualPrompt,
  normalizeBrandProfile,
  type IgBrandProfile,
} from "./branding";
import {
  DEFAULT_GALLERY_PROMPT,
  DEFAULT_REEL_CTA_OVERLAY,
  DEFAULT_VIDEO_PROMPT,
  resolveGalleryPrompts,
  type SiteConfig,
} from "./config";
import { mapWithConcurrency } from "./instagram";

/** Persistent profile: log in once, every later run reuses the session. */
export const PROFILE_DIR = path.resolve(".browser-profile");

export type RunVerification = {
  complete: boolean;
  carouselsSaved: number;
  expectedCarousels: number;
  defaultCarousels?: number;
  extraCarousels?: number;
  expectedExtraImages?: number;
  reelsSaved: number;
  expectedReels: number;
  missingCarousels: number;
  missingReels: number;
  failedDownloads: number;
  recoverableUrls: number;
  reasons: string[];
};

export type RunResult = {
  dir: string;
  asin: string;
  generationId: string;
  carousels: string[];
  defaultImages: string[];
  extraImages: string[];
  galleryPromptUsed?: string | null;
  newExtraImages: number;
  reels: string[];
  files: string[];
  mediaUrls: string[];
  reused: boolean;
  newVideos: number;
  didGenerate: boolean;
  creditExhausted?: boolean;
  galleryCreditExhausted?: boolean;
  videoCreditExhausted?: boolean;
  postSaveRetries?: number;
  verification: RunVerification;
  targetIgUserId?: string | null;
  targetUsername?: string | null;
  brandName?: string | null;
  watermarkApplied?: boolean;
  watermarkedFor?: string | null;
  reelCtaOverlayApplied?: boolean;
  reelCtaOverlayText?: string | null;
};

/** Step updates the UI turns into the progress list. */
export type ProgressEvent =
  | { kind: "step"; step: string; detail?: string }
  | { kind: "finish"; step: string; detail?: string }
  | { kind: "skip"; step: string; detail?: string }
  | { kind: "note"; detail: string };

export type ProgressFn = (event: ProgressEvent) => void;

export async function launch(visible: boolean, width = 1440, height = 900, profileDir = PROFILE_DIR) {
  const noDisplayServer = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const headless = !visible || noDisplayServer || process.env.HEADLESS === "1";
  const linuxArgs =
    process.platform === "linux" ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] : [];
  const ctx = await chromium.launchPersistentContext(profileDir, {
    headless,
    acceptDownloads: true,
    viewport: { width, height },
    args: ["--disable-blink-features=AutomationControlled", ...linuxArgs],
  });
  const currentCookies = await ctx.cookies().catch(() => []);
  if (currentCookies.length === 0) {
    await hydrateContextFromSession(ctx, profileDir);
  }
  return ctx;
}

const AUTH_FAILURE_TEXT_RE =
  /(incorrect (?:username|email|password)|user does not exist|user is not confirmed|not confirmed|password attempts exceeded|attempt limit exceeded|notauthorizedexception|usernotfoundexception|usernotconfirmedexception|limitexceededexception|invalid (?:credentials|username|email|password|login)|wrong (?:username|email|password)|(?:login|sign-?in|auth(?:entication)?) failed|account (?:is )?(?:disabled|locked|suspended)|user (?:is )?(?:disabled|locked)|too many (?:failed )?(?:attempts|requests))/i;

async function detectVisiblePixiiLoginError(page: Page): Promise<string | null> {
  const selectorGroups = [
    '[role="alert"], [data-sonner-toast], [role="status"], [aria-live="assertive"], [aria-live="polite"], .toast, [role="dialog"]',
    '[class*="error"], [class*="destructive"], .alert',
  ];
  for (const selector of selectorGroups) {
    const alerts = page.locator(selector);
    const count = await alerts.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const el = alerts.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const txt = ((await el.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
      if (txt && AUTH_FAILURE_TEXT_RE.test(txt)) {
        return txt.slice(0, 240);
      }
    }
  }
  return null;
}

async function extractAuthResponseError(res: Response): Promise<string | null> {
  if (res.status() < 400) return null;
  if (!/(cognito|amazonaws\.com|auth|login|sign-?in|oauth2?|token)/i.test(res.url())) return null;
  try {
    const text = await res.text().catch(() => "");
    if (!text) return null;
    const json = JSON.parse(text) as Record<string, unknown>;
    const nestedErr = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : null;
    const raw =
      (typeof json.message === "string" && json.message) ||
      (typeof json.Message === "string" && json.Message) ||
      (typeof json.error_description === "string" && json.error_description) ||
      (nestedErr && typeof nestedErr.message === "string" && nestedErr.message) ||
      (typeof json.error === "string" && json.error) ||
      (typeof json.__type === "string" && json.__type) ||
      "";
    const msg = raw.replace(/\s+/g, " ").trim().slice(0, 240);
    return msg || null;
  } catch {
    return null;
  }
}

/** Sign in to Pixii automatically if redirected to `/login` and credentials are configured. */
export async function ensurePixiiLogin(
  page: Page,
  targetUrl: string,
  account?: Pick<PixiiAccount, "id" | "label" | "email" | "password"> | null,
  readySelector?: string,
): Promise<boolean> {
  // Wait briefly for either an authenticated app UI or a client-side redirect to /login.
  const deadline = Date.now() + 8_000;
  let onLogin = false;
  while (Date.now() < deadline) {
    if (/\/login/i.test(page.url()) || (await page.locator('input[type="password"]').count()) > 0) {
      onLogin = true;
      break;
    }
    if (readySelector) {
      let ready = false;
      for (const one of candidates(readySelector)) {
        if ((await toLocator(page, one).first().count().catch(() => 0)) > 0) {
          ready = true;
          break;
        }
      }
      if (ready) break;
    }
    await page.waitForTimeout(150);
  }
  if (!onLogin) return true;

  const envPass = account
    ? process.env[`PIXII_PASS_${account.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`]
    : undefined;
  const email = (account?.email || process.env.PIXII_EMAIL || "").trim();
  const password = (account?.password || envPass || process.env.PIXII_PASSWORD || "").trim();

  if (!email || !password) {
    throw new Error(
      `Pixii sign-in required${account ? ` for "${account.label}"` : ""}. Open Accounts → Sign in, or add a password for auto-login.`,
    );
  }

  console.log(`  · signing in to Pixii as ${email}…`);
  await page.locator('input[type="email"]').first().waitFor({ state: "visible", timeout: 15_000 });
  await page.locator('input[type="email"]').first().fill(email);
  await page.locator('input[type="password"]').first().fill(password);

  const isLoggedIn = async () => {
    if (page.isClosed()) return false;
    const stillOnLoginUrl = /\/login/i.test(page.url());
    if (stillOnLoginUrl) return false;
    const pwInputs = page.locator('input[type="password"]');
    const pwCount = await pwInputs.count().catch(() => 1);
    for (let i = 0; i < pwCount; i++) {
      if (await pwInputs.nth(i).isVisible().catch(() => true)) return false;
    }
    return true;
  };

  let capturedAuthError: string | null = null;
  let failureDetectedAt = 0;
  let loggedIn = false;
  const pendingResponseChecks = new Set<Promise<void>>();

  const onResponse = (res: Response) => {
    if (res.status() < 400) return;
    const task = (async () => {
      const msg = await extractAuthResponseError(res);
      if (msg && !capturedAuthError) {
        capturedAuthError = msg;
        if (!failureDetectedAt) failureDetectedAt = Date.now();
      }
    })();
    pendingResponseChecks.add(task);
    void task.finally(() => pendingResponseChecks.delete(task));
  };

  page.on("response", onResponse);
  try {
    await page.getByRole("button", { name: /^Login$/i }).first().click();

    const loginDeadline = Date.now() + 45_000;
    let visibleAuthError: string | null = null;

    while (Date.now() < loginDeadline) {
      if (await isLoggedIn()) {
        loggedIn = true;
        break;
      }
      if (page.isClosed()) break;

      if (!visibleAuthError) {
        visibleAuthError = await detectVisiblePixiiLoginError(page);
        if (visibleAuthError && !failureDetectedAt) {
          failureDetectedAt = Date.now();
        }
      }

      const candidateReason = capturedAuthError || visibleAuthError;
      if (candidateReason && failureDetectedAt > 0 && Date.now() - failureDetectedAt >= 300) {
        if (pendingResponseChecks.size > 0) {
          await Promise.race([Promise.allSettled([...pendingResponseChecks]), page.waitForTimeout(100)]);
        }
        if (await isLoggedIn()) {
          loggedIn = true;
          break;
        }
        const finalReason = capturedAuthError || visibleAuthError || candidateReason;
        throw new Error(`Pixii login failed for ${email}: ${finalReason} (still on ${page.url()})`);
      }

      await page.waitForTimeout(150);
    }

    if (!loggedIn) {
      if (pendingResponseChecks.size > 0 && !page.isClosed()) {
        await Promise.race([Promise.allSettled([...pendingResponseChecks]), page.waitForTimeout(300)]);
      }
      if (!visibleAuthError && !page.isClosed()) {
        visibleAuthError = await detectVisiblePixiiLoginError(page);
      }
      const lateReason = capturedAuthError || visibleAuthError;
      if (lateReason) {
        if (!page.isClosed()) {
          const remaining = failureDetectedAt > 0 ? 300 - (Date.now() - failureDetectedAt) : 300;
          if (remaining > 0) await page.waitForTimeout(remaining);
        }
        if (await isLoggedIn()) {
          loggedIn = true;
        } else {
          const finalReason = capturedAuthError || visibleAuthError || lateReason;
          throw new Error(`Pixii login failed for ${email}: ${finalReason} (still on ${page.url()})`);
        }
      }
    }

    if (!loggedIn) {
      throw new Error(`Pixii login failed or stalled for ${email} (still on ${page.url()})`);
    }
  } finally {
    page.off("response", onResponse);
  }

  if (readySelector) {
    const readyDeadline = Date.now() + 3_500;
    while (Date.now() < readyDeadline) {
      let ready = false;
      for (const one of candidates(readySelector)) {
        if ((await toLocator(page, one).first().count().catch(() => 0)) > 0) {
          ready = true;
          break;
        }
      }
      if (ready) break;
      await page.waitForTimeout(150);
    }
  } else {
    await page.waitForTimeout(400);
  }
  if (!page.url().startsWith(targetUrl.split("?")[0])) {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  }
  return true;
}

/** Turn one selector spec piece into a locator (`role=`, `text=`, or CSS). */
function toLocator(page: Page, spec: string, exact = false): Locator {
  const role = /^role=([a-z]+):(.+)$/i.exec(spec);
  if (role) {
    return page.getByRole(role[1] as Parameters<Page["getByRole"]>[0], {
      name: role[2].trim(),
      ...(exact ? { exact: true } : {}),
    });
  }
  return page.locator(spec);
}

const COUNTRY_NAMES: Record<string, string> = {
  IN: "India",
  US: "United States",
  UK: "United Kingdom",
  GB: "United Kingdom",
  CA: "Canada",
  AU: "Australia",
  AE: "United Arab Emirates",
  SA: "Saudi Arabia",
  SG: "Singapore",
  JP: "Japan",
  DE: "Germany",
  FR: "France",
  IT: "Italy",
  ES: "Spain",
  NL: "Netherlands",
  SE: "Sweden",
  PL: "Poland",
  TR: "Turkey",
  MX: "Mexico",
  BR: "Brazil",
  EG: "Egypt",
  ZA: "South Africa",
  IE: "Ireland",
  BE: "Belgium",
  CN: "China",
};

function candidates(spec: string): string[] {
  return spec
    .split("|")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Waits until one of the spec's candidates exists, then returns it.
 * Specs may carry fallbacks: `role=button:Continue | text="Continue"`.
 */
async function pick(page: Page, spec: string, label: string, timeoutMs = 45_000, outDir?: string): Promise<Locator> {
  const list = candidates(spec);
  if (list.length === 0) throw new Error(`No selector set for ${label}`);

  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    for (const one of list) {
      try {
        if (/^role=/i.test(one)) {
          const exactLoc = toLocator(page, one, true).first();
          if ((await exactLoc.count()) > 0 && (await exactLoc.isVisible().catch(() => false))) {
            return exactLoc;
          }
        }
        const locator = toLocator(page, one).first();
        if ((await locator.count()) > 0) return locator;
      } catch (err) {
        lastError = (err as Error).message;
      }
    }
    await page.waitForTimeout(300);
  }

  const shot = path.resolve(outDir || "out", `missing-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.png`);
  await mkdir(path.dirname(shot), { recursive: true });
  await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
  throw new Error(
    `Could not find ${label} on ${page.url()} — tried: ${list.join(", ")}` +
      (lastError ? ` (${lastError.split("\n")[0]})` : "") +
      `. Screenshot: ${shot}`,
  );
}

async function clickSpec(page: Page, spec: string, label: string, outDir?: string) {
  const target = await pick(page, spec, label, 45_000, outDir);
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await target.click({ timeout: 30_000 });
}

/** Like pick, but returns null instead of throwing when nothing shows up in time. */
async function pickOptional(page: Page, spec: string, timeoutMs: number): Promise<Locator | null> {
  const list = candidates(spec);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const one of list) {
      try {
        const locator = toLocator(page, one).first();
        if ((await locator.count()) > 0) return locator;
      } catch {
        // Not a valid/allowed selector on this page — try the next fallback.
      }
    }
    await page.waitForTimeout(150);
  }
  return null;
}

/** Like pickOptional, but prioritizes a currently visible element matching the selector candidates (exact role names first). */
async function pickVisibleOptional(page: Page, spec: string, timeoutMs: number): Promise<Locator | null> {
  const list = candidates(spec);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const exactFirst of [true, false]) {
      for (const one of list) {
        if (exactFirst && !/^role=/i.test(one)) continue;
        try {
          const base = exactFirst ? toLocator(page, one, true) : toLocator(page, one);
          const count = await base.count();
          for (let i = 0; i < count; i++) {
            const candidate = base.nth(i);
            if (await candidate.isVisible().catch(() => false)) return candidate;
          }
        } catch {
          // Not a valid/allowed selector on this page — try the next fallback.
        }
      }
    }
    await page.waitForTimeout(150);
  }
  return null;
}

const EXT_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};

const CAROUSEL_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const REEL_EXT = new Set([".mp4", ".webm", ".mov"]);

function slug(input: string, max = 40) {
  const s = input
    .toLowerCase()
    .replace(/https?:\/\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max);
  return s || "result";
}

/** Canonical folder name for an ASIN or free-form prompt. */
export function asinFolderName(item: string): string {
  const trimmed = item.trim();
  if (/^[A-Z0-9]{10}$/i.test(trimmed)) return trimmed.toUpperCase();
  return slug(trimmed).toUpperCase();
}

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function uniqueGenerationDir(outRoot: string, asin: string, baseStamp = stamp()): { dir: string; generationId: string } {
  const parent = path.join(outRoot, asin);
  let generationId = baseStamp;
  let seq = 2;
  while (existsSync(path.join(parent, generationId))) {
    generationId = `${baseStamp}-${seq++}`;
  }
  return { dir: path.join(parent, generationId), generationId };
}

type SavedMedia = {
  path: string;
  kind: "carousel" | "reel";
  url: string;
  size: number;
};

export function classifyMediaUrl(url: string): "carousel" | "reel" | "unknown" {
  const lower = url.toLowerCase();
  if (/^data:video\//i.test(lower) || /\.(mp4|webm|mov)(\?|$)/i.test(lower) || /\/labs-videos\//i.test(lower)) {
    return "reel";
  }
  if (/^data:image\//i.test(lower) || /\.(png|jpe?g|webp|gif|avif)(\?|$)/i.test(lower)) {
    return "carousel";
  }
  return "unknown";
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Downloads an HTTP(S) asset with retries, 120s timeout, content-length check, and Playwright fallback. */
async function fetchHttpBytesWithRetry(
  context: BrowserContext | null,
  url: string,
  attempts = 3,
): Promise<{ bytes: Buffer; contentType: string }> {
  let lastErr = "Download failed";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (res.ok) {
        const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
        const expectedLen = Number(res.headers.get("content-length") || 0);
        const bytes = Buffer.from(await res.arrayBuffer());
        if (expectedLen > 0 && bytes.byteLength < expectedLen) {
          throw new Error(`Truncated download (${bytes.byteLength}/${expectedLen} bytes)`);
        }
        return { bytes, contentType };
      }
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = (err as Error).message || String(err);
    }

    if (context) {
      try {
        const res = await context.request.get(url, { timeout: 120_000 });
        if (res.ok()) {
          const headers = res.headers();
          const contentType = (headers["content-type"] ?? "").split(";")[0].trim();
          const expectedLen = Number(headers["content-length"] || 0);
          const bytes = await res.body();
          if (expectedLen > 0 && bytes.byteLength < expectedLen) {
            throw new Error(`Truncated download (${bytes.byteLength}/${expectedLen} bytes)`);
          }
          return { bytes, contentType };
        }
        lastErr = `Playwright HTTP ${res.status()}`;
      } catch (err) {
        lastErr = (err as Error).message || String(err);
      }
    }

    if (attempt < attempts) {
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw new Error(lastErr);
}

type FetchedMediaAsset = {
  bytes: Buffer;
  ext: string;
  isVideo: boolean;
  url: string;
};

/** Fetches + validates one media URL without writing to disk yet so parallel fetches keep deterministic numbering. */
async function fetchMediaAsset(
  context: BrowserContext | null,
  page: Page | null,
  url: string,
  minBytes: number,
): Promise<FetchedMediaAsset | null> {
  let bytes: Buffer;
  let contentType = "";

  if (url.startsWith("data:")) {
    const [head, b64] = url.split(",", 2);
    if (!b64) return null;
    contentType = head.slice(5).split(";")[0] || "";
    bytes = Buffer.from(b64, "base64");
  } else if (url.startsWith("blob:")) {
    if (!page) return null;
    const { b64, type } = await page.evaluate(async (u) => {
      const r = await fetch(u);
      const blob = await r.blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (const byte of buf) binary += String.fromCharCode(byte);
      return { b64: btoa(binary), type: (r.headers.get("content-type") || blob.type || "").split(";")[0].trim() };
    }, url);
    contentType = type;
    bytes = Buffer.from(b64, "base64");
  } else {
    const fetched = await fetchHttpBytesWithRetry(context, url, 3);
    bytes = fetched.bytes;
    contentType = fetched.contentType;
  }

  if (bytes.byteLength < minBytes) return null;
  if (contentType && !/^(image|video)\//.test(contentType)) return null;
  if (/svg/i.test(contentType)) return null;

  const baseForUrl = page?.url() || "http://localhost";
  const fromUrl = path.extname(new URL(url, baseForUrl).pathname).split("?")[0].toLowerCase();
  const ext = EXT_BY_TYPE[contentType] ?? (fromUrl.length <= 5 && fromUrl.length > 1 ? fromUrl : ".bin");
  const isVideo = /^video\//i.test(contentType) || REEL_EXT.has(ext.toLowerCase());
  return { bytes, ext, isVideo, url };
}

/** Writes an already-fetched asset into carousels/ (images) or reels/ (videos) using monotonic counters. */
async function writeFetchedMediaAsset(
  asset: FetchedMediaAsset,
  dir: string,
  counters: { carousels: number; reels: number },
): Promise<SavedMedia> {
  const folder = asset.isVideo ? "reels" : "carousels";
  const prefix = asset.isVideo ? "reel" : "carousel";
  let num = asset.isVideo ? ++counters.reels : ++counters.carousels;
  let rel = `${folder}/${String(num).padStart(2, "0")}-${prefix}${asset.ext}`;
  while (existsSync(path.join(dir, rel))) {
    num = asset.isVideo ? ++counters.reels : ++counters.carousels;
    rel = `${folder}/${String(num).padStart(2, "0")}-${prefix}${asset.ext}`;
  }
  await mkdir(path.join(dir, folder), { recursive: true });
  await writeFile(path.join(dir, rel), asset.bytes);
  return { path: rel, kind: asset.isVideo ? "reel" : "carousel", url: asset.url, size: asset.bytes.byteLength };
}

/** Reads every result media URL currently on the page, across all fallbacks. */
async function collectMedia(page: Page, spec: string): Promise<string[]> {
  const urls: string[] = [];

  for (const one of candidates(spec)) {
    try {
      const found = await page.$$eval(one, (nodes) =>
        nodes
          .map((node) => {
            const img = node as HTMLImageElement;
            const video = node as HTMLVideoElement;
            const source = (node.querySelector?.("source") as HTMLSourceElement | null)?.src ?? "";

            // A video card shows a poster image behind its <video>; only skip single-card poster <img>s.
            if (node.tagName.toUpperCase() === "IMG") {
              let parent = node.parentElement;
              for (let i = 0; i < 3 && parent && !/^(MAIN|BODY|SECTION)$/i.test(parent.tagName); i++, parent = parent.parentElement) {
                const videos = parent.querySelectorAll("video").length;
                const imgs = parent.querySelectorAll("img").length;
                if (videos === 1 && imgs <= 1) return "";
              }
            }

            return img.currentSrc || img.src || video.currentSrc || video.src || source || "";
          })
          .filter((u) => u.length > 0),
      );
      urls.push(...found);
    } catch {
      // Not a valid/allowed selector on this page — try the next fallback.
    }
  }

  // Site chrome (logos, icons) and the source Amazon photos are not generated visuals.
  return [...new Set(urls)].filter(
    (u) =>
      !/\.svg(\?|$)/i.test(u) &&
      !u.startsWith("data:image/svg") &&
      !/media-amazon\.com/i.test(u) &&
      !/platform\.pixii\.ai\/assets\//i.test(u),
  );
}

async function waitForMedia(page: Page, spec: string, baseline: number, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  const pollMs = Math.min(400, Math.max(120, Math.round(timeoutMs / 60)));
  while (Date.now() < deadline) {
    const found = await collectMedia(page, spec);
    if (found.length > baseline) return found;
    await page.waitForTimeout(pollMs);
  }
  return collectMedia(page, spec);
}

/** Marks the button next to the "Format" label so it can be clicked without guessing. */
async function markFormatTrigger(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    document.querySelectorAll("[data-video-format]").forEach((n) => n.removeAttribute("data-video-format"));
    const isVisibleEl = (el: Element | null): el is HTMLElement => {
      if (!(el instanceof HTMLElement)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const isFormatButton = (el: Element | null): el is HTMLElement => {
      if (!isVisibleEl(el)) return false;
      const meta = `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`.trim();
      return !/^(?:←|back(?:\s+to\s+tools)?|close|collapse|expand)\b/i.test(meta);
    };

    const label = [...document.querySelectorAll("div,span,p,label")].find((n) => {
      if (n.children.length > 0) return false;
      const t = (n.textContent ?? "").trim();
      return /^format\s*:?$/i.test(t) || /^video\s+format\s*:?$/i.test(t);
    });
    let box = label?.parentElement ?? null;
    for (let i = 0; i < 4 && box; i++) {
      const btn = [...box.querySelectorAll('button, [role="combobox"], [role="button"]')].find(isFormatButton);
      if (btn) {
        btn.setAttribute("data-video-format", "1");
        btn.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
        return true;
      }
      box = box.parentElement;
    }

    const fallback = [...document.querySelectorAll('button, [role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"]')].find(
      (el) => {
        if (!isVisibleEl(el)) return false;
        const txt = `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""}`.replace(/\s+/g, " ").trim();
        return /\b(talking\s*ugc|listing\s*video|product\s*reveal|unboxing|format)\b/i.test(txt);
      },
    );
    if (fallback) {
      fallback.setAttribute("data-video-format", "1");
      fallback.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
      return true;
    }
    return false;
  });
}

/** Preserves the closing `[7-10s CTA]` Hindi DM-link line if a textarea enforces `maxLength`. */
export function fitVideoPromptToMaxLength(prompt: string, maxLength: number): string {
  const clean = prompt.trim();
  if (!maxLength || maxLength <= 0 || clean.length <= maxLength) return clean;
  const ctaMatch = /\[7-10s\s*CTA\][\s\S]*$/i.exec(clean) || /"प्रोडक्ट[^"]*"[\s\S]*$/.exec(clean);
  if (!ctaMatch) return clean.slice(0, maxLength).trim();
  const tail = ctaMatch[0].trim();
  if (tail.length >= maxLength) return tail.slice(0, maxLength);
  const headBudget = maxLength - tail.length - 3;
  if (headBudget <= 20) return tail.slice(0, maxLength);
  const head = clean.slice(0, ctaMatch.index).trim().slice(0, headBudget).replace(/[;\s.,-]+$/, "");
  return head ? `${head}; ${tail}` : tail;
}

/** Fills a Playwright textarea respecting `maxLength` and verifies React committed the text. */
async function fillTextareaVerified(box: Locator, value: string, preserveCtaTail = false): Promise<string> {
  await box.scrollIntoViewIfNeeded().catch(() => {});
  const maxLen = await box
    .evaluate((el) => {
      const ml = (el as HTMLTextAreaElement).maxLength;
      return typeof ml === "number" && ml > 0 && ml < 100_000 ? ml : 0;
    })
    .catch(() => 0);
  const finalText = preserveCtaTail
    ? fitVideoPromptToMaxLength(value, maxLen)
    : maxLen > 0 && value.length > maxLen
      ? value.slice(0, maxLen).trim()
      : value.trim();
  await box.click().catch(() => {});
  await box.fill(finalText);
  const committed = await box.inputValue().catch(() => finalText);
  if (committed.trim() !== finalText) {
    await box.press("Control+a").catch(() => {});
    await box.fill(finalText);
  }
  return finalText;
}

async function anyCandidateVisible(page: Page, spec: string): Promise<boolean> {
  for (const one of candidates(spec)) {
    try {
      const loc = toLocator(page, one);
      const count = await loc.count();
      for (let i = 0; i < count; i++) {
        if (await loc.nth(i).isVisible().catch(() => false)) return true;
      }
    } catch {
      // ignore invalid selector candidate
    }
  }
  return false;
}

/** Finds a visible right-panel campaign tool tile outside `<nav>`, trying exact matches before fuzzy fallbacks. */
async function findCampaignToolTile(
  page: Page,
  tileSpec: string,
  preferExactButtonName: string | undefined,
  waitMs: number,
  allowFuzzy: boolean,
): Promise<Locator | null> {
  const isVisibleOutsideNav = async (loc: Locator): Promise<boolean> => {
    if (!(await loc.isVisible().catch(() => false))) return false;
    const inNav = await loc.evaluate((el) => Boolean(el.closest("nav"))).catch(() => false);
    return !inNav;
  };

  const deadline = Date.now() + waitMs;
  while (true) {
    if (preferExactButtonName) {
      const exactBtns = page.getByRole("button", { name: preferExactButtonName, exact: true });
      const count = await exactBtns.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const cand = exactBtns.nth(i);
        if (await isVisibleOutsideNav(cand)) return cand;
      }
    }
    for (const one of candidates(tileSpec)) {
      try {
        if (/^role=/i.test(one)) {
          const exactLocs = toLocator(page, one, true);
          const count = await exactLocs.count().catch(() => 0);
          for (let i = 0; i < count; i++) {
            const cand = exactLocs.nth(i);
            if (await isVisibleOutsideNav(cand)) return cand;
          }
          if (!allowFuzzy) continue;
        }
        const locs = toLocator(page, one);
        const count = await locs.count().catch(() => 0);
        for (let i = 0; i < count; i++) {
          const cand = locs.nth(i);
          if (await isVisibleOutsideNav(cand)) return cand;
        }
      } catch {
        // Ignore invalid/non-matching candidate.
      }
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(150);
  }
}

async function clickRightPanelBack(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const rightButtons = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left >= window.innerWidth * 0.5;
      });
      const backBtn = rightButtons.find((el) => {
        const txt = `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`;
        return /back|←|expand|tools/i.test(txt);
      });
      if (backBtn) (backBtn as HTMLElement).click();
    })
    .catch(() => {});
}

/** Opens a right-hand /campaign panel tool (Gallery Image or Video), backing out of any active subpanel first. */
async function openCampaignRightPanelTool(
  page: Page,
  tileSpec: string,
  isOpen: () => Promise<boolean>,
  toolLabel: string,
  dir: string,
  preferExactButtonName?: string,
): Promise<void> {
  if (await isOpen()) return;

  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (await isOpen()) return;

    let tile = await findCampaignToolTile(
      page,
      tileSpec,
      preferExactButtonName,
      attempt === 0 ? 1_000 : 1_800,
      attempt > 0,
    );
    if (!tile) {
      // Another right-panel tool (e.g. Gallery Image, A+ Content, or Video) may be open: step back or expand first.
      await clickRightPanelBack(page);
      await page.waitForTimeout(300);
      if (await isOpen()) return;
      tile = await findCampaignToolTile(page, tileSpec, preferExactButtonName, 2_500, true);
    }

    if (tile) {
      await tile.scrollIntoViewIfNeeded().catch(() => {});
      let clicked = true;
      await tile.click({ timeout: 20_000 }).catch(async () => {
        if (attempt === maxAttempts - 1) {
          await tile!.click({ force: true, timeout: 10_000 }).catch(() => {
            clicked = false;
          });
        } else {
          clicked = false;
        }
      });
      if (!clicked && attempt < maxAttempts - 1) {
        await page.waitForTimeout(250);
        continue;
      }
    } else if (attempt === maxAttempts - 1) {
      const shot = path.resolve(dir || "out", `missing-${slug(toolLabel)}-tile.png`);
      await mkdir(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
      throw new Error(`Could not find ${toolLabel} tile outside nav on ${page.url()} (tried: ${tileSpec}). Screenshot: ${shot}`);
    } else {
      await page.waitForTimeout(300);
      continue;
    }

    const waitMs = attempt < maxAttempts - 1 ? 2_500 : 4_000;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (await isOpen()) return;
      await page.waitForTimeout(150);
    }

    if (attempt < maxAttempts - 1) {
      await clickRightPanelBack(page);
      await page.waitForTimeout(350);
    }
  }

  if (!(await isOpen())) {
    const shot = path.resolve(dir || "out", `missing-${slug(toolLabel)}-controls.png`);
    await mkdir(path.dirname(shot), { recursive: true });
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    throw new Error(`Opened "${toolLabel}", but its controls did not appear`);
  }
}

/** Opens the right-hand "Gallery Image" panel on Pixii (/campaign) if not already visible. */
async function openGalleryImagePanel(page: Page, cfg: SiteConfig, dir: string): Promise<void> {
  await openCampaignRightPanelTool(
    page,
    cfg.selectors.galleryTile,
    async () =>
      (await anyCandidateVisible(page, cfg.selectors.galleryGenerateButton)) &&
      (await anyCandidateVisible(page, cfg.selectors.galleryIdeaBox)),
    "Gallery Image",
    dir,
    "Gallery Image",
  );
}

/** Waits for one newly generated Gallery Image URL after clicking Generate Visual. */
async function waitForGalleryVisual(
  page: Page,
  mediaSpec: string,
  genBtnSpec: string,
  beforeUrls: Set<string>,
  timeoutMs: number,
  getCapturedLimitError?: () => string | null,
): Promise<string[]> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const pollMs = Math.min(1_200, Math.max(200, Math.round(timeoutMs / 80)));
  let sawBusy = false;

  await page.waitForTimeout(350);
  const earlyCredit = getCapturedLimitError?.() || (await detectPixiiLimitError(page, 0));
  if (earlyCredit) throw new PixiiCreditLimitError(`Insufficient Pixii credits: ${earlyCredit}`);

  while (Date.now() < deadline) {
    const creditErr = getCapturedLimitError?.() || (await detectPixiiLimitError(page, 0));
    if (creditErr) throw new PixiiCreditLimitError(`Insufficient Pixii credits: ${creditErr}`);

    const genBtn = await pickVisibleOptional(page, genBtnSpec, 200);
    const btnBusy = genBtn
      ? await genBtn
          .evaluate((el) => {
            const disabled = el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
            const txt = (el.textContent ?? "").trim();
            return disabled || /\b(generating|creating|loading|processing|rendering)\b/i.test(txt);
          })
          .catch(() => false)
      : false;

    const bannerBusy = await page
      .evaluate(() =>
        [...document.querySelectorAll("span, p, div, button")].some((el) => {
          if (el.children.length > 2) return false;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || r.width > 420 || r.height > 120) return false;
          const t = (el.textContent ?? "").trim();
          return (
            /^generating(?:\s+(?:visual|image|your))?[.!…]*$/i.test(t) ||
            /^~?\s*\d+\s*(?:min|mins|sec|secs)\s*(?:left|remaining)?[.!…]*$/i.test(t) ||
            (/\b(?:generat|render|creat|process)\b/i.test(t) && /\b\d+\s*(?:min|mins|sec|secs)\b/i.test(t))
          );
        }),
      )
      .catch(() => false);

    const busy = btnBusy || bannerBusy;
    if (busy) sawBusy = true;
    if ((sawBusy && !busy) || Date.now() - started > 4_000) {
      await scrollThrough(page, 3);
    }

    const currentUrls = await collectMedia(page, mediaSpec);
    const newOnes = currentUrls.filter((u) => !beforeUrls.has(u));
    if (newOnes.length > 0 && !busy) {
      return newOnes;
    }
    await page.waitForTimeout(pollMs);
  }
  throw new Error(`High-conversion Gallery Image did not finish within ${Math.round(timeoutMs / 60_000)} minutes`);
}

/**
 * Stage 2 (replaces Pixii Videos): opens "Gallery Image" panel and generates `count`
 * (default 3) extra high-conversion product images using the entered/default prompts.
 */
async function runGalleryImageStage(
  page: Page,
  cfg: SiteConfig,
  prompts: string[],
  alreadyExtrasCount: number,
  options: {
    brandProfile?: Partial<IgBrandProfile> | null;
    targetUsername?: string | null;
    existingAssetCount?: number;
    shotIndices?: number[];
  },
  onEvent: ProgressFn,
  dir: string,
): Promise<{ urls: string[]; creditExhausted: boolean; shotIndexByUrl: Array<[string, number]> }> {
  if (prompts.length === 0 || !cfg.selectors.galleryGenerateButton.trim()) {
    return { urls: [], creditExhausted: false, shotIndexByUrl: [] };
  }

  const targetIndices = Array.isArray(options.shotIndices)
    ? options.shotIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < prompts.length)
    : prompts.map((_, i) => i).slice(Math.max(0, alreadyExtrasCount));

  if (!Array.isArray(options.shotIndices)) {
    for (let i = 0; i < Math.min(alreadyExtrasCount, prompts.length); i++) {
      onEvent({ kind: "skip", step: `gallery-${i + 1}`, detail: "Already generated on this listing" });
    }
  }
  if (targetIndices.length === 0) {
    console.log(`  · ${alreadyExtrasCount} extra prompt image(s) already on listing — skipping`);
    return { urls: [], creditExhausted: false, shotIndexByUrl: [] };
  }

  const generatedUrls: string[] = [];
  const shotIndexByUrl: Array<[string, number]> = [];
  for (const [offset, idx] of targetIndices.entries()) {
    const rawShotPrompt = prompts[idx];
    const total = prompts.length;
    console.log(`  · high-conversion gallery image ${idx + 1}/${total}…`);
    onEvent({ kind: "step", step: `gallery-${idx + 1}`, detail: `Generating high-conversion image ${idx + 1}/${total}…` });

    let capturedLimitError: string | null = null;
    const pendingChecks = new Set<Promise<void>>();
    const onResponse = (res: Response) => {
      if (res.status() < 400) return;
      const task = (async () => {
        const msg = await extractCreditResponseError(res);
        if (msg && !capturedLimitError) capturedLimitError = msg;
      })();
      pendingChecks.add(task);
      void task.finally(() => pendingChecks.delete(task));
    };

    page.on("response", onResponse);
    try {
      await openGalleryImagePanel(page, cfg, dir);
      const beforeSet = new Set(await collectMedia(page, cfg.selectors.resultMedia));

      const shotPrompt = options.brandProfile
        ? buildPixiiVisualPrompt({ userPrompt: rawShotPrompt, profile: options.brandProfile, username: options.targetUsername })
        : rawShotPrompt;

      if (shotPrompt && cfg.selectors.galleryIdeaBox.trim()) {
        const box = await pickVisibleOptional(page, cfg.selectors.galleryIdeaBox, 8_000);
        if (box) {
          const committed = await fillTextareaVerified(box, shotPrompt, false);
          console.log(`  · gallery prompt ${idx + 1}: ${committed.slice(0, 120)}${committed.length > 120 ? "…" : ""}`);
        } else {
          console.warn(`  ! gallery prompt box not found (${cfg.selectors.galleryIdeaBox})`);
        }
      }

      const genBtn = await pickVisibleOptional(page, cfg.selectors.galleryGenerateButton, 8_000);
      if (!genBtn) {
        await clickSpec(page, cfg.selectors.galleryGenerateButton, "Generate Visual button", dir);
      } else {
        const enableDeadline = Date.now() + 10_000;
        while (Date.now() < enableDeadline && (await genBtn.isDisabled().catch(() => false))) {
          await page.waitForTimeout(150);
        }
        await genBtn.click({ timeout: 20_000 });
      }

      const newUrls = await waitForGalleryVisual(
        page,
        cfg.selectors.resultMedia,
        cfg.selectors.galleryGenerateButton,
        beforeSet,
        cfg.timing.resultTimeoutMs,
        () => capturedLimitError,
      );
      for (const u of newUrls) {
        if (!generatedUrls.includes(u)) {
          generatedUrls.push(u);
          shotIndexByUrl.push([u, idx]);
        }
      }
      console.log(`  · high-conversion gallery image ${idx + 1}/${total} ready (${newUrls.length} new)`);
      onEvent({ kind: "finish", step: `gallery-${idx + 1}` });
      if (offset + 1 < targetIndices.length) await page.waitForTimeout(250);
    } catch (err) {
      if (pendingChecks.size > 0 && !page.isClosed()) {
        await Promise.race([Promise.allSettled([...pendingChecks]), page.waitForTimeout(250)]);
      }
      const limitReason =
        err instanceof PixiiCreditLimitError
          ? err.message
          : capturedLimitError
            ? `Insufficient Pixii credits: ${capturedLimitError}`
            : await detectPixiiLimitError(page, 0).then((m) => (m ? `Insufficient Pixii credits: ${m}` : null));
      if (limitReason) {
        const domMediaCount =
          generatedUrls.length +
          (options.existingAssetCount ?? 0) +
          (await collectMedia(page, cfg.selectors.resultMedia).catch(() => [])).length;
        if (domMediaCount > 0) {
          console.warn(
            `  ! ${limitReason} — saving completed assets and skipping remaining ${targetIndices.length - offset} gallery image(s)`,
          );
          for (const remIdx of targetIndices.slice(offset)) {
            onEvent({ kind: "skip", step: `gallery-${remIdx + 1}`, detail: "Skipped (insufficient Pixii credits)" });
          }
          return { urls: generatedUrls, creditExhausted: true, shotIndexByUrl };
        }
        throw new Error(limitReason);
      }
      throw err;
    } finally {
      page.off("response", onResponse);
    }
  }

  return { urls: generatedUrls, creditExhausted: false, shotIndexByUrl };
}

/** Picks a format in the legacy Video panel and checks the dropdown really shows it. */
async function chooseVideoFormat(page: Page, cfg: SiteConfig, format: string) {
  let found = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    found = await markFormatTrigger(page);
    if (found) break;
    await page.waitForTimeout(150);
  }
  if (!found) throw new Error("Could not find the video Format dropdown");
  await page.locator('[data-video-format="1"]').scrollIntoViewIfNeeded().catch(() => {});
  await page.click('[data-video-format="1"]', { timeout: 20_000 });
  await page.waitForTimeout(200);

  const optSpec = cfg.selectors.videoFormatOption.replace(/\{name\}/g, format);
  const visibleOpt = await pickVisibleOptional(page, optSpec, 6_000);
  if (visibleOpt) {
    await visibleOpt.scrollIntoViewIfNeeded().catch(() => {});
    await visibleOpt.click({ timeout: 20_000 });
  } else {
    await clickSpec(page, optSpec, `video format ${format}`);
  }

  const wanted = format.split(" ").pop() ?? format;
  let shown = "";
  const switchDeadline = Date.now() + 2_200;
  while (Date.now() < switchDeadline) {
    await markFormatTrigger(page);
    shown = ((await page.innerText('[data-video-format="1"]').catch(() => "")) || "").replace(/\s+/g, " ").trim();
    if (shown.toLowerCase().includes(wanted.toLowerCase())) break;
    await page.waitForTimeout(120);
  }
  if (!shown.toLowerCase().includes(wanted.toLowerCase())) {
    throw new Error(`The video format did not switch to ${format} — the dropdown shows "${shown}"`);
  }
  console.log(`  · video format is ${shown}`);
}

class PixiiCreditLimitError extends Error {}

const CREDIT_LIMIT_TEXT_RE =
  /(out of credits|insufficient credits|no credits|0 credits|credits? exhausted|credit limit|not enough credits|low credits|need (?:more |\d+ )?credits|requires? \d+ credits|monthly limit|free limit|plan limit|quota (?:exceeded|limit)|limit (?:exceeded|reached)|trial (?:has )?expired|free trial (?:has )?ended|upgrade (?:your )?plan|upgrade (?:now )?to (?:continue|generate|unlock|growth|scale|pro|paid)|upgrade to (?:growth|scale|pro|paid)|buy (?:more )?credits|insufficient_credits|payment required)/i;

async function extractCreditResponseError(res: Response): Promise<string | null> {
  if (res.status() < 400) return null;
  try {
    const text = await res.text().catch(() => "");
    if (!text) return res.status() === 402 ? "HTTP 402 Payment Required" : null;
    let extracted = "";
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const nestedErr = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : null;
      extracted =
        (typeof json.message === "string" && json.message) ||
        (typeof json.Message === "string" && json.Message) ||
        (typeof json.detail === "string" && json.detail) ||
        (typeof json.error_description === "string" && json.error_description) ||
        (nestedErr && typeof nestedErr.message === "string" && nestedErr.message) ||
        (typeof json.error === "string" && json.error) ||
        (typeof json.code === "string" && json.code) ||
        "";
    } catch {
      extracted = text;
    }
    const normalized = extracted.replace(/\s+/g, " ").trim();
    const combined = `${normalized} ${text.slice(0, 300)}`;
    if (res.status() === 402 || CREDIT_LIMIT_TEXT_RE.test(combined)) {
      return (normalized || `HTTP ${res.status()} credit/quota limit`).slice(0, 180);
    }
    return null;
  } catch {
    return null;
  }
}

/** Waits for the countdown banner to clear and a new <video> card with populated source to appear. */
async function waitForVideo(
  page: Page,
  before: number,
  timeoutMs: number,
  getCapturedLimitError?: () => string | null,
) {
  const deadline = Date.now() + timeoutMs;
  const pollMs = Math.min(1_500, Math.max(250, Math.round(timeoutMs / 60)));
  let readySince = 0;

  await page.waitForTimeout(300);
  const earlyCredit = getCapturedLimitError?.() || (await detectPixiiLimitError(page, 0));
  if (earlyCredit) throw new PixiiCreditLimitError(`Insufficient Pixii credits: ${earlyCredit}`);

  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const busy = [...document.querySelectorAll("body *")].some((el) => {
        if (el.children.length > 0) return false;
        const text = (el.textContent ?? "").trim();
        if (!text || text.length > 80) return false;
        const standalone = /^~?\s*\d+\s*(?:min|mins|sec|secs)\s*(?:left|remaining)?[.!…]*$/i.test(text);
        const progress =
          /(?:generat|render|process|creat|load|eta|remain|left|est)/i.test(text) &&
          /\b\d+\s*(?:min|mins|sec|secs)\b/i.test(text);
        return standalone || progress;
      });
      const videoNodes = [...document.querySelectorAll("video")];
      const readyVideos = videoNodes.filter((v) => {
        const src = (v.querySelector("source") as HTMLSourceElement | null)?.src ?? "";
        return Boolean((v.currentSrc || v.src || src || "").trim());
      }).length;
      return { videos: videoNodes.length, readyVideos, busy };
    });
    if (state.videos > before && state.readyVideos > before) {
      if (!state.busy) return;
      if (!readySince) readySince = Date.now();
      else if (Date.now() - readySince >= 15_000) return;
    } else {
      readySince = 0;
    }

    const creditErr = getCapturedLimitError?.() || (await detectPixiiLimitError(page, 0));
    if (creditErr) throw new PixiiCreditLimitError(`Insufficient Pixii credits: ${creditErr}`);

    await page.waitForTimeout(pollMs);
  }
  throw new Error(`The video was still generating after ${Math.round(timeoutMs / 60_000)} minutes`);
}

/** Right-hand Video panel: pick the format, press Generate Video, wait for the result. */
async function runVideoStage(
  page: Page,
  cfg: SiteConfig,
  prompt: string,
  onEvent: ProgressFn,
  dir: string,
  existingAssetCount = 0,
): Promise<{ generated: number; creditExhausted: boolean }> {
  // A listing that already has videos keeps them: never pay twice for the same result.
  const already = await page.locator("video").count();
  const formats = cfg.videoFormats.slice(already);
  for (let i = 0; i < Math.min(already, cfg.videoFormats.length); i++) {
    onEvent({ kind: "skip", step: `video-${i + 1}`, detail: "Already generated on this listing" });
  }
  if (formats.length === 0) {
    console.log(`  · ${already} video(s) already on this listing — skipping video generation`);
    return { generated: 0, creditExhausted: false };
  }
  if (already > 0) console.log(`  · ${already} video(s) already there — generating the remaining ${formats.length}`);

  let generated = 0;
  for (const [i, format] of formats.entries()) {
    let capturedLimitError: string | null = null;
    const pendingChecks = new Set<Promise<void>>();
    const onResponse = (res: Response) => {
      if (res.status() < 400) return;
      const task = (async () => {
        const msg = await extractCreditResponseError(res);
        if (msg && !capturedLimitError) capturedLimitError = msg;
      })();
      pendingChecks.add(task);
      void task.finally(() => pendingChecks.delete(task));
    };

    page.on("response", onResponse);
    try {
      await openCampaignRightPanelTool(
        page,
        cfg.selectors.videoTile,
        () => anyCandidateVisible(page, cfg.selectors.videoGenerateButton),
        "Video",
        dir,
        "Video",
      );

      console.log(`  · video ${already + i + 1}/${cfg.videoFormats.length}: ${format}`);
      onEvent({ kind: "step", step: `video-${already + i + 1}`, detail: `Generating ${format}…` });
      await chooseVideoFormat(page, cfg, format);

      const rawVideoPrompt = (typeof cfg.videoPrompt === "string" ? cfg.videoPrompt : DEFAULT_VIDEO_PROMPT).trim() || prompt.trim();
      if (rawVideoPrompt && cfg.selectors.videoIdeaBox.trim()) {
        const box = await pickVisibleOptional(page, cfg.selectors.videoIdeaBox, 12_000);
        if (box) {
          const videoPrompt = await fillTextareaVerified(box, rawVideoPrompt, true);
          console.log(`  · video prompt: ${videoPrompt}`);
        } else {
          console.warn(`  ! video prompt box not found (${cfg.selectors.videoIdeaBox}) — generating without prompt`);
        }
      }

      const before = await page.locator("video").count();
      await clickSpec(page, cfg.selectors.videoGenerateButton, "Generate Video button", dir);
      await waitForVideo(page, before, cfg.timing.videoTimeoutMs, () => capturedLimitError);
      generated++;
      console.log(`  · video ${already + i + 1} ready`);
      onEvent({ kind: "finish", step: `video-${already + i + 1}` });
      await page.waitForTimeout(300);
    } catch (err) {
      if (pendingChecks.size > 0 && !page.isClosed()) {
        await Promise.race([Promise.allSettled([...pendingChecks]), page.waitForTimeout(250)]);
      }
      const limitReason =
        err instanceof PixiiCreditLimitError
          ? err.message
          : capturedLimitError
            ? `Insufficient Pixii credits: ${capturedLimitError}`
            : await detectPixiiLimitError(page, 0).then((m) => (m ? `Insufficient Pixii credits: ${m}` : null));

      if (limitReason) {
        const domMediaCount =
          generated +
          already +
          (await collectMedia(page, cfg.selectors.resultMedia).catch(() => [])).length +
          (await page.locator("video").count().catch(() => 0));
        if (existingAssetCount > 0 || domMediaCount > 0) {
          console.warn(`  ! ${limitReason} — saving completed assets and skipping remaining ${formats.length - i} video(s)`);
          for (let rem = i; rem < formats.length; rem++) {
            onEvent({ kind: "skip", step: `video-${already + rem + 1}`, detail: "Skipped (insufficient Pixii credits)" });
          }
          return { generated, creditExhausted: true };
        }
        throw new Error(limitReason);
      }
      throw err;
    } finally {
      page.off("response", onResponse);
    }
  }
  return { generated, creditExhausted: false };
}

/**
 * The gallery loads thumbnails lazily (inside window or scrollable main panes), so scroll
 * top-to-bottom before collecting or only the first screenful ends up saved.
 */
async function scrollThrough(page: Page, steps = 6) {
  await page.mouse.move(500, 500).catch(() => {});
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, 1200).catch(() => {});
    await page.evaluate(
      ({ stepIdx, totalSteps }) => {
        for (const el of document.querySelectorAll("main, [role='main'], section, div")) {
          if (el.scrollHeight > el.clientHeight + 40 && el.clientHeight > 120) {
            el.scrollTop = Math.min(el.scrollHeight, Math.round((el.scrollHeight * (stepIdx + 1)) / totalSteps));
          }
        }
      },
      { stepIdx: i, totalSteps: Math.max(1, steps) },
    ).catch(() => {});
    await page.waitForTimeout(120);
  }
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    for (const el of document.querySelectorAll("main, [role='main'], section, div")) {
      if (el.scrollHeight > el.clientHeight + 40) el.scrollTop = 0;
    }
  }).catch(() => {});
  await page.waitForTimeout(200);
}

/**
 * The slow path: Listings -> Amazon -> marketplace -> ASIN -> Continue ->
 * (describe) -> the round Generate arrow. Returns the media count before it ran,
 * so the results can be told apart from the product photos on the page.
 */
async function runFreshFlow(page: Page, cfg: SiteConfig, item: string, prompt: string): Promise<number> {
  await clickSpec(page, cfg.selectors.listingsTile, "Listings tile");
  console.log("  · clicked Listings");

  await clickSpec(page, cfg.selectors.amazonTile, "Amazon tile");
  console.log("  · clicked Amazon");

  // Marketplace first: switching it can reset the ASIN box, so pick it before typing.
  if (cfg.selectors.countryTrigger.trim()) {
    const wantName = COUNTRY_NAMES[cfg.country.toUpperCase()] ?? cfg.country;
    const trigger = await pick(page, cfg.selectors.countryTrigger, "marketplace chip");
    await trigger.click();
    console.log(`  · choosing marketplace ${wantName} (${cfg.country})`);
    const option = cfg.selectors.countryOption
      .replace(/\{country\}/g, cfg.country)
      .replace(/\{name\}/g, wantName);
    await clickSpec(page, option, `marketplace option ${wantName}`);
    let shown = "";
    const chipDeadline = Date.now() + 2_500;
    while (Date.now() < chipDeadline) {
      shown = ((await trigger.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
      if (shown.toUpperCase().includes(cfg.country.toUpperCase()) || shown.includes(wantName)) break;
      await page.waitForTimeout(100);
    }

    if (!shown.toUpperCase().includes(cfg.country.toUpperCase()) && !shown.includes(wantName)) {
      throw new Error(`Marketplace did not switch to ${wantName} (${cfg.country}) — the chip shows "${shown}"`);
    }
    console.log(`  · marketplace is ${shown}`);
  }

  const input = await pick(page, cfg.selectors.productInput, "ASIN input");
  await input.click();
  await input.fill(item);
  console.log(`  · typed ${item}`);

  const baseline = (await collectMedia(page, cfg.selectors.resultMedia)).length;
  await clickSpec(page, cfg.selectors.continueButton, "Continue button");
  console.log("  · clicked Continue");

  if (cfg.selectors.promptInput.trim()) {
    const box = await pick(page, cfg.selectors.promptInput, "prompt box");
    if (prompt.trim()) {
      await box.click();
      await box.fill(prompt.trim());
      console.log(`  · described: ${prompt.trim()}`);
    }
  }

  if (cfg.selectors.submitButton.trim()) {
    await clickSpec(page, cfg.selectors.submitButton, "Generate button");
    console.log("  · clicked Generate — waiting for the visuals…");
    const creditMsg = await detectPixiiLimitError(page);
    if (creditMsg) throw new Error(`Insufficient Pixii credits: ${creditMsg}`);
  } else {
    console.log("  · waiting for the visuals…");
  }

  return baseline;
}

/** Detects explicit Pixii out-of-credits or plan-limit toast/dialog messages without matching normal page chrome. */
async function detectPixiiLimitError(page: Page, initialWaitMs = 250): Promise<string | null> {
  if (initialWaitMs > 0) await page.waitForTimeout(initialWaitMs);
  const alerts = page.locator(
    '[role="alert"], [data-sonner-toast], [role="dialog"], .toast, [role="status"], [aria-live="assertive"], [aria-live="polite"]',
  );
  const count = await alerts.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const el = alerts.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = ((await el.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
    if (txt && CREDIT_LIMIT_TEXT_RE.test(txt)) {
      return txt.slice(0, 140);
    }
  }
  const trialBanner = page.getByText(/your trial has expired|upgrade to growth or scale/i).first();
  if (await trialBanner.isVisible().catch(() => false)) {
    const txt = ((await trialBanner.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
    return (txt || "Your trial has expired — upgrade to Growth or Scale.").slice(0, 140);
  }
  return null;
}

/**
 * The Pixii listing flow, end to end:
 * Listings -> Amazon -> type the ASIN -> (country) -> Continue -> (describe)
 * -> the round Generate arrow -> download the visuals.
 */
export async function generateOne(
  context: BrowserContext,
  cfg: SiteConfig,
  item: string,
  outRoot: string,
  visible: boolean,
  prompt = "",
  onEvent: ProgressFn = () => {},
  account?: (Pick<PixiiAccount, "id" | "label" | "email" | "password"> & { generations?: number }) | null,
  options: {
    skipRecentWork?: boolean;
    resumeExisting?: boolean;
    galleryPrompt?: string;
    galleryImageCount?: number;
    videoFormats?: string[];
    videoPrompt?: string;
    reelCtaOverlayEnabled?: boolean;
    reelCtaOverlayText?: string;
    targetIgUserId?: string | null;
    targetUsername?: string | null;
    brandProfile?: Partial<IgBrandProfile> | null;
  } = {},
): Promise<RunResult> {
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(45_000);

  const targetIgUserId = options.targetIgUserId?.trim() || null;
  const targetUsername = options.targetUsername?.trim().replace(/^@+/, "") || null;
  const hasBranding = Boolean(
    targetIgUserId ||
      targetUsername ||
      options.brandProfile?.brandName?.trim() ||
      options.brandProfile?.niche?.trim() ||
      options.brandProfile?.visualStyle?.trim() ||
      options.brandProfile?.watermarkText?.trim() ||
      options.brandProfile?.videoBrandNote?.trim(),
  );
  const brandProfile = hasBranding ? normalizeBrandProfile(options.brandProfile, targetUsername) : null;
  const visualPrompt = brandProfile
    ? buildPixiiVisualPrompt({ userPrompt: prompt, profile: brandProfile, username: targetUsername })
    : prompt;
  const overrideFormats = Array.isArray(options.videoFormats) ? options.videoFormats : cfg.videoFormats;
  const baseVidPrompt = (options.videoPrompt ?? "").trim() || cfg.videoPrompt;
  const effectiveCfg = brandProfile
    ? {
        ...cfg,
        videoFormats: overrideFormats,
        videoPrompt: buildBrandedVideoPrompt({
          baseVideoPrompt: baseVidPrompt,
          profile: brandProfile,
          username: targetUsername,
          userPrompt: prompt,
        }),
      }
    : {
        ...cfg,
        videoFormats: overrideFormats,
        videoPrompt: baseVidPrompt,
      };

  const asin = asinFolderName(item);
  const { dir, generationId } = uniqueGenerationDir(outRoot, asin);
  await mkdir(path.join(dir, "carousels"), { recursive: true });
  await mkdir(path.join(dir, "reels"), { recursive: true });

  onEvent({ kind: "step", step: "open" });
  await page.goto(effectiveCfg.url, { waitUntil: "domcontentloaded" });
  await ensurePixiiLogin(page, effectiveCfg.url, account, `${effectiveCfg.selectors.listingsTile} | ${effectiveCfg.selectors.recentWorkItem}`);
  console.log(`  · opened ${effectiveCfg.url}${account ? ` (${account.label})` : ""}${targetUsername ? ` [for @${targetUsername}]` : ""}`);
  onEvent({ kind: "finish", step: "open" });
  onEvent({ kind: "step", step: "images" });

  // Sidebar -> Recent Work keeps earlier generations: opening one skips the ASIN
  // step and the ~2 min analysis entirely, and spends no credits.
  // Skip the lookup completely on 0-generation accounts to eliminate cold-start delays.
  let reused = false;
  const shouldCheckRecent =
    !options.skipRecentWork &&
    effectiveCfg.selectors.recentWorkItem.trim() &&
    (options.resumeExisting === true || !account || (account.generations ?? 0) > 0);
  if (shouldCheckRecent) {
    const spec = effectiveCfg.selectors.recentWorkItem.replace(/\{item\}/g, item);
    let existing = await pickOptional(page, spec, 2_500);
    if (!existing) {
      // Only reload once if the dashboard itself didn't finish hydrating yet (e.g. Listings tile missing).
      const hasListingsUi = await pickOptional(page, effectiveCfg.selectors.listingsTile, 300);
      if (!hasListingsUi) {
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        existing = await pickOptional(page, spec, 2_500);
      }
    }
    if (existing) {
      await existing.scrollIntoViewIfNeeded().catch(() => {});
      await existing.click({ timeout: 30_000 });
      await page.waitForTimeout(900);
      reused = true;
      console.log("  · opened the saved generation from Recent Work");
      onEvent({ kind: "note", detail: "Opened the saved generation — no new analysis needed" });
    } else {
      console.log("  · nothing in Recent Work for this ASIN — running the full flow");
      onEvent({ kind: "note", detail: "Analysing the product — this usually takes a couple of minutes" });
    }
  } else if (options.skipRecentWork) {
    console.log("  · fresh rerun requested — running full listing generation");
    onEvent({ kind: "note", detail: "Running a fresh full generation…" });
  } else if (account && (account.generations ?? 0) === 0) {
    console.log("  · fresh Pixii account (0 generations) — skipping Recent Work lookup");
    onEvent({ kind: "note", detail: "Analysing the product — starting fast fresh generation…" });
  }

  const baseline = reused ? 0 : await runFreshFlow(page, effectiveCfg, item, visualPrompt);

  // The arrow runs the product analysis (~2 min) and lands on the strategy page.
  // Its "Go to Visuals" button opens the gallery — nothing to download before that.
  // Recent Work already opens the gallery itself, so the button only matters fresh.
  if (!reused && effectiveCfg.selectors.visualsButton.trim()) {
    await page
      .getByText(/analyzing your product/i)
      .first()
      .waitFor({ state: "hidden", timeout: effectiveCfg.timing.resultTimeoutMs })
      .catch(() => {});
    const preVisualsLimit = await detectPixiiLimitError(page, 0);
    if (preVisualsLimit) {
      throw new PixiiCreditLimitError(`Insufficient Pixii credits: ${preVisualsLimit}`);
    }
    try {
      await clickSpec(page, effectiveCfg.selectors.visualsButton, "Go to Visuals button", dir);
    } catch (err) {
      const postVisualsLimit = await detectPixiiLimitError(page, 0);
      if (postVisualsLimit) {
        throw new PixiiCreditLimitError(`Insufficient Pixii credits: ${postVisualsLimit}`);
      }
      throw err;
    }
    console.log(`  · clicked Go to Visuals (${page.url()})`);
    await page.waitForTimeout(450);
  }

  let mediaUrls: string[];
  if (effectiveCfg.selectors.readyMarker.trim()) {
    await page.waitForSelector(effectiveCfg.selectors.readyMarker, {
      state: "visible",
      timeout: effectiveCfg.timing.resultTimeoutMs,
    });
    mediaUrls = await collectMedia(page, effectiveCfg.selectors.resultMedia);
  } else {
    mediaUrls = await waitForMedia(page, effectiveCfg.selectors.resultMedia, baseline, effectiveCfg.timing.resultTimeoutMs);
  }

  const requestedExtraCount =
    typeof options.galleryImageCount === "number" && Number.isFinite(options.galleryImageCount)
      ? Math.max(0, Math.min(6, Math.round(options.galleryImageCount)))
      : effectiveCfg.galleryImageCount ?? 0;
  const rawGalleryPrompt = (options.galleryPrompt ?? "").trim() || effectiveCfg.galleryPrompt || DEFAULT_GALLERY_PROMPT;
  const galleryShotPrompts = resolveGalleryPrompts(rawGalleryPrompt, requestedExtraCount);
  const effectiveCfgWithGallery = {
    ...effectiveCfg,
    galleryImageCount: requestedExtraCount,
    galleryPrompt: rawGalleryPrompt,
  };

  onEvent({ kind: "finish", step: "images" });

  await page.waitForTimeout(Math.min(effectiveCfg.timing.settleMs, 1_200));
  await scrollThrough(page);
  mediaUrls = await collectMedia(page, effectiveCfg.selectors.resultMedia);

  // Stage 2: Generate extra high-conversion prompt images in the "Gallery Image" panel.
  const isPixiiHost = /pixii\.ai/i.test(effectiveCfg.url);
  const baseDefaultExpected = isPixiiHost ? 6 : 2;
  const initialImageCount = mediaUrls.filter((u) => classifyMediaUrl(u) !== "reel").length;
  const alreadyExtrasCount =
    reused && (options.resumeExisting === true || !options.galleryPrompt?.trim())
      ? Math.max(0, initialImageCount - baseDefaultExpected)
      : 0;
  let extraGeneratedUrls: string[] = [];
  let galleryCreditExhausted = false;
  const extraUrlShotIndex = new Map<string, number>();
  if (galleryShotPrompts.length > 0 && effectiveCfg.selectors.galleryGenerateButton.trim()) {
    const galleryRes = await runGalleryImageStage(
      page,
      effectiveCfgWithGallery,
      galleryShotPrompts,
      alreadyExtrasCount,
      { brandProfile, targetUsername, existingAssetCount: mediaUrls.length },
      onEvent,
      dir,
    );
    extraGeneratedUrls = galleryRes.urls;
    galleryCreditExhausted = galleryRes.creditExhausted;
    for (const [u, idx] of galleryRes.shotIndexByUrl) extraUrlShotIndex.set(u, idx);
    if (extraGeneratedUrls.length > 0) {
      await page.waitForTimeout(350);
      await scrollThrough(page, 4);
    }
  }
  const extraUrlSet = new Set(extraGeneratedUrls);

  // Legacy optional Video stage only runs when `videoFormats` is explicitly populated.
  let newVideos = 0;
  let videoCreditExhausted = false;
  let videoStageTimedOut = false;
  if (effectiveCfg.videoFormats.length > 0 && effectiveCfg.selectors.videoGenerateButton.trim()) {
    try {
      const videoRes = await runVideoStage(
        page,
        effectiveCfg,
        visualPrompt,
        onEvent,
        dir,
        mediaUrls.length + extraGeneratedUrls.length,
      );
      newVideos = videoRes.generated;
      videoCreditExhausted = videoRes.creditExhausted;
    } catch (err) {
      const msg = (err as Error).message || String(err);
      const domMediaCount =
        mediaUrls.length +
        extraGeneratedUrls.length +
        (await collectMedia(page, effectiveCfg.selectors.resultMedia).catch(() => [])).length +
        (await page.locator("video").count().catch(() => 0));
      if (domMediaCount > 0) {
        console.warn(`  ! video stage stopped (${msg}) — saving completed images & ready videos instead of discarding them`);
        onEvent({ kind: "note", detail: `Video stage stopped (${msg}) — saving completed assets…` });
        if (/credit|limit|quota|upgrade|balance/i.test(msg)) videoCreditExhausted = true;
        if (/still generating after|timeout|timed out/i.test(msg)) videoStageTimedOut = true;
      } else {
        throw err;
      }
    }
    if (newVideos > 0) {
      await page.waitForTimeout(400);
      await scrollThrough(page, 4);
    }
  }

  // Results stream in one by one: keep sampling until count stabilizes (exit immediately on 2nd stable hit).
  let stable = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    const now = await collectMedia(page, effectiveCfg.selectors.resultMedia);
    stable = now.length === mediaUrls.length ? stable + 1 : 0;
    mediaUrls = now;
    if (stable >= 2) break;
    await page.waitForTimeout(600);
  }

  onEvent({ kind: "step", step: "save" });
  const carousels: string[] = [];
  const defaultImages: string[] = [];
  const extraImages: string[] = [];
  const reels: string[] = [];
  const files: string[] = [];
  const counters = { carousels: 0, reels: 0 };
  const savedByUrl: Record<string, string> = {};
  const failedUrls: Array<{ url: string; error: string }> = [];

  const trySaveBatch = async (urlsToTry: string[]) => {
    const pending = [...new Set(urlsToTry)].filter((u) => !savedByUrl[u]);
    if (pending.length === 0) return;

    // Download HTTP/data/blob bytes concurrently (5x faster),
    // then allocate sequential 01..NN filenames strictly in original URL order.
    const fetched = await mapWithConcurrency(pending, 5, async (url) => {
      try {
        const asset = await fetchMediaAsset(context, page, url, effectiveCfg.output.minBytes);
        return { url, asset, error: null as string | null };
      } catch (err) {
        return { url, asset: null, error: (err as Error).message || String(err) };
      }
    });

    for (const itemRes of fetched) {
      if (itemRes.error) {
        failedUrls.push({ url: itemRes.url, error: itemRes.error });
        console.warn(`  ! could not save ${itemRes.url.slice(0, 80)}: ${itemRes.error}`);
        continue;
      }
      if (!itemRes.asset) continue;
      const saved = await writeFetchedMediaAsset(itemRes.asset, dir, counters);
      savedByUrl[itemRes.url] = saved.path;
      files.push(saved.path);
      if (saved.kind === "reel") {
        reels.push(saved.path);
      } else {
        carousels.push(saved.path);
        if (extraUrlSet.has(itemRes.url)) extraImages.push(saved.path);
        else defaultImages.push(saved.path);
      }
    }
  };

  await trySaveBatch(mediaUrls);

  // If any generated media dropped due to transient GCS/network hiccups, retry once before leaving Pixii.
  if (failedUrls.length > 0) {
    const retryUrls = failedUrls.map((f) => f.url);
    failedUrls.length = 0;
    console.log(`  · retrying ${retryUrls.length} failed media download(s)…`);
    onEvent({ kind: "note", detail: `Retrying ${retryUrls.length} missed download(s)…` });
    await page.waitForTimeout(800);
    await scrollThrough(page, 4);
    const refreshed = await collectMedia(page, effectiveCfg.selectors.resultMedia);
    const merged = [...new Set([...retryUrls, ...refreshed.filter((u) => !savedByUrl[u])])];
    mediaUrls = [...new Set([...mediaUrls, ...refreshed])];
    await trySaveBatch(merged);
  }

  if (effectiveCfg.selectors.downloadButton.trim()) {
    for (const one of candidates(effectiveCfg.selectors.downloadButton)) {
      const buttons = await page.locator(one).all().catch(() => []);
      if (buttons.length === 0) continue;
      for (const [i, button] of buttons.entries()) {
        try {
          const [download] = await Promise.all([page.waitForEvent("download", { timeout: 45_000 }), button.click()]);
          const suggested = download.suggestedFilename() || "file";
          const ext = path.extname(suggested).toLowerCase();
          const isVideo = REEL_EXT.has(ext);
          const folder = isVideo ? "reels" : "carousels";
          const rel = `${folder}/dl-${i + 1}-${suggested}`;
          await download.saveAs(path.join(dir, rel));
          files.push(rel);
          if (isVideo) reels.push(rel);
          else if (CAROUSEL_EXT.has(ext)) carousels.push(rel);
        } catch {
          // Site may only expose some downloads; keep going.
        }
      }
      break;
    }
  }

  // Post-save verification & missing-content completion on the SAME account & campaign page:
  // 1) Re-scan DOM and retry transient failed downloads before spending any extra generation time.
  // 2) If extra gallery prompt images or video formats are still missing, generate only the missing
  //    items on this same listing, save them, and re-check completeness (up to 2 passes).
  let postSaveRetries = 0;
  const computePostSaveGaps = () => {
    const pureDefaults = Math.max(0, defaultImages.length - alreadyExtrasCount);
    const urlImgCountNow = mediaUrls.filter((u) => {
      const byMap = savedByUrl[u];
      const kind = byMap?.startsWith("reels/")
        ? "reel"
        : byMap?.startsWith("carousels/")
          ? "carousel"
          : classifyMediaUrl(u);
      return kind === "carousel";
    }).length;
    const expectedCarouselsNow = Math.max(
      urlImgCountNow,
      (isPixiiHost ? 6 : Math.max(1, pureDefaults)) + requestedExtraCount,
    );
    const expectedReelsNow = effectiveCfg.videoFormats.length;
    const extraSavedEffective = Math.min(requestedExtraCount, alreadyExtrasCount) + extraImages.length;
    const missingExtras = Math.max(0, requestedExtraCount - extraSavedEffective);
    const missingCarouselsNow = Math.max(0, expectedCarouselsNow - carousels.length);
    const missingReelsNow = Math.max(0, expectedReelsNow - reels.length);
    const needsCheck =
      carousels.length === 0 || missingCarouselsNow > 0 || missingReelsNow > 0 || failedUrls.length > 0;
    return { extraSavedEffective, missingExtras, missingCarouselsNow, missingReelsNow, needsCheck };
  };

  for (let verifyPass = 0; verifyPass < 2; verifyPass++) {
    const gap = computePostSaveGaps();
    if (!gap.needsCheck) break;
    postSaveRetries++;
    const prevSavedCount = carousels.length + reels.length;
    const prevExtraGen = extraGeneratedUrls.length;
    const prevNewVideos = newVideos;
    const prevFailed = failedUrls.length;

    console.log(
      `  · post-save check ${verifyPass + 1}: ${carousels.length} img(s), ${reels.length} reel(s), ${gap.missingExtras} missing extra(s), ${gap.missingReelsNow} missing reel(s), ${failedUrls.length} failed URL(s)`,
    );
    onEvent({ kind: "note", detail: `Post-save check ${verifyPass + 1}: verifying saved files & checking for missing content…` });

    // Step 1: re-scan page DOM for late-rendered media and retry any failed downloads.
    await page.waitForTimeout(800);
    await scrollThrough(page, 4);
    const refreshedBeforeGen = await collectMedia(page, effectiveCfg.selectors.resultMedia);
    const retryFailed = failedUrls.map((f) => f.url);
    failedUrls.length = 0;
    const toRecover = [...new Set([...retryFailed, ...refreshedBeforeGen.filter((u) => !savedByUrl[u])])];
    mediaUrls = [...new Set([...mediaUrls, ...refreshedBeforeGen])];
    await trySaveBatch(toRecover);

    const afterRecover = computePostSaveGaps();
    if (!afterRecover.needsCheck) {
      console.log(`  · post-save check ${verifyPass + 1}: all missing media recovered from page`);
      onEvent({ kind: "note", detail: "Post-save check passed — all missing media recovered" });
      break;
    }

    // Step 2: generate any missing extra Gallery Image shots on the same listing.
    if (
      afterRecover.missingExtras > 0 &&
      !galleryCreditExhausted &&
      galleryShotPrompts.length > 0 &&
      effectiveCfg.selectors.galleryGenerateButton.trim()
    ) {
      const savedShotIndices = new Set<number>();
      for (let i = 0; i < Math.min(alreadyExtrasCount, requestedExtraCount); i++) savedShotIndices.add(i);
      for (const [u, idx] of extraUrlShotIndex.entries()) {
        if (savedByUrl[u]) savedShotIndices.add(idx);
      }
      let missingShotIndices = galleryShotPrompts.map((_, i) => i).filter((i) => !savedShotIndices.has(i));
      if (missingShotIndices.length > afterRecover.missingExtras) {
        missingShotIndices = missingShotIndices.slice(0, afterRecover.missingExtras);
      } else if (missingShotIndices.length === 0) {
        missingShotIndices = galleryShotPrompts
          .map((_, i) => i)
          .slice(Math.max(0, galleryShotPrompts.length - afterRecover.missingExtras));
      }

      console.log(
        `  · post-save check ${verifyPass + 1}: generating ${missingShotIndices.length} missing gallery image(s) on same account…`,
      );
      onEvent({
        kind: "note",
        detail: `Generating ${missingShotIndices.length} missing gallery image(s) on same account…`,
      });
      try {
        const extraGalRes = await runGalleryImageStage(
          page,
          effectiveCfgWithGallery,
          galleryShotPrompts,
          afterRecover.extraSavedEffective,
          {
            brandProfile,
            targetUsername,
            existingAssetCount: carousels.length + reels.length,
            shotIndices: missingShotIndices,
          },
          onEvent,
          dir,
        );
        galleryCreditExhausted = galleryCreditExhausted || extraGalRes.creditExhausted;
        for (const [u, idx] of extraGalRes.shotIndexByUrl) extraUrlShotIndex.set(u, idx);
        for (const u of extraGalRes.urls) {
          extraUrlSet.add(u);
          if (!extraGeneratedUrls.includes(u)) extraGeneratedUrls.push(u);
        }
        if (extraGalRes.urls.length > 0) {
          await page.waitForTimeout(350);
          await scrollThrough(page, 4);
          const refreshedAfterGal = await collectMedia(page, effectiveCfg.selectors.resultMedia);
          mediaUrls = [...new Set([...mediaUrls, ...refreshedAfterGal, ...extraGalRes.urls])];
          await trySaveBatch([...extraGalRes.urls, ...refreshedAfterGal.filter((u) => !savedByUrl[u])]);

          // If a previously failed extra gallery URL was replaced by a newly saved shot and we now
          // have all requested extra images saved on disk, clear that superseded dead extra URL.
          const extraSavedNow = Math.min(requestedExtraCount, alreadyExtrasCount) + extraImages.length;
          if (extraSavedNow >= requestedExtraCount && failedUrls.length > 0) {
            const deadExtras = new Set(failedUrls.map((f) => f.url).filter((u) => extraUrlSet.has(u) && !savedByUrl[u]));
            if (deadExtras.size > 0) {
              const keptFailed = failedUrls.filter((f) => !deadExtras.has(f.url));
              failedUrls.length = 0;
              failedUrls.push(...keptFailed);
              mediaUrls = mediaUrls.filter((u) => !deadExtras.has(u));
              console.log(`  · replaced ${deadExtras.size} failed extra gallery URL(s) with freshly generated image(s)`);
            }
          }
        }
      } catch (err) {
        const msg = (err as Error).message || String(err);
        if (carousels.length > 0 || reels.length > 0) {
          console.warn(`  ! post-save gallery completion failed (${msg}) — keeping saved assets`);
          onEvent({ kind: "note", detail: `Could not finish missing gallery image(s): ${msg}` });
        } else {
          throw err;
        }
      }
    }

    // Step 3: ensure missing videos are generated/collected before leaving the listing page.
    if (
      !videoCreditExhausted &&
      effectiveCfg.videoFormats.length > 0 &&
      effectiveCfg.selectors.videoGenerateButton.trim() &&
      reels.length < effectiveCfg.videoFormats.length
    ) {
      const domVideos = await page.locator("video").count().catch(() => 0);
      try {
        if (!videoStageTimedOut && domVideos < effectiveCfg.videoFormats.length) {
          console.log(
            `  · post-save check ${verifyPass + 1}: ${domVideos}/${effectiveCfg.videoFormats.length} video(s) on page — completing missing video(s)…`,
          );
          onEvent({
            kind: "note",
            detail: `Generating ${effectiveCfg.videoFormats.length - domVideos} missing video(s) on same account…`,
          });
          const extraRes = await runVideoStage(
            page,
            effectiveCfg,
            visualPrompt,
            onEvent,
            dir,
            carousels.length + reels.length,
          );
          newVideos += extraRes.generated;
          videoCreditExhausted = extraRes.creditExhausted;
          if (extraRes.generated > 0) await page.waitForTimeout(400);
        }
        await scrollThrough(page, 4);
        const refreshedAfterVid = await collectMedia(page, effectiveCfg.selectors.resultMedia);
        mediaUrls = [...new Set([...mediaUrls, ...refreshedAfterVid])];
        await trySaveBatch(refreshedAfterVid.filter((u) => !savedByUrl[u]));
      } catch (err) {
        const msg = (err as Error).message || String(err);
        if (/still generating after|timeout|timed out/i.test(msg)) videoStageTimedOut = true;
        if (carousels.length > 0 || reels.length > 0) {
          console.warn(`  ! post-save video completion failed (${msg}) — keeping saved assets`);
          onEvent({ kind: "note", detail: `Could not finish missing video(s): ${msg}` });
        } else {
          throw err;
        }
      }
    }

    const madeProgress =
      carousels.length + reels.length > prevSavedCount ||
      extraGeneratedUrls.length > prevExtraGen ||
      newVideos > prevNewVideos ||
      failedUrls.length < prevFailed;
    if (!madeProgress) {
      console.log(`  · post-save check ${verifyPass + 1}: no further progress possible on this listing — stopping check`);
      break;
    }
  }

  let watermarkRes: { stampedImages: number; stampedVideos: number; watermarkText: string | null } = {
    stampedImages: 0,
    stampedVideos: 0,
    watermarkText: null,
  };
  if (brandProfile && brandProfile.watermarkEnabled && (carousels.length > 0 || reels.length > 0)) {
    onEvent({
      kind: "note",
      detail: `Applying ${brandProfile.watermarkText || (targetUsername ? `@${targetUsername}` : "page")} brand watermark…`,
    });
    watermarkRes = await applyBrandingToRunMedia(dir, {
      carousels,
      reels,
      profile: brandProfile,
      username: targetUsername,
      browser: context.browser() ?? undefined,
    }).catch(() => ({ stampedImages: 0, stampedVideos: 0, watermarkText: null }));
    if (watermarkRes.watermarkText) {
      console.log(
        `  · watermarked ${watermarkRes.stampedImages} image(s), ${watermarkRes.stampedVideos} reel(s) with "${watermarkRes.watermarkText}"`,
      );
    }
  }

  const reelCtaEnabled =
    typeof options.reelCtaOverlayEnabled === "boolean"
      ? options.reelCtaOverlayEnabled
      : effectiveCfg.reelCtaOverlayEnabled !== false;
  const reelCtaText =
    (options.reelCtaOverlayText !== undefined ? options.reelCtaOverlayText : effectiveCfg.reelCtaOverlayText ?? DEFAULT_REEL_CTA_OVERLAY).trim();
  let reelCtaStamped = 0;
  if (reelCtaEnabled && reelCtaText && reels.length > 0) {
    onEvent({ kind: "note", detail: `Adding "${reelCtaText}" overlay to ${reels.length} reel(s)…` });
    const sharedBrowser = context.browser() ?? undefined;
    const ctaResults = await mapWithConcurrency(reels, 2, async (rel) =>
      applyReelCtaOverlay(path.join(dir, rel), { text: reelCtaText, sharedBrowser }).catch(() => false),
    );
    reelCtaStamped = ctaResults.filter(Boolean).length;
    if (reelCtaStamped > 0) {
      console.log(`  · added "${reelCtaText}" CTA overlay to ${reelCtaStamped}/${reels.length} reel(s)`);
    }
  }

  onEvent({ kind: "finish", step: "save" });

  await writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify(
      {
        input: item,
        asin,
        generationId,
        prompt: prompt.trim() || item,
        country: effectiveCfg.country,
        site: effectiveCfg.name,
        targetIgUserId,
        targetUsername,
        brandName: brandProfile?.brandName || targetUsername || null,
        watermarkApplied: Boolean(watermarkRes.watermarkText),
        watermarkedFor: watermarkRes.watermarkText,
        reelCtaOverlayApplied: reelCtaStamped > 0,
        reelCtaOverlayText: reelCtaStamped > 0 ? reelCtaText : null,
        account: account ? { id: account.id, label: account.label, email: account.email } : null,
        pageUrl: page.url(),
        savedAt: new Date().toISOString(),
        reused,
        ...(reused ? { priorExtraImagesCount: alreadyExtrasCount } : {}),
        ...(postSaveRetries > 0 ? { postSaveRetries } : {}),
        ...(galleryCreditExhausted ? { galleryCreditExhausted: true } : {}),
        ...(videoCreditExhausted ? { videoCreditExhausted: true } : {}),
        newExtraImages: extraGeneratedUrls.length,
        newVideos,
        galleryImageCount: requestedExtraCount,
        galleryPromptUsed: requestedExtraCount > 0 ? rawGalleryPrompt : null,
        videoFormats: effectiveCfg.videoFormats,
        mediaUrls,
        extraUrls: extraGeneratedUrls,
        savedByUrl,
        failedUrls,
        defaultImages,
        extraImages,
        carousels,
        reels,
        files,
      },
      null,
      2,
    ),
  );

  if (files.length === 0) {
    await page.screenshot({ path: path.join(dir, "debug.png"), fullPage: true }).catch(() => {});
    console.warn("  no files saved — a screenshot was written to debug.png");
  }

  const verification = await verifyRunCompleteness(dir, effectiveCfgWithGallery);
  if (existsSync(path.join(dir, "meta.json"))) {
    try {
      const updatedMeta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
      updatedMeta.verification = verification;
      await writeFile(path.join(dir, "meta.json"), JSON.stringify(updatedMeta, null, 2));
    } catch {
      // Non-fatal metadata update.
    }
  }

  await dedupeAsinGenerations(outRoot, { onlyAsin: asin });

  const didGenerate = !reused || extraGeneratedUrls.length > 0 || newVideos > 0;
  const creditExhausted = galleryCreditExhausted || videoCreditExhausted;
  return {
    dir,
    asin,
    generationId,
    carousels,
    defaultImages,
    extraImages,
    galleryPromptUsed: requestedExtraCount > 0 ? rawGalleryPrompt : null,
    newExtraImages: extraGeneratedUrls.length,
    reels,
    files,
    mediaUrls,
    reused,
    newVideos,
    didGenerate,
    ...(creditExhausted ? { creditExhausted: true } : {}),
    ...(galleryCreditExhausted ? { galleryCreditExhausted: true } : {}),
    ...(videoCreditExhausted ? { videoCreditExhausted: true } : {}),
    ...(postSaveRetries > 0 ? { postSaveRetries } : {}),
    verification,
    targetIgUserId,
    targetUsername,
    brandName: brandProfile?.brandName || targetUsername || null,
    watermarkApplied: Boolean(watermarkRes.watermarkText),
    watermarkedFor: watermarkRes.watermarkText,
  };
}

type DiskScanItem = {
  rel: string;
  kind: "carousel" | "reel";
  size: number;
};

async function scanRunMediaOnDisk(dir: string): Promise<{
  carousels: DiskScanItem[];
  reels: DiskScanItem[];
  maxCarouselNum: number;
  maxReelNum: number;
}> {
  const carousels: DiskScanItem[] = [];
  const reels: DiskScanItem[] = [];
  let maxCarouselNum = 0;
  let maxReelNum = 0;

  const track = (rel: string, kind: "carousel" | "reel", size: number) => {
    if (size <= 0) return;
    const item = { rel, kind, size };
    if (kind === "reel") {
      reels.push(item);
      const m = /^(\d+)-/.exec(path.basename(rel));
      if (m) maxReelNum = Math.max(maxReelNum, Number(m[1]));
    } else {
      carousels.push(item);
      const m = /^(\d+)-/.exec(path.basename(rel));
      if (m) maxCarouselNum = Math.max(maxCarouselNum, Number(m[1]));
    }
  };

  for (const [sub, extSet, kind] of [
    ["carousels", CAROUSEL_EXT, "carousel"],
    ["reels", REEL_EXT, "reel"],
  ] as const) {
    const subDir = path.join(dir, sub);
    if (!existsSync(subDir)) continue;
    const files = await readdir(subDir, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile() || /\.ig\.jpg$/i.test(f.name)) continue;
      if (!extSet.has(path.extname(f.name).toLowerCase())) continue;
      const st = await stat(path.join(subDir, f.name)).catch(() => null);
      if (st?.isFile()) track(`${sub}/${f.name}`, kind, st.size);
    }
  }

  const topFiles = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const f of topFiles) {
    if (!f.isFile() || f.name === "debug.png" || /\.ig\.jpg$/i.test(f.name)) continue;
    const ext = path.extname(f.name).toLowerCase();
    if (!CAROUSEL_EXT.has(ext) && !REEL_EXT.has(ext)) continue;
    const st = await stat(path.join(dir, f.name)).catch(() => null);
    if (st?.isFile()) track(f.name, REEL_EXT.has(ext) ? "reel" : "carousel", st.size);
  }

  carousels.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
  reels.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
  return { carousels, reels, maxCarouselNum, maxReelNum };
}

/**
 * Verifies a generation directory against its `meta.json` `mediaUrls`, failed downloads,
 * and configured `videoFormats` count so incomplete runs can be recovered or rerun.
 */
export async function verifyRunCompleteness(
  dir: string,
  cfg: Pick<SiteConfig, "url" | "videoFormats" | "output"> & { galleryImageCount?: number },
): Promise<RunVerification> {
  const disk = await scanRunMediaOnDisk(dir);
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
  } catch {
    // Runs without meta.json fall back strictly to disk counts & config.
  }

  const mediaUrls = Array.isArray(meta.mediaUrls)
    ? meta.mediaUrls.filter((u): u is string => typeof u === "string" && u.length > 0)
    : [];
  const savedByUrl =
    meta.savedByUrl && typeof meta.savedByUrl === "object" ? (meta.savedByUrl as Record<string, string>) : {};
  const failedUrls = Array.isArray(meta.failedUrls) ? meta.failedUrls : [];

  let urlImgCount = 0;
  let urlVidCount = 0;
  for (const url of mediaUrls) {
    const byMap = savedByUrl[url];
    const kind = byMap?.startsWith("reels/") ? "reel" : byMap?.startsWith("carousels/") ? "carousel" : classifyMediaUrl(url);
    if (kind === "reel") urlVidCount++;
    else if (kind === "carousel") urlImgCount++;
  }

  const isPixiiProd =
    /pixii\.ai/i.test(String(meta.site ?? "")) ||
    /pixii\.ai/i.test(String(meta.pageUrl ?? "")) ||
    /pixii\.ai/i.test(cfg.url);
  const recordedExtras = Array.isArray(meta.extraImages)
    ? meta.extraImages.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  const expectedExtraImages =
    typeof meta.galleryImageCount === "number"
      ? Math.max(0, meta.galleryImageCount)
      : disk.reels.length === 0 && !meta.newVideos && (Array.isArray(meta.extraImages) || !existsSync(path.join(dir, "meta.json")))
        ? Math.max(0, cfg.galleryImageCount ?? 0)
        : 0;
  const recordedDefaults = Array.isArray(meta.defaultImages)
    ? meta.defaultImages.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  const hasExplicitPriorExtras =
    typeof meta.priorExtraImagesCount === "number" && Number.isFinite(meta.priorExtraImagesCount);
  const priorExtras = hasExplicitPriorExtras
    ? Math.max(0, meta.priorExtraImagesCount as number)
    : 0;
  const reusedUnsplitExtras = meta.reused === true && recordedExtras.length === 0 && !hasExplicitPriorExtras;
  const pureDefaultsCount = Math.max(0, recordedDefaults.length - priorExtras);
  const minExpectedWithExtras =
    expectedExtraImages > 0 && Array.isArray(meta.defaultImages) && !reusedUnsplitExtras
      ? Math.max(isPixiiProd ? 6 : 1, pureDefaultsCount) + expectedExtraImages
      : isPixiiProd
        ? 6 + expectedExtraImages
        : 1 + (reusedUnsplitExtras ? expectedExtraImages : 0);
  const expectedCarousels = Math.max(urlImgCount, minExpectedWithExtras);
  const configuredVideoFormats = Array.isArray(meta.videoFormats) ? meta.videoFormats : cfg.videoFormats;
  const expectedReels = Math.max(configuredVideoFormats.length, urlVidCount);

  const carouselsSaved = disk.carousels.length;
  const reelsSaved = disk.reels.length;
  const missingCarousels = Math.max(0, expectedCarousels - carouselsSaved);
  const missingReels = Math.max(0, expectedReels - reelsSaved);
  const failedDownloads = failedUrls.length;

  let recoverableUrls = 0;
  for (const url of mediaUrls) {
    if (!/^https?:\/\//i.test(url)) continue;
    const mapped = savedByUrl[url];
    if (mapped && existsSync(path.join(dir, mapped))) continue;
    const kind = classifyMediaUrl(url);
    if ((kind === "carousel" && carouselsSaved < urlImgCount) || (kind === "reel" && reelsSaved < urlVidCount) || !mapped) {
      if (carouselsSaved < urlImgCount || reelsSaved < urlVidCount) recoverableUrls++;
    }
  }

  const reasons: string[] = [];
  if (carouselsSaved === 0) {
    reasons.push("no carousel images saved");
  } else if (missingCarousels > 0) {
    reasons.push(`missing ${missingCarousels} image(s) (${carouselsSaved}/${expectedCarousels})`);
  }
  if (missingReels > 0) {
    reasons.push(`missing ${missingReels} reel(s) (${reelsSaved}/${expectedReels})`);
  }
  if (failedDownloads > 0 && reasons.length === 0) {
    reasons.push(`${failedDownloads} failed download(s)`);
  }

  return {
    complete: missingCarousels === 0 && missingReels === 0 && failedDownloads === 0,
    carouselsSaved,
    expectedCarousels,
    ...(recordedDefaults.length > 0 ? { defaultCarousels: recordedDefaults.length } : {}),
    ...(expectedExtraImages > 0 || recordedExtras.length > 0
      ? { extraCarousels: recordedExtras.length, expectedExtraImages }
      : {}),
    reelsSaved,
    expectedReels,
    missingCarousels,
    missingReels,
    failedDownloads,
    recoverableUrls,
    reasons,
  };
}

/**
 * Downloads any missing HTTP(S) `mediaUrls` recorded in `meta.json` directly to disk
 * without opening a browser or consuming Pixii credits, avoiding duplicates via byte-size
 * / SHA-256 matching against already-saved files.
 */
export async function repairRunFromMetaUrls(
  dir: string,
  cfg: Pick<SiteConfig, "url" | "videoFormats" | "output"> & { galleryImageCount?: number },
): Promise<{ repaired: number; verification: RunVerification; errors: string[] }> {
  const metaPath = path.join(dir, "meta.json");
  if (!existsSync(metaPath)) {
    return { repaired: 0, verification: await verifyRunCompleteness(dir, cfg), errors: [] };
  }

  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
  } catch {
    return { repaired: 0, verification: await verifyRunCompleteness(dir, cfg), errors: ["Invalid meta.json"] };
  }

  const mediaUrls = Array.isArray(meta.mediaUrls)
    ? meta.mediaUrls.filter((u): u is string => typeof u === "string" && u.length > 0)
    : [];
  const savedByUrl: Record<string, string> =
    meta.savedByUrl && typeof meta.savedByUrl === "object" ? { ...(meta.savedByUrl as Record<string, string>) } : {};

  const disk = await scanRunMediaOnDisk(dir);
  const counters = {
    carousels: Math.max(disk.maxCarouselNum, disk.carousels.length),
    reels: Math.max(disk.maxReelNum, disk.reels.length),
  };

  // Track unclaimed disk files so legacy meta.json runs without savedByUrl don't duplicate existing files.
  const unclaimed = [...disk.carousels, ...disk.reels].filter((d) => !Object.values(savedByUrl).includes(d.rel));
  const diskHashCache = new Map<string, string>();
  const hashOfRel = async (rel: string) => {
    let h = diskHashCache.get(rel);
    if (!h) {
      h = sha256Hex(await readFile(path.join(dir, rel)));
      diskHashCache.set(rel, h);
    }
    return h;
  };

  let repaired = 0;
  const remainingFailed: Array<{ url: string; error: string }> = [];
  const errors: string[] = [];

  for (const url of mediaUrls) {
    const mapped = savedByUrl[url];
    if (mapped && existsSync(path.join(dir, mapped))) continue;
    if (!/^https?:\/\//i.test(url)) continue;

    const urlKind = classifyMediaUrl(url);
    let matchedExisting: DiskScanItem | null = null;
    try {
      const head = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(10_000) });
      const headLen = head.ok ? Number(head.headers.get("content-length") || 0) : 0;
      if (headLen > 0) {
        const idx = unclaimed.findIndex((u) => u.size === headLen && (urlKind === "unknown" || u.kind === urlKind));
        if (idx >= 0) {
          matchedExisting = unclaimed.splice(idx, 1)[0];
        }
      }
    } catch {
      // Fall through to full GET download below.
    }

    if (matchedExisting) {
      savedByUrl[url] = matchedExisting.rel;
      continue;
    }

    try {
      const { bytes, contentType } = await fetchHttpBytesWithRetry(null, url, 3);
      if (bytes.byteLength < cfg.output.minBytes) continue;
      if (contentType && !/^(image|video)\//.test(contentType)) continue;
      if (/svg/i.test(contentType)) continue;

      const sameSizeIdx = unclaimed.findIndex((u) => u.size === bytes.byteLength);
      if (sameSizeIdx >= 0) {
        const h = sha256Hex(bytes);
        if ((await hashOfRel(unclaimed[sameSizeIdx].rel)) === h) {
          const hit = unclaimed.splice(sameSizeIdx, 1)[0];
          savedByUrl[url] = hit.rel;
          continue;
        }
      }

      const fromUrl = path.extname(new URL(url).pathname).split("?")[0].toLowerCase();
      const ext = EXT_BY_TYPE[contentType] ?? (fromUrl.length <= 5 && fromUrl.length > 1 ? fromUrl : ".bin");
      const isVideo = /^video\//i.test(contentType) || REEL_EXT.has(ext.toLowerCase());
      const folder = isVideo ? "reels" : "carousels";
      const prefix = isVideo ? "reel" : "carousel";
      let num = isVideo ? ++counters.reels : ++counters.carousels;
      let rel = `${folder}/${String(num).padStart(2, "0")}-${prefix}${ext}`;
      while (existsSync(path.join(dir, rel))) {
        num = isVideo ? ++counters.reels : ++counters.carousels;
        rel = `${folder}/${String(num).padStart(2, "0")}-${prefix}${ext}`;
      }
      await mkdir(path.join(dir, folder), { recursive: true });
      await writeFile(path.join(dir, rel), bytes);
      savedByUrl[url] = rel;
      repaired++;
    } catch (err) {
      const msg = (err as Error).message || String(err);
      errors.push(`${url.slice(0, 70)}: ${msg}`);
      remainingFailed.push({ url, error: msg });
    }
  }

  const finalDisk = await scanRunMediaOnDisk(dir);
  meta.carousels = finalDisk.carousels.map((d) => d.rel);
  meta.reels = finalDisk.reels.map((d) => d.rel);
  meta.files = [...meta.carousels as string[], ...meta.reels as string[]];
  meta.savedByUrl = savedByUrl;
  meta.failedUrls = remainingFailed;
  await writeFile(metaPath, JSON.stringify(meta, null, 2));

  const verification = await verifyRunCompleteness(dir, cfg);
  meta.verification = verification;
  await writeFile(metaPath, JSON.stringify(meta, null, 2));

  return { repaired, verification, errors };
}

async function mediaSummaryForDedupe(dir: string): Promise<{ hasMedia: boolean; score: number; sortHintComplete: number; pubRank: number }> {
  const disk = await scanRunMediaOnDisk(dir);
  const count = disk.carousels.length + disk.reels.length;
  let completeRank = 0;
  try {
    const meta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
    const v = meta.verification as { complete?: boolean } | undefined;
    if (v?.complete === true) completeRank = 1;
  } catch {
    // No meta verification recorded.
  }
  const pubRank = existsSync(path.join(dir, "published.json")) ? 1 : 0;
  return { hasMedia: count > 0, score: count, sortHintComplete: completeRank, pubRank };
}

export type DedupeReport = {
  asin: string;
  kept: string;
  removed: string[];
};

/**
 * If duplicate generations exist for an ASIN inside `outRoot`, keeps the most
 * complete populated generation (preferring verified/more assets, then latest
 * savedAt / generationId) and deletes older/weaker duplicates and empty failed runs.
 */
export async function dedupeAsinGenerations(
  outRoot: string,
  options: { onlyAsin?: string; activeDir?: string | null } = {},
): Promise<DedupeReport[]> {
  if (!existsSync(outRoot)) return [];

  const targetAsin = options.onlyAsin ? asinFolderName(options.onlyAsin) : null;
  const activeResolved = options.activeDir ? path.resolve(options.activeDir) : null;

  type Candidate = {
    asin: string;
    dir: string;
    relId: string;
    sortKey: string;
    hasMedia: boolean;
    mediaScore: number;
    completeRank: number;
    pubRank: number;
    hasMeta: boolean;
  };

  const candidatesList: Candidate[] = [];
  const readMetaInfo = async (dir: string, fallbackAsin: string, fallbackGenId: string) => {
    let meta: Record<string, unknown> = {};
    const hasMeta = existsSync(path.join(dir, "meta.json"));
    if (hasMeta) {
      try {
        meta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as Record<string, unknown>;
      } catch {
        // Ignore broken meta.json.
      }
    }
    const rawAsin =
      typeof meta.asin === "string" && meta.asin.trim()
        ? meta.asin.trim()
        : typeof meta.input === "string" && meta.input.trim()
          ? meta.input.trim()
          : fallbackAsin;
    const asin = asinFolderName(rawAsin);
    const generationId =
      typeof meta.generationId === "string" && meta.generationId.trim() ? meta.generationId.trim() : fallbackGenId;
    const savedAt = typeof meta.savedAt === "string" ? meta.savedAt : "";
    return { asin, generationId, savedAt, hasMeta };
  };

  const topEntries = await readdir(outRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of topEntries) {
    if (!entry.isDirectory() || entry.name === "scrape" || entry.name.startsWith(".")) continue;
    const topDir = path.join(outRoot, entry.name);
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
        if (activeResolved && path.resolve(genDir) === activeResolved) continue;
        const info = await readMetaInfo(genDir, entry.name, sub.name);
        if (targetAsin && info.asin !== targetAsin) continue;
        const summary = await mediaSummaryForDedupe(genDir);
        candidatesList.push({
          asin: info.asin,
          dir: genDir,
          relId: `${entry.name}/${sub.name}`,
          sortKey: `${info.savedAt}|${info.generationId}|${sub.name}`,
          hasMedia: summary.hasMedia,
          mediaScore: summary.score,
          completeRank: summary.sortHintComplete,
          pubRank: summary.pubRank,
          hasMeta: info.hasMeta,
        });
      }
    } else {
      if (activeResolved && path.resolve(topDir) === activeResolved) continue;
      const legacyMatch = /^(\d{8}-\d{6})-(.+)$/.exec(entry.name);
      const fallbackAsin = legacyMatch?.[2] ?? entry.name;
      const fallbackGen = legacyMatch?.[1] ?? entry.name;
      const info = await readMetaInfo(topDir, fallbackAsin, fallbackGen);
      if (targetAsin && info.asin !== targetAsin) continue;
      const summary = await mediaSummaryForDedupe(topDir);
      candidatesList.push({
        asin: info.asin,
        dir: topDir,
        relId: entry.name,
        sortKey: `${info.savedAt}|${info.generationId}|${entry.name}`,
        hasMedia: summary.hasMedia,
        mediaScore: summary.score,
        completeRank: summary.sortHintComplete,
        pubRank: summary.pubRank,
        hasMeta: info.hasMeta,
      });
    }
  }

  const byAsin = new Map<string, Candidate[]>();
  for (const item of candidatesList) {
    const list = byAsin.get(item.asin) ?? [];
    list.push(item);
    byAsin.set(item.asin, list);
  }

  const hostedFile = path.join(outRoot, ".hosted.json");
  let hostedCache: Record<string, { url: string; size: number }> | null = null;
  let hostedDirty = false;
  const pruneHosted = async (prefix: string) => {
    if (hostedCache === null) {
      try {
        hostedCache = JSON.parse(await readFile(hostedFile, "utf8")) as Record<string, { url: string; size: number }>;
      } catch {
        hostedCache = {};
      }
    }
    for (const key of Object.keys(hostedCache)) {
      if (key.startsWith(`${prefix}/`)) {
        delete hostedCache[key];
        hostedDirty = true;
      }
    }
  };

  const reports: DedupeReport[] = [];
  for (const [asin, group] of byAsin) {
    const populated = group
      .filter((g) => g.hasMedia)
      .sort((a, b) => b.pubRank - a.pubRank || b.completeRank - a.completeRank || b.mediaScore - a.mediaScore || b.sortKey.localeCompare(a.sortKey));
    const emptyDone = group.filter((g) => !g.hasMedia && g.hasMeta).sort((a, b) => b.sortKey.localeCompare(a.sortKey));
    const emptyAborted = group.filter((g) => !g.hasMedia && !g.hasMeta && g.pubRank === 0);

    let keeper: Candidate | null = null;
    let toRemove: Candidate[] = [];
    if (populated.length > 0) {
      keeper = populated[0];
      toRemove = [...populated.slice(1), ...emptyDone, ...emptyAborted];
    } else if (emptyDone.length > 1) {
      keeper = emptyDone[0];
      toRemove = emptyDone.slice(1);
    }

    if (!keeper || toRemove.length === 0) continue;
    const removedIds: string[] = [];
    for (const old of toRemove) {
      await rm(old.dir, { recursive: true, force: true });
      await pruneHosted(old.relId);
      removedIds.push(old.relId);
    }
    reports.push({ asin, kept: keeper.relId, removed: removedIds });
  }

  if (hostedDirty && hostedCache) {
    await writeFile(hostedFile, JSON.stringify(hostedCache, null, 2), "utf8").catch(() => {});
  }
  return reports;
}

/**
 * Migrates flat legacy folders (`out/<stamp>-<asin>/01-result.*`) into
 * structured `out/<ASIN>/<stamp>/{carousels,reels}/` directories and removes
 * empty aborted directories. Idempotent: safe to run repeatedly.
 */
export async function migrateLegacyOutputs(outRoot: string): Promise<{
  moved: Array<{ from: string; to: string; carousels: number; reels: number }>;
  removedEmpty: string[];
}> {
  const moved: Array<{ from: string; to: string; carousels: number; reels: number }> = [];
  const removedEmpty: string[] = [];
  if (!existsSync(outRoot)) return { moved, removedEmpty };

  let hostedCache: Record<string, { url: string; size: number }> = {};
  const hostedFile = path.join(outRoot, ".hosted.json");
  try {
    hostedCache = JSON.parse(await readFile(hostedFile, "utf8")) as Record<string, { url: string; size: number }>;
  } catch {
    // No hosted cache yet.
  }
  let hostedChanged = false;

  const topEntries = await readdir(outRoot, { withFileTypes: true });
  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "scrape" || entry.name.startsWith(".")) continue;

    const match = /^(\d{8}-\d{6})-([a-z0-9-]+)$/i.exec(entry.name);
    if (!match) continue;

    const legacyDir = path.join(outRoot, entry.name);
    const items = await readdir(legacyDir, { withFileTypes: true });
    if (items.length === 0) {
      await rm(legacyDir, { recursive: true, force: true });
      removedEmpty.push(entry.name);
      continue;
    }

    let meta: Record<string, any> = {};
    try {
      meta = JSON.parse(await readFile(path.join(legacyDir, "meta.json"), "utf8")) as Record<string, any>;
    } catch {
      // Partial legacy run without meta.json.
    }

    const mediaFiles = items.filter((it) => it.isFile() && it.name !== "meta.json" && it.name !== "published.json");
    const realMedia = mediaFiles.filter((it) => {
      const ext = path.extname(it.name).toLowerCase();
      return (CAROUSEL_EXT.has(ext) || REEL_EXT.has(ext)) && it.name !== "debug.png" && !/\.ig\.jpg$/i.test(it.name);
    });
    const hasPublished = items.some((it) => it.isFile() && it.name === "published.json");
    if (realMedia.length === 0 && !hasPublished) {
      // Leftover debug-only or svg-only aborted run — remove empty failed stub when there's no media/published history
      const onlyDebugOrSvg = mediaFiles.every((it) => it.name === "debug.png" || path.extname(it.name).toLowerCase() === ".svg");
      if (onlyDebugOrSvg) {
        await rm(legacyDir, { recursive: true, force: true });
        removedEmpty.push(entry.name);
        continue;
      }
    }

    const rawItem = typeof meta.input === "string" && meta.input.trim() ? meta.input.trim() : match[2];
    const asin = asinFolderName(rawItem);
    const { dir: destDir, generationId } = uniqueGenerationDir(outRoot, asin, match[1]);
    await mkdir(path.join(destDir, "carousels"), { recursive: true });
    await mkdir(path.join(destDir, "reels"), { recursive: true });

    const fileMap = new Map<string, string>();
    const carousels: string[] = [];
    const reels: string[] = [];
    const allFiles: string[] = [];

    for (const f of mediaFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      const ext = path.extname(f.name).toLowerCase();
      let rel = f.name;
      if (f.name !== "debug.png" && !/\.ig\.jpg$/i.test(f.name)) {
        if (CAROUSEL_EXT.has(ext)) {
          rel = `carousels/${f.name}`;
          carousels.push(rel);
        } else if (REEL_EXT.has(ext)) {
          rel = `reels/${f.name}`;
          reels.push(rel);
        }
      } else if (/\.ig\.jpg$/i.test(f.name)) {
        rel = `carousels/${f.name}`;
      }
      await rename(path.join(legacyDir, f.name), path.join(destDir, rel));
      fileMap.set(f.name, rel);
      allFiles.push(rel);

      const oldKey = `${entry.name}/${f.name}`;
      const newKey = `${asin}/${generationId}/${rel}`;
      if (hostedCache[oldKey]) {
        hostedCache[newKey] = hostedCache[oldKey];
        delete hostedCache[oldKey];
        hostedChanged = true;
      }
    }

    if (hasPublished) {
      try {
        const pub = JSON.parse(await readFile(path.join(legacyDir, "published.json"), "utf8"));
        if (Array.isArray(pub)) {
          const updated = pub.map((p: any) => ({
            ...p,
            files: Array.isArray(p.files) ? p.files.map((fn: string) => fileMap.get(fn) ?? fn) : p.files,
          }));
          await writeFile(path.join(destDir, "published.json"), `${JSON.stringify(updated, null, 2)}\n`, "utf8");
        }
      } catch {
        // ignore broken published.json
      }
    }

    const updatedMeta = {
      ...meta,
      input: meta.input ?? rawItem,
      asin,
      generationId,
      carousels,
      reels,
      files: allFiles,
    };
    await writeFile(path.join(destDir, "meta.json"), JSON.stringify(updatedMeta, null, 2), "utf8");
    await rm(legacyDir, { recursive: true, force: true });
    moved.push({ from: entry.name, to: `${asin}/${generationId}`, carousels: carousels.length, reels: reels.length });
  }

  if (hostedChanged) {
    await writeFile(hostedFile, JSON.stringify(hostedCache, null, 2), "utf8").catch(() => {});
  }
  await dedupeAsinGenerations(outRoot);
  return { moved, removedEmpty };
}
