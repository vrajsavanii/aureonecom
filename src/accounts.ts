/**
 * Pixii account pool & round-robin rotation.
 *
 * Inspired by InstaForge's AccountManager: each account keeps its own persistent
 * Playwright profile directory under `.browser-profiles/<id>` (plus 25-year
 * cookie persistence), and the pool switches to the next enabled account after
 * every new generation so credit usage spreads evenly across accounts.
 *
 * When no pool accounts are configured yet, callers transparently fall back to
 * the legacy `.browser-profile` folder.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "playwright";

export type AccountStatus = "ready" | "needs_login" | "used" | "exhausted" | "disabled";

export type PixiiAccount = {
  id: string;
  label: string;
  email: string;
  /** Stored only in git-ignored accounts.local.json when supplied; never exposed over HTTP. */
  password?: string;
  /** Relative to project root (e.g. ".browser-profiles/acc-1" or ".browser-profile"). */
  profileDir: string;
  enabled: boolean;
  status: AccountStatus;
  generations: number;
  lastUsedAt: string | null;
  lastError: string | null;
};

export type AccountPoolState = {
  rotateAfterNewGeneration: boolean;
  cursor: number;
  accounts: PixiiAccount[];
};

export type PublicAccountView = Omit<PixiiAccount, "password"> & {
  hasPassword: boolean;
  sessionExists: boolean;
  canRun: boolean;
  isNext: boolean;
  resolvedProfileDir: string;
};

export type PublicPoolSnapshot = {
  rotateAfterNewGeneration: boolean;
  cursor: number;
  total: number;
  enabledCount: number;
  readyCount: number;
  usedCount: number;
  activeAccountId: string | null;
  accounts: PublicAccountView[];
};

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const POOL_FILE = path.join(ROOT, "accounts.local.json");
export const PROFILES_ROOT = path.join(ROOT, ".browser-profiles");
export const LEGACY_PROFILE_DIR = path.join(ROOT, ".browser-profile");

const TWENTY_FIVE_YEARS_SECONDS = 25 * 365 * 24 * 3600;

function sanitizeSlug(raw: string): string {
  const s = raw
    .toLowerCase()
    .replace(/@.*/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || "account";
}

function uniqueId(base: string, existing: PixiiAccount[]): string {
  const taken = new Set(existing.map((a) => a.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function resolveProfileDir(account: Pick<PixiiAccount, "profileDir">): string {
  return path.isAbsolute(account.profileDir) ? account.profileDir : path.resolve(ROOT, account.profileDir);
}

const TRACKING_COOKIE_RE =
  /^(_gcl_|_ga|_gid|_gat|ph_|.*posthog.*|_vid_|_iidt$|twk_|Tawk|test_cookie$|IDE$|__cf_bm$|_cfuvid$|cf_clearance$|__cfruid$|Optanon|CookieConsent|intercom-|hubspot|__hstc|__hssc|__hssrc|hubspotutk|fbp$|_fbp$|_fbc$|muxData|_hj|_clck|_clsk|mp_|ajs_|amplitude_|amp_|NID$|AEC$|SOCS$|DSID$|ar_debug$|_uet|_ttp$|__stripe_|_rdt_uuid|_pin_unauth|sentry-|_dd_s|dd_cookie_test)/i;
const AUTH_STORAGE_KEY_RE =
  /CognitoIdentityServiceProvider|idToken|accessToken|refreshToken|authToken|sessionToken/i;
const LOGIN_FAILURE_RE =
  /pixii\s+login\s+failed|login\s+failed|sign-?in\s+failed|incorrect\s+username\s+or\s+password|NotAuthorizedException|UserNotFoundException|UserNotConfirmedException|User\s+does\s+not\s+exist|not\s+confirmed|password\s+attempts\s+exceeded/i;
const AUTH_ERROR_RE = new RegExp(`${LOGIN_FAILURE_RE.source}|sign-?in|login|password`, "i");

export function hasAutoLoginPassword(account: Pick<PixiiAccount, "id" | "password">): boolean {
  const envKey = `PIXII_PASS_${account.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
  return Boolean((account.password || process.env[envKey] || process.env.PIXII_PASSWORD || "").trim());
}

/** True when a profile directory already has an authenticated Chrome login state or storageState JSON. */
export function hasSavedSession(account: Pick<PixiiAccount, "profileDir">): boolean {
  const dir = resolveProfileDir(account);
  if (!existsSync(dir)) return false;
  const stateJson = path.join(dir, "session.json");
  if (existsSync(stateJson)) {
    try {
      const raw = JSON.parse(readFileSync(stateJson, "utf8")) as {
        cookies?: Array<{ name?: string; value?: string }>;
        origins?: Array<{ localStorage?: Array<{ name?: string; value?: string }> }>;
      };
      const hasAuthStorage =
        Array.isArray(raw.origins) &&
        raw.origins.some(
          (o) =>
            Array.isArray(o?.localStorage) &&
            o.localStorage.some(
              (kv) => typeof kv?.name === "string" && AUTH_STORAGE_KEY_RE.test(kv.name) && String(kv.value ?? "").length > 8,
            ),
        );
      if (hasAuthStorage) return true;

      const hasAuthCookie =
        Array.isArray(raw.cookies) &&
        raw.cookies.some(
          (c) => typeof c?.name === "string" && c.name.trim().length > 0 && !TRACKING_COOKIE_RE.test(c.name.trim()),
        );
      if (hasAuthCookie) return true;

      // session.json exists and only has tracking/consent cookies -> not authenticated.
      return false;
    } catch {
      return false;
    }
  }
  const cookiesSqlite = path.join(dir, "Default", "Network", "Cookies");
  const cookiesAlt = path.join(dir, "Default", "Cookies");
  return existsSync(cookiesSqlite) || existsSync(cookiesAlt);
}

/** True when an account has a saved session or a password configured for auto-login. */
export function canAccountLoginOrRun(account: Pick<PixiiAccount, "id" | "password" | "profileDir" | "status">): boolean {
  if (account.status === "ready") return true;
  return hasSavedSession(account) || hasAutoLoginPassword(account);
}

/**
 * True when an account previously opened/failed login (e.g. has tracking-only session.json or login failure error)
 * and still lacks an updated password/status reset or authenticated session.
 */
export function hasFailedAuthWithoutFix(
  account: Pick<PixiiAccount, "id" | "password" | "profileDir" | "status" | "lastError">,
): boolean {
  if (account.status !== "needs_login") return false;
  if (account.lastError && LOGIN_FAILURE_RE.test(account.lastError)) return true;
  if (canAccountLoginOrRun(account)) return false;
  if (account.lastError && AUTH_ERROR_RE.test(account.lastError)) return true;
  return existsSync(path.join(resolveProfileDir(account), "session.json"));
}

export function loadPool(): AccountPoolState {
  const empty: AccountPoolState = { rotateAfterNewGeneration: true, cursor: 0, accounts: [] };
  if (!existsSync(POOL_FILE)) return empty;
  try {
    const raw = JSON.parse(readFileSync(POOL_FILE, "utf8")) as Partial<AccountPoolState>;
    const accounts: PixiiAccount[] = Array.isArray(raw.accounts)
      ? raw.accounts
          .filter((a): a is PixiiAccount => Boolean(a && typeof a.id === "string" && typeof a.profileDir === "string"))
          .map((a) => {
            const password = typeof a.password === "string" && a.password ? a.password : undefined;
            const provisional = { id: a.id, password, profileDir: a.profileDir };
            const stateFile = path.join(resolveProfileDir(provisional), "session.json");
            let status: AccountStatus = a.status ?? (hasSavedSession(provisional) ? "ready" : "needs_login");
            // Heal stale false-"ready" status caused by tracking-only session.json without password or Cognito tokens.
            if (status === "ready" && existsSync(stateFile) && !hasSavedSession(provisional) && !hasAutoLoginPassword(provisional)) {
              status = "needs_login";
            }
            return {
              id: a.id,
              label: typeof a.label === "string" && a.label.trim() ? a.label.trim() : a.email || a.id,
              email: typeof a.email === "string" ? a.email.trim() : "",
              ...(password ? { password } : {}),
              profileDir: a.profileDir,
              enabled: a.enabled !== false,
              status,
              generations: typeof a.generations === "number" && a.generations >= 0 ? a.generations : 0,
              lastUsedAt: typeof a.lastUsedAt === "string" ? a.lastUsedAt : null,
              lastError: typeof a.lastError === "string" ? a.lastError : null,
            };
          })
      : [];
    const cursor = typeof raw.cursor === "number" && Number.isInteger(raw.cursor) && raw.cursor >= 0
      ? raw.cursor % Math.max(1, accounts.length)
      : 0;
    return {
      rotateAfterNewGeneration: raw.rotateAfterNewGeneration !== false,
      cursor,
      accounts,
    };
  } catch {
    return empty;
  }
}

export function savePool(state: AccountPoolState): void {
  const normalized: AccountPoolState = {
    rotateAfterNewGeneration: state.rotateAfterNewGeneration,
    cursor: state.accounts.length > 0 ? ((state.cursor % state.accounts.length) + state.accounts.length) % state.accounts.length : 0,
    accounts: state.accounts,
  };
  writeFileSync(POOL_FILE, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
}

function isRunnable(a: PixiiAccount, excludeIds?: Set<string>): boolean {
  return a.enabled && a.status !== "used" && a.status !== "exhausted" && a.status !== "disabled" && !excludeIds?.has(a.id);
}

/** Picks the current/next runnable account starting at `cursor` (deprioritizing accounts that already failed login without credentials). */
export function pickAccount(pool = loadPool(), excludeIds?: Set<string>): PixiiAccount | null {
  const n = pool.accounts.length;
  if (n === 0) return null;
  for (let offset = 0; offset < n; offset++) {
    const idx = (pool.cursor + offset) % n;
    const candidate = pool.accounts[idx];
    if (isRunnable(candidate, excludeIds) && !hasFailedAuthWithoutFix(candidate)) return candidate;
  }
  for (let offset = 0; offset < n; offset++) {
    const idx = (pool.cursor + offset) % n;
    const candidate = pool.accounts[idx];
    if (isRunnable(candidate, excludeIds)) return candidate;
  }
  return null;
}

export function getAccount(id: string, pool = loadPool()): PixiiAccount | null {
  return pool.accounts.find((a) => a.id === id) ?? null;
}

/** Advances the cursor past `currentId` (or current cursor) to the next runnable account. */
export function rotateAccount(
  currentId?: string,
  excludeIds?: Set<string>,
  preferCreds = false,
): { pool: AccountPoolState; previous: PixiiAccount | null; next: PixiiAccount | null } {
  const pool = loadPool();
  const n = pool.accounts.length;
  if (n === 0) return { pool, previous: null, next: null };

  const currentIdx = currentId
    ? pool.accounts.findIndex((a) => a.id === currentId)
    : pool.cursor % n;
  const start = currentIdx >= 0 ? currentIdx : 0;
  const previous = pool.accounts[start] ?? null;

  let nextIdx = -1;
  if (preferCreds) {
    for (let offset = 1; offset <= n; offset++) {
      const candidateIdx = (start + offset) % n;
      const cand = pool.accounts[candidateIdx];
      if (isRunnable(cand, excludeIds) && canAccountLoginOrRun(cand) && !hasFailedAuthWithoutFix(cand)) {
        nextIdx = candidateIdx;
        break;
      }
    }
  }
  if (nextIdx === -1) {
    nextIdx = start;
    for (let offset = 1; offset <= n; offset++) {
      const candidateIdx = (start + offset) % n;
      if (isRunnable(pool.accounts[candidateIdx], excludeIds)) {
        nextIdx = candidateIdx;
        break;
      }
    }
  }

  pool.cursor = nextIdx;
  savePool(pool);
  return { pool, previous, next: pool.accounts[nextIdx] ?? null };
}

export function addAccount(input: {
  email?: string;
  password?: string;
  label?: string;
  id?: string;
  profileDir?: string;
  enabled?: boolean;
}): { pool: AccountPoolState; account: PixiiAccount; alreadyExisted: boolean; passwordUpdated?: boolean } {
  const pool = loadPool();
  const email = (input.email ?? "").trim();
  const cleanPw = (input.password ?? "").trim();
  const existingIdx = email
    ? pool.accounts.findIndex((a) => a.email.trim().toLowerCase() === email.toLowerCase())
    : -1;
  if (existingIdx >= 0) {
    const existing = pool.accounts[existingIdx];
    let passwordUpdated = false;
    // Never duplicate or reset a mail that is already in the pool (especially "used" ones),
    // but allow adding/updating its password and clearing prior login-required errors.
    if (cleanPw && cleanPw !== existing.password) {
      existing.password = cleanPw;
      passwordUpdated = true;
      if (existing.lastError && AUTH_ERROR_RE.test(existing.lastError)) {
        existing.lastError = null;
      }
      const cur = pool.accounts[pool.cursor];
      if (
        isRunnable(existing) &&
        canAccountLoginOrRun(existing) &&
        !hasFailedAuthWithoutFix(existing) &&
        (!cur || !isRunnable(cur) || hasFailedAuthWithoutFix(cur) || !canAccountLoginOrRun(cur))
      ) {
        pool.cursor = existingIdx;
      }
      savePool(pool);
    }
    return { pool, account: existing, alreadyExisted: true, passwordUpdated };
  }

  const label = (input.label ?? "").trim() || email || input.id?.trim() || `Account ${pool.accounts.length + 1}`;
  const baseId = input.id?.trim() ? sanitizeSlug(input.id) : sanitizeSlug(email || label);
  const id = uniqueId(baseId, pool.accounts);
  const profileDir = input.profileDir?.trim() || path.join(".browser-profiles", id).replace(/\\/g, "/");

  mkdirSync(resolveProfileDir({ profileDir }), { recursive: true });

  const account: PixiiAccount = {
    id,
    label,
    email,
    ...(cleanPw ? { password: cleanPw } : {}),
    profileDir,
    enabled: input.enabled !== false,
    status: hasSavedSession({ profileDir }) ? "ready" : "needs_login",
    generations: 0,
    lastUsedAt: null,
    lastError: null,
  };

  pool.accounts.push(account);
  const newIdx = pool.accounts.length - 1;
  const cur = pool.accounts[pool.cursor];
  if (
    isRunnable(account) &&
    canAccountLoginOrRun(account) &&
    (!cur || !isRunnable(cur) || hasFailedAuthWithoutFix(cur) || !canAccountLoginOrRun(cur))
  ) {
    pool.cursor = newIdx;
  }
  savePool(pool);
  return { pool, account, alreadyExisted: false };
}

const BULK_EMAIL_IN_LINE_RE = /[^\s@,|;]+@[^\s@,|;]+\.[^\s@,|;]+/;
const SHARED_PW_CLAUSE_RE =
  /(?:^|\s*[,;|:-]\s*|\s*\(\s*|\s+)((?:(?:all(?:\s+of)?(?:\s+(?:these|those|the))?(?:\s+(?:accounts?|mails?|emails?|ids?|lines?|them))?|these(?:\s+(?:accounts?|mails?|emails?|ids?))?)\s*(?:(?:with|have|has|use|using)\s+)?)?(?:with\s+)?(?:the\s+)?(?:same|shared|common|default)\b\s+(?:pass(?:word)?|pw|pwd)\b(?:\s+for\s+(?:all(?:\s+of)?(?:\s+these)?(?:\s+(?:accounts?|mails?|emails?|ids?|them))?|every(?:\s+(?:account|mail|email))?|these))?|(?:pass(?:word)?|pw|pwd)\b\s+for\s+(?:all(?:\s+of)?(?:\s+these)?(?:\s+(?:accounts?|mails?|emails?|ids?|them))?|every(?:\s+(?:account|mail|email))?|these(?:\s+(?:accounts?|mails?|emails?|ids?))?)|all(?:\s+of)?(?:\s+(?:these|those|the))?\s+(?:(?:accounts?|mails?|emails?|ids?)\s+)?(?:(?:with|have|has|use|using)\s+)?(?:pass(?:word)?|pw|pwd)\b(?:\s+for\s+all)?)(?:\s*(?:[:=]|\bis\b|-\s+)\s*|\s+)(\S+)/i;
const STANDALONE_PW_RE =
  /^(?:(?:please\s+)?(?:add|use|import|set)\s+(?:all\s+)?(?:these\s+)?(?:(?:pixii\s+)?(?:accounts?|mails?|emails?)\s+(?:with\s+)?)?)?(?:the\s+)?(?:pass(?:word)?|pw|pwd)\b\s*(?:[:=]|\bis\b)\s*(\S+)\s*$/i;
const STANDALONE_USE_PW_FOR_ALL_RE =
  /^(?:please\s+)?(?:use|set)\s+(?:the\s+)?(?:same\s+)?(?:pass(?:word)?|pw|pwd)\b\s*(?:[:=]|\bis\b)?\s*(\S+)\s+for\s+(?:all(?:\s+(?:accounts?|mails?|emails?|these|of\s+them))?|every(?:\s+(?:account|mail|email))?|these)\s*$/i;

function cleanExtractedPassword(rawPw: string, matchedText: string): string {
  if (matchedText.trimStart().startsWith("(") && rawPw.endsWith(")")) {
    const opens = (rawPw.match(/\(/g) ?? []).length;
    const closes = (rawPw.match(/\)/g) ?? []).length;
    if (opens < closes) return rawPw.slice(0, -1);
  }
  return rawPw;
}

/**
 * Detects a shared-password instruction either as a standalone line (e.g. "same password: <pw>")
 * or as a trailing clause on an email line (e.g. "a@b.com all these accounts with same pass : <pw>").
 */
export function extractSharedPasswordDirective(rawLine: string): {
  password: string;
  cleanedLine: string;
  isStandalone: boolean;
} | null {
  const line = rawLine.trim().replace(/^(?:[-*]|\d+[.)])\s+/, "").trim();
  if (!line || line.startsWith("#")) return null;

  const emailMatch = BULK_EMAIL_IN_LINE_RE.exec(line);
  if (emailMatch) {
    const emailIdx = emailMatch.index;
    const emailEnd = emailIdx + emailMatch[0].length;

    const standaloneDirect = STANDALONE_PW_RE.exec(line) ?? STANDALONE_USE_PW_FOR_ALL_RE.exec(line);
    if (standaloneDirect) {
      return { password: standaloneDirect[1].trim(), cleanedLine: "", isStandalone: true };
    }
    const wholeMatch = SHARED_PW_CLAUSE_RE.exec(line);
    if (wholeMatch && wholeMatch.index < emailIdx && wholeMatch[2].includes(emailMatch[0])) {
      const pw = cleanExtractedPassword(wholeMatch[2].trim(), wholeMatch[0]);
      if (pw) return { password: pw, cleanedLine: "", isStandalone: true };
    }

    const afterEmail = line.slice(emailEnd);
    const trailingMatch = SHARED_PW_CLAUSE_RE.exec(afterEmail);
    if (trailingMatch) {
      const pw = cleanExtractedPassword(trailingMatch[2].trim(), trailingMatch[0]);
      if (pw) {
        let prefix = line.slice(0, emailEnd) + afterEmail.slice(0, trailingMatch.index);
        if (trailingMatch.index === 0 || /^[\s,;|:-]+$/.test(afterEmail.slice(0, trailingMatch.index))) {
          prefix = prefix.replace(/[\s,;|:-]+$/, "");
        }
        return { password: pw, cleanedLine: prefix.trim(), isStandalone: false };
      }
    }
    return null;
  }

  const standalone = STANDALONE_PW_RE.exec(line) ?? STANDALONE_USE_PW_FOR_ALL_RE.exec(line);
  if (standalone) {
    return { password: standalone[1].trim(), cleanedLine: "", isStandalone: true };
  }

  const clause = SHARED_PW_CLAUSE_RE.exec(line);
  if (clause) {
    const pw = cleanExtractedPassword(clause[2].trim(), clause[0]);
    if (pw) return { password: pw, cleanedLine: "", isStandalone: true };
  }
  return null;
}

/**
 * Bulk-adds accounts from lines like:
 *   email:password
 *   email,password
 *   email password
 *   label | email | password
 * Also supports shared-password directives across lines or trailing on an email line.
 * Blank lines and `#` comments are skipped. Duplicate emails keep their existing state.
 */
export function addAccountsBulk(rawText: string): {
  pool: AccountPoolState;
  added: PixiiAccount[];
  skipped: number;
  updated: number;
  needsPasswordEmails: string[];
} {
  const added: PixiiAccount[] = [];
  let skipped = 0;
  let updated = 0;
  const needsPasswordEmails: string[] = [];
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  const preparedLines: string[] = [];
  let sharedPassword = "";
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^(?:[-*]|\d+[.)])\s+/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const directive = extractSharedPasswordDirective(line);
    if (directive) {
      sharedPassword = directive.password;
      if (!directive.isStandalone && directive.cleanedLine) {
        preparedLines.push(directive.cleanedLine);
      }
      continue;
    }
    preparedLines.push(line);
  }

  for (const line of preparedLines) {
    let label = "";
    let email = "";
    let password = "";

    if (line.includes("|")) {
      const parts = line.split("|").map((p) => p.trim());
      if (parts.length >= 3) [label, email, password] = parts;
      else if (parts.length === 2 && !EMAIL_RE.test(parts[0]) && EMAIL_RE.test(parts[1])) [label, email] = parts;
      else [email, password = ""] = parts;
    } else if (line.includes(",")) {
      const parts = line.split(",").map((p) => p.trim());
      if (parts.length >= 3) [label, email, password] = parts;
      else if (parts.length === 2 && !EMAIL_RE.test(parts[0]) && EMAIL_RE.test(parts[1])) [label, email] = parts;
      else [email, password = ""] = parts;
    } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+\s*:\s*/.test(line)) {
      const idx = line.indexOf(":");
      email = line.slice(0, idx).trim();
      password = line.slice(idx + 1).trim();
    } else {
      const wsMatch = /^([^\s@]+@[^\s@]+\.[^\s@]+)(?:\s+([^\s].*))?$/.exec(line);
      if (wsMatch) {
        email = wsMatch[1].trim();
        password = (wsMatch[2] ?? "").trim();
      } else if (EMAIL_RE.test(line)) {
        email = line;
      }
    }

    if (!EMAIL_RE.test(email)) continue;
    const finalPassword = password.trim() || sharedPassword;
    const res = addAccount({ label: label || undefined, email, password: finalPassword || undefined });
    if (res.alreadyExisted) {
      skipped++;
      if (res.passwordUpdated) updated++;
    } else {
      added.push(res.account);
    }
    if (!canAccountLoginOrRun(res.account) && res.account.email && !needsPasswordEmails.includes(res.account.email)) {
      needsPasswordEmails.push(res.account.email);
    }
  }

  return { pool: loadPool(), added, skipped, updated, needsPasswordEmails };
}

/** Imports the legacy root `.browser-profile` into the account pool if not already registered. */
export function importDefaultProfile(email = "", label = "Default Pixii Profile"): { pool: AccountPoolState; account: PixiiAccount; alreadyExisted: boolean } {
  const pool = loadPool();
  const existing = pool.accounts.find((a) => path.resolve(resolveProfileDir(a)) === path.resolve(LEGACY_PROFILE_DIR));
  if (existing) return { pool, account: existing, alreadyExisted: true };
  if (!existsSync(LEGACY_PROFILE_DIR)) mkdirSync(LEGACY_PROFILE_DIR, { recursive: true });
  const res = addAccount({
    id: "default",
    label,
    email,
    profileDir: ".browser-profile",
  });
  return { ...res, alreadyExisted: false };
}

export function updateAccount(
  id: string,
  patch: Partial<Pick<PixiiAccount, "label" | "email" | "password" | "enabled" | "status" | "lastError">>,
): { pool: AccountPoolState; account: PixiiAccount | null } {
  const pool = loadPool();
  const account = pool.accounts.find((a) => a.id === id) ?? null;
  if (!account) return { pool, account: null };

  let passwordChangedOrSet = false;
  if (typeof patch.label === "string" && patch.label.trim()) account.label = patch.label.trim();
  if (typeof patch.email === "string") account.email = patch.email.trim();
  if (typeof patch.password === "string") {
    const nextPw = patch.password.trim();
    if (nextPw) {
      account.password = nextPw;
      passwordChangedOrSet = true;
      if (patch.lastError === undefined && account.lastError && AUTH_ERROR_RE.test(account.lastError)) {
        account.lastError = null;
      }
    } else {
      delete account.password;
    }
  }
  if (typeof patch.enabled === "boolean") {
    account.enabled = patch.enabled;
    if (!patch.enabled) account.status = "disabled";
    else if (account.status === "disabled") {
      account.status = hasSavedSession(account) ? "ready" : "needs_login";
    }
  }
  if (patch.status) account.status = patch.status;
  if (patch.lastError !== undefined) account.lastError = patch.lastError;

  const currentAtCursor = pool.accounts[pool.cursor];
  if (
    passwordChangedOrSet &&
    isRunnable(account) &&
    canAccountLoginOrRun(account) &&
    !hasFailedAuthWithoutFix(account) &&
    (!currentAtCursor || !isRunnable(currentAtCursor) || hasFailedAuthWithoutFix(currentAtCursor) || !canAccountLoginOrRun(currentAtCursor))
  ) {
    pool.cursor = pool.accounts.indexOf(account);
  } else if (currentAtCursor && !isRunnable(currentAtCursor) && pool.accounts.some((a) => isRunnable(a))) {
    for (let offset = 1; offset <= pool.accounts.length; offset++) {
      const idx = (pool.cursor + offset) % pool.accounts.length;
      if (isRunnable(pool.accounts[idx])) {
        pool.cursor = idx;
        break;
      }
    }
  }

  savePool(pool);
  return { pool, account };
}

export function setActiveAccount(id: string): { pool: AccountPoolState; account: PixiiAccount | null } {
  const pool = loadPool();
  const idx = pool.accounts.findIndex((a) => a.id === id);
  if (idx === -1) return { pool, account: null };
  pool.cursor = idx;
  savePool(pool);
  return { pool, account: pool.accounts[idx] };
}

export function removeAccount(id: string, deleteProfile = false): { pool: AccountPoolState; removed: boolean } {
  const pool = loadPool();
  const idx = pool.accounts.findIndex((a) => a.id === id);
  if (idx === -1) return { pool, removed: false };
  const [removed] = pool.accounts.splice(idx, 1);

  if (deleteProfile && removed) {
    const target = resolveProfileDir(removed);
    // Never delete the legacy .browser-profile automatically on account removal.
    if (path.resolve(target) !== path.resolve(LEGACY_PROFILE_DIR) && existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
    }
  }

  if (pool.accounts.length === 0) pool.cursor = 0;
  else if (pool.cursor >= pool.accounts.length) pool.cursor = 0;
  savePool(pool);
  return { pool, removed: true };
}

/** Removes all accounts whose status is `used` while keeping the active cursor aligned. */
export function removeUsedAccounts(deleteProfile = false): { pool: AccountPoolState; removedIds: string[] } {
  const pool = loadPool();
  const nextActive = pickAccount(pool);
  const removedIds: string[] = [];
  const kept: PixiiAccount[] = [];

  for (const acc of pool.accounts) {
    if (acc.status === "used") {
      removedIds.push(acc.id);
      if (deleteProfile) {
        const target = resolveProfileDir(acc);
        if (path.resolve(target) !== path.resolve(LEGACY_PROFILE_DIR) && existsSync(target)) {
          rmSync(target, { recursive: true, force: true });
        }
      }
    } else {
      kept.push(acc);
    }
  }

  if (removedIds.length === 0) return { pool, removedIds };
  pool.accounts = kept;
  const nextIdx = nextActive ? kept.findIndex((a) => a.id === nextActive.id) : -1;
  pool.cursor = nextIdx >= 0 ? nextIdx : 0;
  savePool(pool);
  return { pool, removedIds };
}

export function setRotateAfterNewGeneration(enabled: boolean): AccountPoolState {
  const pool = loadPool();
  pool.rotateAfterNewGeneration = enabled;
  savePool(pool);
  return pool;
}

export function classifyAccountError(error: string): "exhausted" | "needs_login" | "failover" | "other" {
  if (LOGIN_FAILURE_RE.test(error) || /sign-?in required|not logged in/i.test(error)) return "needs_login";
  if (/credit|quota|limit|upgrade|exhaust/i.test(error)) return "exhausted";
  if (/go to visuals|did not find|continue button|generate button/i.test(error)) return "failover";
  return "other";
}

/** Records a completed run for an account and marks it "used" once after a new generation. */
export function recordAccountUsage(
  id: string,
  didGenerate: boolean,
  error?: string | null,
  excludeIds?: Set<string>,
): { pool: AccountPoolState; rotatedTo: PixiiAccount | null; failover: boolean } {
  const pool = loadPool();
  const account = pool.accounts.find((a) => a.id === id);
  if (!account) return { pool, rotatedTo: null, failover: false };

  account.lastUsedAt = new Date().toISOString();
  const errorKind = error ? classifyAccountError(error) : null;
  if (error) {
    account.lastError = error;
    if (errorKind === "exhausted") account.status = "exhausted";
    else if (errorKind === "needs_login") account.status = "needs_login";
    else if (errorKind === "failover") account.status = "used";
  } else {
    account.lastError = null;
    if (didGenerate) {
      account.generations += 1;
      account.status = "used";
    } else if (account.enabled && account.status !== "used") {
      account.status = "ready";
    }
  }
  savePool(pool);

  const usedUp = account.status === "used" || account.status === "exhausted";
  const shouldFailover = Boolean(error && errorKind !== "other");
  const shouldRotate = (pool.rotateAfterNewGeneration && didGenerate) || usedUp || shouldFailover;
  if (shouldRotate) {
    const hasOtherRunnable = pool.accounts.some(
      (a) => a.id !== id && isRunnable(a, excludeIds) && (!shouldFailover || (canAccountLoginOrRun(a) && !hasFailedAuthWithoutFix(a))),
    );
    if (hasOtherRunnable) {
      const res = rotateAccount(id, excludeIds, shouldFailover);
      const next = res.next && res.next.id !== id ? res.next : null;
      return { pool: res.pool, rotatedTo: next, failover: shouldFailover && next !== null };
    }
  }
  return { pool, rotatedTo: null, failover: false };
}

/**
 * InstaForge-style 25-year cookie persistence: extends all cookie expirations
 * on the active Playwright BrowserContext and saves a portable `session.json`
 * snapshot inside the account's profile directory.
 */
export async function extendContextCookies25Years(context: BrowserContext, profileDir?: string): Promise<number> {
  try {
    const targetExpiry = Math.floor(Date.now() / 1000) + TWENTY_FIVE_YEARS_SECONDS;
    const cookies = await context.cookies();
    if (cookies.length > 0) {
      const extended = cookies.map((c) => ({
        ...c,
        expires: targetExpiry,
      }));
      await context.addCookies(extended).catch(() => {});
    }

    if (profileDir) {
      const state = await context.storageState();
      state.cookies = (state.cookies ?? []).map((c) => ({
        ...c,
        expires: targetExpiry,
      }));
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(path.join(profileDir, "session.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
    }
    return cookies.length;
  } catch {
    return 0;
  }
}

/**
 * Hydrates a fresh Playwright BrowserContext (e.g. inside GitHub Actions or a
 * new cloud container) from `<profileDir>/session.json` cookies + localStorage.
 */
export async function hydrateContextFromSession(context: BrowserContext, profileDir?: string): Promise<number> {
  if (!profileDir) return 0;
  const sessionPath = path.join(profileDir, "session.json");
  if (!existsSync(sessionPath)) return 0;
  try {
    const raw = JSON.parse(readFileSync(sessionPath, "utf8")) as {
      cookies?: Parameters<BrowserContext["addCookies"]>[0];
      origins?: Array<{ origin?: string; localStorage?: Array<{ name?: string; value?: string }> }>;
    };
    let count = 0;
    if (Array.isArray(raw.cookies) && raw.cookies.length > 0) {
      await context.addCookies(raw.cookies).catch(() => {});
      count = raw.cookies.length;
    }
    if (Array.isArray(raw.origins) && raw.origins.length > 0) {
      const originMap: Record<string, Array<{ name: string; value: string }>> = {};
      for (const o of raw.origins) {
        if (!o?.origin || !Array.isArray(o.localStorage)) continue;
        originMap[o.origin] = o.localStorage
          .filter((kv): kv is { name: string; value: string } => typeof kv?.name === "string" && typeof kv?.value === "string");
      }
      if (Object.keys(originMap).length > 0) {
        await context.addInitScript((map: Record<string, Array<{ name: string; value: string }>>) => {
          try {
            const entries = map[window.location.origin];
            if (!Array.isArray(entries)) return;
            for (const kv of entries) {
              if (!window.localStorage.getItem(kv.name)) {
                window.localStorage.setItem(kv.name, kv.value);
              }
            }
          } catch {
            // ignore storage errors on restricted origins
          }
        }, originMap).catch(() => {});
      }
    }
    return count;
  } catch {
    return 0;
  }
}

export function poolSnapshot(pool = loadPool()): PublicPoolSnapshot {
  const next = pickAccount(pool);
  const accounts: PublicAccountView[] = pool.accounts.map((a) => ({
    id: a.id,
    label: a.label,
    email: a.email,
    profileDir: a.profileDir,
    enabled: a.enabled,
    status: a.status,
    generations: a.generations,
    lastUsedAt: a.lastUsedAt,
    lastError: a.lastError,
    hasPassword: Boolean(a.password),
    sessionExists: hasSavedSession(a),
    canRun: isRunnable(a) && canAccountLoginOrRun(a),
    isNext: next?.id === a.id,
    resolvedProfileDir: resolveProfileDir(a),
  }));

  return {
    rotateAfterNewGeneration: pool.rotateAfterNewGeneration,
    cursor: pool.cursor,
    total: accounts.length,
    enabledCount: accounts.filter((a) => a.enabled).length,
    readyCount: accounts.filter((a) => isRunnable(a) && a.sessionExists).length,
    usedCount: accounts.filter((a) => a.status === "used").length,
    activeAccountId: next?.id ?? null,
    accounts,
  };
}
