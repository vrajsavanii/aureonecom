/**
 * Web-standard Meta Graph API client for the 24/7 Cloudflare Worker Auto-DM engine.
 * Supports both Facebook-linked (`EAA...`) and Instagram-login (`IG...`) tokens.
 */

export type IgComment = {
  id: string;
  text: string;
  username: string;
  fromId?: string | null;
  name?: string | null;
  timestamp: string | null;
};

export type PublishedMediaItem = {
  mediaId: string;
  permalink: string | null;
  caption: string;
  mediaProductType: string | null;
  mediaType: string | null;
  timestamp: string | null;
  comments: IgComment[];
};

export type MetaUsageInfo = {
  usagePct: number;
  regainMinutes: number;
};

type Json = Record<string, any>;

function hostFor(token: string): string {
  return token.startsWith("IG") ? "https://graph.instagram.com" : "https://graph.facebook.com";
}

export function parseUsageHeaders(headers: Headers): MetaUsageInfo {
  let usagePct = 0;
  let regainMinutes = 0;

  const bucRaw = headers.get("x-business-use-case-usage");
  if (bucRaw) {
    try {
      const parsed = JSON.parse(bucRaw) as Record<string, Array<Record<string, number>>>;
      for (const entries of Object.values(parsed)) {
        if (!Array.isArray(entries)) continue;
        for (const e of entries) {
          usagePct = Math.max(
            usagePct,
            Number(e.call_count ?? 0) || 0,
            Number(e.total_cputime ?? 0) || 0,
            Number(e.total_time ?? 0) || 0,
          );
          regainMinutes = Math.max(regainMinutes, Number(e.estimated_time_to_regain_access ?? 0) || 0);
        }
      }
    } catch {}
  }

  const appRaw = headers.get("x-app-usage");
  if (appRaw) {
    try {
      const e = JSON.parse(appRaw) as Record<string, number>;
      usagePct = Math.max(
        usagePct,
        Number(e.call_count ?? 0) || 0,
        Number(e.total_cputime ?? 0) || 0,
        Number(e.total_time ?? 0) || 0,
      );
    } catch {}
  }

  return { usagePct, regainMinutes };
}

function parseGraphResponse(endpoint: string, res: Response, text: string): Json {
  let json: Json;
  try {
    json = JSON.parse(text) as Json;
  } catch {
    throw new Error(`Instagram ${endpoint}: ${text.slice(0, 200)}`);
  }
  const error = json.error as Json | undefined;
  if (!res.ok || error) {
    const message = error?.error_user_msg || error?.message || text.slice(0, 200);
    const code = error?.code ? ` (${error.code}${error.error_subcode ? `/${error.error_subcode}` : ""})` : "";
    if (error?.error_subcode === 2534041 || /disabled access to instagram direct messages/i.test(String(message))) {
      throw new Error(
        `Instagram: ${message}${code} — Open the Instagram mobile app on this account -> Settings and privacy -> Messages and story replies -> Message controls -> Connected tools -> turn ON "Allow access to messages".`,
      );
    }
    if (/\b230\b/.test(String(error?.code ?? "")) && /pages_messaging/i.test(String(message))) {
      throw new Error(
        `Instagram: ${message}${code} — Add pages_messaging permission to your Meta EAA token (or connect via Instagram Login IG... token with instagram_business_manage_messages).`,
      );
    }
    throw new Error(`Instagram: ${message}${code}`);
  }
  return json;
}

async function graphWithMeta(
  token: string,
  version: string,
  endpoint: string,
  params: Record<string, string | undefined> = {},
  method: "GET" | "POST" = "GET",
): Promise<{ json: Json; usage: MetaUsageInfo }> {
  const url = new URL(`${hostFor(token)}/${version}/${endpoint.replace(/^\/+/, "")}`);
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") form.set(key, value);
  }

  let res: Response;
  if (method === "GET") {
    for (const [key, value] of form) url.searchParams.set(key, value);
    url.searchParams.set("access_token", token);
    res = await fetch(url.toString(), { signal: AbortSignal.timeout(12_000) });
  } else {
    form.set("access_token", token);
    res = await fetch(url.toString(), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(12_000),
    });
  }
  return {
    json: parseGraphResponse(endpoint, res, await res.text()),
    usage: parseUsageHeaders(res.headers),
  };
}

export async function graph(
  token: string,
  version: string,
  endpoint: string,
  params: Record<string, string | undefined> = {},
  method: "GET" | "POST" = "GET",
): Promise<Json> {
  return (await graphWithMeta(token, version, endpoint, params, method)).json;
}

async function graphJson(
  token: string,
  version: string,
  endpoint: string,
  body: Record<string, unknown>,
  baseHost?: string,
): Promise<Json> {
  const url = new URL(`${baseHost ?? hostFor(token)}/${version}/${endpoint.replace(/^\/+/, "")}`);
  url.searchParams.set("access_token", token);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return parseGraphResponse(endpoint, res, await res.text());
}

export async function resolvePageMessagingAuth(
  token: string,
  igUserId: string | undefined,
  version: string,
): Promise<{ pageId: string; pageToken: string }> {
  const pages = await graph(token, version, "me/accounts", {
    fields: "id,name,access_token,instagram_business_account{id}",
  });
  const list = Array.isArray(pages.data) ? (pages.data as Json[]) : [];
  const matched =
    (igUserId ? list.find((p) => String(p.instagram_business_account?.id ?? "") === igUserId) : undefined) ??
    list.find((p) => Boolean(p.instagram_business_account?.id)) ??
    list[0];
  const pageId = String(matched?.id ?? "");
  const pageToken = String(matched?.access_token ?? "");
  if (!pageId || !pageToken) {
    throw new Error("Could not resolve a Facebook Page Access Token — check token pages_show_list permissions.");
  }
  return { pageId, pageToken };
}

function mapRawComment(c: Json): IgComment {
  return {
    id: String(c.id ?? ""),
    text: typeof c.text === "string" ? c.text : "",
    username: typeof c.username === "string" ? c.username : (typeof c.from?.username === "string" ? c.from.username : ""),
    fromId: typeof c.from?.id === "string" ? c.from.id : null,
    name: typeof c.from?.name === "string" ? c.from.name : null,
    timestamp: typeof c.timestamp === "string" ? c.timestamp : null,
  };
}

export async function fetchReelComments(
  token: string,
  mediaId: string,
  version: string,
  limit = 40,
): Promise<IgComment[]> {
  const res = await graph(token, version, `${mediaId}/comments`, {
    fields: "id,text,username,from,timestamp",
    limit: String(limit),
  });
  const items = Array.isArray(res.data) ? (res.data as Json[]) : [];
  return items.map(mapRawComment).filter((c) => Boolean(c.id));
}

/** Fetches the latest IG media + bundled comments AND returns Meta rate-usage telemetry in 1 Graph API call. */
export async function fetchRecentMediaWithCommentsAndUsage(
  token: string,
  igUserId: string,
  version: string,
  limit = 10,
  commentLimit = 15,
): Promise<{ items: PublishedMediaItem[]; usage: MetaUsageInfo }> {
  const { json: res, usage } = await graphWithMeta(token, version, `${encodeURIComponent(igUserId)}/media`, {
    fields: `id,caption,media_type,media_product_type,permalink,timestamp,comments.limit(${commentLimit}){id,text,username,from,timestamp}`,
    limit: String(limit),
  });
  const items = Array.isArray(res.data) ? (res.data as Json[]) : [];
  return {
    items: items
      .map((m) => {
        const rawComments = Array.isArray(m.comments?.data) ? (m.comments.data as Json[]) : [];
        return {
          mediaId: String(m.id ?? ""),
          permalink: typeof m.permalink === "string" ? m.permalink : null,
          caption: typeof m.caption === "string" ? m.caption : "",
          mediaProductType: typeof m.media_product_type === "string" ? m.media_product_type : null,
          mediaType: typeof m.media_type === "string" ? m.media_type : null,
          timestamp: typeof m.timestamp === "string" ? m.timestamp : null,
          comments: rawComments.map(mapRawComment).filter((c) => Boolean(c.id)),
        };
      })
      .filter((m) => Boolean(m.mediaId)),
    usage,
  };
}

/** Fetches the latest IG media + bundled comments in 1 Graph API call (reduces latency & API usage). */
export async function fetchRecentMediaWithComments(
  token: string,
  igUserId: string,
  version: string,
  limit = 25,
  commentLimit = 30,
): Promise<PublishedMediaItem[]> {
  return (await fetchRecentMediaWithCommentsAndUsage(token, igUserId, version, limit, commentLimit)).items;
}

/** Fetches metadata for one IG media object (used on real-time webhook auto-discovery for unconfigured Reels). */
export async function fetchMediaDetails(
  token: string,
  mediaId: string,
  version: string,
): Promise<PublishedMediaItem | null> {
  const m = await graph(token, version, encodeURIComponent(mediaId), {
    fields: "id,caption,media_type,media_product_type,permalink,timestamp",
  }).catch(() => null);
  if (!m || !m.id) return null;
  return {
    mediaId: String(m.id),
    permalink: typeof m.permalink === "string" ? m.permalink : null,
    caption: typeof m.caption === "string" ? m.caption : "",
    mediaProductType: typeof m.media_product_type === "string" ? m.media_product_type : null,
    mediaType: typeof m.media_type === "string" ? m.media_type : null,
    timestamp: typeof m.timestamp === "string" ? m.timestamp : null,
    comments: [],
  };
}

export async function fetchCommenterName(
  token: string,
  fromId: string,
  pageAuth: { pageId: string; pageToken: string } | null,
  version: string,
): Promise<string | null> {
  const id = fromId.trim();
  if (!id) return null;
  try {
    const authToken = token.startsWith("IG") ? token : pageAuth?.pageToken;
    if (!authToken) return null;
    const base = token.startsWith("IG") ? "https://graph.instagram.com" : "https://graph.facebook.com";
    const url = new URL(`${base}/${version}/${encodeURIComponent(id)}`);
    url.searchParams.set("fields", "name,username");
    url.searchParams.set("access_token", authToken);
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => ({}))) as Json;
    const full = typeof json.name === "string" ? json.name.trim() : "";
    return full || null;
  } catch {
    return null;
  }
}

export async function sendCommentPrivateReply(
  token: string,
  input: {
    commentId: string;
    text: string;
    igUserId?: string;
    pageAuth?: { pageId: string; pageToken: string } | null;
    version: string;
  },
): Promise<{ recipientId: string | null; messageId: string | null }> {
  const text = input.text.trim().slice(0, 1000);
  if (!text) throw new Error("DM reply text cannot be empty");
  const payload = {
    recipient: { comment_id: input.commentId },
    message: { text },
  };

  let res: Json;
  if (token.startsWith("IG")) {
    res = await graphJson(token, input.version, "me/messages", payload, "https://graph.instagram.com");
  } else {
    const auth = input.pageAuth ?? (await resolvePageMessagingAuth(token, input.igUserId, input.version));
    try {
      res = await graphJson(auth.pageToken, input.version, `${auth.pageId}/messages`, payload, "https://graph.facebook.com");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/\b230\b|pages_messaging/i.test(msg) && input.igUserId?.trim()) {
        res = await graphJson(
          auth.pageToken,
          input.version,
          `${encodeURIComponent(input.igUserId.trim())}/messages`,
          payload,
          "https://graph.facebook.com",
        );
      } else {
        throw err;
      }
    }
  }

  return {
    recipientId: typeof res.recipient_id === "string" ? res.recipient_id : null,
    messageId: typeof res.message_id === "string" ? res.message_id : null,
  };
}

export async function replyToComment(
  token: string,
  input: { commentId: string; text: string; version: string },
): Promise<{ id: string | null }> {
  const cleanId = input.commentId.trim();
  const message = input.text.trim().slice(0, 300);
  if (!cleanId) throw new Error("Missing commentId for public comment reply");
  if (!message) throw new Error("Comment reply text cannot be empty");
  const res = await graph(token, input.version, `${encodeURIComponent(cleanId)}/replies`, { message }, "POST");
  return { id: typeof res.id === "string" ? res.id : null };
}

export type ResolvedIgAccount = {
  igUserId: string;
  username: string;
  loginType: "facebook" | "instagram";
};

/** Discovers Instagram Professional account(s) connected to a Meta/IG access token. */
export async function resolveIgAccountsForToken(
  token: string,
  version: string,
  hintId?: string,
): Promise<ResolvedIgAccount[]> {
  const clean = token.trim();
  if (!clean) throw new Error("Missing Meta/Instagram access token");
  const loginType: "facebook" | "instagram" = clean.startsWith("IG") ? "instagram" : "facebook";

  const explicit = (hintId ?? "").trim();
  if (explicit) {
    const acct = await graph(clean, version, explicit, { fields: "username" });
    if (!acct.username) throw new Error("That Instagram id returned no username — verify token");
    return [{ igUserId: explicit, username: String(acct.username), loginType }];
  }

  if (loginType === "instagram") {
    const me = await graph(clean, version, "me", { fields: "user_id,username" });
    const id = String(me.user_id ?? me.id ?? "").trim();
    if (!id) throw new Error("Could not read Instagram account from IG token");
    return [{ igUserId: id, username: String(me.username ?? "instagram"), loginType }];
  }

  const pages = await graph(clean, version, "me/accounts", {
    fields: "id,name,instagram_business_account{id,username}",
  });
  const out: ResolvedIgAccount[] = [];
  const seen = new Set<string>();
  for (const page of (Array.isArray(pages.data) ? pages.data : []) as Json[]) {
    const linked = page.instagram_business_account as Json | undefined;
    const id = String(linked?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ igUserId: id, username: String(linked?.username ?? "instagram"), loginType });
  }
  if (out.length === 0) {
    throw new Error("No linked Instagram Professional account found on this Meta token.");
  }
  return out;
}

export async function createIgMediaContainer(
  token: string,
  version: string,
  igUserId: string,
  params: Record<string, string | undefined>,
): Promise<string> {
  const created = await graph(token, version, `${encodeURIComponent(igUserId)}/media`, params, "POST");
  const id = String(created.id ?? "").trim();
  if (!id) throw new Error("Instagram did not return a container id");
  return id;
}

export async function getIgContainerStatus(
  token: string,
  version: string,
  containerId: string,
): Promise<{ statusCode: string; status: string }> {
  const res = await graph(token, version, encodeURIComponent(containerId), { fields: "status_code,status" });
  return {
    statusCode: String(res.status_code ?? ""),
    status: String(res.status ?? ""),
  };
}

export async function publishIgContainer(
  token: string,
  version: string,
  igUserId: string,
  creationId: string,
): Promise<string> {
  const pub = await graph(token, version, `${encodeURIComponent(igUserId)}/media_publish`, { creation_id: creationId }, "POST");
  const id = String(pub.id ?? "").trim();
  if (!id) throw new Error("Instagram did not return a published media id");
  return id;
}

export async function fetchIgPermalink(
  token: string,
  version: string,
  mediaId: string,
): Promise<string | null> {
  const info = await graph(token, version, encodeURIComponent(mediaId), { fields: "permalink" }).catch(() => null);
  return typeof info?.permalink === "string" ? info.permalink : null;
}
