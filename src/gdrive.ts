/**
 * Google Drive permanent media backup & CDN helper (zero credit card required).
 *
 * Supports two zero-cost personal Google Drive modes:
 *   1. Google Apps Script Web App (`GDRIVE_SCRIPT_URL`): 30-line script running under
 *      your Google account (`DriveApp`) — zero GCP console or billing needed.
 *   2. Google Drive OAuth 2.0 (`GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`, `GDRIVE_REFRESH_TOKEN`).
 */
import path from "node:path";
import { readFile } from "node:fs/promises";

export type GDriveConfig = {
  scriptUrl?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  folderId?: string;
};

export type GDriveUploadResult = {
  fileId: string;
  viewUrl: string;
  directUrl: string;
  previewUrl: string;
};

let cachedToken: { token: string; expiresAt: number; cacheKey: string } | null = null;
const folderCache = new Map<string, string>();

export function resolveGDriveConfig(override?: Partial<GDriveConfig> | null): GDriveConfig {
  return {
    scriptUrl: (override?.scriptUrl ?? process.env.GDRIVE_SCRIPT_URL ?? "").trim(),
    clientId: (override?.clientId ?? process.env.GDRIVE_CLIENT_ID ?? "").trim(),
    clientSecret: (override?.clientSecret ?? process.env.GDRIVE_CLIENT_SECRET ?? "").trim(),
    refreshToken: (override?.refreshToken ?? process.env.GDRIVE_REFRESH_TOKEN ?? "").trim(),
    folderId: (override?.folderId ?? process.env.GDRIVE_FOLDER_ID ?? "").trim(),
  };
}

export function isGDriveConfigured(override?: Partial<GDriveConfig> | null): boolean {
  const cfg = resolveGDriveConfig(override);
  if (cfg.scriptUrl && /^https:\/\/script\.google\.com\//i.test(cfg.scriptUrl)) return true;
  return Boolean(cfg.clientId && cfg.clientSecret && cfg.refreshToken);
}

export function buildGDriveUrls(fileId: string, isImage = false): GDriveUploadResult {
  const cleanId = fileId.trim();
  const directUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(cleanId)}&export=download&confirm=t`;
  return {
    fileId: cleanId,
    viewUrl: `https://drive.google.com/file/d/${encodeURIComponent(cleanId)}/view`,
    directUrl,
    previewUrl: isImage ? `https://lh3.googleusercontent.com/d/${encodeURIComponent(cleanId)}=w1600` : directUrl,
  };
}

async function getOAuthAccessToken(cfg: GDriveConfig): Promise<string> {
  if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken) {
    throw new Error("Google Drive OAuth credentials are incomplete");
  }
  const cacheKey = `${cfg.clientId}:${cfg.refreshToken.slice(-8)}`;
  if (cachedToken && cachedToken.cacheKey === cacheKey && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token;
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: cfg.refreshToken,
      grant_type: "refresh_token",
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description || `Google OAuth token refresh failed (${res.status})`);
  }
  cachedToken = {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(300, Number(json.expires_in ?? 3500)) * 1000,
    cacheKey,
  };
  return json.access_token;
}

async function ensureDriveFolder(token: string, folderName: string, parentId?: string): Promise<string> {
  const key = `${parentId || "root"}:${folderName}`;
  const hit = folderCache.get(key);
  if (hit) return hit;

  const escaped = folderName.replace(/'/g, "\\'");
  const parentClause = parentId ? `'${parentId.replace(/'/g, "\\'")}' in parents and ` : `'root' in parents and `;
  const q = `${parentClause}name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`;

  const findRes = await fetch(searchUrl, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (findRes.ok) {
    const found = (await findRes.json().catch(() => ({}))) as { files?: Array<{ id?: string }> };
    const existingId = found.files?.[0]?.id;
    if (existingId) {
      folderCache.set(key, existingId);
      return existingId;
    }
  }

  const createRes = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: "application/vnd.google-apps.folder",
      ...(parentId ? { parents: [parentId] } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const created = (await createRes.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  if (!createRes.ok || !created.id) {
    throw new Error(created.error?.message || `Failed creating Drive folder ${folderName}`);
  }
  folderCache.set(key, created.id);
  return created.id;
}

async function ensureDrivePath(token: string, parts: string[], rootFolderId?: string): Promise<string | undefined> {
  let current = rootFolderId?.trim() || undefined;
  if (!current) {
    current = await ensureDriveFolder(token, "Aureon Studio");
  }
  for (const part of parts) {
    const clean = part.trim().replace(/[\\/:*?"<>|]/g, "-");
    if (!clean) continue;
    current = await ensureDriveFolder(token, clean, current);
  }
  return current;
}

async function uploadViaAppsScript(
  scriptUrl: string,
  folderParts: string[],
  fileName: string,
  mimeType: string,
  bytes: Buffer,
  folderId?: string,
): Promise<GDriveUploadResult> {
  const res = await fetch(scriptUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "follow",
    body: JSON.stringify({
      action: "upload",
      folderPath: ["Aureon Studio", ...folderParts].filter(Boolean).join("/"),
      ...(folderId ? { folderId } : {}),
      fileName,
      mimeType,
      base64: bytes.toString("base64"),
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`Google Apps Script returned non-JSON (${res.status}): ${text.slice(0, 140)}`);
  }
  if (!res.ok || json.ok === false || typeof json.fileId !== "string" || !json.fileId.trim()) {
    throw new Error(String(json.error || `Apps Script upload failed (${res.status})`));
  }
  return buildGDriveUrls(json.fileId, mimeType.startsWith("image/"));
}

async function uploadViaOAuthApi(
  cfg: GDriveConfig,
  folderParts: string[],
  fileName: string,
  mimeType: string,
  bytes: Buffer,
): Promise<GDriveUploadResult> {
  const token = await getOAuthAccessToken(cfg);
  const parentId = await ensureDrivePath(token, folderParts, cfg.folderId);
  const boundary = `----AureonDrive${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const metadata = JSON.stringify({
    name: fileName,
    ...(parentId ? { parents: [parentId] } : {}),
  });

  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const body = Buffer.concat([head, bytes, tail]);

  const upRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": `multipart/related; boundary=${boundary}`,
      "content-length": String(body.byteLength),
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(240_000),
  });
  const upJson = (await upRes.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  if (!upRes.ok || !upJson.id) {
    throw new Error(upJson.error?.message || `Drive API upload failed (${upRes.status})`);
  }

  // Share as "anyone with link can view" so synced previews & download links work across any device 24/7
  await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(upJson.id)}/permissions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {});

  return buildGDriveUrls(upJson.id, mimeType.startsWith("image/"));
}

/** Uploads one local image/video into the configured Google Drive folder and returns public links. */
export async function uploadFileToGDrive(params: {
  filePath: string;
  folder: string;
  mimeType: string;
  config?: Partial<GDriveConfig> | null;
}): Promise<GDriveUploadResult> {
  const cfg = resolveGDriveConfig(params.config);
  const folderParts = params.folder
    .split(/[\\/]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const fileName = path.basename(params.filePath);
  const bytes = await readFile(params.filePath);

  if (cfg.scriptUrl && /^https:\/\/script\.google\.com\//i.test(cfg.scriptUrl)) {
    return uploadViaAppsScript(cfg.scriptUrl, folderParts, fileName, params.mimeType, bytes, cfg.folderId);
  }
  return uploadViaOAuthApi(cfg, folderParts, fileName, params.mimeType, bytes);
}
