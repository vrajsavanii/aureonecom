/**
 * Per-Reel Auto-DM reply mapping, keyword filtering, deduplication, and poller (`src/autodm.ts`).
 *
 * Each published Instagram Reel (`mediaId`) can be mapped to its own product/affiliate link,
 * optional trigger keywords, and custom DM template. Only published Reels can be configured,
 * and replies obey Meta's 1-reply-per-comment & 7-day creation window rules.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { amazonDomain } from "./amazon";
import type { IgComment } from "./instagram";

export type ReelAutoDmRule = {
  mediaId: string;
  permalink: string | null;
  asin: string | null;
  link: string;
  message: string;
  /** Up to 2 short DM variations cycled across commenters; always kept synced with `message`. */
  variations: string[];
  /** When enabled, posts one short public comment reply after the Private Reply DM succeeds. */
  commentReplyEnabled: boolean;
  /** Up to 3 short public comment-reply variations rotated across commenters. */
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
  dryRun?: boolean;
};

export type AutoDmState = {
  pollingEnabled: boolean;
  pollIntervalSec: number;
  defaultLink?: string | null;
  archivedMediaIds?: string[];
  rules: Record<string, ReelAutoDmRule>;
  deletedRuleIds?: string[];
  repliedCommentIds: Record<string, string>;
  logs: AutoDmLogEntry[];
  lastRunAt: string | null;
  lastError: string | null;
};

export type AutoDmRunnerDeps = {
  ownUsername?: string | null;
  brand?: string | null;
  fetchComments: (mediaId: string) => Promise<IgComment[]>;
  resolveUserName?: (comment: IgComment) => Promise<string | null>;
  sendReply: (commentId: string, text: string) => Promise<{ messageId: string | null }>;
  sendCommentReply?: (commentId: string, text: string) => Promise<{ id: string | null }>;
};

export type AutoDmRunReport = {
  checkedRules: number;
  checkedComments: number;
  matched: number;
  sent: number;
  commentReplied: number;
  failed: number;
  dryRun: boolean;
  entries: AutoDmLogEntry[];
};

export const DEFAULT_VARIATIONS = [
  "Hi {name}, thanks for commenting! Grab yours directly here: {link}\n\nRegards,\n@{brand}",
  "Hey {name}! Here's your direct product link to check details & price: {link}\n\nBest regards,\n@{brand}",
];
export const DEFAULT_NO_LINK_VARIATIONS = [
  "Hi {name}, thanks for commenting! Reply here anytime and we'll help you with the product details.\n\nRegards,\n@{brand}",
  "Hey {name}! Thanks for watching our Reel — let us know if you'd like the product details right here.\n\nBest regards,\n@{brand}",
];
export const DEFAULT_COMMENT_REPLIES = [
  "Hi {name}, check your DM — just sent the link!",
  "Sent to your DMs, {name}! Check Message Requests if you don't see it.",
  "Link dropped in your DM, {name}! Please check your inbox.",
];
export const DEFAULT_NO_LINK_COMMENT_REPLIES = [
  "Hi {name}, check your DM — just messaged you!",
  "Sent you a DM, {name}! Check Message Requests if you don't see it.",
  "Dropped you a message in DM, {name}! Please check your inbox.",
];
const SEVEN_DAYS_MS = 7 * 86_400_000;

export function autoDmFile(outRoot: string): string {
  return path.join(outRoot, ".auto-dm.json");
}

export function extractAsinFromText(text: string): string | null {
  const m = /\b(B0[A-Z0-9]{8})\b/i.exec(text);
  return m ? m[1].toUpperCase() : null;
}

function normalizeVariations(variations?: string[], message?: string, fallback: string[] = DEFAULT_VARIATIONS): string[] {
  const fromList = Array.isArray(variations)
    ? variations.map((v) => String(v ?? "").trim()).filter(Boolean).slice(0, 2)
    : [];
  if (fromList.length > 0) return fromList.map((v) => v.slice(0, 500));
  const cleanMsg = typeof message === "string" ? message.trim() : "";
  if (cleanMsg) return [cleanMsg.slice(0, 500)];
  return [...fallback];
}

function normalizeCommentReplies(raw?: string[] | string, fallback: string[] = DEFAULT_COMMENT_REPLIES): string[] {
  const rawList = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/\r?\n/) : [];
  const cleaned = [...new Set(rawList.map((v) => String(v ?? "").trim()).filter(Boolean))].slice(0, 4);
  return cleaned.length > 0 ? cleaned.map((v) => v.slice(0, 300)) : [...fallback];
}

export function loadAutoDmState(outRoot: string): AutoDmState {
  const empty: AutoDmState = {
    pollingEnabled: false,
    pollIntervalSec: 30,
    defaultLink: null,
    archivedMediaIds: [],
    rules: {},
    deletedRuleIds: [],
    repliedCommentIds: {},
    logs: [],
    lastRunAt: null,
    lastError: null,
  };
  const file = autoDmFile(outRoot);
  if (!existsSync(file)) return empty;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<AutoDmState>;
    const rules: Record<string, ReelAutoDmRule> = {};
    if (raw.rules && typeof raw.rules === "object") {
      for (const [k, r] of Object.entries(raw.rules)) {
        if (!r || typeof r !== "object") continue;
        const variations = normalizeVariations(r.variations, r.message);
        rules[k] = {
          ...r,
          message: variations[0],
          variations,
          commentReplyEnabled: r.commentReplyEnabled !== false,
          commentReplies: normalizeCommentReplies(r.commentReplies),
        };
      }
    }
    return {
      pollingEnabled: raw.pollingEnabled === true,
      pollIntervalSec: typeof raw.pollIntervalSec === "number" && raw.pollIntervalSec >= 10 ? Math.min(3600, raw.pollIntervalSec) : 30,
      defaultLink: typeof raw.defaultLink === "string" && raw.defaultLink.trim() ? raw.defaultLink.trim() : null,
      archivedMediaIds: Array.isArray(raw.archivedMediaIds) ? raw.archivedMediaIds.map((id) => String(id)).filter(Boolean).slice(-500) : [],
      rules,
      deletedRuleIds: Array.isArray(raw.deletedRuleIds) ? raw.deletedRuleIds.map((id) => String(id)).filter(Boolean).slice(-300) : [],
      repliedCommentIds: raw.repliedCommentIds && typeof raw.repliedCommentIds === "object" ? raw.repliedCommentIds : {},
      logs: Array.isArray(raw.logs) ? raw.logs.slice(-100) : [],
      lastRunAt: typeof raw.lastRunAt === "string" ? raw.lastRunAt : null,
      lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    };
  } catch {
    return empty;
  }
}

export function saveAutoDmState(outRoot: string, state: AutoDmState): void {
  const trimmed: AutoDmState = {
    ...state,
    logs: state.logs.slice(-100),
  };
  mkdirSync(outRoot, { recursive: true });
  writeFileSync(autoDmFile(outRoot), `${JSON.stringify(trimmed, null, 2)}\n`, "utf8");
}

function normalizeKeywords(raw: string[] | string | undefined): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\n,]+/) : [];
  return [...new Set(list.map((k) => k.trim().toLowerCase()).filter(Boolean))];
}

function validateHttpUrl(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "";
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error("Enter a valid link starting with https:// or http://");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Auto-DM link must use https:// or http://");
  }
  return parsed.toString();
}

export function upsertAutoDmRule(
  outRoot: string,
  input: {
    mediaId: string;
    permalink?: string | null;
    asin?: string | null;
    link?: string;
    defaultLink?: string | null;
    country?: string;
    message?: string;
    variations?: string[];
    commentReplyEnabled?: boolean;
    commentReplies?: string[] | string;
    keywords?: string[] | string;
    enabled?: boolean;
  },
): { state: AutoDmState; rule: ReelAutoDmRule } {
  const mediaId = String(input.mediaId ?? "").trim();
  if (!mediaId) throw new Error("Missing Reel mediaId");

  const state = loadAutoDmState(outRoot);
  const existing = state.rules[mediaId];
  const rawAsin = (input.asin !== undefined ? input.asin : existing?.asin ?? null)?.trim().toUpperCase() || null;
  const host = normalizeAmazonHost(input.country || "IN");
  const fallbackAsinUrl =
    (input.defaultLink ? validateHttpUrl(input.defaultLink) : "") ||
    (rawAsin ? `https://${host}/dp/${rawAsin}` : "");

  const explicitLink = input.link !== undefined ? validateHttpUrl(input.link) : existing?.link ?? "";
  const stateDefaultLink = state.defaultLink ? validateHttpUrl(state.defaultLink) : "";
  // Fall back to the ASIN link or default fallback URL when no custom URL was configured.
  const link = explicitLink || fallbackAsinUrl || stateDefaultLink;

  const defaultVars = link ? DEFAULT_VARIATIONS : DEFAULT_NO_LINK_VARIATIONS;
  const defaultCReplies = link ? DEFAULT_COMMENT_REPLIES : DEFAULT_NO_LINK_COMMENT_REPLIES;
  const variations =
    input.variations !== undefined || input.message !== undefined
      ? normalizeVariations(input.variations, input.message, existing?.variations ?? defaultVars)
      : existing?.variations ?? [...defaultVars];
  const message = variations[0];
  const commentReplyEnabled =
    input.commentReplyEnabled !== undefined ? Boolean(input.commentReplyEnabled) : existing?.commentReplyEnabled ?? true;
  const commentReplies =
    input.commentReplies !== undefined
      ? normalizeCommentReplies(input.commentReplies, existing?.commentReplies ?? defaultCReplies)
      : existing?.commentReplies ?? [...defaultCReplies];
  const keywords = input.keywords !== undefined ? normalizeKeywords(input.keywords) : existing?.keywords ?? [];
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true;

  const requiresLink = variations.some((v) => /\{link\}/i.test(v));
  if (enabled && !link && (requiresLink || !message.replace(/\{link\}|\{username\}|\{name\}|\{brand\}/g, "").trim())) {
    throw new Error("Add a product link or message before enabling Auto-DM");
  }

  const rule: ReelAutoDmRule = {
    mediaId,
    permalink: input.permalink !== undefined ? input.permalink : existing?.permalink ?? null,
    asin: rawAsin,
    link,
    message,
    variations,
    commentReplyEnabled,
    commentReplies,
    keywords,
    enabled,
    updatedAt: new Date().toISOString(),
    sentCount: existing?.sentCount ?? 0,
    lastSentAt: existing?.lastSentAt ?? null,
    lastError: null,
  };

  state.rules[mediaId] = rule;
  state.deletedRuleIds = (state.deletedRuleIds ?? []).filter((id) => id !== mediaId);
  saveAutoDmState(outRoot, state);
  return { state, rule };
}

export function deleteAutoDmRule(outRoot: string, mediaId: string): AutoDmState {
  const state = loadAutoDmState(outRoot);
  delete state.rules[mediaId];
  const deleted = new Set(state.deletedRuleIds ?? []);
  deleted.add(mediaId);
  state.deletedRuleIds = [...deleted].slice(-300);
  saveAutoDmState(outRoot, state);
  return state;
}

export function clearAutoDmLogs(outRoot: string): AutoDmState {
  const state = loadAutoDmState(outRoot);
  state.logs = [];
  state.lastRunAt = null;
  state.lastError = null;
  saveAutoDmState(outRoot, state);
  return state;
}

export function clearAutoDmHistory(outRoot: string, mediaIdsToArchive: string[] = []): AutoDmState {
  const state = loadAutoDmState(outRoot);
  state.logs = [];
  state.lastRunAt = null;
  state.lastError = null;
  state.deletedRuleIds = [];
  for (const rule of Object.values(state.rules)) {
    rule.sentCount = 0;
    rule.lastSentAt = null;
    rule.lastError = null;
  }
  const archived = new Set([
    ...(state.archivedMediaIds ?? []),
    ...Object.keys(state.rules),
    ...mediaIdsToArchive.map((id) => String(id).trim()).filter(Boolean),
  ]);
  state.archivedMediaIds = [...archived].slice(-500);
  saveAutoDmState(outRoot, state);
  return state;
}

export function setAutoDmDefaultLink(outRoot: string, rawLink: string | null): AutoDmState {
  const state = loadAutoDmState(outRoot);
  const clean = typeof rawLink === "string" ? rawLink.trim() : "";
  state.defaultLink = clean ? validateHttpUrl(clean) : null;
  saveAutoDmState(outRoot, state);
  return state;
}

export function unarchiveAutoDmMedia(outRoot: string, mediaId?: string): AutoDmState {
  const state = loadAutoDmState(outRoot);
  state.archivedMediaIds = mediaId
    ? (state.archivedMediaIds ?? []).filter((id) => id !== mediaId)
    : [];
  saveAutoDmState(outRoot, state);
  return state;
}

export function setAutoDmPolling(outRoot: string, enabled: boolean, intervalSec?: number): AutoDmState {
  const state = loadAutoDmState(outRoot);
  state.pollingEnabled = enabled;
  if (typeof intervalSec === "number" && Number.isFinite(intervalSec) && intervalSec >= 10) {
    state.pollIntervalSec = Math.min(3600, Math.round(intervalSec));
  }
  saveAutoDmState(outRoot, state);
  return state;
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

export function selectDmTemplate(rule: Pick<ReelAutoDmRule, "message" | "variations" | "sentCount">, variationIndex?: number): string {
  const list = rule.variations?.length ? rule.variations : [rule.message || DEFAULT_VARIATIONS[0]];
  const idx = typeof variationIndex === "number" ? variationIndex : rule.sentCount ?? 0;
  return selectTemplate(list, idx, DEFAULT_VARIATIONS[0]);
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

function normalizeAmazonHost(marketOrDomain = "amazon.in"): string {
  const clean = marketOrDomain.trim().toLowerCase();
  if (!clean) return "www.amazon.in";
  const domain = clean.includes(".") ? clean : amazonDomain(clean);
  return domain.startsWith("www.") ? domain : `www.${domain}`;
}

export function resolveProductLink(
  rule: Pick<ReelAutoDmRule, "link" | "asin">,
  domain = "www.amazon.in",
): string {
  const explicit = (rule.link ?? "").trim();
  if (explicit) return explicit;
  const asin = (rule.asin ?? "").trim().toUpperCase();
  if (asin) return `https://${normalizeAmazonHost(domain)}/dp/${asin}`;
  return "";
}

export function renderDmText(
  rule: Pick<ReelAutoDmRule, "link" | "asin" | "message" | "variations" | "sentCount">,
  comment: { name?: string | null; username?: string | null },
  options: { brand?: string | null; variationIndex?: number; domain?: string } = {},
): string {
  const link = resolveProductLink(rule, options.domain);
  const template = selectDmTemplate(rule, options.variationIndex).trim() || DEFAULT_VARIATIONS[0];
  const hadLinkPlaceholder = /\{link\}/i.test(template);
  let out = replacePlaceholders(template, comment, { brand: options.brand, link });
  if (!hadLinkPlaceholder && link) {
    out = out ? `${out} ${link}` : link;
  }
  return out.slice(0, 1000);
}

/** Renders one rotated short public comment reply ("Check your DM") for a commenter. */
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

/** Scans active Reel rules for new comments, sends Private Reply DMs, and optionally posts a short comment reply. */
export async function processAutoDmRules(
  outRoot: string,
  deps: AutoDmRunnerDeps,
  options: { dryRun?: boolean; onlyMediaId?: string } = {},
): Promise<AutoDmRunReport> {
  const snapshot = loadAutoDmState(outRoot);
  const dryRun = options.dryRun === true;
  const ownUser = (deps.ownUsername ?? "").trim().replace(/^@+/, "").toLowerCase();

  const targetRules = Object.values(snapshot.rules).filter((rule) => {
    if (options.onlyMediaId) return rule.mediaId === options.onlyMediaId;
    return rule.enabled && (Boolean(resolveProductLink(rule)) || Boolean(rule.message));
  });

  const report: AutoDmRunReport = {
    checkedRules: targetRules.length,
    checkedComments: 0,
    matched: 0,
    sent: 0,
    commentReplied: 0,
    failed: 0,
    dryRun,
    entries: [],
  };

  let lastError: string | null = null;
  const newReplied: Record<string, string> = {};
  const newLogs: AutoDmLogEntry[] = [];
  const ruleDeltas: Record<string, { sentAdd: number; lastSentAt: string | null; lastError: string | null }> = {};

  for (const rule of targetRules) {
    let comments: IgComment[];
    try {
      comments = await deps.fetchComments(rule.mediaId);
      ruleDeltas[rule.mediaId] = { sentAdd: 0, lastSentAt: rule.lastSentAt, lastError: null };
    } catch (err) {
      const msg = (err as Error).message;
      ruleDeltas[rule.mediaId] = { sentAdd: 0, lastSentAt: rule.lastSentAt, lastError: msg };
      lastError = msg;
      continue;
    }

    let dryIndexOffset = 0;
    for (const comment of comments) {
      report.checkedComments++;
      if (!comment.id || snapshot.repliedCommentIds[comment.id] || newReplied[comment.id]) continue;
      if (ownUser && comment.username.trim().replace(/^@+/, "").toLowerCase() === ownUser) continue;
      if (!isWithinSevenDays(comment.timestamp)) continue;
      if (!matchesKeywords(comment.text, rule.keywords)) continue;

      const resolvedName =
        comment.name || !deps.resolveUserName ? comment.name ?? null : await deps.resolveUserName(comment).catch(() => null);
      const varIdx = dryRun ? rule.sentCount + dryIndexOffset : rule.sentCount;
      const resolvedLink = resolveProductLink(rule);
      const selectedTpl = selectDmTemplate(rule, varIdx);
      if (/\{link\}/i.test(selectedTpl) && !resolvedLink) continue;
      const replyText = renderDmText(
        rule,
        { name: resolvedName, username: comment.username },
        { brand: deps.brand ?? deps.ownUsername, variationIndex: varIdx },
      );
      if (!replyText) continue;

      report.matched++;
      const entry: AutoDmLogEntry = {
        at: new Date().toISOString(),
        mediaId: rule.mediaId,
        commentId: comment.id,
        username: comment.username || "user",
        commentText: comment.text.slice(0, 200),
        ok: true,
        replyText,
        ...(dryRun ? { dryRun: true } : {}),
      };

      const wantCommentReply = rule.commentReplyEnabled !== false && Boolean(deps.sendCommentReply || dryRun);
      const commentReplyText = wantCommentReply
        ? renderCommentReplyText(
            rule,
            { name: resolvedName, username: comment.username },
            { brand: deps.brand ?? deps.ownUsername, variationIndex: varIdx },
          )
        : "";

      if (dryRun) {
        dryIndexOffset += 1;
        report.sent++;
        if (commentReplyText) {
          entry.commentReplyText = commentReplyText;
          entry.commentReplyOk = true;
          report.commentReplied++;
        }
      } else {
        try {
          await deps.sendReply(comment.id, replyText);
          newReplied[comment.id] = entry.at;
          rule.sentCount += 1;
          ruleDeltas[rule.mediaId].sentAdd += 1;
          ruleDeltas[rule.mediaId].lastSentAt = entry.at;
          ruleDeltas[rule.mediaId].lastError = null;
          report.sent++;

          if (commentReplyText && deps.sendCommentReply) {
            try {
              await deps.sendCommentReply(comment.id, commentReplyText);
              entry.commentReplyText = commentReplyText;
              entry.commentReplyOk = true;
              report.commentReplied++;
            } catch (cErr) {
              entry.commentReplyText = commentReplyText;
              entry.commentReplyOk = false;
              entry.commentReplyError = (cErr as Error).message;
            }
          }
        } catch (err) {
          const msg = (err as Error).message;
          if (/already has a reply|already been replied|2534023/i.test(msg)) {
            newReplied[comment.id] = entry.at;
            if (ruleDeltas[rule.mediaId].lastError && /already has a reply|2534023/i.test(ruleDeltas[rule.mediaId].lastError!)) {
              ruleDeltas[rule.mediaId].lastError = null;
            }
            continue;
          }
          entry.ok = false;
          entry.error = msg;
          ruleDeltas[rule.mediaId].lastError = msg;
          lastError = msg;
          report.failed++;
        }
      }

      report.entries.push(entry);
      newLogs.push(entry);
    }
  }

  const latest = loadAutoDmState(outRoot);
  Object.assign(latest.repliedCommentIds, newReplied);
  for (const [mediaId, d] of Object.entries(ruleDeltas)) {
    const r = latest.rules[mediaId];
    if (!r) continue;
    r.sentCount += d.sentAdd;
    if (d.lastSentAt) r.lastSentAt = d.lastSentAt;
    r.lastError = d.lastError;
  }
  latest.logs.push(...newLogs);
  if (!dryRun) {
    latest.lastRunAt = new Date().toISOString();
    latest.lastError = lastError;
  }
  saveAutoDmState(outRoot, latest);
  return report;
}
