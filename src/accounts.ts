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
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/** True when a profile directory already has saved Chrome login state or storageState JSON. */
export function hasSavedSession(account: Pick<PixiiAccount, "profileDir">): boolean {
  const dir = resolveProfileDir(account);
  if (!existsSync(dir)) return false;
  const stateJson = path.join(dir, "session.json");
  if (existsSync(stateJson)) {
    try {
      if (statSync(stateJson).size > 100) return true;
    } catch {
      // ignore
    }
  }
  const cookiesSqlite = path.join(dir, "Default", "Network", "Cookies");
  const cookiesAlt = path.join(dir, "Default", "Cookies");
  return existsSync(cookiesSqlite) || existsSync(cookiesAlt);
}

export function loadPool(): AccountPoolState {
  const empty: AccountPoolState = { rotateAfterNewGeneration: true, cursor: 0, accounts: [] };
  if (!existsSync(POOL_FILE)) return empty;
  try {
    const raw = JSON.parse(readFileSync(POOL_FILE, "utf8")) as Partial<AccountPoolState>;
    const accounts: PixiiAccount[] = Array.isArray(raw.accounts)
      ? raw.accounts
          .filter((a): a is PixiiAccount => Boolean(a && typeof a.id === "string" && typeof a.profileDir === "string"))
          .map((a) => ({
            id: a.id,
            label: typeof a.label === "string" && a.label.trim() ? a.label.trim() : a.email || a.id,
            email: typeof a.email === "string" ? a.email.trim() : "",
            ...(typeof a.password === "string" && a.password ? { password: a.password } : {}),
            profileDir: a.profileDir,
            enabled: a.enabled !== false,
            status: a.status ?? (hasSavedSession(a) ? "ready" : "needs_login"),
            generations: typeof a.generations === "number" && a.generations >= 0 ? a.generations : 0,
            lastUsedAt: typeof a.lastUsedAt === "string" ? a.lastUsedAt : null,
            lastError: typeof a.lastError === "string" ? a.lastError : null,
          }))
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

/** Picks the current/next runnable account starting at `cursor` (returns null if pool has none). */
export function pickAccount(pool = loadPool(), excludeIds?: Set<string>): PixiiAccount | null {
  const n = pool.accounts.length;
  if (n === 0) return null;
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
): { pool: AccountPoolState; previous: PixiiAccount | null; next: PixiiAccount | null } {
  const pool = loadPool();
  const n = pool.accounts.length;
  if (n === 0) return { pool, previous: null, next: null };

  const currentIdx = currentId
    ? pool.accounts.findIndex((a) => a.id === currentId)
    : pool.cursor % n;
  const start = currentIdx >= 0 ? currentIdx : 0;
  const previous = pool.accounts[start] ?? null;

  let nextIdx = start;
  for (let offset = 1; offset <= n; offset++) {
    const candidateIdx = (start + offset) % n;
    if (isRunnable(pool.accounts[candidateIdx], excludeIds)) {
      nextIdx = candidateIdx;
      break;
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
}): { pool: AccountPoolState; account: PixiiAccount; alreadyExisted: boolean } {
  const pool = loadPool();
  const email = (input.email ?? "").trim();
  const existing = email
    ? pool.accounts.find((a) => a.email.trim().toLowerCase() === email.toLowerCase())
    : undefined;
  if (existing) {
    // Never duplicate or reset a mail that is already in the pool (especially "used" ones).
    if (!existing.password && input.password?.trim()) {
      existing.password = input.password.trim();
      savePool(pool);
    }
    return { pool, account: existing, alreadyExisted: true };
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
    ...(input.password?.trim() ? { password: input.password.trim() } : {}),
    profileDir,
    enabled: input.enabled !== false,
    status: hasSavedSession({ profileDir }) ? "ready" : "needs_login",
    generations: 0,
    lastUsedAt: null,
    lastError: null,
  };

  pool.accounts.push(account);
  savePool(pool);
  return { pool, account, alreadyExisted: false };
}

/**
 * Bulk-adds accounts from lines like:
 *   email:password
 *   email,password
 *   label | email | password
 * Blank lines and `#` comments are skipped. Duplicate emails keep their existing state.
 */
export function addAccountsBulk(rawText: string): { pool: AccountPoolState; added: PixiiAccount[]; skipped: number } {
  const added: PixiiAccount[] = [];
  let skipped = 0;
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  for (const line of lines) {
    let label = "";
    let email = "";
    let password = "";

    if (line.includes("|")) {
      const parts = line.split("|").map((p) => p.trim());
      if (parts.length >= 3) [label, email, password] = parts;
      else [email, password = ""] = parts;
    } else if (line.includes(",")) {
      const parts = line.split(",").map((p) => p.trim());
      if (parts.length >= 3) [label, email, password] = parts;
      else [email, password = ""] = parts;
    } else if (line.includes(":")) {
      const idx = line.indexOf(":");
      email = line.slice(0, idx).trim();
      password = line.slice(idx + 1).trim();
    } else {
      email = line;
    }

    if (!email && !label) continue;
    const res = addAccount({ label: label || undefined, email, password: password || undefined });
    if (res.alreadyExisted) skipped++;
    else added.push(res.account);
  }

  return { pool: loadPool(), added, skipped };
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

  if (typeof patch.label === "string" && patch.label.trim()) account.label = patch.label.trim();
  if (typeof patch.email === "string") account.email = patch.email.trim();
  if (typeof patch.password === "string") {
    if (patch.password.trim()) account.password = patch.password.trim();
    else delete account.password;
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
  if (currentAtCursor && !isRunnable(currentAtCursor) && pool.accounts.some((a) => isRunnable(a))) {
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
  if (/credit|quota|limit|upgrade|exhaust/i.test(error)) return "exhausted";
  if (/sign-?in required|login failed|not logged in/i.test(error)) return "needs_login";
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
    const hasOtherRunnable = pool.accounts.some((a) => a.id !== id && isRunnable(a, excludeIds));
    if (hasOtherRunnable) {
      const res = rotateAccount(id, excludeIds);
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
