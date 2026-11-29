/**
 * Syncs local `out/.auto-dm.json` rules & replied comment IDs to the deployed Cloudflare Worker,
 * and can prepare the git-ignored `cloudflare/.secrets.json` bundle from root `.env` without
 * printing secret values.
 *
 * Usage:
 *   npm run sync -- --prepare-secrets
 *   npm run sync -- https://aureon-autodm.<subdomain>.workers.dev
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(CF_ROOT, "..");
const ROOT_ENV_FILE = path.join(REPO_ROOT, ".env");
const AUTO_DM_FILE = path.join(REPO_ROOT, "out", ".auto-dm.json");
const SECRETS_FILE = path.join(CF_ROOT, ".secrets.json");

function parseDotEnv(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function upsertEnvKeys(filePath: string, updates: Record<string, string>) {
  const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const lines = raw ? raw.split(/\r?\n/) : [];
  const seen = new Set<string>();
  const next = lines.map((line) => {
    const eq = line.indexOf("=");
    if (eq <= 0 || line.trim().startsWith("#")) return line;
    const key = line.slice(0, eq).trim();
    if (!(key in updates)) return line;
    seen.add(key);
    return `${key}=${updates[key]}`;
  });
  for (const [key, val] of Object.entries(updates)) {
    if (!seen.has(key)) next.push(`${key}=${val}`);
  }
  writeFileSync(filePath, `${next.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n")}\n`, "utf8");
}

function loadExistingSecrets(): Record<string, string> {
  if (!existsSync(SECRETS_FILE)) return {};
  try {
    return JSON.parse(readFileSync(SECRETS_FILE, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

const args = process.argv.slice(2);
const envMap = parseDotEnv(ROOT_ENV_FILE);

if (args.includes("--prepare-secrets")) {
  const existing = loadExistingSecrets();
  const metaToken = (process.env.META_ACCESS_TOKEN || envMap.META_ACCESS_TOKEN || existing.META_ACCESS_TOKEN || "").trim();
  if (!metaToken) {
    console.error("Missing META_ACCESS_TOKEN in root .env — connect Instagram in Content Studio first.");
    process.exit(1);
  }
  const metaAppSecret = (process.env.META_APP_SECRET || envMap.META_APP_SECRET || existing.META_APP_SECRET || "").trim();
  const verifyToken =
    (process.env.META_VERIFY_TOKEN || envMap.META_VERIFY_TOKEN || existing.META_VERIFY_TOKEN || "").trim() ||
    `aureon-verify-${randomBytes(12).toString("hex")}`;
  const adminKey =
    (process.env.CLOUDFLARE_WORKER_ADMIN_KEY ||
      process.env.ADMIN_API_KEY ||
      envMap.CLOUDFLARE_WORKER_ADMIN_KEY ||
      envMap.ADMIN_API_KEY ||
      existing.ADMIN_API_KEY ||
      "").trim() || randomBytes(24).toString("hex");

  const secretsPayload: Record<string, string> = {
    META_ACCESS_TOKEN: metaToken,
    META_VERIFY_TOKEN: verifyToken,
    ADMIN_API_KEY: adminKey,
    ...(metaAppSecret ? { META_APP_SECRET: metaAppSecret } : {}),
  };

  writeFileSync(SECRETS_FILE, `${JSON.stringify(secretsPayload, null, 2)}\n`, "utf8");
  upsertEnvKeys(ROOT_ENV_FILE, {
    CLOUDFLARE_WORKER_ADMIN_KEY: adminKey,
    META_VERIFY_TOKEN: verifyToken,
  });

  console.log(
    JSON.stringify({
      ok: true,
      secretsFile: SECRETS_FILE,
      keysPrepared: Object.keys(secretsPayload),
      savedEnvKeys: ["CLOUDFLARE_WORKER_ADMIN_KEY", "META_VERIFY_TOKEN"],
    }),
  );
  process.exit(0);
}

const urlArg = args.find((a) => /^https?:\/\//i.test(a));
const workerUrl = (urlArg || process.env.CLOUDFLARE_WORKER_URL || envMap.CLOUDFLARE_WORKER_URL || "").trim().replace(/\/+$/, "");
if (!workerUrl) {
  console.error("Pass your Worker URL (e.g. npm run sync -- https://aureon-autodm.<sub>.workers.dev) or set CLOUDFLARE_WORKER_URL in root .env.");
  process.exit(1);
}

const existingSecrets = loadExistingSecrets();
const adminKey = (
  process.env.CLOUDFLARE_WORKER_ADMIN_KEY ||
  process.env.ADMIN_API_KEY ||
  envMap.CLOUDFLARE_WORKER_ADMIN_KEY ||
  envMap.ADMIN_API_KEY ||
  existingSecrets.ADMIN_API_KEY ||
  ""
).trim();
if (!adminKey) {
  console.error("Missing CLOUDFLARE_WORKER_ADMIN_KEY. Run `bun run scripts/sync.ts --prepare-secrets` first.");
  process.exit(1);
}

if (!existsSync(AUTO_DM_FILE)) {
  console.error(`Missing ${AUTO_DM_FILE}`);
  process.exit(1);
}

const localState = JSON.parse(readFileSync(AUTO_DM_FILE, "utf8")) as {
  pollingEnabled?: boolean;
  rules?: Record<string, unknown>;
  repliedCommentIds?: Record<string, string>;
};

const igUserId = (process.env.META_IG_USER_ID || envMap.META_IG_USER_ID || "17841422567308341").trim();
const brand = (process.env.IG_BRAND || envMap.IG_BRAND || "aurnecom").trim().replace(/^@+/, "");

const res = await fetch(`${workerUrl}/api/sync`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${adminKey}`,
  },
  body: JSON.stringify({
    pollingEnabled: true,
    brand,
    igUserId,
    rules: localState.rules ?? {},
    repliedCommentIds: localState.repliedCommentIds ?? {},
  }),
});

const out = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`Sync failed (${res.status}):`, out);
  process.exit(1);
}

upsertEnvKeys(ROOT_ENV_FILE, { CLOUDFLARE_WORKER_URL: workerUrl });
console.log(JSON.stringify({ ok: true, workerUrl, syncedRules: (out as any).syncedRules, seededRepliedIds: (out as any).seededRepliedIds }));
