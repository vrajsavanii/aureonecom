/**
 * Instagram publishing through the Meta Graph API.
 *
 * Every post is the same two steps: create a media container, then publish it.
 * Videos first have to report status_code FINISHED before the publish call works,
 * and a carousel needs one child container per item plus a parent container.
 *
 * Needs a professional (Business/Creator) Instagram account and a token with
 * instagram_content_publish. Local files are not reachable by Meta, so callers
 * must pass public HTTPS URLs.
 */
import { setTimeout as sleep } from "node:timers/promises";

export type IgAccount = { igUserId: string; username: string; followers?: number };
export type PublishMedia = { url: string; kind: "image" | "video" };

export type IgAudioTrack = {
  audioId: string;
  title: string;
  artist: string;
  durationMs: number;
  coverUrl: string | null;
  downloadUrl: string | null;
  audioType: string;
};

/** Runs async work over items with bounded concurrency while preserving exact input index order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: cap }, async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

type Json = Record<string, any>;

const VERSION = (process.env.META_GRAPH_VERSION ?? "v23.0").trim() || "v23.0";

/** Instagram-login tokens start with "IG" and live on a different host. */
function hostFor(token: string) {
  const override = (process.env.META_GRAPH_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (override) return override;
  return token.startsWith("IG") ? "https://graph.instagram.com" : "https://graph.facebook.com";
}

async function graph(
  token: string,
  endpoint: string,
  params: Record<string, string | undefined> = {},
  method: "GET" | "POST" = "GET",
): Promise<Json> {
  const url = new URL(`${hostFor(token)}/${VERSION}/${endpoint.replace(/^\/+/, "")}`);
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") form.set(key, value);
  }

  let res: Response;
  if (method === "GET") {
    for (const [key, value] of form) url.searchParams.set(key, value);
    url.searchParams.set("access_token", token);
    res = await fetch(url, { signal: AbortSignal.timeout(45_000) });
  } else {
    form.set("access_token", token);
    res = await fetch(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(180_000),
    });
  }

  const text = await res.text();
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
    throw new Error(`Instagram: ${message}${code}`);
  }
  return json;
}

/**
 * Exchanges a short-lived token (1–2h) for a ~60-day long-lived token when Meta
 * app credentials are configured (`META_APP_ID` + `META_APP_SECRET` for `EAA...`,
 * or `META_IG_APP_SECRET` / `META_APP_SECRET` for `IG...`). Returns null if
 * credentials are not configured.
 */
export async function exchangeLongLivedToken(
  token: string,
  creds?: { appId?: string; appSecret?: string; igAppSecret?: string },
): Promise<{ accessToken: string; expiresIn: number | null } | null> {
  const clean = token.trim();
  if (!clean) return null;

  if (clean.startsWith("IG")) {
    const secret = (creds?.igAppSecret ?? creds?.appSecret ?? process.env.META_IG_APP_SECRET ?? process.env.META_APP_SECRET ?? "").trim();
    if (!secret) return null;
    const url = new URL("https://graph.instagram.com/access_token");
    url.searchParams.set("grant_type", "ig_exchange_token");
    url.searchParams.set("client_secret", secret);
    url.searchParams.set("access_token", clean);
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    const json = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok || json.error || !json.access_token) {
      throw new Error(`Instagram token exchange: ${json?.error?.message || `HTTP ${res.status}`}`);
    }
    return {
      accessToken: String(json.access_token),
      expiresIn: Number(json.expires_in) || null,
    };
  }

  const appId = (creds?.appId ?? process.env.META_APP_ID ?? "").trim();
  const appSecret = (creds?.appSecret ?? process.env.META_APP_SECRET ?? "").trim();
  if (!appId || !appSecret) return null;

  const url = new URL(`https://graph.facebook.com/${VERSION}/oauth/access_token`);
  url.searchParams.set("grant_type", "fb_exchange_token");
  url.searchParams.set("client_id", appId);
  url.searchParams.set("client_secret", appSecret);
  url.searchParams.set("fb_exchange_token", clean);
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const json = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok || json.error || !json.access_token) {
    throw new Error(`Meta token exchange: ${json?.error?.message || `HTTP ${res.status}`}`);
  }
  return {
    accessToken: String(json.access_token),
    expiresIn: Number(json.expires_in) || null,
  };
}

/** Finds the Instagram professional account behind a token, or checks an explicit id. */
export async function resolveAccount(token: string, hint?: string): Promise<IgAccount> {
  const id = (hint ?? "").trim();
  if (id) {
    const account = await graph(token, id, { fields: "username,followers_count" });
    if (!account.username) throw new Error("That Instagram id returned no username — check the token");
    return {
      igUserId: id,
      username: String(account.username),
      followers: Number(account.followers_count) || undefined,
    };
  }

  if (token.startsWith("IG")) {
    const me = await graph(token, "me", { fields: "user_id,username,account_type" });
    const igUserId = String(me.user_id ?? me.id ?? "");
    if (!igUserId) throw new Error("Could not read the Instagram account from this token");
    return { igUserId, username: String(me.username ?? "instagram") };
  }

  const pages = await graph(token, "me/accounts", {
    fields: "id,name,instagram_business_account{id,username}",
  });
  for (const page of (pages.data ?? []) as Json[]) {
    const linked = page.instagram_business_account as Json | undefined;
    if (linked?.id) return { igUserId: String(linked.id), username: String(linked.username ?? "instagram") };
  }

  throw new Error(
    "This Meta login has no Instagram professional account linked. Link your Instagram (Business or Creator) to a Facebook Page, then reconnect — or paste the IG user id below.",
  );
}

/** Discovers all Instagram professional accounts accessible via a Meta/IG token. */
export async function resolveAllAccounts(token: string, hint?: string): Promise<IgAccount[]> {
  if ((hint ?? "").trim() || token.startsWith("IG")) {
    return [await resolveAccount(token, hint)];
  }
  const pages = await graph(token, "me/accounts", {
    fields: "id,name,instagram_business_account{id,username}",
  });
  const seen = new Set<string>();
  const out: IgAccount[] = [];
  for (const page of (pages.data ?? []) as Json[]) {
    const linked = page.instagram_business_account as Json | undefined;
    const id = String(linked?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ igUserId: id, username: String(linked?.username ?? "instagram") });
  }
  if (out.length > 0) return out;
  throw new Error(
    "This Meta login has no Instagram professional account linked. Link your Instagram (Business or Creator) to a Facebook Page, then reconnect — or paste the IG user id below.",
  );
}

async function createContainer(
  token: string,
  igUserId: string,
  media: PublishMedia,
  options: { carousel?: boolean; caption?: string; audioId?: string | null; audioVolume?: number; videoVolume?: number } = {},
): Promise<string> {
  const params: Record<string, string | undefined> = {};
  if (media.kind === "video") {
    // Reels are not allowed as carousel children; those use plain VIDEO.
    params.media_type = options.carousel ? "VIDEO" : "REELS";
    params.video_url = media.url;
    if (!options.carousel) params.share_to_feed = "true";
    if (!options.carousel && options.audioId) {
      params.audio_configuration = JSON.stringify({
        audio_id: options.audioId,
        audio_volume: options.audioVolume ?? 100,
        video_volume: options.videoVolume ?? 0,
      });
    }
  } else {
    params.image_url = media.url;
  }
  if (options.carousel) params.is_carousel_item = "true";
  if (options.caption) params.caption = options.caption.slice(0, 2200);

  const created = await graph(token, `${igUserId}/media`, params, "POST");
  const id = String(created.id ?? "");
  if (!id) throw new Error("Instagram did not return a container id");
  return id;
}

/** Video/carousel containers process asynchronously; polling waits until ready. */
async function waitReady(token: string, containerId: string, timeoutMs: number, ignoreUnsupportedStatus = false) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    let status: Json;
    try {
      status = await graph(token, containerId, { fields: "status_code,status" });
    } catch (err) {
      if (ignoreUnsupportedStatus) return;
      throw err;
    }
    last = String(status.status_code ?? "");
    if (!last || last === "FINISHED" || last === "PUBLISHED") return;
    if (last === "ERROR" || last === "EXPIRED") {
      throw new Error(`Instagram could not process that media${status.status ? `: ${status.status}` : ""}`);
    }
    await sleep(3_000);
  }
  throw new Error(`Instagram took too long to process the media (${last || "no status"})`);
}

async function publishContainerWithRetry(token: string, igUserId: string, creationId: string): Promise<Json> {
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      return await graph(token, `${igUserId}/media_publish`, { creation_id: creationId }, "POST");
    } catch (err) {
      const msg = (err as Error).message;
      const transient = /\b9007\b|2207027|not ready|being processed/i.test(msg);
      if (!transient || attempt === 6) throw err;
      await sleep(3_000);
    }
  }
  throw new Error("Instagram media publish timed out");
}

/** Searches Instagram's licensed Music Library (`/ig_audio`) when connected via Facebook Login. */
export async function searchIgAudio(
  token: string,
  igUserId: string,
  query = "instrumental",
  limit = 15,
): Promise<{ tracks: IgAudioTrack[]; supported: boolean; note: string }> {
  const clean = token.trim();
  if (!clean) return { tracks: [], supported: false, note: "Connect an Instagram account first." };
  if (clean.startsWith("IG")) {
    return {
      tracks: [],
      supported: false,
      note: "Instagram catalog audio search requires Facebook Login (EAA token) — use Built-in Instrumentals or upload an MP3 instead.",
    };
  }
  const q = query.trim() || "instrumental";
  const res = await graph(clean, "ig_audio", {
    audio_type: "music",
    user_id: igUserId,
    search_query: q,
    limit: String(Math.max(1, Math.min(30, limit))),
  });
  const list = Array.isArray(res.audio) ? (res.audio as Json[]) : [];
  const tracks: IgAudioTrack[] = list
    .map((a) => ({
      audioId: String(a.audio_id ?? ""),
      title: String(a.title ?? "Untitled track"),
      artist: String(a.display_artist ?? ""),
      durationMs: Number(a.duration_in_ms) || 0,
      coverUrl: typeof a.cover_artwork_thumbnail_uri === "string" ? a.cover_artwork_thumbnail_uri : null,
      downloadUrl: typeof a.download_url === "string" ? a.download_url : null,
      audioType: String(a.audio_type ?? "music"),
    }))
    .filter((t) => Boolean(t.audioId));
  return { tracks, supported: true, note: `${tracks.length} track(s) found for "${q}".` };
}

export async function publishToInstagram(input: {
  token: string;
  igUserId: string;
  caption: string;
  media: PublishMedia[];
  audioId?: string | null;
  audioVolume?: number;
  videoVolume?: number;
  onStage?: (text: string) => void;
}): Promise<{ mediaId: string; permalink: string | null }> {
  const { token, igUserId, caption, media, onStage = () => {} } = input;
  if (media.length === 0) throw new Error("Pick at least one image or reel");
  if (media.length > 10) throw new Error("Instagram carousels hold at most 10 items");

  let creation: string;

  if (media.length === 1) {
    onStage(`Uploading the ${media[0].kind} to Instagram`);
    creation = await createContainer(token, igUserId, media[0], {
      caption,
      audioId: input.audioId,
      audioVolume: input.audioVolume,
      videoVolume: input.videoVolume,
    });
    await waitReady(token, creation, 300_000);
  } else {
    let completed = 0;
    onStage(`Uploading ${media.length} carousel items to Instagram in parallel`);
    const children = await mapWithConcurrency(media, 4, async (item, index) => {
      const child = await createContainer(token, igUserId, item, { carousel: true });
      await waitReady(token, child, 300_000);
      completed += 1;
      onStage(`Uploaded ${completed}/${media.length} carousel items (slide ${index + 1} ready)`);
      return child;
    });
    onStage("Building the carousel");
    const parent = await graph(
      token,
      `${igUserId}/media`,
      { media_type: "CAROUSEL", children: children.join(","), caption: caption.slice(0, 2200) },
      "POST",
    );
    creation = String(parent.id ?? "");
    if (!creation) throw new Error("Instagram did not return a carousel container id");
    await waitReady(token, creation, 120_000, true);
  }

  onStage("Publishing");
  const published = await publishContainerWithRetry(token, igUserId, creation);
  const mediaId = String(published.id ?? "");
  const info = await graph(token, mediaId, { fields: "permalink" }).catch(() => ({} as Json));
  return { mediaId, permalink: info.permalink ?? null };
}

export type PublishedReel = {
  mediaId: string;
  permalink: string | null;
  caption: string;
  timestamp: string | null;
  thumbnailUrl: string | null;
};

export type IgComment = {
  id: string;
  text: string;
  username: string;
  fromId?: string | null;
  name?: string | null;
  timestamp: string | null;
};

export type DmCapabilities = {
  ready: boolean;
  loginType: "facebook" | "instagram";
  granted: string[];
  missing: string[];
  note: string;
};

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
    throw new Error(`Instagram: ${message}${code}`);
  }
  return json;
}

/** Sends a JSON POST body to Meta Graph API (required for Messenger / IG Private Replies). */
async function graphJson(token: string, endpoint: string, body: Record<string, unknown>, baseHost?: string): Promise<Json> {
  const url = new URL(`${baseHost ?? hostFor(token)}/${VERSION}/${endpoint.replace(/^\/+/, "")}`);
  url.searchParams.set("access_token", token);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  return parseGraphResponse(endpoint, res, await res.text());
}

/** Inspects whether the connected Meta token has permissions required to read comments and send Private Reply DMs. */
export async function checkDmCapabilities(token: string): Promise<DmCapabilities> {
  const clean = token.trim();
  if (!clean) {
    return { ready: false, loginType: "facebook", granted: [], missing: ["instagram_manage_comments", "pages_messaging"], note: "Instagram is not connected yet." };
  }
  if (clean.startsWith("IG")) {
    const res = await graph(clean, "me/permissions").catch(() => null);
    const granted = Array.isArray(res?.data)
      ? (res.data as Json[]).filter((p) => p.status === "granted").map((p) => String(p.permission ?? ""))
      : [];
    const hasComments = granted.some((g) => g === "instagram_manage_comments" || g === "instagram_business_manage_comments");
    const hasMessages = granted.some((g) => g === "instagram_manage_messages" || g === "instagram_business_manage_messages");
    const missing = [
      ...(hasComments ? [] : ["instagram_business_manage_comments"]),
      ...(hasMessages ? [] : ["instagram_business_manage_messages"]),
    ];
    return {
      ready: granted.length > 0 && missing.length === 0,
      loginType: "instagram",
      granted,
      missing,
      note:
        missing.length === 0 && granted.length > 0
          ? "Instagram Messaging API permissions are granted."
          : "Ensure Instagram Login token includes instagram_business_manage_comments & instagram_business_manage_messages (and Meta App Review for external users).",
    };
  }

  const perms = await graph(clean, "me/permissions").catch(() => ({ data: [] } as Json));
  const granted = Array.isArray(perms.data)
    ? (perms.data as Json[]).filter((p) => p.status === "granted").map((p) => String(p.permission ?? ""))
    : [];
  const hasComments = granted.includes("instagram_manage_comments");
  const hasMessaging = granted.includes("instagram_manage_messages") || granted.includes("pages_messaging");
  const missing: string[] = [];
  if (!hasComments) missing.push("instagram_manage_comments");
  if (!hasMessaging) missing.push("instagram_manage_messages", "pages_messaging");

  return {
    ready: hasComments && hasMessaging,
    loginType: "facebook",
    granted,
    missing,
    note:
      hasComments && hasMessaging
        ? "Token has all Instagram Private Reply scopes. Note: until Meta App Review approves Advanced Access & the App is switched to Live Mode, DMs only deliver reliably to App Admins/Developers/Testers."
        : `Add ${missing.join(", ")} to your Meta token to enable live sending (your Reel link mappings below can still be saved now).`,
  };
}

/** Lists ONLY published Instagram Reels for the connected account (excludes unpublished drafts & carousels). */
export async function fetchPublishedReels(token: string, igUserId: string, limit = 50): Promise<PublishedReel[]> {
  const res = await graph(token, `${igUserId}/media`, {
    fields: "id,caption,media_type,media_product_type,permalink,timestamp,thumbnail_url",
    limit: String(limit),
  });
  const items = Array.isArray(res.data) ? (res.data as Json[]) : [];
  return items
    .filter((m) => m.media_product_type === "REELS" || (!m.media_product_type && m.media_type === "VIDEO"))
    .map((m) => ({
      mediaId: String(m.id ?? ""),
      permalink: typeof m.permalink === "string" ? m.permalink : null,
      caption: typeof m.caption === "string" ? m.caption : "",
      timestamp: typeof m.timestamp === "string" ? m.timestamp : null,
      thumbnailUrl: typeof m.thumbnail_url === "string" ? m.thumbnail_url : null,
    }))
    .filter((m) => Boolean(m.mediaId));
}

/** Reads top-level comments (including commenter IGSID when available) on one published Instagram Reel. */
export async function fetchReelComments(token: string, mediaId: string, limit = 50): Promise<IgComment[]> {
  const res = await graph(token, `${mediaId}/comments`, {
    fields: "id,text,username,from,timestamp",
    limit: String(limit),
  });
  const items = Array.isArray(res.data) ? (res.data as Json[]) : [];
  return items
    .map((c) => ({
      id: String(c.id ?? ""),
      text: typeof c.text === "string" ? c.text : "",
      username: typeof c.username === "string" ? c.username : (typeof c.from?.username === "string" ? c.from.username : ""),
      fromId: typeof c.from?.id === "string" ? c.from.id : null,
      name: typeof c.from?.name === "string" ? c.from.name : null,
      timestamp: typeof c.timestamp === "string" ? c.timestamp : null,
    }))
    .filter((c) => Boolean(c.id));
}

/**
 * Best-effort lookup of commenter's Instagram display name from their IGSID.
 * Meta only permits profile reads after the user grants messaging consent (prior DM);
 * returns null cleanly when restricted so callers fall back to `@username`.
 */
export async function fetchCommenterName(token: string, fromId: string, igUserId?: string): Promise<string | null> {
  const id = fromId.trim();
  if (!id) return null;
  try {
    const authToken = token.startsWith("IG") ? token : (await resolvePageMessagingAuth(token, igUserId)).pageToken;
    const base = token.startsWith("IG") ? "https://graph.instagram.com" : "https://graph.facebook.com";
    const url = new URL(`${base}/${VERSION}/${encodeURIComponent(id)}`);
    url.searchParams.set("fields", "name,username");
    url.searchParams.set("access_token", authToken);
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => ({}))) as Json;
    const full = typeof json.name === "string" ? json.name.trim() : "";
    return full || null;
  } catch {
    return null;
  }
}

const pageAuthCache = new Map<string, { pageId: string; pageToken: string; cachedAt: number }>();

async function resolvePageMessagingAuth(token: string, igUserId?: string): Promise<{ pageId: string; pageToken: string }> {
  const cacheKey = `${token}:${igUserId ?? ""}`;
  const mem = pageAuthCache.get(cacheKey);
  if (mem && Date.now() - mem.cachedAt < 6 * 3600_000) {
    return { pageId: mem.pageId, pageToken: mem.pageToken };
  }
  const pages = await graph(token, "me/accounts", {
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
    throw new Error("Could not resolve a Facebook Page Access Token — reconnect with pages_show_list and pages_messaging.");
  }
  pageAuthCache.set(cacheKey, { pageId, pageToken, cachedAt: Date.now() });
  return { pageId, pageToken };
}

/** Sends one Private Reply DM directly to an Instagram Reel commenter by `comment_id`. */
export async function sendCommentPrivateReply(
  token: string,
  input: { commentId: string; text: string; igUserId?: string },
): Promise<{ recipientId: string | null; messageId: string | null }> {
  const text = input.text.trim().slice(0, 1000);
  if (!text) throw new Error("DM reply text cannot be empty");
  const payload = {
    recipient: { comment_id: input.commentId },
    message: { text },
  };

  let res: Json;
  if (token.startsWith("IG")) {
    res = await graphJson(token, "me/messages", payload, "https://graph.instagram.com");
  } else {
    const cacheKey = `${token}:${input.igUserId ?? ""}`;
    let auth = await resolvePageMessagingAuth(token, input.igUserId);
    try {
      res = await graphJson(auth.pageToken, `${auth.pageId}/messages`, payload, "https://graph.facebook.com");
    } catch (err) {
      const msg = (err as Error).message;
      if (/\b(190|463|467)\b|OAuth|invalid.*token|expired/i.test(msg)) {
        pageAuthCache.delete(cacheKey);
        auth = await resolvePageMessagingAuth(token, input.igUserId);
        res = await graphJson(auth.pageToken, `${auth.pageId}/messages`, payload, "https://graph.facebook.com");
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

/** Posts one short public reply directly under an Instagram comment after a Private Reply DM succeeds. */
export async function replyToComment(
  token: string,
  input: { commentId: string; text: string },
): Promise<{ id: string | null }> {
  const cleanId = input.commentId.trim();
  const message = input.text.trim().slice(0, 300);
  if (!cleanId) throw new Error("Missing commentId for public comment reply");
  if (!message) throw new Error("Comment reply text cannot be empty");
  const res = await graph(token, `${encodeURIComponent(cleanId)}/replies`, { message }, "POST");
  return { id: typeof res.id === "string" ? res.id : null };
}
