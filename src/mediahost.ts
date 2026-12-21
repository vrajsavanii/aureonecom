/**
 * Turns local generated files into URLs Instagram can fetch.
 *
 * The Graph API curles image_url / video_url from Meta's servers, so a file on
 * this computer is useless to it. Two ways to fix that:
 *
 *   PUBLIC_MEDIA_BASE  a public URL that already serves the out/ folder
 *   otherwise          anonymous upload to catbox.moe, cached per file
 *
 * Instagram also wants JPEG images, while Pixii saves PNG/WebP, so images are
 * converted (and padded into the allowed 4:5 – 1.91:1 range) first.
 */
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { isGDriveConfigured, uploadFileToGDrive, type GDriveConfig } from "./gdrive";

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

function jpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.byteLength < 12 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let offset = 2;
  while (offset + 9 < buf.byteLength) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) return null;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
      if (offset + 9 > buf.byteLength) return null;
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + segLen;
  }
  return null;
}

/** Converts anything that is not already a valid Instagram-ratio JPEG into one, padded into 0.8..1.91. */
export async function toJpeg(file: string, sharedBrowser?: Browser): Promise<string> {
  if (/\.jpe?g$/i.test(file)) {
    if (!existsSync(file)) return file;
    const raw = await readFile(file);
    const dims = jpegDimensions(raw);
    if (dims && dims.height > 0 && dims.width >= 320) {
      const ratio = dims.width / dims.height;
      if (ratio >= 0.8 && ratio <= 1.91) return file;
    }
  }

  const target = file.replace(/\.[^.]+$/, "") + ".ig.jpg";
  const source = await stat(file);
  if (existsSync(target)) {
    const cached = await stat(target).catch(() => null);
    if (cached && cached.mtimeMs >= source.mtimeMs) return target;
  }

  const mime = IMAGE_MIME[path.extname(file).toLowerCase()] ?? "image/png";
  const base64 = (await readFile(file)).toString("base64");

  const browser = sharedBrowser ?? (await chromium.launch({ headless: true }));
  try {
    const page = await browser.newPage();
    try {
      const jpeg = await page.evaluate(
        async ({ b64, type }) => {
          const img = new Image();
          img.src = `data:${type};base64,${b64}`;
          await img.decode();

          const width = img.naturalWidth;
          const height = img.naturalHeight;
          const ratio = width / height;
          // Instagram accepts 0.8 (4:5) … 1.91:1; expand the short axis to pad instead of cropping.
          let canvasWidth = width;
          let canvasHeight = height;
          if (ratio < 0.8) canvasWidth = Math.round(height * 0.8);
          else if (ratio > 1.91) canvasHeight = Math.round(width / 1.91);

          const canvas = document.createElement("canvas");
          canvas.width = canvasWidth;
          canvas.height = canvasHeight;
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("canvas unavailable");
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvasWidth, canvasHeight);
          ctx.drawImage(img, Math.round((canvasWidth - width) / 2), Math.round((canvasHeight - height) / 2));
          return canvas.toDataURL("image/jpeg", 0.92).split(",")[1] ?? "";
        },
        { b64: base64, type: mime },
      );
      if (!jpeg) throw new Error("could not encode the image as JPEG");
      await writeFile(target, Buffer.from(jpeg, "base64"));
    } finally {
      await page.close().catch(() => {});
    }
  } finally {
    if (!sharedBrowser) await browser.close();
  }

  return target;
}

/** Converts a batch of image paths to Instagram-ready JPEGs using a single Chromium instance. */
export async function toJpegs(files: string[]): Promise<string[]> {
  const needsBrowser = files.some((f) => !/\.jpe?g$/i.test(f));
  const browser = needsBrowser ? await chromium.launch({ headless: true }) : undefined;
  try {
    const out: string[] = [];
    for (const f of files) out.push(await toJpeg(f, browser));
    return out;
  } finally {
    await browser?.close();
  }
}

type CacheEntry = {
  url: string;
  size: number;
  expiresAt?: number;
  driveFileId?: string;
  driveViewUrl?: string;
  driveDirectUrl?: string;
};
type Cache = Record<string, CacheEntry>;

export type PublicMediaAsset = {
  url: string;
  driveFileId?: string;
  driveViewUrl?: string;
  driveUrl?: string;
};

const VALID_IMAGE_PREFIXES: Array<{ mime: string; check: (buf: Buffer) => boolean }> = [
  { mime: "image/jpeg", check: (b) => b.byteLength >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/png", check: (b) => b.byteLength >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  {
    mime: "image/webp",
    check: (b) => b.byteLength >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP",
  },
  { mime: "image/gif", check: (b) => b.byteLength >= 4 && b.subarray(0, 4).toString("ascii") === "GIF8" },
];

/** Fetches the head of a hosted media URL and confirms it serves real image/video bytes (not 0 bytes or HTML error pages). */
export async function verifyHostedMediaUrl(url: string, expectedMime: string): Promise<{ ok: boolean; reason?: string }> {
  try {
    const res = await fetch(url, {
      headers: {
        range: "bytes=0-63",
        "user-agent": "facebookexternalhit/1.1",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status !== 206) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    const ct = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (/^(text\/|application\/(xhtml|json|xml)|message\/)/i.test(ct)) {
      return { ok: false, reason: `unexpected content-type ${ct || "unknown"}` };
    }
    const cr = res.headers.get("content-range") ?? "";
    const crTotal = /\/(\d+)$/.exec(cr)?.[1];
    const cl = res.headers.get("content-length");
    if (cl === "0" && !crTotal) {
      return { ok: false, reason: "empty 0-byte response" };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) {
      return { ok: false, reason: "empty body" };
    }
    const headAscii = buf.subarray(0, 16).toString("utf8").trimStart().toLowerCase();
    if (headAscii.startsWith("<!doctype") || headAscii.startsWith("<html") || headAscii.startsWith("{")) {
      return { ok: false, reason: "HTML/JSON error body returned instead of media" };
    }
    const imageRule = VALID_IMAGE_PREFIXES.find((r) => r.mime === expectedMime.toLowerCase());
    if (imageRule && !imageRule.check(buf)) {
      return { ok: false, reason: `invalid ${expectedMime} header bytes (${buf.subarray(0, 4).toString("hex")})` };
    }
    if (expectedMime === "video/mp4" || expectedMime === "video/quicktime") {
      if (buf.byteLength < 12 || !buf.subarray(4, 12).includes("ftyp")) {
        return { ok: false, reason: "invalid MP4/MOV header (missing ftyp box)" };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

const VIDEO_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

function buildMultipart(
  fields: Record<string, string>,
  fileField: string,
  fileName: string,
  mime: string,
  bytes: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = `----StudioForm${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, "utf8"));
  }
  const safeName = fileName.replace(/["\r\n]/g, "_");
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`,
      "utf8",
    ),
  );
  chunks.push(bytes);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

type Uploaded = { url: string; ttlMs?: number };

async function uploadViaCurl(
  endpoint: string,
  fields: Record<string, string>,
  fileField: string,
  filePath: string,
  expectedSize: number,
  parse: (text: string, expectedSize: number) => Uploaded | null,
): Promise<Uploaded> {
  const args = ["-sS", "-m", "300"];
  for (const [k, v] of Object.entries(fields)) args.push("-F", `${k}=${v}`);
  args.push("-F", `${fileField}=@${filePath}`, endpoint);
  const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
    execFile("curl.exe", args, { maxBuffer: 2 * 1024 * 1024, timeout: 305_000 }, (err, out, errOut) => {
      const exitCode = typeof (err as { code?: unknown } | null)?.code === "number" ? ((err as { code: number }).code) : err ? 1 : 0;
      resolve({ stdout: String(out ?? ""), stderr: String(errOut ?? "") || (err?.message ?? ""), code: exitCode });
    });
  });
  const text = stdout.trim();
  const parsed = code === 0 ? parse(text, expectedSize) : null;
  if (!parsed) {
    throw new Error(`${new URL(endpoint).hostname} curl(${code}): ${(stderr || text).trim().slice(0, 140) || "failed"}`);
  }
  return parsed;
}

async function uploadMultipartHost(
  endpoint: string,
  fields: Record<string, string>,
  fileField: string,
  filePath: string,
  mime: string,
  bytes: Buffer,
  expectedSize: number,
  parse: (text: string, expectedSize: number) => Uploaded | null,
): Promise<Uploaded> {
  const { body, contentType } = buildMultipart(fields, fileField, path.basename(filePath), mime, bytes);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": contentType,
        "content-length": String(body.byteLength),
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(300_000),
    });
    const text = (await res.text()).trim();
    const parsed = res.ok ? parse(text, expectedSize) : null;
    if (!parsed) throw new Error(`${new URL(endpoint).hostname} HTTP ${res.status}: ${text.slice(0, 140) || "empty response"}`);
    return parsed;
  } catch (fetchErr) {
    // Bun's fetch() on Windows can drop large (10MB+) TLS POST sockets; fall back to native curl if available.
    if (process.platform === "win32" && bytes.byteLength > 512 * 1024 && /socket|reset|closed|ECONN|abort/i.test((fetchErr as Error).message)) {
      return await uploadViaCurl(endpoint, fields, fileField, filePath, expectedSize, parse);
    }
    throw fetchErr;
  }
}

/** Returns a public HTTPS URL (plus optional Google Drive backup links) for one file inside out/<folder>/. */
export async function publicMediaAsset(
  file: string,
  folder: string,
  outRoot: string,
  options: { permanent?: boolean; gdrive?: Partial<GDriveConfig> | null; preferWorker?: boolean; verify?: boolean } = {},
): Promise<PublicMediaAsset> {
  const rel = path.relative(outRoot, file);
  const key =
    rel && !rel.startsWith("..") && !path.isAbsolute(rel)
      ? rel.split(path.sep).join("/")
      : `${folder}/${path.basename(file)}`;

  const info = await stat(file);
  const cacheFile = path.join(outRoot, ".hosted.json");

  let cache: Cache = {};
  try {
    cache = JSON.parse(await readFile(cacheFile, "utf8")) as Cache;
  } catch {
    // No cache yet (or it is unreadable) — upload below.
  }

  let hit = cache[key];
  const driveEnabled = isGDriveConfigured(options.gdrive);
  const ext = path.extname(file).toLowerCase();
  const mime = IMAGE_MIME[ext] ?? VIDEO_MIME[ext] ?? "video/mp4";

  let driveFileId = hit?.driveFileId;
  let driveViewUrl = hit?.driveViewUrl;
  let driveDirectUrl = hit?.driveDirectUrl;
  let driveChanged = false;

  if (driveEnabled && (!driveDirectUrl || hit?.size !== info.size)) {
    try {
      const dr = await uploadFileToGDrive({
        filePath: file,
        folder,
        mimeType: mime,
        config: options.gdrive,
      });
      driveFileId = dr.fileId;
      driveViewUrl = dr.viewUrl;
      driveDirectUrl = dr.directUrl;
      driveChanged = true;
    } catch (err) {
      console.warn(`  ! Google Drive upload failed for ${path.basename(file)}: ${(err as Error).message}`);
    }
  }

  const configured = (process.env.PUBLIC_MEDIA_BASE ?? "").trim();
  if (configured) {
    const baseUrl = `${configured.replace(/\/+$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;
    if (driveChanged) {
      cache[key] = {
        url: baseUrl,
        size: info.size,
        ...(driveFileId ? { driveFileId, driveViewUrl, driveDirectUrl } : {}),
      };
      await writeFile(cacheFile, JSON.stringify(cache, null, 2), "utf8").catch(() => {});
    }
    return {
      url: baseUrl,
      ...(driveFileId ? { driveFileId, driveViewUrl, driveUrl: driveDirectUrl } : {}),
    };
  }

  // On Lightning AI / cloud hosts, prefer serving directly over CLOUD_PUBLIC_URL (https)
  // after self-probing with Meta's crawler User-Agent so we skip tunnel/catbox fallbacks.
  const cloudPublicBase = (process.env.CLOUD_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  const isPublicMediaExt = Boolean(IMAGE_MIME[ext] || VIDEO_MIME[ext]);
  const isDotPath = key.split("/").some((seg) => seg.startsWith("."));
  if (/^https:\/\//i.test(cloudPublicBase) && isPublicMediaExt && !isDotPath && !/trycloudflare\.com/i.test(cloudPublicBase)) {
    const directUrl = `${cloudPublicBase}/api/media?p=${encodeURIComponent(key)}`;
    const probe = await verifyHostedMediaUrl(directUrl, mime);
    if (probe.ok) {
      if (driveChanged) {
        cache[key] = {
          url: directUrl,
          size: info.size,
          ...(driveFileId ? { driveFileId, driveViewUrl, driveDirectUrl } : {}),
        };
        await writeFile(cacheFile, JSON.stringify(cache, null, 2), "utf8").catch(() => {});
      }
      return {
        url: directUrl,
        ...(driveFileId ? { driveFileId, driveViewUrl, driveUrl: driveDirectUrl } : {}),
      };
    }
  }

  const notExpired = !hit?.expiresAt || hit.expiresAt > Date.now();
  const matchesPermanent = !options.permanent || !hit?.expiresAt;
  if (hit && hit.size === info.size && /^https:\/\//i.test(hit.url) && notExpired && matchesPermanent) {
    let cacheValid = true;
    if (options.verify) {
      const check = await verifyHostedMediaUrl(hit.url, mime);
      cacheValid = check.ok;
    }
    if (cacheValid) {
      if (driveChanged) {
        cache[key] = { ...hit, ...(driveFileId ? { driveFileId, driveViewUrl, driveDirectUrl } : {}) };
        await writeFile(cacheFile, JSON.stringify(cache, null, 2), "utf8").catch(() => {});
      }
      return {
        url: hit.url,
        ...(driveFileId ? { driveFileId, driveViewUrl, driveUrl: driveDirectUrl } : {}),
      };
    }
  }

  const bytes = await readFile(file);
  const workerUrl = (process.env.CLOUDFLARE_WORKER_URL ?? "").trim().replace(/\/+$/, "");
  const workerKey = (process.env.CLOUDFLARE_WORKER_ADMIN_KEY || process.env.ADMIN_API_KEY || "").trim();
  const cloudflareHost = async (): Promise<Uploaded> => {
    if (!workerUrl || !workerKey) throw new Error("Cloudflare Worker media host not configured");
    if (bytes.byteLength > 24 * 1024 * 1024) throw new Error("File exceeds 24 MiB Worker KV upload limit");
    const ttlSec = options.permanent ? 604_800 : 86_400;
    const uploadEndpoint = `${workerUrl}/api/media/upload?name=${encodeURIComponent(path.basename(file))}&ttl=${ttlSec}`;
    const res = await fetch(uploadEndpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${workerKey}`,
        "content-type": mime,
      },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(120_000),
    });
    const text = (await res.text()).trim();
    const json = JSON.parse(text) as { ok?: boolean; url?: string; error?: string };
    if (!res.ok || !json?.url || !/^https?:\/\//i.test(json.url)) {
      throw new Error(`worker HTTP ${res.status}: ${json?.error || text.slice(0, 140) || "upload failed"}`);
    }
    return { url: json.url, ttlMs: Math.round(ttlSec * 500) };
  };
  const catboxHost = () =>
    uploadMultipartHost(
      "https://catbox.moe/user/api.php",
      { reqtype: "fileupload" },
      "fileToUpload",
      file,
      mime,
      bytes,
      info.size,
      (text) => (/^https?:\/\//i.test(text) ? { url: text } : null),
    );
  const uguuHost = () =>
    uploadMultipartHost("https://uguu.se/upload", {}, "files[]", file, mime, bytes, info.size, (text, wantSize) => {
      if (/^https?:\/\//i.test(text)) return { url: text };
      const json = JSON.parse(text) as { success?: boolean; files?: Array<{ url?: string; size?: number }> };
      const f = json?.files?.[0];
      if (!json?.success || !f?.url || !/^https?:\/\//i.test(f.url)) return null;
      if (typeof f.size === "number" && f.size !== wantSize) return null;
      return { url: f.url, ttlMs: 2 * 3600_000 };
    });
  const tmpfilesHost = () =>
    uploadMultipartHost("https://tmpfiles.org/api/v1/upload", {}, "file", file, mime, bytes, info.size, (text) => {
      if (/^https?:\/\//i.test(text)) return { url: text };
      const json = JSON.parse(text) as { status?: string; data?: { url?: string } };
      const rawUrl = json?.data?.url;
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
      const direct = rawUrl.replace(/^https?:\/\/tmpfiles\.org\/(?!dl\/)/i, "https://tmpfiles.org/dl/");
      return { url: direct, ttlMs: 45 * 60_000 };
    });

  const hasWorker = Boolean(workerUrl && workerKey);
  const hosts: Array<() => Promise<Uploaded>> = options.preferWorker && hasWorker
    ? [cloudflareHost, catboxHost, uguuHost, tmpfilesHost]
    : options.permanent
      ? hasWorker
        ? [catboxHost, cloudflareHost, uguuHost, tmpfilesHost]
        : [catboxHost, uguuHost, tmpfilesHost]
      : [uguuHost, tmpfilesHost, catboxHost];

  const errors: string[] = [];
  let uploaded: Uploaded | null = null;
  for (const runHost of hosts) {
    try {
      const candidate = await runHost();
      if (options.verify) {
        const check = await verifyHostedMediaUrl(candidate.url, mime);
        if (!check.ok) {
          throw new Error(`${new URL(candidate.url).hostname} validation failed (${check.reason})`);
        }
      }
      uploaded = candidate;
      break;
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  if (!uploaded && driveDirectUrl) {
    uploaded = { url: driveDirectUrl };
  }
  if (!uploaded) {
    throw new Error(`Public upload failed (${errors.join(" | ")})`);
  }

  cache[key] = {
    url: uploaded.url,
    size: info.size,
    ...(uploaded.ttlMs ? { expiresAt: Date.now() + uploaded.ttlMs } : {}),
    ...(driveFileId ? { driveFileId, driveViewUrl, driveDirectUrl } : {}),
  };
  await writeFile(cacheFile, JSON.stringify(cache, null, 2), "utf8").catch(() => {});
  return {
    url: uploaded.url,
    ...(driveFileId ? { driveFileId, driveViewUrl, driveUrl: driveDirectUrl } : {}),
  };
}

/** Returns a public HTTPS URL for one file inside out/<folder>/. */
export async function publicUrl(
  file: string,
  folder: string,
  outRoot: string,
  options: { permanent?: boolean; gdrive?: Partial<GDriveConfig> | null; preferWorker?: boolean; verify?: boolean } = {},
): Promise<string> {
  const asset = await publicMediaAsset(file, folder, outRoot, options);
  return asset.url;
}

/** Short, stable fingerprint used for logging only. */
export function fileId(file: string): string {
  return createHash("sha1").update(`${file}`).digest("hex").slice(0, 8);
}
