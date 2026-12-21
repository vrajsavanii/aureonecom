/**
 * Per-page Instagram Branding & Media Watermarking (`src/branding.ts`).
 *
 * Keeps multi-page accounts visually distinct and grounded across:
 *   1. Pixii AI listing/visual prompt + 10s Reel prompt personalization
 *   2. Frosted `@handle` pill watermark on Carousel slides (Playwright Canvas)
 *      and Reel MP4 videos (transparent PNG badge composited via FFmpeg)
 *   3. Multi-page captions, hashtags, and "1 product = 1 page" helpers
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright";
import { findFfmpeg } from "./audio";
import { mapWithConcurrency } from "./instagram";

const execFileAsync = promisify(execFile);

export type WatermarkPosition = "bottom-right" | "bottom-left" | "top-right" | "top-left";

export type IgBrandProfile = {
  brandName: string;
  niche: string;
  visualStyle: string;
  watermarkText: string;
  watermarkEnabled: boolean;
  watermarkPosition: WatermarkPosition;
  videoBrandNote: string;
  hashtags: string;
};

const VALID_POSITIONS = new Set<WatermarkPosition>(["bottom-right", "bottom-left", "top-right", "top-left"]);

export function cleanHandle(raw?: string | null): string {
  return String(raw ?? "").trim().replace(/^@+/, "");
}

export function normalizeBrandProfile(raw: unknown, username?: string | null): IgBrandProfile {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const handle = cleanHandle(username);
  const rawBrand = typeof obj.brandName === "string" ? obj.brandName.trim() : "";
  const rawWm = typeof obj.watermarkText === "string" ? obj.watermarkText.trim() : "";
  const rawPos = typeof obj.watermarkPosition === "string" ? obj.watermarkPosition.trim().toLowerCase() : "";
  const pos: WatermarkPosition = VALID_POSITIONS.has(rawPos as WatermarkPosition)
    ? (rawPos as WatermarkPosition)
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

export function resolveWatermarkLabel(profile?: Partial<IgBrandProfile> | null, username?: string | null): string {
  const wm = typeof profile?.watermarkText === "string" ? profile.watermarkText.trim() : "";
  if (wm) return wm;
  const handle = cleanHandle(username);
  if (handle) return `@${handle}`;
  const brand = typeof profile?.brandName === "string" ? profile.brandName.trim() : "";
  return brand;
}

/** Builds the Pixii listing/carousel generation prompt enriched with page brand identity. */
export function buildPixiiVisualPrompt(input: {
  userPrompt?: string | null;
  profile?: Partial<IgBrandProfile> | null;
  username?: string | null;
}): string {
  const userText = String(input.userPrompt ?? "").trim();
  const handle = cleanHandle(input.username);
  const brandName = String(input.profile?.brandName ?? "").trim() || (handle ? `@${handle}` : "");
  const niche = String(input.profile?.niche ?? "").trim();
  const visualStyle = String(input.profile?.visualStyle ?? "").trim();

  const brandParts: string[] = [];
  if (brandName && handle && brandName.toLowerCase() !== `@${handle.toLowerCase()}` && brandName.toLowerCase() !== handle.toLowerCase()) {
    brandParts.push(`Brand page: ${brandName} (@${handle})`);
  } else if (brandName) {
    brandParts.push(`Brand page: ${brandName.startsWith("@") ? brandName : `@${brandName}`}`);
  }
  if (niche) brandParts.push(`Page niche: ${niche}`);
  if (visualStyle) brandParts.push(`Visual aesthetic & colors: ${visualStyle}`);

  if (brandParts.length === 0) return userText;
  const brandLine = brandParts.join(" · ");
  return userText ? `${userText}\n\n${brandLine}` : brandLine;
}

/**
 * Keeps the universal 10s-max Reel structure while inserting per-page brand context
 * BEFORE the closing [7-10s CTA] Hindi DM-link line so the ending CTA is never buried.
 */
export function buildBrandedVideoPrompt(input: {
  baseVideoPrompt: string;
  profile?: Partial<IgBrandProfile> | null;
  username?: string | null;
  userPrompt?: string | null;
}): string {
  const base = String(input.baseVideoPrompt ?? "").trim();
  const handle = cleanHandle(input.username);
  const brandName = String(input.profile?.brandName ?? "").trim() || (handle ? `@${handle}` : "");
  const niche = String(input.profile?.niche ?? "").trim();
  const note = String(input.profile?.videoBrandNote ?? "").trim();
  const extraUser = String(input.userPrompt ?? "").trim();

  const extras: string[] = [];
  if (brandName) {
    const label = handle && !brandName.toLowerCase().includes(handle.toLowerCase()) ? `${brandName} (@${handle})` : brandName;
    extras.push(`Channel branding: ${label}${niche ? ` (${niche})` : ""}`);
  } else if (niche) {
    extras.push(`Page niche: ${niche}`);
  }
  if (note) extras.push(`Brand tone: ${note}`);
  if (extraUser) extras.push(`Focus: ${extraUser}`);

  if (extras.length === 0) return base;
  const extraText = extras.join(". ");
  if (!base) return `${extraText}.`;

  // Insert branding/focus right before [7-10s CTA] when present so the Hindi closing CTA stays at the very end.
  const ctaIdx = base.search(/\[7-10s\s*CTA\]/i);
  if (ctaIdx > 0) {
    const before = base.slice(0, ctaIdx).replace(/[;\s.]+$/, "");
    const after = base.slice(ctaIdx).trim();
    return `${before}; ${extraText}; ${after}`;
  }
  return `${extraText}. ${base}`;
}

/** Parses optional per-page hashtag preferences into normalized `#tag` tokens. */
export function parseBrandHashtags(raw?: string | null): string[] {
  return String(raw ?? "")
    .split(/[\s,;]+/)
    .map((t) => t.trim().replace(/^#+/, "").replace(/[^A-Za-z0-9_]/g, ""))
    .filter((t) => t.length > 1 && !/^b0[a-z0-9]{8}$/i.test(t))
    .slice(0, 6)
    .map((t) => `#${t}`);
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

async function renderWatermarkPng(
  browser: Browser,
  label: string,
  refShortSide = 1080,
): Promise<{ png: Buffer; width: number; height: number; margin: number }> {
  const safeShort = Math.max(480, Math.min(2160, refShortSide));
  const fontPx = Math.max(18, Math.min(40, Math.round(safeShort * 0.027)));
  const margin = Math.max(16, Math.min(48, Math.round(safeShort * 0.032)));

  const page = await browser.newPage();
  try {
    const out = await page.evaluate(
      ({ text, fontSize }) => {
        const measureCanvas = document.createElement("canvas");
        const mCtx = measureCanvas.getContext("2d");
        if (!mCtx) throw new Error("Canvas 2D unavailable");
        const fontSpec = `700 ${fontSize}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
        mCtx.font = fontSpec;
        const textWidth = Math.ceil(mCtx.measureText(text).width);
        const padX = Math.round(fontSize * 0.72);
        const padY = Math.round(fontSize * 0.42);
        const dotSize = Math.max(6, Math.round(fontSize * 0.34));
        const dotGap = Math.round(fontSize * 0.45);
        const pillW = padX * 2 + dotSize + dotGap + textWidth;
        const pillH = Math.round(fontSize + padY * 2);

        const c = document.createElement("canvas");
        c.width = pillW + 4;
        c.height = pillH + 4;
        const ctx = c.getContext("2d");
        if (!ctx) throw new Error("Canvas 2D unavailable");

        const x = 2;
        const y = 2;
        const r = Math.floor(pillH / 2);

        ctx.save();
        ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 2;
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + pillW - r, y);
        ctx.quadraticCurveTo(x + pillW, y, x + pillW, y + r);
        ctx.lineTo(x + pillW, y + pillH - r);
        ctx.quadraticCurveTo(x + pillW, y + pillH, x + pillW - r, y + pillH);
        ctx.lineTo(x + r, y + pillH);
        ctx.quadraticCurveTo(x, y + pillH, x, y + pillH - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
        ctx.fillStyle = "rgba(15, 23, 42, 0.76)";
        ctx.fill();
        ctx.restore();

        ctx.lineWidth = 1.5;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
        ctx.stroke();

        // Cobalt brand accent dot
        ctx.beginPath();
        ctx.arc(x + padX + dotSize / 2, y + pillH / 2, dotSize / 2, 0, Math.PI * 2);
        ctx.fillStyle = "#3B82F6";
        ctx.fill();

        // Crisp handle/brand text
        ctx.font = fontSpec;
        ctx.fillStyle = "#FFFFFF";
        ctx.textBaseline = "middle";
        ctx.fillText(text, x + padX + dotSize + dotGap, y + pillH / 2 + 0.5);

        return {
          b64: c.toDataURL("image/png").split(",")[1] ?? "",
          width: c.width,
          height: c.height,
        };
      },
      { text: label, fontSize: fontPx },
    );

    if (!out.b64) throw new Error("Failed to encode watermark PNG");
    return {
      png: Buffer.from(out.b64, "base64"),
      width: out.width,
      height: out.height,
      margin,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

/** Stamps a clean frosted `@handle` pill directly onto one Carousel image in place. */
export async function applyImageWatermark(
  filePath: string,
  options: {
    text: string;
    position?: WatermarkPosition;
    sharedBrowser?: Browser;
  },
): Promise<boolean> {
  const label = options.text.trim();
  if (!label || !existsSync(filePath)) return false;

  const ext = path.extname(filePath).toLowerCase();
  const inMime = IMAGE_MIME[ext] ?? "image/png";
  const outMime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  const position = options.position && VALID_POSITIONS.has(options.position) ? options.position : "bottom-right";
  const raw = await readFile(filePath);
  const base64 = raw.toString("base64");

  const ownBrowser = options.sharedBrowser ? null : await chromium.launch({ headless: true });
  const browser = options.sharedBrowser ?? ownBrowser!;
  try {
    const page = await browser.newPage();
    try {
      const stampedB64 = await page.evaluate(
        async ({ b64, srcMime, dstMime, text, pos }) => {
          const img = new Image();
          img.src = `data:${srcMime};base64,${b64}`;
          await img.decode();
          const w = img.naturalWidth;
          const h = img.naturalHeight;
          if (!w || !h) return "";

          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) return "";
          ctx.drawImage(img, 0, 0);

          const shortSide = Math.min(w, h);
          const fontPx = Math.max(16, Math.min(38, Math.round(shortSide * 0.026)));
          const fontSpec = `700 ${fontPx}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
          ctx.font = fontSpec;

          const textW = Math.ceil(ctx.measureText(text).width);
          const padX = Math.round(fontPx * 0.72);
          const padY = Math.round(fontPx * 0.42);
          const dotSize = Math.max(5, Math.round(fontPx * 0.34));
          const dotGap = Math.round(fontPx * 0.44);
          const pillW = Math.min(w - 20, padX * 2 + dotSize + dotGap + textW);
          const pillH = Math.round(fontPx + padY * 2);
          const margin = Math.max(14, Math.min(44, Math.round(shortSide * 0.03)));

          const x = pos.endsWith("left") ? margin : Math.max(margin, w - pillW - margin);
          const y = pos.startsWith("top") ? margin : Math.max(margin, h - pillH - margin);
          const r = Math.floor(pillH / 2);

          ctx.save();
          ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
          ctx.shadowBlur = 10;
          ctx.shadowOffsetY = 2;
          ctx.beginPath();
          ctx.moveTo(x + r, y);
          ctx.lineTo(x + pillW - r, y);
          ctx.quadraticCurveTo(x + pillW, y, x + pillW, y + r);
          ctx.lineTo(x + pillW, y + pillH - r);
          ctx.quadraticCurveTo(x + pillW, y + pillH, x + pillW - r, y + pillH);
          ctx.lineTo(x + r, y + pillH);
          ctx.quadraticCurveTo(x, y + pillH, x, y + pillH - r);
          ctx.lineTo(x, y + r);
          ctx.quadraticCurveTo(x, y, x + r, y);
          ctx.closePath();
          ctx.fillStyle = "rgba(15, 23, 42, 0.74)";
          ctx.fill();
          ctx.restore();

          ctx.lineWidth = Math.max(1, fontPx * 0.06);
          ctx.strokeStyle = "rgba(255, 255, 255, 0.26)";
          ctx.stroke();

          ctx.beginPath();
          ctx.arc(x + padX + dotSize / 2, y + pillH / 2, dotSize / 2, 0, Math.PI * 2);
          ctx.fillStyle = "#3B82F6";
          ctx.fill();

          ctx.font = fontSpec;
          ctx.fillStyle = "#FFFFFF";
          ctx.textBaseline = "middle";
          ctx.fillText(text, x + padX + dotSize + dotGap, y + pillH / 2 + 0.5, pillW - padX * 2 - dotSize - dotGap);

          return canvas.toDataURL(dstMime, 0.93).split(",")[1] ?? "";
        },
        { b64: base64, srcMime: inMime, dstMime: outMime, text: label, pos: position },
      );

      if (!stampedB64) return false;
      const tmpPath = `${filePath}.wm.tmp${ext}`;
      await writeFile(tmpPath, Buffer.from(stampedB64, "base64"));
      await rename(tmpPath, filePath);
      return true;
    } finally {
      await page.close().catch(() => {});
    }
  } finally {
    if (ownBrowser) await ownBrowser.close().catch(() => {});
  }
}

async function probeVideoSize(ffmpegPath: string, videoPath: string): Promise<{ width: number; height: number }> {
  try {
    await execFileAsync(ffmpegPath, ["-i", videoPath], { timeout: 15_000 });
  } catch (err) {
    const stderr = String((err as { stderr?: unknown })?.stderr ?? "");
    const m = /Stream\s+#\d+:\d+[^\n]*Video:[^\n]*?\s(\d{2,5})x(\d{2,5})\b/.exec(stderr);
    if (m) {
      return { width: Number(m[1]), height: Number(m[2]) };
    }
  }
  return { width: 1080, height: 1920 };
}

function overlayCoordinates(pos: WatermarkPosition, margin: number): string {
  const x = pos.endsWith("left") ? `${margin}` : `W-w-${margin}`;
  const y = pos.startsWith("top") ? `${margin}` : `H-h-${margin}`;
  return `${x}:${y}`;
}

/** Overlays a crisp transparent PNG `@handle` pill onto an MP4 Reel via FFmpeg. */
export async function applyVideoWatermark(
  videoPath: string,
  options: {
    text: string;
    position?: WatermarkPosition;
    sharedBrowser?: Browser;
  },
): Promise<boolean> {
  const label = options.text.trim();
  if (!label || !existsSync(videoPath)) return false;

  const ffmpegPath = await findFfmpeg().catch(() => null);
  if (!ffmpegPath) {
    console.warn(`  ! FFmpeg unavailable — skipped video watermark on ${path.basename(videoPath)}`);
    return false;
  }

  const position = options.position && VALID_POSITIONS.has(options.position) ? options.position : "bottom-right";
  const dims = await probeVideoSize(ffmpegPath, videoPath);
  const shortSide = Math.min(dims.width || 1080, dims.height || 1920);

  const ownBrowser = options.sharedBrowser ? null : await chromium.launch({ headless: true });
  const browser = options.sharedBrowser ?? ownBrowser!;
  const tmpDir = path.join(os.tmpdir(), `aureon-wm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const pngPath = path.join(tmpDir, "badge.png");
  const outPath = path.join(tmpDir, `out${path.extname(videoPath) || ".mp4"}`);

  try {
    await mkdir(tmpDir, { recursive: true });
    const badge = await renderWatermarkPng(browser, label, shortSide);
    await writeFile(pngPath, badge.png);

    const coords = overlayCoordinates(position, badge.margin);
    const codecs = ["libx264", "mpeg4"];
    let stamped = false;
    for (const codec of codecs) {
      const codecArgs =
        codec === "libx264"
          ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-threads", "0", "-pix_fmt", "yuv420p"]
          : ["-c:v", "mpeg4", "-q:v", "4"];
      try {
        await execFileAsync(
          ffmpegPath,
          [
            "-y",
            "-i",
            videoPath,
            "-i",
            pngPath,
            "-filter_complex",
            `[0:v][1:v]overlay=${coords}`,
            ...codecArgs,
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            outPath,
          ],
          { timeout: 180_000, maxBuffer: 10 * 1024 * 1024 },
        );
        const st = await stat(outPath).catch(() => null);
        if (st && st.size > 5_000) {
          stamped = true;
          break;
        }
      } catch {
        // try next encoder
      }
    }
    if (!stamped) {
      console.warn(`  ! Could not composite watermark onto ${path.basename(videoPath)} — kept original video`);
      return false;
    }

    try {
      await rename(outPath, videoPath);
    } catch {
      const sameDirTmp = `${videoPath}.wm.tmp${path.extname(videoPath) || ".mp4"}`;
      await copyFile(outPath, sameDirTmp);
      await rename(sameDirTmp, videoPath);
    }
    return true;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    if (ownBrowser) await ownBrowser.close().catch(() => {});
  }
}

/** Stamps page watermark onto all generated carousels & reels inside `runDir`. */
export async function applyBrandingToRunMedia(
  runDir: string,
  options: {
    carousels: string[];
    reels: string[];
    profile?: Partial<IgBrandProfile> | null;
    username?: string | null;
    browser?: Browser;
  },
): Promise<{ stampedImages: number; stampedVideos: number; watermarkText: string | null }> {
  const profile = normalizeBrandProfile(options.profile, options.username);
  const label = resolveWatermarkLabel(profile, options.username);
  if (!profile.watermarkEnabled || !label) {
    return { stampedImages: 0, stampedVideos: 0, watermarkText: null };
  }

  const ownBrowser = options.browser ? null : await chromium.launch({ headless: true });
  const browser = options.browser ?? ownBrowser!;
  let stampedImages = 0;
  let stampedVideos = 0;

  try {
    const [imgResults, vidResults] = await Promise.all([
      mapWithConcurrency(options.carousels, 4, async (rel) => {
        const full = path.join(runDir, rel);
        return applyImageWatermark(full, {
          text: label,
          position: profile.watermarkPosition,
          sharedBrowser: browser,
        }).catch(() => false);
      }),
      mapWithConcurrency(options.reels, 3, async (rel) => {
        const full = path.join(runDir, rel);
        return applyVideoWatermark(full, {
          text: label,
          position: profile.watermarkPosition,
          sharedBrowser: browser,
        }).catch(() => false);
      }),
    ]);

    stampedImages = imgResults.filter(Boolean).length;
    stampedVideos = vidResults.filter(Boolean).length;

    return { stampedImages, stampedVideos, watermarkText: stampedImages > 0 || stampedVideos > 0 ? label : null };
  } finally {
    if (ownBrowser) await ownBrowser.close().catch(() => {});
  }
}

/** Renders a high-contrast centered CTA pill PNG (e.g. `Comment "DM" for Link`) for Reels. */
async function renderReelCtaOverlayPng(
  browser: Browser,
  label: string,
  videoShortSide: number,
  videoHeight: number,
): Promise<{ png: Buffer; width: number; height: number; bottomMargin: number }> {
  const fontPx = Math.max(20, Math.min(62, Math.round(videoShortSide * 0.044)));
  const bottomMargin = Math.max(48, Math.round((videoHeight || 1920) * 0.16));
  const page = await browser.newPage({
    viewport: { width: Math.max(480, Math.round(videoShortSide)), height: 220 },
  });
  try {
    const out = await page.evaluate(
      ({ text, fontSize }) => {
        const fontSpec = `800 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
        const probe = document.createElement("canvas");
        const pctx = probe.getContext("2d")!;
        pctx.font = fontSpec;
        const measured = pctx.measureText(text).width;

        const padX = Math.round(fontSize * 0.78);
        const padY = Math.round(fontSize * 0.4);
        const dotSize = Math.round(fontSize * 0.34);
        const dotGap = Math.round(fontSize * 0.36);

        const pillW = Math.ceil(measured + padX * 2 + dotSize + dotGap);
        const pillH = Math.ceil(fontSize + padY * 2);
        const c = document.createElement("canvas");
        c.width = pillW + 16;
        c.height = pillH + 16;
        const ctx = c.getContext("2d")!;
        const x = 8;
        const y = 8;
        const r = Math.floor(pillH / 2);

        ctx.save();
        ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
        ctx.shadowBlur = 14;
        ctx.shadowOffsetY = 4;
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + pillW - r, y);
        ctx.quadraticCurveTo(x + pillW, y, x + pillW, y + r);
        ctx.lineTo(x + pillW, y + pillH - r);
        ctx.quadraticCurveTo(x + pillW, y + pillH, x + pillW - r, y + pillH);
        ctx.lineTo(x + r, y + pillH);
        ctx.quadraticCurveTo(x, y + pillH, x, y + pillH - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
        ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
        ctx.fill();
        ctx.restore();

        ctx.lineWidth = Math.max(2, Math.round(fontSize * 0.06));
        ctx.strokeStyle = "rgba(251, 191, 36, 0.92)";
        ctx.stroke();

        // Warm amber CTA indicator dot
        ctx.beginPath();
        ctx.arc(x + padX + dotSize / 2, y + pillH / 2, dotSize / 2, 0, Math.PI * 2);
        ctx.fillStyle = "#FBBF24";
        ctx.fill();

        ctx.font = fontSpec;
        ctx.fillStyle = "#FFFFFF";
        ctx.textBaseline = "middle";
        ctx.fillText(text, x + padX + dotSize + dotGap, y + pillH / 2 + 1);

        return {
          b64: c.toDataURL("image/png").split(",")[1] ?? "",
          width: c.width,
          height: c.height,
        };
      },
      { text: label, fontSize: fontPx },
    );
    if (!out.b64) throw new Error("Failed to encode Reel CTA overlay PNG");
    return { png: Buffer.from(out.b64, "base64"), width: out.width, height: out.height, bottomMargin };
  } finally {
    await page.close().catch(() => {});
  }
}

/** Overlays a centered bottom-safe-zone CTA pill (e.g. `Comment "DM" for Link`) onto an MP4 Reel via FFmpeg. */
export async function applyReelCtaOverlay(
  videoPath: string,
  options: {
    text: string;
    sharedBrowser?: Browser;
  },
): Promise<boolean> {
  const label = options.text.trim();
  if (!label || !existsSync(videoPath)) return false;

  const ffmpegPath = await findFfmpeg().catch(() => null);
  if (!ffmpegPath) {
    console.warn(`  ! FFmpeg unavailable — skipped Reel CTA overlay on ${path.basename(videoPath)}`);
    return false;
  }

  const dims = await probeVideoSize(ffmpegPath, videoPath);
  const shortSide = Math.min(dims.width || 1080, dims.height || 1920);
  const ownBrowser = options.sharedBrowser ? null : await chromium.launch({ headless: true });
  const browser = options.sharedBrowser ?? ownBrowser!;
  const tmpDir = path.join(os.tmpdir(), `aureon-cta-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const pngPath = path.join(tmpDir, "cta.png");
  const outPath = path.join(tmpDir, `out${path.extname(videoPath) || ".mp4"}`);

  try {
    await mkdir(tmpDir, { recursive: true });
    const badge = await renderReelCtaOverlayPng(browser, label, shortSide, dims.height || 1920);
    await writeFile(pngPath, badge.png);

    const coords = `(W-w)/2:H-h-${badge.bottomMargin}`;
    const codecs = ["libx264", "mpeg4"];
    let stamped = false;
    for (const codec of codecs) {
      const codecArgs =
        codec === "libx264"
          ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-threads", "0", "-pix_fmt", "yuv420p"]
          : ["-c:v", "mpeg4", "-q:v", "4"];
      try {
        await execFileAsync(
          ffmpegPath,
          [
            "-y",
            "-i",
            videoPath,
            "-i",
            pngPath,
            "-filter_complex",
            `[0:v][1:v]overlay=${coords}`,
            ...codecArgs,
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            outPath,
          ],
          { timeout: 180_000, maxBuffer: 10 * 1024 * 1024 },
        );
        const st = await stat(outPath).catch(() => null);
        if (st && st.size > 5_000) {
          stamped = true;
          break;
        }
      } catch {
        // try next encoder
      }
    }
    if (!stamped) {
      console.warn(`  ! Could not composite CTA overlay onto ${path.basename(videoPath)} — kept original video`);
      return false;
    }

    try {
      await rename(outPath, videoPath);
    } catch {
      const sameDirTmp = `${videoPath}.cta.tmp${path.extname(videoPath) || ".mp4"}`;
      await copyFile(outPath, sameDirTmp);
      await rename(sameDirTmp, videoPath);
    }
    return true;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    if (ownBrowser) await ownBrowser.close().catch(() => {});
  }
}
