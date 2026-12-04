/**
 * Syncs local `out/.auto-dm.json` rules & replied comment IDs to the deployed Cloudflare Worker,
 * and can prepare the git-ignored `cloudflare/.secrets.json` bundle from root `.env` without
 * printing secret values.
 *
 * Usage:
 *   npm run sync -- --prepare-secrets
 *   npm run sync -- https://aureon-autodm.<subdomain>.workers.dev
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(CF_ROOT, "..");
const ROOT_ENV_FILE = path.join(REPO_ROOT, ".env");
const CONFIG_LOCAL_FILE = path.join(REPO_ROOT, "config.local.json");
const OUT_ROOT = path.join(REPO_ROOT, "out");
const SCRAPE_DIR = path.join(OUT_ROOT, "scrape");
const AUTO_DM_FILE = path.join(OUT_ROOT, ".auto-dm.json");
const SECRETS_FILE = path.join(CF_ROOT, ".secrets.json");

const MARKET_HOSTS: Record<string, string> = {
  IN: "www.amazon.in",
  US: "www.amazon.com",
  UK: "www.amazon.co.uk",
  GB: "www.amazon.co.uk",
  CA: "www.amazon.ca",
  AU: "www.amazon.com.au",
  AE: "www.amazon.ae",
  SA: "www.amazon.sa",
  SG: "www.amazon.sg",
  JP: "www.amazon.co.jp",
  DE: "www.amazon.de",
  FR: "www.amazon.fr",
  IT: "www.amazon.it",
  ES: "www.amazon.es",
};

const HINT_STOPWORDS = new Set([
  "the", "and", "for", "with", "your", "from", "this", "that", "here", "just", "now", "pack",
  "pcs", "set", "new", "gift", "home", "tool", "tools", "item", "product", "amazon", "india",
  "aureon", "aurnecom", "seconds", "minutes", "perfect", "easy", "best", "all", "into", "out",
  "off", "use", "using", "white", "black", "multicolor", "portable", "design", "style", "pro",
]);

function amazonHostForMarket(country?: string): string {
  const code = (country ?? "IN").trim().toUpperCase();
  return MARKET_HOSTS[code] ?? `www.amazon.${code.toLowerCase()}`;
}

function extractTokens(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const out: string[] = [];
  for (const w of words) {
    if (HINT_STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    if (!out.includes(w)) out.push(w);
    if (out.length >= 24) break;
  }
  return out;
}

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
  const metaAppId = (process.env.META_APP_ID || envMap.META_APP_ID || existing.META_APP_ID || "").trim();
  const metaAppSecret = (process.env.META_APP_SECRET || envMap.META_APP_SECRET || existing.META_APP_SECRET || "").trim();
  const metaIgAppId = (process.env.META_IG_APP_ID || envMap.META_IG_APP_ID || existing.META_IG_APP_ID || "").trim();
  const metaIgAppSecret = (process.env.META_IG_APP_SECRET || envMap.META_IG_APP_SECRET || existing.META_IG_APP_SECRET || "").trim();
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

  const geminiKey = (process.env.GEMINI_API_KEY || envMap.GEMINI_API_KEY || existing.GEMINI_API_KEY || "").trim();
  const groqKey = (process.env.GROQ_API_KEY || envMap.GROQ_API_KEY || existing.GROQ_API_KEY || "").trim();
  const apifyToken = (process.env.APIFY_TOKEN || envMap.APIFY_TOKEN || existing.APIFY_TOKEN || "").trim();
  const githubToken = (process.env.GITHUB_TOKEN || envMap.GITHUB_TOKEN || existing.GITHUB_TOKEN || "").trim();

  const secretsPayload: Record<string, string> = {
    META_ACCESS_TOKEN: metaToken,
    META_VERIFY_TOKEN: verifyToken,
    ADMIN_API_KEY: adminKey,
    ...(metaAppId ? { META_APP_ID: metaAppId } : {}),
    ...(metaAppSecret ? { META_APP_SECRET: metaAppSecret } : {}),
    ...(metaIgAppId ? { META_IG_APP_ID: metaIgAppId } : {}),
    ...(metaIgAppSecret ? { META_IG_APP_SECRET: metaIgAppSecret } : {}),
    ...(geminiKey ? { GEMINI_API_KEY: geminiKey } : {}),
    ...(groqKey ? { GROQ_API_KEY: groqKey } : {}),
    ...(apifyToken ? { APIFY_TOKEN: apifyToken } : {}),
    ...(githubToken ? { GITHUB_TOKEN: githubToken } : {}),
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

const localState = existsSync(AUTO_DM_FILE)
  ? (JSON.parse(readFileSync(AUTO_DM_FILE, "utf8")) as {
      pollingEnabled?: boolean;
      rules?: Record<string, Record<string, any>>;
      deletedRuleIds?: string[];
      repliedCommentIds?: Record<string, string>;
    })
  : {};

let marketCountry = "IN";
if (existsSync(CONFIG_LOCAL_FILE)) {
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_LOCAL_FILE, "utf8")) as { country?: string };
    if (cfg.country) marketCountry = cfg.country;
  } catch {}
}
const amazonHost = amazonHostForMarket(marketCountry);

// Build ASIN hints from out/scrape/*.json and local published Reels so 24/7 Worker can map new Reels automatically.
const hintMap = new Map<string, { asin: string; link: string; title: string; tokens: Set<string> }>();
if (existsSync(SCRAPE_DIR)) {
  for (const f of readdirSync(SCRAPE_DIR)) {
    if (!f.endsWith(".json")) continue;
    try {
      const s = JSON.parse(readFileSync(path.join(SCRAPE_DIR, f), "utf8")) as {
        asin?: string;
        url?: string;
        summary?: { title?: string; url?: string };
      };
      const asin = (s.asin || f.replace(/\.json$/i, "")).trim().toUpperCase();
      if (!asin) continue;
      const title = String(s.summary?.title ?? "").trim();
      const link = String(s.summary?.url || s.url || `https://${amazonHost}/dp/${asin}`).trim();
      hintMap.set(asin, { asin, link, title, tokens: new Set(extractTokens(title)) });
    } catch {}
  }
}

const deletedSet = new Set(Array.isArray(localState.deletedRuleIds) ? localState.deletedRuleIds : []);
const rules: Record<string, Record<string, any>> = { ...(localState.rules ?? {}) };
let autoFilledRules = 0;

if (existsSync(OUT_ROOT)) {
  const walkPublished = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "scrape" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      const pubFile = path.join(full, "published.json");
      const metaFile = path.join(full, "meta.json");
      if (existsSync(pubFile)) {
        let metaAsin = "";
        let metaHost = amazonHost;
        if (existsSync(metaFile)) {
          try {
            const m = JSON.parse(readFileSync(metaFile, "utf8")) as { asin?: string; country?: string };
            metaAsin = String(m.asin ?? "").trim().toUpperCase();
            if (m.country) metaHost = amazonHostForMarket(m.country);
          } catch {}
        }
        try {
          const items = JSON.parse(readFileSync(pubFile, "utf8")) as Array<{
            mediaId?: string;
            mode?: string;
            permalink?: string | null;
            caption?: string;
          }>;
          for (const p of Array.isArray(items) ? items : []) {
            if (p.mode !== "reel" || !p.mediaId) continue;
            const asinFromCap = /\b(B0[A-Z0-9]{8})\b/i.exec(String(p.caption ?? ""))?.[1]?.toUpperCase() || "";
            const asin = metaAsin || asinFromCap;
            if (asin && p.caption) {
              const hint = hintMap.get(asin) ?? {
                asin,
                link: `https://${metaHost}/dp/${asin}`,
                title: "",
                tokens: new Set<string>(),
              };
              for (const t of extractTokens(p.caption)) hint.tokens.add(t);
              hintMap.set(asin, hint);
            }
            if (!rules[p.mediaId] && !deletedSet.has(p.mediaId) && asin) {
              const link = hintMap.get(asin)?.link || `https://${metaHost}/dp/${asin}`;
              const defVars = [
                "Hi {name}, thanks for commenting! Grab yours directly here: {link}\n\nRegards,\n@{brand}",
                "Hey {name}! Here's your direct product link to check details & price: {link}\n\nBest regards,\n@{brand}",
              ];
              rules[p.mediaId] = {
                mediaId: p.mediaId,
                permalink: p.permalink ?? null,
                asin,
                link,
                message: defVars[0],
                variations: defVars,
                commentReplyEnabled: true,
                commentReplies: [
                  "Hi {name}, check your DM — just sent the link!",
                  "Sent to your DMs, {name}! Check Message Requests if you don't see it.",
                  "Link dropped in your DM, {name}! Please check your inbox.",
                ],
                keywords: [],
                enabled: true,
                updatedAt: new Date().toISOString(),
                sentCount: 0,
                lastSentAt: null,
                lastError: null,
              };
              autoFilledRules += 1;
            }
          }
        } catch {}
      }
      walkPublished(full);
    }
  };
  walkPublished(OUT_ROOT);
}

const asinHints = [...hintMap.values()].map((h) => ({
  asin: h.asin,
  link: h.link,
  title: h.title,
  tokens: [...h.tokens].slice(0, 24),
}));

if (autoFilledRules > 0) {
  writeFileSync(
    AUTO_DM_FILE,
    `${JSON.stringify(
      {
        pollingEnabled: localState.pollingEnabled === true,
        pollIntervalSec: 30,
        deletedRuleIds: [...deletedSet],
        repliedCommentIds: localState.repliedCommentIds ?? {},
        logs: [],
        lastRunAt: null,
        lastError: null,
        ...localState,
        rules,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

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
    amazonDomain: amazonHost,
    deletedRuleIds: [...deletedSet],
    asinHints,
    rules,
    repliedCommentIds: localState.repliedCommentIds ?? {},
  }),
});

const out = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`Sync failed (${res.status}):`, out);
  process.exit(1);
}

upsertEnvKeys(ROOT_ENV_FILE, { CLOUDFLARE_WORKER_URL: workerUrl });
console.log(
  JSON.stringify({
    ok: true,
    workerUrl,
    syncedRules: (out as any).syncedRules,
    autoFilledRules,
    asinHints: asinHints.length,
    seededRepliedIds: (out as any).seededRepliedIds,
  }),
);
