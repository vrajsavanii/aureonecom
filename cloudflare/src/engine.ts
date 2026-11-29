/**
 * Workers KV Auto-DM & comment-reply engine (`cloudflare/src/engine.ts`).
 *
 * Uses zero-idle-write KV persistence so free-tier write quotas stay tiny while
 * handling both 1-minute Cron polling (round-robin bounded per tick) and real-time
 * Meta `comments` webhook pushes.
 */
import {
  fetchCommenterName,
  fetchReelComments,
  replyToComment,
  resolvePageMessagingAuth,
  sendCommentPrivateReply,
  type IgComment,
} from "./meta";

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
  rules: Record<string, ReelAutoDmRule>;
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
  entries: AutoDmLogEntry[];
};

const STATE_KEY = "autodm:state";
const LOGS_KEY = "autodm:logs";
const REPLIED_PREFIX = "replied:";
const SEVEN_DAYS_MS = 7 * 86_400_000;
const EIGHT_DAYS_SEC = 8 * 86_400;
const MAX_RECENT_IDS = 300;
const MAX_LOGS = 60;
const RULES_PER_CRON_TICK = 2;

const DEFAULT_VARIATIONS = [
  "Hi {name}, thanks for commenting! Grab yours directly here: {link}\n\nRegards,\n@{brand}",
  "Hey {name}! Here's your direct product link: {link}\n\nBest regards,\n@{brand}",
];
const DEFAULT_COMMENT_REPLIES = [
  "Hi {name}, check your DM — just sent the link!",
  "Sent to your DMs, {name}! Check Message Requests if you don't see it.",
  "Link dropped in your DM, {name}! Please check your inbox.",
];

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
  const brandHandle = (options.brand ?? "").trim().replace(/^@+/, "") || "aurnecom";
  return template
    .replace(/\{name\}/gi, nameText)
    .replace(/@?\{username\}/gi, cleanUser ? `@${cleanUser}` : "there")
    .replace(/@?\{brand\}/gi, `@${brandHandle}`)
    .replace(/\{link\}/gi, options.link ?? "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function renderDmText(
  rule: Pick<ReelAutoDmRule, "link" | "message" | "variations" | "sentCount">,
  comment: { name?: string | null; username?: string | null },
  options: { brand?: string | null; variationIndex?: number } = {},
): string {
  const list = rule.variations?.length ? rule.variations : [rule.message || DEFAULT_VARIATIONS[0]];
  const idx = typeof options.variationIndex === "number" ? options.variationIndex : rule.sentCount ?? 0;
  const template = selectTemplate(list, idx, DEFAULT_VARIATIONS[0]).trim() || DEFAULT_VARIATIONS[0];
  const hadLinkPlaceholder = /\{link\}/i.test(template);
  let out = replacePlaceholders(template, comment, { brand: options.brand, link: rule.link });
  if (!hadLinkPlaceholder && rule.link) {
    out = out ? `${out} ${rule.link}` : rule.link;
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
    brand: (raw?.brand || defaults.brand || "aurnecom").replace(/^@+/, ""),
    igUserId: raw?.igUserId || defaults.igUserId || "",
    rules,
    recentRepliedIds: Array.isArray(raw?.recentRepliedIds) ? raw.recentRepliedIds.slice(-MAX_RECENT_IDS) : [],
    lastPollAt: typeof raw?.lastPollAt === "string" ? raw.lastPollAt : null,
    lastError: typeof raw?.lastError === "string" ? raw.lastError : null,
  };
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
  return hit !== null;
}

function recordRecentId(state: WorkerAutoDmState, commentId: string) {
  if (!state.recentRepliedIds.includes(commentId)) {
    state.recentRepliedIds.push(commentId);
    if (state.recentRepliedIds.length > MAX_RECENT_IDS) {
      state.recentRepliedIds = state.recentRepliedIds.slice(-MAX_RECENT_IDS);
    }
  }
}

async function processSingleComment(params: {
  kv: KVNamespace;
  token: string;
  version: string;
  brand: string;
  igUserId: string;
  pageAuth: { pageId: string; pageToken: string } | null;
  state: WorkerAutoDmState;
  rule: ReelAutoDmRule;
  comment: IgComment;
  source: "cron" | "webhook" | "manual";
  dryRun: boolean;
  dryOffset?: number;
}): Promise<{ matched: boolean; sent: boolean; commentReplied: boolean; failed: boolean; stateDirty: boolean; entry: AutoDmLogEntry | null }> {
  const { kv, token, version, brand, igUserId, pageAuth, state, rule, comment, source, dryRun, dryOffset = 0 } = params;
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

  const resolvedName = comment.name || (comment.fromId ? await fetchCommenterName(token, comment.fromId, pageAuth, version) : null);
  const varIdx = dryRun ? rule.sentCount + dryOffset : rule.sentCount;
  const replyText = renderDmText(rule, { name: resolvedName, username: comment.username }, { brand, variationIndex: varIdx });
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

  try {
    await sendCommentPrivateReply(token, { commentId: comment.id, text: replyText, igUserId, pageAuth, version });
    await kv.put(`${REPLIED_PREFIX}${comment.id}`, nowIso, { expirationTtl: EIGHT_DAYS_SEC });
    recordRecentId(state, comment.id);
    rule.sentCount += 1;
    rule.lastSentAt = nowIso;
    rule.lastError = null;

    let didCommentReply = false;
    if (commentReplyText) {
      try {
        await replyToComment(token, { commentId: comment.id, text: commentReplyText, version });
        entry.commentReplyText = commentReplyText;
        entry.commentReplyOk = true;
        didCommentReply = true;
      } catch (cErr) {
        entry.commentReplyText = commentReplyText;
        entry.commentReplyOk = false;
        entry.commentReplyError = cErr instanceof Error ? cErr.message : String(cErr);
      }
    }

    return { matched: true, sent: true, commentReplied: didCommentReply, failed: false, stateDirty: true, entry };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const prevErr = rule.lastError;
    entry.ok = false;
    entry.error = msg;
    rule.lastError = msg;
    return { matched: true, sent: false, commentReplied: false, failed: true, stateDirty: prevErr !== msg, entry };
  }
}

export async function runWorkerPollCycle(params: {
  kv: KVNamespace;
  token: string;
  version: string;
  defaults: { brand: string; igUserId: string };
  source: "cron" | "manual";
  dryRun?: boolean;
  allRules?: boolean;
  tickMinute?: number;
}): Promise<WorkerRunReport> {
  const { kv, token, version, defaults, source, dryRun = false, allRules = false } = params;
  const state = await loadWorkerState(kv, defaults);
  const enabledRules = Object.values(state.rules).filter((r) => r.enabled && (Boolean(r.link) || Boolean(r.message)));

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

  if (enabledRules.length === 0) return report;

  // Bounded round-robin selection on 1-minute Cron ticks keeps Meta Graph API calls well under hourly rate caps.
  let targetRules = enabledRules;
  if (!allRules && enabledRules.length > RULES_PER_CRON_TICK) {
    const minute = typeof params.tickMinute === "number" ? params.tickMinute : Math.floor(Date.now() / 60_000);
    const start = (minute * RULES_PER_CRON_TICK) % enabledRules.length;
    targetRules = [];
    for (let i = 0; i < RULES_PER_CRON_TICK; i++) {
      targetRules.push(enabledRules[(start + i) % enabledRules.length]);
    }
  }
  report.checkedRules = targetRules.length;

  let pageAuth: { pageId: string; pageToken: string } | null = null;
  if (!token.startsWith("IG")) {
    pageAuth = await resolvePageMessagingAuth(token, state.igUserId || undefined, version).catch(() => null);
  }

  let stateDirty = false;
  let lastError: string | null = null;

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

    let dryOffset = 0;
    for (const comment of comments) {
      report.checkedComments += 1;
      const out = await processSingleComment({
        kv,
        token,
        version,
        brand: state.brand,
        igUserId: state.igUserId,
        pageAuth,
        state,
        rule,
        comment,
        source,
        dryRun,
        dryOffset,
      });
      if (out.matched) {
        report.matched += 1;
        if (dryRun) dryOffset += 1;
      }
      if (out.sent) report.sent += 1;
      if (out.commentReplied) report.commentReplied += 1;
      if (out.failed) {
        report.failed += 1;
        lastError = out.entry?.error ?? lastError;
      }
      if (out.stateDirty) stateDirty = true;
      if (out.entry) report.entries.push(out.entry);
    }
  }

  // Write to KV ONLY when actual replies/failures/error-clears occurred (preserves free-tier 1,000 writes/day limit).
  if (!dryRun && (stateDirty || report.entries.length > 0)) {
    state.lastPollAt = new Date().toISOString();
    state.lastError = lastError;
    await kv.put(STATE_KEY, JSON.stringify(state));
    if (report.entries.length > 0) {
      const existingLogs = await loadWorkerLogs(kv);
      await kv.put(LOGS_KEY, JSON.stringify([...existingLogs, ...report.entries].slice(-MAX_LOGS)));
    }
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
  const rule = state.rules[mediaId];
  if (!rule || !rule.enabled) return null;

  const pageAuth = token.startsWith("IG")
    ? null
    : await resolvePageMessagingAuth(token, state.igUserId || undefined, version).catch(() => null);

  const out = await processSingleComment({
    kv,
    token,
    version,
    brand: state.brand,
    igUserId: state.igUserId,
    pageAuth,
    state,
    rule,
    comment,
    source: "webhook",
    dryRun: false,
  });

  if (out.stateDirty || out.entry) {
    state.lastPollAt = new Date().toISOString();
    if (out.entry && !out.entry.ok) state.lastError = out.entry.error ?? null;
    await kv.put(STATE_KEY, JSON.stringify(state));
    if (out.entry) {
      const existingLogs = await loadWorkerLogs(kv);
      await kv.put(LOGS_KEY, JSON.stringify([...existingLogs, out.entry].slice(-MAX_LOGS)));
    }
  }

  return out.entry;
}

export async function syncStateFromLocal(
  kv: KVNamespace,
  defaults: { brand: string; igUserId: string },
  payload: {
    pollingEnabled?: boolean;
    brand?: string;
    igUserId?: string;
    rules?: Record<string, Partial<ReelAutoDmRule>>;
    repliedCommentIds?: Record<string, string>;
  },
): Promise<{ syncedRules: number; seededRepliedIds: number; state: WorkerAutoDmState }> {
  const current = await loadWorkerState(kv, defaults);
  const nextRules: Record<string, ReelAutoDmRule> = {};

  const incomingRules = payload.rules ?? {};
  for (const [mediaId, incoming] of Object.entries(incomingRules)) {
    if (!incoming || typeof incoming !== "object") continue;
    const prev = current.rules[mediaId];
    const variations = Array.isArray(incoming.variations) && incoming.variations.length > 0
      ? incoming.variations.slice(0, 2)
      : incoming.message
        ? [incoming.message]
        : prev?.variations ?? [...DEFAULT_VARIATIONS];
    const commentReplies = Array.isArray(incoming.commentReplies) && incoming.commentReplies.length > 0
      ? incoming.commentReplies.slice(0, 4)
      : prev?.commentReplies ?? [...DEFAULT_COMMENT_REPLIES];

    nextRules[mediaId] = {
      mediaId,
      permalink: incoming.permalink ?? prev?.permalink ?? null,
      asin: incoming.asin ?? prev?.asin ?? null,
      link: String(incoming.link ?? prev?.link ?? ""),
      message: variations[0],
      variations,
      commentReplyEnabled: incoming.commentReplyEnabled !== undefined ? Boolean(incoming.commentReplyEnabled) : prev?.commentReplyEnabled ?? true,
      commentReplies,
      keywords: Array.isArray(incoming.keywords) ? incoming.keywords : prev?.keywords ?? [],
      enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : prev?.enabled ?? true,
      updatedAt: incoming.updatedAt || new Date().toISOString(),
      sentCount: Math.max(prev?.sentCount ?? 0, Number(incoming.sentCount ?? 0) || 0),
      lastSentAt: prev?.lastSentAt && (!incoming.lastSentAt || prev.lastSentAt > incoming.lastSentAt)
        ? prev.lastSentAt
        : incoming.lastSentAt ?? prev?.lastSentAt ?? null,
      lastError: null,
    };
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

  const merged: WorkerAutoDmState = {
    pollingEnabled: payload.pollingEnabled !== undefined ? Boolean(payload.pollingEnabled) : current.pollingEnabled,
    brand: (payload.brand || current.brand || defaults.brand || "aurnecom").replace(/^@+/, ""),
    igUserId: payload.igUserId || current.igUserId || defaults.igUserId || "",
    rules: nextRules,
    recentRepliedIds: current.recentRepliedIds,
    lastPollAt: current.lastPollAt,
    lastError: null,
  };

  await kv.put(STATE_KEY, JSON.stringify(merged));
  return { syncedRules: Object.keys(nextRules).length, seededRepliedIds, state: merged };
}
