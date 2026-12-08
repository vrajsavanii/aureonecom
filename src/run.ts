import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { chromium, type BrowserContext, type Locator, type Page } from "playwright";
import { hydrateContextFromSession, type PixiiAccount } from "./accounts";
import {
  applyBrandingToRunMedia,
  buildBrandedVideoPrompt,
  buildPixiiVisualPrompt,
  normalizeBrandProfile,
  type IgBrandProfile,
} from "./branding";
import { DEFAULT_VIDEO_PROMPT, type SiteConfig } from "./config";

/** Persistent profile: log in once, every later run reuses the session. */
export const PROFILE_DIR = path.resolve(".browser-profile");

export type RunVerification = {
  complete: boolean;
  carouselsSaved: number;
  expectedCarousels: number;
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
  reels: string[];
  files: string[];
  mediaUrls: string[];
  reused: boolean;
  newVideos: number;
  didGenerate: boolean;
  verification: RunVerification;
  targetIgUserId?: string | null;
  targetUsername?: string | null;
  brandName?: string | null;
  watermarkApplied?: boolean;
  watermarkedFor?: string | null;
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
    await page.waitForTimeout(300);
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
  await page.getByRole("button", { name: /^Login$/i }).first().click();

  try {
    await page.waitForURL((u) => !/\/login/i.test(u.toString()), { timeout: 45_000 });
  } catch {
    throw new Error(`Pixii login failed or stalled for ${email} (still on ${page.url()})`);
  }

  await page.waitForTimeout(2_500);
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
    await page.waitForTimeout(300);
  }
  return null;
}

/** Like pickOptional, but prioritizes a currently visible element matching the selector candidates. */
async function pickVisibleOptional(page: Page, spec: string, timeoutMs: number): Promise<Locator | null> {
  const list = candidates(spec);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const one of list) {
      try {
        const base = toLocator(page, one);
        const count = await base.count();
        for (let i = 0; i < count; i++) {
          const candidate = base.nth(i);
          if (await candidate.isVisible().catch(() => false)) return candidate;
        }
      } catch {
        // Not a valid/allowed selector on this page — try the next fallback.
      }
    }
    await page.waitForTimeout(300);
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

/** Saves one media URL into carousels/ (images) or reels/ (videos); null when too small or non-media. */
async function saveMedia(
  context: BrowserContext | null,
  page: Page | null,
  url: string,
  dir: string,
  counters: { carousels: number; reels: number },
  minBytes: number,
): Promise<SavedMedia | null> {
  let bytes: Buffer;
  let contentType = "";

  if (url.startsWith("data:")) {
    const [head, b64] = url.split(",", 2);
    if (!b64) return null;
    contentType = head.slice(5).split(";")[0] || "";
    bytes = Buffer.from(b64, "base64");
  } else if (url.startsWith("blob:")) {
    if (!page) return null;
    // blob URLs only exist inside the page, so read both bytes and MIME type there.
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
  return { path: rel, kind: isVideo ? "reel" : "carousel", url, size: bytes.byteLength };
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
  while (Date.now() < deadline) {
    const found = await collectMedia(page, spec);
    if (found.length > baseline) return found;
    await page.waitForTimeout(1_000);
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

    const label = [...document.querySelectorAll("div,span,p,label")].find((n) => {
      if (n.children.length > 0) return false;
      const t = (n.textContent ?? "").trim();
      return /^format\s*:?$/i.test(t) || /^video\s+format\s*:?$/i.test(t);
    });
    let box = label?.parentElement ?? null;
    for (let i = 0; i < 4 && box; i++) {
      const btn = [...box.querySelectorAll('button, [role="combobox"], [role="button"]')].find(isVisibleEl);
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

/** Picks a format in the Video panel and checks the dropdown really shows it. */
async function chooseVideoFormat(page: Page, cfg: SiteConfig, format: string) {
  let found = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    found = await markFormatTrigger(page);
    if (found) break;
    await page.waitForTimeout(500);
  }
  if (!found) throw new Error("Could not find the video Format dropdown");
  await page.locator('[data-video-format="1"]').scrollIntoViewIfNeeded().catch(() => {});
  await page.click('[data-video-format="1"]', { timeout: 20_000 });
  await page.waitForTimeout(900);

  await clickSpec(page, cfg.selectors.videoFormatOption.replace(/\{name\}/g, format), `video format ${format}`);
  await page.waitForTimeout(1_200);

  await markFormatTrigger(page);
  const shown = ((await page.innerText('[data-video-format="1"]').catch(() => "")) || "").replace(/\s+/g, " ").trim();
  const wanted = format.split(" ").pop() ?? format;
  if (!shown.toLowerCase().includes(wanted.toLowerCase())) {
    throw new Error(`The video format did not switch to ${format} — the dropdown shows "${shown}"`);
  }
  console.log(`  · video format is ${shown}`);
}

/** Waits for the countdown banner to clear and a new <video> card with populated source to appear. */
async function waitForVideo(page: Page, before: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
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
    if (state.videos > before && state.readyVideos > before && !state.busy) return;
    await page.waitForTimeout(4_000);
  }
  throw new Error(`The video was still generating after ${Math.round(timeoutMs / 60_000)} minutes`);
}

/** Right-hand Video panel: pick the format, press Generate Video, wait for the result. */
async function runVideoStage(page: Page, cfg: SiteConfig, prompt: string, onEvent: ProgressFn, dir: string): Promise<number> {
  // A listing that already has videos keeps them: never pay twice for the same result.
  const already = await page.locator("video").count();
  const formats = cfg.videoFormats.slice(already);
  for (let i = 0; i < Math.min(already, cfg.videoFormats.length); i++) {
    onEvent({ kind: "skip", step: `video-${i + 1}`, detail: "Already generated on this listing" });
  }
  if (formats.length === 0) {
    console.log(`  · ${already} video(s) already on this listing — skipping video generation`);
    return 0;
  }
  if (already > 0) console.log(`  · ${already} video(s) already there — generating the remaining ${formats.length}`);

  let generated = 0;
  for (const [i, format] of formats.entries()) {
    let genVisible = false;
    for (const one of candidates(cfg.selectors.videoGenerateButton)) {
      if (await toLocator(page, one).first().isVisible().catch(() => false)) {
        genVisible = true;
        break;
      }
    }
    if (!genVisible) {
      const exactVideoTile = page.getByRole("button", { name: "Video", exact: true }).first();
      if (await exactVideoTile.isVisible().catch(() => false)) {
        await exactVideoTile.click({ timeout: 20_000 });
      } else {
        await clickSpec(page, cfg.selectors.videoTile, "Video tile", dir);
      }
      await page.waitForTimeout(1_800);
    }

    console.log(`  · video ${already + i + 1}/${cfg.videoFormats.length}: ${format}`);
    onEvent({ kind: "step", step: `video-${already + i + 1}`, detail: `Generating ${format}…` });
    await chooseVideoFormat(page, cfg, format);

    const videoPrompt = (typeof cfg.videoPrompt === "string" ? cfg.videoPrompt : DEFAULT_VIDEO_PROMPT).trim() || prompt.trim();
    if (videoPrompt && cfg.selectors.videoIdeaBox.trim()) {
      const box = await pickVisibleOptional(page, cfg.selectors.videoIdeaBox, 12_000);
      if (box) {
        await box.scrollIntoViewIfNeeded().catch(() => {});
        await box.click().catch(() => {});
        await box.fill(videoPrompt);
        console.log(`  · video prompt: ${videoPrompt}`);
      } else {
        console.warn(`  ! video prompt box not found (${cfg.selectors.videoIdeaBox}) — generating without prompt`);
      }
    }

    const before = await page.locator("video").count();
    await clickSpec(page, cfg.selectors.videoGenerateButton, "Generate Video button", dir);
    await waitForVideo(page, before, cfg.timing.videoTimeoutMs);
    generated++;
    console.log(`  · video ${already + i + 1} ready`);
    onEvent({ kind: "finish", step: `video-${already + i + 1}` });
    await page.waitForTimeout(2_000);
  }
  return generated;
}

/**
 * The gallery loads thumbnails lazily (inside window or scrollable main panes), so scroll
 * top-to-bottom before collecting or only the first screenful ends up saved.
 */
async function scrollThrough(page: Page, steps = 10) {
  await page.mouse.move(500, 500).catch(() => {});
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, 900).catch(() => {});
    await page.evaluate((stepIdx) => {
      for (const el of document.querySelectorAll("main, [role='main'], section, div")) {
        if (el.scrollHeight > el.clientHeight + 40 && el.clientHeight > 120) {
          el.scrollTop = Math.min(el.scrollHeight, Math.round((el.scrollHeight * (stepIdx + 1)) / 8));
        }
      }
    }, i).catch(() => {});
    await page.waitForTimeout(350);
  }
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    for (const el of document.querySelectorAll("main, [role='main'], section, div")) {
      if (el.scrollHeight > el.clientHeight + 40) el.scrollTop = 0;
    }
  }).catch(() => {});
  await page.waitForTimeout(500);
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
    await page.waitForTimeout(1_200);

    const shown = ((await trigger.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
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
async function detectPixiiLimitError(page: Page): Promise<string | null> {
  await page.waitForTimeout(800);
  const alerts = page.locator('[role="alert"], [data-sonner-toast], [role="dialog"], .toast');
  const count = await alerts.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const txt = ((await alerts.nth(i).innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
    if (/(out of credits|insufficient credits|no credits|0 credits|credits? exhausted|credit limit|not enough credits|monthly limit|free limit)/i.test(txt)) {
      return txt.slice(0, 140);
    }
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
  account?: Pick<PixiiAccount, "id" | "label" | "email" | "password"> | null,
  options: {
    skipRecentWork?: boolean;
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
  const effectiveCfg = brandProfile
    ? {
        ...cfg,
        videoPrompt: buildBrandedVideoPrompt({
          baseVideoPrompt: cfg.videoPrompt,
          profile: brandProfile,
          username: targetUsername,
          userPrompt: prompt,
        }),
      }
    : cfg;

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
  let reused = false;
  if (!options.skipRecentWork && effectiveCfg.selectors.recentWorkItem.trim()) {
    const spec = effectiveCfg.selectors.recentWorkItem.replace(/\{item\}/g, item);
    let existing = await pickOptional(page, spec, 20_000);
    if (!existing) {
      // The sidebar fills in late on a cold load; one reload usually brings it back.
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      existing = await pickOptional(page, spec, 20_000);
    }
    if (existing) {
      await existing.scrollIntoViewIfNeeded().catch(() => {});
      await existing.click({ timeout: 30_000 });
      await page.waitForTimeout(2_500);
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
    await clickSpec(page, effectiveCfg.selectors.visualsButton, "Go to Visuals button", dir);
    console.log(`  · clicked Go to Visuals (${page.url()})`);
    await page.waitForTimeout(2_500);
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

  onEvent({ kind: "finish", step: "images" });

  await page.waitForTimeout(effectiveCfg.timing.settleMs);
  await scrollThrough(page);

  // The right-hand Video panel generates the UGC / listing videos, one per format.
  let newVideos = 0;
  if (effectiveCfg.videoFormats.length > 0 && effectiveCfg.selectors.videoGenerateButton.trim()) {
    newVideos = await runVideoStage(page, effectiveCfg, visualPrompt, onEvent, dir);
    await page.waitForTimeout(3_000);
    await scrollThrough(page);
  }

  // Results stream in one by one: keep sampling until the count stops changing.
  let stable = 0;
  for (let attempt = 0; attempt < 25 && stable < 3; attempt++) {
    const now = await collectMedia(page, effectiveCfg.selectors.resultMedia);
    stable = now.length === mediaUrls.length ? stable + 1 : 0;
    mediaUrls = now;
    await page.waitForTimeout(2_000);
  }

  onEvent({ kind: "step", step: "save" });
  const carousels: string[] = [];
  const reels: string[] = [];
  const files: string[] = [];
  const counters = { carousels: 0, reels: 0 };
  const savedByUrl: Record<string, string> = {};
  const failedUrls: Array<{ url: string; error: string }> = [];

  const trySaveBatch = async (urlsToTry: string[]) => {
    for (const url of urlsToTry) {
      if (savedByUrl[url]) continue;
      try {
        const saved = await saveMedia(context, page, url, dir, counters, effectiveCfg.output.minBytes);
        if (saved) {
          savedByUrl[url] = saved.path;
          files.push(saved.path);
          if (saved.kind === "reel") reels.push(saved.path);
          else carousels.push(saved.path);
        }
      } catch (err) {
        const msg = (err as Error).message || String(err);
        failedUrls.push({ url, error: msg });
        console.warn(`  ! could not save ${url.slice(0, 80)}: ${msg}`);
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
    await page.waitForTimeout(2_500);
    await scrollThrough(page);
    const refreshed = await collectMedia(page, effectiveCfg.selectors.resultMedia);
    const merged = [...new Set([...retryUrls, ...refreshed.filter((u) => !savedByUrl[u])])];
    mediaUrls = [...new Set([...mediaUrls, ...refreshed])];
    await trySaveBatch(merged);
  }

  // Ensure missing videos are generated/collected before closing the listing page.
  if (effectiveCfg.videoFormats.length > 0 && effectiveCfg.selectors.videoGenerateButton.trim() && reels.length < effectiveCfg.videoFormats.length) {
    const domVideos = await page.locator("video").count().catch(() => 0);
    if (domVideos < effectiveCfg.videoFormats.length) {
      console.log(`  · ${domVideos}/${effectiveCfg.videoFormats.length} video(s) on page — completing missing video(s)…`);
      const extraVideos = await runVideoStage(page, effectiveCfg, visualPrompt, onEvent, dir);
      newVideos += extraVideos;
      await page.waitForTimeout(3_000);
    }
    await scrollThrough(page);
    const refreshed = await collectMedia(page, effectiveCfg.selectors.resultMedia);
    mediaUrls = [...new Set([...mediaUrls, ...refreshed])];
    await trySaveBatch(refreshed.filter((u) => !savedByUrl[u]));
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
        account: account ? { id: account.id, label: account.label, email: account.email } : null,
        pageUrl: page.url(),
        savedAt: new Date().toISOString(),
        reused,
        newVideos,
        mediaUrls,
        savedByUrl,
        failedUrls,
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

  const verification = await verifyRunCompleteness(dir, effectiveCfg);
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

  const didGenerate = !reused || newVideos > 0;
  return {
    dir,
    asin,
    generationId,
    carousels,
    reels,
    files,
    mediaUrls,
    reused,
    newVideos,
    didGenerate,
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
  cfg: Pick<SiteConfig, "url" | "videoFormats" | "output">,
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

  const isPixiiProd = /pixii\.ai/i.test(String(meta.site ?? "")) || /pixii\.ai/i.test(cfg.url);
  const expectedCarousels = Math.max(urlImgCount, isPixiiProd ? 6 : 1);
  const expectedReels = Math.max(cfg.videoFormats.length, urlVidCount);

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
  cfg: Pick<SiteConfig, "url" | "videoFormats" | "output">,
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

    let keeper: Candidate | null = null;
    let toRemove: Candidate[] = [];
    if (populated.length > 0) {
      keeper = populated[0];
      toRemove = [...populated.slice(1), ...emptyDone];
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
