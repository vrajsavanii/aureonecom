/**
 * Workers KV Auto-DM & comment-reply engine (`cloudflare/src/engine.ts`).
 *
 * Uses zero-idle-write KV persistence so free-tier write quotas stay tiny while
 * handling both 1-minute Cron polling (round-robin bounded per tick) and real-time
 * Meta `comments` webhook pushes.
 */
import {
  fetchMediaDetails,
  fetchRecentMediaWithCommentsAndUsage,
  fetchReelComments,
  replyToComment,
  resolvePageMessagingAuth,
  sendCommentPrivateReply,
  type IgComment,
  type MetaUsageInfo,
  type PublishedMediaItem,
} from "./meta";

export type AsinHint = {
  asin: string;
  link: string;
  title?: string;
  tokens: string[];
};

export type ReelAutoDmRule = {
  mediaId: string;
  permalink: string | null;
  asin: string | null;
  link: string;
  message: string;
  variations: string[];
  commentReplyEnabled: boolean;
  commentReplies: string[];
  keywords: string[];
  enabled: boolean;
  autoDiscovered?: boolean;
  updatedAt: string;
  sentCount: number;
  lastSentAt: string | null;
  lastError: string | null;
};

export type AutoDmLogEntry = {
  at: string;
  mediaId: string;
  commentId: string;
  username: string;
  commentText: string;
  ok: boolean;
  replyText?: string;
  error?: string;
  commentReplyText?: string;
  commentReplyOk?: boolean;
  commentReplyError?: string;
  source: "cron" | "webhook" | "manual";
  dryRun?: boolean;
};

export type WorkerAutoDmState = {
  pollingEnabled: boolean;
  brand: string;
  igUserId: string;
  amazonDomain: string;
  defaultLink: string | null;
  rules: Record<string, ReelAutoDmRule>;
  deletedRuleIds: string[];
  asinHints: AsinHint[];
  /** Rolling tail of recently handled commentIds to avoid extra KV reads on idle polls. */
  recentRepliedIds: string[];
  lastPollAt: string | null;
  lastError: string | null;
};

export type WorkerRunReport = {
  checkedRules: number;
  checkedComments: number;
  matched: number;
  sent: number;
  commentReplied: number;
  failed: number;
  dryRun: boolean;
  usage?: MetaUsageInfo;
  entries: AutoDmLogEntry[];
};

const STATE_KEY = "autodm:state";
const LOGS_KEY = "autodm:logs";
const PAGE_AUTH_KEY = "autodm:page_auth";
const REPLIED_PREFIX = "replied:";
const SEVEN_DAYS_MS = 7 * 86_400_000;
const EIGHT_DAYS_SEC = 8 * 86_400;
const PAGE_AUTH_TTL_SEC = 6 * 3600;
const MAX_RECENT_IDS = 500;
const MAX_LOGS = 60;
const RULES_PER_CRON_TICK = 2;

const ACCOUNT_DM_ERR_COOLDOWN_MS = 3 * 60_000;
const COMMENT_ERR_COOLDOWN_MS = 60_000;

const memPageAuthCache = new Map<string, { pageId: string; pageToken: string; cachedAt: number }>();
const memFailedCommentCooldown = new Map<string, { at: number; err: string }>();

function failedCooldownMs(msg: string): number {
  return /2534041|disabled access to instagram direct messages|\(200|\(190|\(10\b/i.test(msg)
    ? ACCOUNT_DM_ERR_COOLDOWN_MS
    : COMMENT_ERR_COOLDOWN_MS;
}

export function computeAdaptivePollIntervalMs(usage?: MetaUsageInfo | null, errorMsg?: string | null): number {
  if (errorMsg && /rate limit|too many calls|\(4\)|\(32\)|\(80002\)/i.test(errorMsg)) {
    return Math.max((usage?.regainMinutes ?? 0) * 60_000, 60_000);
  }
  if (usage && usage.regainMinutes > 0) {
    return Math.max(usage.regainMinutes * 60_000, 60_000);
  }
  if (errorMsg && /2534041|disabled access to instagram direct messages/i.test(errorMsg)) {
    return 15_000;
  }
  const pct = usage?.usagePct ?? 0;
  if (pct >= 88) return 45_000;
  if (pct >= 70) return 22_000;
  if (pct >= 45) return 12_000;
  if (pct >= 25) return 6_000;
  return 3_000;
}

const DEFAULT_VARIATIONS = [
  "Hi {name}, thanks for commenting! Grab yours directly here: {link}\n\nRegards,\n@{brand}",
  "Hey {name}! Here's your direct product link: {link}\n\nBest regards,\n@{brand}",
];
const DEFAULT_NO_LINK_VARIATIONS = [
  "Hi {name}, thanks for commenting! Reply here anytime and we'll help you with the product details.\n\nRegards,\n@{brand}",
  "Hey {name}! Thanks for watching our Reel — let us know if you'd like the product details right here.\n\nBest regards,\n@{brand}",
];
const DEFAULT_COMMENT_REPLIES = [
  "Hi {name}, check your DM — just sent the link!",
  "Sent to your DMs, {name}! Check Message Requests if you don't see it.",
  "Link dropped in your DM, {name}! Please check your inbox.",
];
const DEFAULT_NO_LINK_COMMENT_REPLIES = [
  "Hi {name}, check your DM — just messaged you!",
  "Sent you a DM, {name}! Check Message Requests if you don't see it.",
  "Dropped you a message in DM, {name}! Please check your inbox.",
];

function isAlreadyRepliedError(msg: string): boolean {
  return /already has a reply|already been replied|2534023/i.test(msg);
}

export function displayNameForComment(comment: { name?: string | null; username?: string | null }): string {
  const fullName = (comment.name ?? "").replace(/\s+/g, " ").trim();
  if (fullName) return fullName.split(" ")[0];
  const handle = (comment.username ?? "").trim().replace(/^@+/, "");
  return handle ? `@${handle}` : "there";
}

function selectTemplate(list: string[], idx: number, fallback: string): string {
  const clean = list.length > 0 ? list : [fallback];
  return clean[Math.abs(idx) % clean.length] || fallback;
}

function replacePlaceholders(
  template: string,
  comment: { name?: string | null; username?: string | null },
  options: { brand?: string | null; link?: string },
): string {
  const cleanUser = (comment.username ?? "").trim().replace(/^@+/, "");
  const nameText = displayNameForComment(comment);
  const brandHandle = (options.brand ?? "").trim().replace(/^@+/, "") || "aureonvendor";
  return template
    .replace(/\{name\}/gi, nameText)
    .replace(/@?\{username\}/gi, cleanUser ? `@${cleanUser}` : "there")
    .replace(/@?\{brand\}/gi, `@${brandHandle}`)
    .replace(/\{link\}/gi, options.link ?? "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

const HINT_STOPWORDS = new Set([
  "the", "and", "for", "with", "your", "from", "this", "that", "here", "just", "now", "pack",
  "pcs", "set", "new", "gift", "home", "tool", "tools", "item", "product", "amazon", "india",
  "aureon", "aurnecom", "seconds", "minutes", "perfect", "easy", "best", "all", "into", "out",
  "off", "use", "using", "white", "black", "multicolor", "portable", "design", "style", "pro",
]);

function normalizeAmazonHost(domain = "www.amazon.in"): string {
  const clean = domain.trim().toLowerCase();
  if (!clean) return "www.amazon.in";
  return clean.startsWith("www.") ? clean : `www.${clean}`;
}

export function extractAsinFromText(text: string): string | null {
  const m = /\b(B0[A-Z0-9]{8})\b/i.exec(text);
  return m ? m[1].toUpperCase() : null;
}

export function extractHintTokens(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const unique: string[] = [];
  for (const w of words) {
    if (HINT_STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    if (!unique.includes(w)) unique.push(w);
    if (unique.length >= 24) break;
  }
  return unique;
}

/** Resolves the product link: uses rule.link if set, otherwise builds an Amazon URL from rule.asin. */
export function resolveProductLink(
  rule: Pick<ReelAutoDmRule, "link" | "asin">,
  amazonDomain = "www.amazon.in",
): string {
  const explicit = (rule.link ?? "").trim();
  if (explicit) return explicit;
  const asin = (rule.asin ?? "").trim().toUpperCase();
  if (asin) return `https://${normalizeAmazonHost(amazonDomain)}/dp/${asin}`;
  return "";
}

export function renderDmText(
  rule: Pick<ReelAutoDmRule, "link" | "asin" | "message" | "variations" | "sentCount">,
  comment: { name?: string | null; username?: string | null },
  options: { brand?: string | null; variationIndex?: number; amazonDomain?: string } = {},
): string {
  const link = resolveProductLink(rule, options.amazonDomain);
  const list = rule.variations?.length ? rule.variations : [rule.message || DEFAULT_VARIATIONS[0]];
  const idx = typeof options.variationIndex === "number" ? options.variationIndex : rule.sentCount ?? 0;
  const template = selectTemplate(list, idx, DEFAULT_VARIATIONS[0]).trim() || DEFAULT_VARIATIONS[0];
  const hadLinkPlaceholder = /\{link\}/i.test(template);
  let out = replacePlaceholders(template, comment, { brand: options.brand, link });
  if (!hadLinkPlaceholder && link) {
    out = out ? `${out} ${link}` : link;
  }
  return out.slice(0, 1000);
}

export function renderCommentReplyText(
  rule: Pick<ReelAutoDmRule, "commentReplies" | "sentCount">,
  comment: { name?: string | null; username?: string | null },
  options: { brand?: string | null; variationIndex?: number } = {},
): string {
  const list = rule.commentReplies?.length ? rule.commentReplies : DEFAULT_COMMENT_REPLIES;
  const idx = typeof options.variationIndex === "number" ? options.variationIndex : rule.sentCount ?? 0;
  const template = selectTemplate(list, idx, DEFAULT_COMMENT_REPLIES[0]).trim() || DEFAULT_COMMENT_REPLIES[0];
  return replacePlaceholders(template, comment, { brand: options.brand, link: "" }).slice(0, 300);
}

export function matchesKeywords(commentText: string, keywords: string[]): boolean {
  const clean = commentText.trim().toLowerCase();
  if (!clean) return false;
  if (keywords.length === 0) return true;
  return keywords.some((kw) => clean.includes(kw.toLowerCase()));
}

export function isWithinSevenDays(timestamp: string | null, nowMs = Date.now()): boolean {
  if (!timestamp) return true;
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) return true;
  return nowMs - parsed <= SEVEN_DAYS_MS;
}

export async function loadWorkerState(
  kv: KVNamespace,
  defaults: { brand: string; igUserId: string },
): Promise<WorkerAutoDmState> {
  const raw = await kv.get<Partial<WorkerAutoDmState>>(STATE_KEY, "json").catch(() => null);
  const rules: Record<string, ReelAutoDmRule> = {};
  if (raw?.rules && typeof raw.rules === "object") {
    for (const [k, r] of Object.entries(raw.rules)) {
      if (!r || typeof r !== "object") continue;
      const variations = Array.isArray(r.variations) && r.variations.length > 0
        ? r.variations.slice(0, 2)
        : r.message
          ? [r.message]
          : [...DEFAULT_VARIATIONS];
      const commentReplies = Array.isArray(r.commentReplies) && r.commentReplies.length > 0
        ? r.commentReplies.slice(0, 4)
        : [...DEFAULT_COMMENT_REPLIES];
      rules[k] = {
        ...r,
        variations,
        message: variations[0],
        commentReplyEnabled: r.commentReplyEnabled !== false,
        commentReplies,
      };
    }
  }
  return {
    pollingEnabled: raw?.pollingEnabled !== false,
    brand: (raw?.brand || defaults.brand || "aureonvendor").replace(/^@+/, ""),
    igUserId: raw?.igUserId || defaults.igUserId || "",
    amazonDomain: normalizeAmazonHost(typeof raw?.amazonDomain === "string" ? raw.amazonDomain : "www.amazon.in"),
    defaultLink: typeof raw?.defaultLink === "string" && raw.defaultLink.trim() ? raw.defaultLink.trim() : null,
    rules,
    deletedRuleIds: Array.isArray(raw?.deletedRuleIds) ? raw.deletedRuleIds.map((id) => String(id)).filter(Boolean).slice(-300) : [],
    asinHints: Array.isArray(raw?.asinHints)
      ? raw.asinHints.filter((h): h is AsinHint => Boolean(h && h.asin && h.link && Array.isArray(h.tokens)))
      : [],
    recentRepliedIds: Array.isArray(raw?.recentRepliedIds) ? raw.recentRepliedIds.slice(-MAX_RECENT_IDS) : [],
    lastPollAt: typeof raw?.lastPollAt === "string" ? raw.lastPollAt : null,
    lastError: typeof raw?.lastError === "string" ? raw.lastError : null,
  };
}

function findMatchingAsinHint(caption: string, hints: AsinHint[]): AsinHint | null {
  const clean = caption.trim();
  if (!clean || hints.length === 0) return null;
  const captionWords = new Set(clean.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  if (captionWords.size === 0) return null;

  let best: { hint: AsinHint; score: number } | null = null;
  let secondScore = 0;

  for (const hint of hints) {
    let score = 0;
    for (const t of hint.tokens) {
      if (captionWords.has(t)) score += 1;
    }
    if (!best || score > best.score) {
      secondScore = best?.score ?? 0;
      best = { hint, score };
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  if (!best || best.score < 2) return null;
  if (best.score === secondScore) return null;
  return best.hint;
}

/** Auto-provisions an enabled Auto-DM & comment-reply rule for any newly discovered Reel. */
export function ensureRuleForDiscoveredReel(
  state: WorkerAutoDmState,
  media: Pick<PublishedMediaItem, "mediaId" | "permalink" | "caption" | "mediaProductType" | "mediaType">,
): { rule: ReelAutoDmRule | null; created: boolean } {
  const isReel = media.mediaProductType === "REELS" || media.mediaType === "VIDEO";
  if (!isReel) return { rule: null, created: false };

  const existing = state.rules[media.mediaId];
  const captionAsin = extractAsinFromText(media.caption || "");
  const matchedHint = captionAsin
    ? state.asinHints.find((h) => h.asin.toUpperCase() === captionAsin) ?? {
        asin: captionAsin,
        link: `https://${normalizeAmazonHost(state.amazonDomain)}/dp/${captionAsin}`,
        tokens: [],
      }
    : findMatchingAsinHint(media.caption || "", state.asinHints);

  const asin = matchedHint?.asin ?? null;
  const link = matchedHint?.link || state.defaultLink || "";

  if (existing) {
    // Upgrade earlier auto-discovered linkless rule if caption/hints/defaultLink now resolve a link.
    if (existing.autoDiscovered && !existing.link && !existing.asin && link) {
      existing.asin = asin;
      existing.link = link;
      existing.variations = [...DEFAULT_VARIATIONS];
      existing.message = existing.variations[0];
      existing.commentReplies = [...DEFAULT_COMMENT_REPLIES];
      existing.updatedAt = new Date().toISOString();
      return { rule: existing, created: true };
    }
    return { rule: existing, created: false };
  }
  if (state.deletedRuleIds.includes(media.mediaId)) return { rule: null, created: false };

  const variations = link ? [...DEFAULT_VARIATIONS] : [...DEFAULT_NO_LINK_VARIATIONS];
  const commentReplies = link ? [...DEFAULT_COMMENT_REPLIES] : [...DEFAULT_NO_LINK_COMMENT_REPLIES];
  const createdRule: ReelAutoDmRule = {
    mediaId: media.mediaId,
    permalink: media.permalink ?? null,
    asin,
    link,
    message: variations[0],
    variations,
    commentReplyEnabled: true,
    commentReplies,
    keywords: [],
    enabled: true,
    autoDiscovered: true,
    updatedAt: new Date().toISOString(),
    sentCount: 0,
    lastSentAt: null,
    lastError: null,
  };
  state.rules[media.mediaId] = createdRule;
  return { rule: createdRule, created: true };
}

export async function loadWorkerLogs(kv: KVNamespace): Promise<AutoDmLogEntry[]> {
  const raw = await kv.get<AutoDmLogEntry[]>(LOGS_KEY, "json").catch(() => null);
  return Array.isArray(raw) ? raw.slice(-MAX_LOGS) : [];
}

async function isCommentAlreadyReplied(
  kv: KVNamespace,
  state: WorkerAutoDmState,
  commentId: string,
): Promise<boolean> {
  if (state.recentRepliedIds.includes(commentId)) return true;
  const hit = await kv.get(`${REPLIED_PREFIX}${commentId}`);
  if (hit !== null) {
    recordRecentId(state, commentId);
    return true;
  }
  return false;
}

function recordRecentId(state: WorkerAutoDmState, commentId: string) {
  if (!state.recentRepliedIds.includes(commentId)) {
    state.recentRepliedIds.push(commentId);
    if (state.recentRepliedIds.length > MAX_RECENT_IDS) {
      state.recentRepliedIds = state.recentRepliedIds.slice(-MAX_RECENT_IDS);
    }
  }
}

type PageAuth = { pageId: string; pageToken: string };
type PageAuthManager = {
  get: () => Promise<PageAuth | null>;
  refresh: () => Promise<PageAuth | null>;
};

async function processSingleComment(params: {
  kv: KVNamespace;
  token: string;
  version: string;
  brand: string;
  igUserId: string;
  pageAuthMgr: PageAuthManager;
  state: WorkerAutoDmState;
  rule: ReelAutoDmRule;
  comment: IgComment;
  source: "cron" | "webhook" | "manual";
  dryRun: boolean;
  dryOffset?: number;
}): Promise<{ matched: boolean; sent: boolean; commentReplied: boolean; failed: boolean; stateDirty: boolean; entry: AutoDmLogEntry | null }> {
  const { kv, token, version, brand, igUserId, pageAuthMgr, state, rule, comment, source, dryRun, dryOffset = 0 } = params;
  const ownUser = brand.trim().replace(/^@+/, "").toLowerCase();

  if (!comment.id) return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
  if (ownUser && comment.username.trim().replace(/^@+/, "").toLowerCase() === ownUser) {
    return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
  }
  if (!isWithinSevenDays(comment.timestamp)) {
    return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
  }
  if (!matchesKeywords(comment.text, rule.keywords ?? [])) {
    return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
  }
  if (await isCommentAlreadyReplied(kv, state, comment.id)) {
    return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
  }
  const cooldownKey = `${igUserId || "default"}:${token.slice(-8)}:${rule.mediaId}:${comment.id}`;
  if (source === "cron" && !dryRun) {
    const recentFail = memFailedCommentCooldown.get(cooldownKey);
    if (recentFail && Date.now() - recentFail.at < failedCooldownMs(recentFail.err)) {
      return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
    }
  }

  const varIdx = dryRun ? rule.sentCount + dryOffset : rule.sentCount;
  const resolvedLink = resolveProductLink(rule, state.amazonDomain);
  const selectedList = rule.variations?.length ? rule.variations : [rule.message || DEFAULT_VARIATIONS[0]];
  const selectedTemplate = selectTemplate(selectedList, varIdx, DEFAULT_VARIATIONS[0]);
  if (/\{link\}/i.test(selectedTemplate) && !resolvedLink) {
    return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
  }

  // Use comment.name when supplied by Meta; avoid redundant GET /<fromId> lookups that waste ~850ms and hit #230 consent errors.
  const resolvedName = comment.name || null;
  const replyText = renderDmText(
    rule,
    { name: resolvedName, username: comment.username },
    { brand, variationIndex: varIdx, amazonDomain: state.amazonDomain },
  );
  if (!replyText) {
    return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: false, entry: null };
  }

  const commentReplyText =
    rule.commentReplyEnabled !== false
      ? renderCommentReplyText(rule, { name: resolvedName, username: comment.username }, { brand, variationIndex: varIdx })
      : "";

  const nowIso = new Date().toISOString();
  const entry: AutoDmLogEntry = {
    at: nowIso,
    mediaId: rule.mediaId,
    commentId: comment.id,
    username: comment.username || "user",
    commentText: comment.text.slice(0, 200),
    ok: true,
    replyText,
    source,
    ...(dryRun ? { dryRun: true } : {}),
  };

  if (dryRun) {
    if (commentReplyText) {
      entry.commentReplyText = commentReplyText;
      entry.commentReplyOk = true;
    }
    return { matched: true, sent: true, commentReplied: Boolean(commentReplyText), failed: false, stateDirty: false, entry };
  }

  let pageAuth = await pageAuthMgr.get();
  try {
    try {
      await sendCommentPrivateReply(token, { commentId: comment.id, text: replyText, igUserId, pageAuth, version });
    } catch (dmErr) {
      const dmMsg = dmErr instanceof Error ? dmErr.message : String(dmErr);
      if (pageAuth && /\b(190|463|467)\b|OAuth|invalid.*token|expired/i.test(dmMsg)) {
        pageAuth = await pageAuthMgr.refresh();
        await sendCommentPrivateReply(token, { commentId: comment.id, text: replyText, igUserId, pageAuth, version });
      } else {
        throw dmErr;
      }
    }

    memFailedCommentCooldown.delete(cooldownKey);
    recordRecentId(state, comment.id);
    rule.sentCount += 1;
    rule.lastSentAt = nowIso;
    rule.lastError = null;

    // Run KV dedup write and public comment reply concurrently as soon as Private Reply succeeds.
    const kvDedupPromise = kv.put(`${REPLIED_PREFIX}${comment.id}`, nowIso, { expirationTtl: EIGHT_DAYS_SEC });
    const commentReplyPromise = commentReplyText
      ? replyToComment(token, { commentId: comment.id, text: commentReplyText, version })
          .then(() => ({ ok: true as const }))
          .catch((cErr) => ({ ok: false as const, error: cErr instanceof Error ? cErr.message : String(cErr) }))
      : Promise.resolve(null);

    const [, cRes] = await Promise.all([kvDedupPromise, commentReplyPromise]);
    let didCommentReply = false;
    if (cRes) {
      entry.commentReplyText = commentReplyText;
      entry.commentReplyOk = cRes.ok;
      if (cRes.ok) {
        didCommentReply = true;
      } else {
        entry.commentReplyError = cRes.error;
      }
    }

    return { matched: true, sent: true, commentReplied: didCommentReply, failed: false, stateDirty: true, entry };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isAlreadyRepliedError(msg)) {
      await kv.put(`${REPLIED_PREFIX}${comment.id}`, nowIso, { expirationTtl: EIGHT_DAYS_SEC });
      recordRecentId(state, comment.id);
      const cleared = Boolean(rule.lastError && isAlreadyRepliedError(rule.lastError));
      if (cleared) rule.lastError = null;
      return { matched: false, sent: false, commentReplied: false, failed: false, stateDirty: true, entry: null };
    }
    memFailedCommentCooldown.set(cooldownKey, { at: Date.now(), err: msg });
    const prevErr = rule.lastError;
    entry.ok = false;
    entry.error = msg;
    rule.lastError = msg;
    return { matched: true, sent: false, commentReplied: false, failed: true, stateDirty: prevErr !== msg, entry };
  }
}

function createPageAuthManager(kv: KVNamespace, token: string, igUserId: string, version: string): PageAuthManager {
  const tokenSuffix = token.slice(-10);
  const cacheKey = `${igUserId || "default"}:${tokenSuffix}`;
  const kvKey = `${PAGE_AUTH_KEY}:${igUserId || "default"}`;
  let promise: Promise<PageAuth | null> | null = null;
  const fetchFresh = async (): Promise<PageAuth | null> => {
    const auth = await resolvePageMessagingAuth(token, igUserId || undefined, version).catch(() => null);
    if (auth) {
      const cached = { ...auth, tokenSuffix, cachedAt: Date.now() };
      memPageAuthCache.set(cacheKey, cached);
      await kv.put(kvKey, JSON.stringify(cached), { expirationTtl: PAGE_AUTH_TTL_SEC }).catch(() => {});
    }
    return auth;
  };
  return {
    get: () => {
      if (token.startsWith("IG")) return Promise.resolve(null);
      const mem = memPageAuthCache.get(cacheKey);
      if (mem && Date.now() - mem.cachedAt < PAGE_AUTH_TTL_SEC * 1000) {
        return Promise.resolve({ pageId: mem.pageId, pageToken: mem.pageToken });
      }
      if (!promise) {
        promise = (async () => {
          const kvCached = await kv
            .get<{ pageId?: string; pageToken?: string; tokenSuffix?: string; cachedAt?: number }>(kvKey, "json")
            .catch(() => null);
          if (kvCached?.pageId && kvCached?.pageToken && (!kvCached.tokenSuffix || kvCached.tokenSuffix === tokenSuffix)) {
            memPageAuthCache.set(cacheKey, {
              pageId: kvCached.pageId,
              pageToken: kvCached.pageToken,
              cachedAt: typeof kvCached.cachedAt === "number" ? kvCached.cachedAt : Date.now(),
            });
            return { pageId: kvCached.pageId, pageToken: kvCached.pageToken };
          }
          return fetchFresh();
        })();
      }
      return promise;
    },
    refresh: () => {
      if (token.startsWith("IG")) return Promise.resolve(null);
      memPageAuthCache.delete(cacheKey);
      promise = fetchFresh();
      return promise;
    },
  };
}

async function processRuleComments(params: {
  kv: KVNamespace;
  token: string;
  version: string;
  igUserId: string;
  pageAuthMgr: PageAuthManager;
  state: WorkerAutoDmState;
  rule: ReelAutoDmRule;
  comments: IgComment[];
  source: "cron" | "webhook" | "manual";
  dryRun: boolean;
  report: WorkerRunReport;
}): Promise<{ stateDirty: boolean; lastError: string | null }> {
  let stateDirty = false;
  let lastError: string | null = null;
  let dryOffset = 0;

  for (const comment of params.comments) {
    params.report.checkedComments += 1;
    const out = await processSingleComment({
      kv: params.kv,
      token: params.token,
      version: params.version,
      brand: params.state.brand,
      igUserId: params.state.igUserId || params.igUserId,
      pageAuthMgr: params.pageAuthMgr,
      state: params.state,
      rule: params.rule,
      comment,
      source: params.source,
      dryRun: params.dryRun,
      dryOffset,
    });
    if (out.matched) {
      params.report.matched += 1;
      if (params.dryRun) dryOffset += 1;
    }
    if (out.sent) params.report.sent += 1;
    if (out.commentReplied) params.report.commentReplied += 1;
    if (out.failed) {
      params.report.failed += 1;
      lastError = out.entry?.error ?? lastError;
    }
    if (out.stateDirty) stateDirty = true;
    if (out.entry) params.report.entries.push(out.entry);
  }

  return { stateDirty, lastError };
}

export async function runWorkerPollCycle(params: {
  kv: KVNamespace;
  token: string;
  version: string;
  defaults: { brand: string; igUserId: string };
  source: "cron" | "manual";
  dryRun?: boolean;
  allRules?: boolean;
  fastMode?: boolean;
  stateOverride?: WorkerAutoDmState;
  tickMinute?: number;
}): Promise<WorkerRunReport> {
  const { kv, token, version, defaults, source, dryRun = false, allRules = false, fastMode = false } = params;
  const state = params.stateOverride ?? (await loadWorkerState(kv, defaults));
  const igUserId = state.igUserId || defaults.igUserId;

  const report: WorkerRunReport = {
    checkedRules: 0,
    checkedComments: 0,
    matched: 0,
    sent: 0,
    commentReplied: 0,
    failed: 0,
    dryRun,
    entries: [],
  };

  const pageAuthMgr = createPageAuthManager(kv, token, igUserId, version);
  let stateDirty = false;
  let lastError: string | null = null;
  const handledRuleIds = new Set<string>();

  // 1) Fast path: 1 bundled Graph API read checks recent Reels + comments and auto-discovers new Reels.
  let recentMedia: PublishedMediaItem[] | null = null;
  if (igUserId) {
    try {
      const feed = await fetchRecentMediaWithCommentsAndUsage(
        token,
        igUserId,
        version,
        fastMode ? 10 : 25,
        fastMode ? 15 : 30,
      );
      recentMedia = feed.items;
      report.usage = feed.usage;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (recentMedia && recentMedia.length > 0) {
    for (const media of recentMedia) {
      const { rule, created } = ensureRuleForDiscoveredReel(state, media);
      if (created) stateDirty = true;
      if (!rule || !rule.enabled) continue;
      if (!resolveProductLink(rule, state.amazonDomain) && !rule.message) continue;

      handledRuleIds.add(rule.mediaId);
      report.checkedRules += 1;

      const res = await processRuleComments({
        kv,
        token,
        version,
        igUserId,
        pageAuthMgr,
        state,
        rule,
        comments: media.comments,
        source,
        dryRun,
        report,
      });
      if (res.stateDirty) stateDirty = true;
      if (res.lastError) lastError = res.lastError;
    }
  }

  // 2) Fallback / older rules not covered in the bundled recent response (skipped in high-frequency fastMode).
  const remainingRules = fastMode
    ? []
    : Object.values(state.rules).filter(
        (r) => !handledRuleIds.has(r.mediaId) && r.enabled && (Boolean(resolveProductLink(r, state.amazonDomain)) || Boolean(r.message)),
      );
  if (remainingRules.length > 0) {
    let targetRules = remainingRules;
    if (!allRules && remainingRules.length > RULES_PER_CRON_TICK) {
      const minute = typeof params.tickMinute === "number" ? params.tickMinute : Math.floor(Date.now() / 60_000);
      const start = (minute * RULES_PER_CRON_TICK) % remainingRules.length;
      targetRules = [];
      for (let i = 0; i < RULES_PER_CRON_TICK; i++) {
        targetRules.push(remainingRules[(start + i) % remainingRules.length]);
      }
    }
    report.checkedRules += targetRules.length;

    for (const rule of targetRules) {
      let comments: IgComment[];
      try {
        comments = await fetchReelComments(token, rule.mediaId, version);
        if (rule.lastError !== null) {
          rule.lastError = null;
          stateDirty = true;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        if (rule.lastError !== msg) {
          rule.lastError = msg;
          stateDirty = true;
        }
        continue;
      }

      const res = await processRuleComments({
        kv,
        token,
        version,
        igUserId,
        pageAuthMgr,
        state,
        rule,
        comments,
        source,
        dryRun,
        report,
      });
      if (res.stateDirty) stateDirty = true;
      if (res.lastError) lastError = res.lastError;
    }
  }

  // Write to KV ONLY when actual replies/failures/new rules/error-clears occurred (0 idle KV writes).
  if (!dryRun && (stateDirty || report.entries.length > 0)) {
    state.lastPollAt = new Date().toISOString();
    state.lastError = lastError;
    const writes: Promise<unknown>[] = [kv.put(STATE_KEY, JSON.stringify(state))];
    if (report.entries.length > 0) {
      writes.push(
        loadWorkerLogs(kv).then((existingLogs) =>
          kv.put(LOGS_KEY, JSON.stringify([...existingLogs, ...report.entries].slice(-MAX_LOGS))),
        ),
      );
    }
    await Promise.all(writes);
  } else if (!dryRun && lastError) {
    state.lastError = lastError;
  }

  return report;
}

export async function handleWebhookComment(params: {
  kv: KVNamespace;
  token: string;
  version: string;
  defaults: { brand: string; igUserId: string };
  mediaId: string;
  comment: IgComment;
}): Promise<AutoDmLogEntry | null> {
  const { kv, token, version, defaults, mediaId, comment } = params;
  const state = await loadWorkerState(kv, defaults);
  let rule = state.rules[mediaId];
  let createdRule = false;

  // Auto-discover newly published Reels in real-time when a webhook comment arrives before local sync runs.
  if (!rule && !state.deletedRuleIds.includes(mediaId)) {
    const media = await fetchMediaDetails(token, mediaId, version);
    if (media) {
      const discovered = ensureRuleForDiscoveredReel(state, media);
      if (discovered.rule) {
        rule = discovered.rule;
        createdRule = discovered.created;
      }
    }
  }

  if (!rule || !rule.enabled) {
    return null;
  }

  const igUserId = state.igUserId || defaults.igUserId;
  const pageAuthMgr = createPageAuthManager(kv, token, igUserId, version);

  const out = await processSingleComment({
    kv,
    token,
    version,
    brand: state.brand,
    igUserId,
    pageAuthMgr,
    state,
    rule,
    comment,
    source: "webhook",
    dryRun: false,
  });

  if (createdRule || out.stateDirty || out.entry) {
    state.lastPollAt = new Date().toISOString();
    if (out.entry && !out.entry.ok) state.lastError = out.entry.error ?? null;
    else if (out.entry?.ok) state.lastError = null;
    const writes: Promise<unknown>[] = [kv.put(STATE_KEY, JSON.stringify(state))];
    if (out.entry) {
      writes.push(
        loadWorkerLogs(kv).then((existingLogs) =>
          kv.put(LOGS_KEY, JSON.stringify([...existingLogs, out.entry].slice(-MAX_LOGS))),
        ),
      );
    }
    await Promise.all(writes);
  }

  return out.entry;
}

export async function clearWorkerHistory(
  kv: KVNamespace,
  defaults: { brand: string; igUserId: string },
): Promise<WorkerAutoDmState> {
  memFailedCommentCooldown.clear();
  const state = await loadWorkerState(kv, defaults);
  for (const rule of Object.values(state.rules)) {
    rule.sentCount = 0;
    rule.lastSentAt = null;
    rule.lastError = null;
  }
  state.deletedRuleIds = [];
  state.lastPollAt = null;
  state.lastError = null;
  await Promise.all([kv.put(LOGS_KEY, "[]"), kv.put(STATE_KEY, JSON.stringify(state))]);
  return state;
}

export async function syncStateFromLocal(
  kv: KVNamespace,
  defaults: { brand: string; igUserId: string },
  payload: {
    pollingEnabled?: boolean;
    brand?: string;
    igUserId?: string;
    amazonDomain?: string;
    defaultLink?: string | null;
    deletedRuleIds?: string[];
    clearLogs?: boolean;
    clearHistory?: boolean;
    asinHints?: AsinHint[];
    rules?: Record<string, Partial<ReelAutoDmRule>>;
    repliedCommentIds?: Record<string, string>;
  },
): Promise<{ syncedRules: number; seededRepliedIds: number; state: WorkerAutoDmState }> {
  memFailedCommentCooldown.clear();
  const current = await loadWorkerState(kv, defaults);
  const amazonHost = normalizeAmazonHost(payload.amazonDomain || current.amazonDomain || "www.amazon.in");
  const deletedSet = payload.clearHistory
    ? new Set<string>()
    : new Set<string>([
        ...current.deletedRuleIds,
        ...(Array.isArray(payload.deletedRuleIds) ? payload.deletedRuleIds.map((id) => String(id).trim()).filter(Boolean) : []),
      ]);

  const nextRules: Record<string, ReelAutoDmRule> = {};
  const incomingRules = payload.rules ?? {};
  for (const [mediaId, incoming] of Object.entries(incomingRules)) {
    if (!incoming || typeof incoming !== "object") continue;
    deletedSet.delete(mediaId);
    const prev = current.rules[mediaId];
    const variations = Array.isArray(incoming.variations) && incoming.variations.length > 0
      ? incoming.variations.slice(0, 2)
      : incoming.message
        ? [incoming.message]
        : prev?.variations ?? [...DEFAULT_VARIATIONS];
    const commentReplies = Array.isArray(incoming.commentReplies) && incoming.commentReplies.length > 0
      ? incoming.commentReplies.slice(0, 4)
      : prev?.commentReplies ?? [...DEFAULT_COMMENT_REPLIES];
    const asin = (incoming.asin ?? prev?.asin ?? null)?.trim().toUpperCase() || null;
    const rawLink = String(incoming.link ?? prev?.link ?? "").trim();
    const resolvedLink = rawLink || (asin ? `https://${amazonHost}/dp/${asin}` : "");

    nextRules[mediaId] = {
      mediaId,
      permalink: incoming.permalink ?? prev?.permalink ?? null,
      asin,
      link: resolvedLink,
      message: variations[0],
      variations,
      commentReplyEnabled: incoming.commentReplyEnabled !== undefined ? Boolean(incoming.commentReplyEnabled) : prev?.commentReplyEnabled ?? true,
      commentReplies,
      keywords: Array.isArray(incoming.keywords) ? incoming.keywords : prev?.keywords ?? [],
      enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : prev?.enabled ?? true,
      autoDiscovered: incoming.autoDiscovered ?? false,
      updatedAt: incoming.updatedAt || new Date().toISOString(),
      sentCount: payload.clearHistory
        ? 0
        : Math.max(prev?.sentCount ?? 0, Number(incoming.sentCount ?? 0) || 0),
      lastSentAt: payload.clearHistory
        ? null
        : prev?.lastSentAt && (!incoming.lastSentAt || prev.lastSentAt > incoming.lastSentAt)
          ? prev.lastSentAt
          : incoming.lastSentAt ?? prev?.lastSentAt ?? null,
      lastError: null,
    };
  }

  const nextIgUserId = payload.igUserId || current.igUserId || defaults.igUserId || "";
  const switchingAccount = Boolean(current.igUserId && nextIgUserId && current.igUserId !== nextIgUserId);

  // Keep Worker auto-discovered rules that local Content Studio hasn't synced yet (unless deleted or switched accounts).
  if (!switchingAccount) {
    for (const [mediaId, prev] of Object.entries(current.rules)) {
      if (!nextRules[mediaId] && prev.autoDiscovered && !deletedSet.has(mediaId)) {
        nextRules[mediaId] = payload.clearHistory
          ? { ...prev, sentCount: 0, lastSentAt: null, lastError: null }
          : prev;
      }
    }
  }

  let seededRepliedIds = 0;
  const incomingReplied = payload.repliedCommentIds ?? {};
  for (const [commentId, at] of Object.entries(incomingReplied)) {
    if (!commentId) continue;
    if (!current.recentRepliedIds.includes(commentId)) {
      recordRecentId(current, commentId);
      await kv.put(`${REPLIED_PREFIX}${commentId}`, at || new Date().toISOString(), { expirationTtl: EIGHT_DAYS_SEC });
      seededRepliedIds += 1;
    }
  }

  const incomingHints = Array.isArray(payload.asinHints)
    ? payload.asinHints.filter((h): h is AsinHint => Boolean(h && h.asin && h.link && Array.isArray(h.tokens)))
    : [];
  const mergedHintMap = new Map<string, AsinHint>();
  for (const h of current.asinHints) mergedHintMap.set(h.asin.toUpperCase(), h);
  for (const h of incomingHints) {
    const key = h.asin.toUpperCase();
    const prev = mergedHintMap.get(key);
    mergedHintMap.set(
      key,
      prev
        ? {
            asin: key,
            link: h.link || prev.link,
            title: h.title || prev.title,
            tokens: [...new Set([...prev.tokens, ...h.tokens])].slice(0, 24),
          }
        : { ...h, asin: key },
    );
  }
  const nextHints = [...mergedHintMap.values()];

  const merged: WorkerAutoDmState = {
    pollingEnabled: payload.pollingEnabled !== undefined ? Boolean(payload.pollingEnabled) : current.pollingEnabled,
    brand: (payload.brand || current.brand || defaults.brand || "aureonvendor").replace(/^@+/, ""),
    igUserId: nextIgUserId,
    amazonDomain: amazonHost,
    defaultLink: payload.defaultLink !== undefined
      ? (typeof payload.defaultLink === "string" && payload.defaultLink.trim() ? payload.defaultLink.trim() : null)
      : current.defaultLink,
    rules: nextRules,
    deletedRuleIds: [...deletedSet].slice(-300),
    asinHints: nextHints,
    recentRepliedIds: current.recentRepliedIds,
    lastPollAt: payload.clearLogs || payload.clearHistory ? null : current.lastPollAt,
    lastError: null,
  };

  const writes: Promise<unknown>[] = [kv.put(STATE_KEY, JSON.stringify(merged))];
  if (payload.clearLogs || payload.clearHistory) {
    writes.push(kv.put(LOGS_KEY, "[]"));
  }
  await Promise.all(writes);
  return { syncedRules: Object.keys(nextRules).length, seededRepliedIds, state: merged };
}
