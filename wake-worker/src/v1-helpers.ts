/**
 * Pure helpers for the unified `/api/v1/*` mobile hub API contract
 * (shared shape with `lavari-wake` so one minimal mobile app controls all automations).
 */

export const AUTOMATION_ID = "aureon-studio";
export const AUTOMATION_NAME = "Aureon Content Studio";
export const AUTOMATION_ALIASES = new Set(["aureon-studio", "aureon", "aureon-content-studio", "ecom"]);
export const DEFAULT_CENTRAL_HUB_URL = "https://lavari-wake.aureonecom.workers.dev/api/v1/alerts/ingest";
export const V1_RETENTION_DAYS = 7;
export const V1_RETENTION_MS = V1_RETENTION_DAYS * 24 * 3600 * 1000;
export const IST_OFFSET_MS = 330 * 60_000;

export type V1AlertKind = "posted" | "error" | "limit" | "info";

export type V1DailyRow = {
  date_ist: string;
  posts: number;
  views: number;
  reach: number;
  likes: number;
  saved: number;
  shares: number;
};

export type V1AnalyticsTotals = {
  posts: number;
  views: number;
  reach: number;
  likes: number;
  comments: number;
  shares: number;
  saved: number;
  totalInteractions: number;
  avgWatchS: number | null;
  engagementRate: number;
};

export type V1TopPost = {
  id: string;
  date_ist: string;
  mediaType: string;
  caption: string;
  url: string;
  views: number;
  reach: number;
  likes: number;
  comments: number;
  shares: number;
  saved: number;
  totalInteractions: number;
};

export type V1AnalyticsSnapshot = {
  fetchedAtMs: number;
  graphVersion: string;
  username: string;
  igUserId: string | null;
  followers: number | null;
  mediaCount: number | null;
  totals: V1AnalyticsTotals;
  daily: V1DailyRow[];
  topPosts: V1TopPost[];
  error: string | null;
};

export type V1RunningJob = {
  phase: string;
  label: string;
  progress: number;
  message: string;
  elapsed_seconds: number;
};

export function v1CorsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, X-Hub-Api-Key",
    "access-control-max-age": "86400",
    "cache-control": "no-store",
  };
}

export function v1Json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: v1CorsHeaders() });
}

export function v1IstDate(ms = Date.now()): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function clampDays(raw: string | null): number {
  const n = Number(raw ?? "7");
  if (!Number.isFinite(n)) return 7;
  return Math.max(1, Math.min(V1_RETENTION_DAYS, Math.floor(n)));
}

export function istWindowDates(days: number, nowMs = Date.now()): string[] {
  const safeDays = Math.max(1, Math.min(V1_RETENTION_DAYS, Math.floor(days)));
  const out: string[] = [];
  for (let i = safeDays - 1; i >= 0; i--) {
    out.push(v1IstDate(nowMs - i * 86_400_000));
  }
  return out;
}

export function matchesAutomationFilter(filter: string | null): boolean {
  const norm = String(filter ?? "all").trim().toLowerCase();
  return !norm || norm === "all" || AUTOMATION_ALIASES.has(norm);
}

export function normalizeAlertKind(raw: string | undefined, fallbackText = ""): V1AlertKind {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "posted" || s === "error" || s === "limit" || s === "info") return s;
  if (/2207051|limit|cooldown|exhaust|quota|out of credits/i.test(fallbackText)) return "limit";
  if (/fail|error|timeout/i.test(fallbackText)) return "error";
  if (/published|live|posted/i.test(fallbackText)) return "posted";
  return "info";
}

export function mapStudioState(appReady: boolean, rawPhase: string | undefined): "RUNNING" | "SLEEPING" | "STARTING" {
  if (appReady) return "RUNNING";
  const p = String(rawPhase ?? "").toUpperCase();
  if (p.includes("PENDING") || p.includes("START") || p.includes("PREPAR") || p.includes("RESTOR") || p.includes("REQUEST")) {
    return "STARTING";
  }
  if (p.includes("RUNNING") && !appReady) return "STARTING";
  return "SLEEPING";
}

export function emptyV1Totals(): V1AnalyticsTotals {
  return {
    posts: 0,
    views: 0,
    reach: 0,
    likes: 0,
    comments: 0,
    shares: 0,
    saved: 0,
    totalInteractions: 0,
    avgWatchS: null,
    engagementRate: 0,
  };
}

export function emptyV1Daily(windowDates: string[]): V1DailyRow[] {
  return windowDates.map((date_ist) => ({ date_ist, posts: 0, views: 0, reach: 0, likes: 0, saved: 0, shares: 0 }));
}

export function safeHttpsOrNull(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  return /^https?:\/\//i.test(s) ? s.slice(0, 500) : null;
}

/** Sends a non-blocking alert copy to the central mobile hub when CENTRAL_HUB_KEY is configured. */
export async function forwardAlertToCentralHub(
  centralUrl: string,
  centralKey: string,
  payload: {
    source: string;
    kind: V1AlertKind;
    title: string;
    body: string;
    url?: string | null;
    yt_url?: string | null;
    ig_url?: string | null;
    send_push?: boolean;
  },
): Promise<boolean> {
  const url = centralUrl.trim();
  const key = centralKey.trim();
  if (!url || !url.startsWith("https://") || !key || key.toLowerCase() === "disabled") return false;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": "aureon-studio-wake/v1",
      },
      body: JSON.stringify({
        source: payload.source,
        kind: payload.kind,
        title: payload.title.slice(0, 180),
        body: payload.body.slice(0, 1200),
        ...(payload.url ? { url: payload.url } : {}),
        ...(payload.yt_url ? { yt_url: payload.yt_url } : {}),
        ...(payload.ig_url ? { ig_url: payload.ig_url } : {}),
        send_push: payload.send_push !== false,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Fetches real 7-day Meta Graph API analytics + top posts for the primary IG business account. */
export async function fetchInstagramV1Analytics(params: {
  token: string;
  graphVersion: string;
  targetUsername: string;
  nowMs?: number;
}): Promise<V1AnalyticsSnapshot> {
  const nowMs = params.nowMs ?? Date.now();
  const windowDates = istWindowDates(V1_RETENTION_DAYS, nowMs);
  const windowSet = new Set(windowDates);
  const dailyMap = new Map<string, V1DailyRow>();
  for (const d of emptyV1Daily(windowDates)) dailyMap.set(d.date_ist, d);
  const empty: V1AnalyticsSnapshot = {
    fetchedAtMs: nowMs,
    graphVersion: params.graphVersion,
    username: params.targetUsername,
    igUserId: null,
    followers: null,
    mediaCount: null,
    totals: emptyV1Totals(),
    daily: Array.from(dailyMap.values()),
    topPosts: [],
    error: null,
  };

  if (!params.token.trim()) {
    return { ...empty, error: "META_ACCESS_TOKEN not configured" };
  }

  const headers = { authorization: `Bearer ${params.token.trim()}` };
  const base = `https://graph.facebook.com/${encodeURIComponent(params.graphVersion)}`;

  try {
    const accRes = await fetch(
      `${base}/me/accounts?fields=id,name,instagram_business_account{id,username,followers_count,media_count}`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    if (!accRes.ok) {
      return { ...empty, error: `Meta /me/accounts HTTP ${accRes.status}` };
    }
    const accJson = (await accRes.json()) as {
      data?: Array<{
        instagram_business_account?: {
          id?: string;
          username?: string;
          followers_count?: number;
          media_count?: number;
        };
      }>;
    };
    const want = params.targetUsername.toLowerCase();
    const matched = (accJson.data ?? [])
      .map((p) => p.instagram_business_account)
      .find((ig) => ig?.id && String(ig.username ?? "").toLowerCase() === want);
    if (!matched?.id) {
      return { ...empty, error: `Instagram account @${params.targetUsername} not found on token` };
    }

    const igUserId = String(matched.id);
    const username = String(matched.username ?? params.targetUsername);
    const followers = typeof matched.followers_count === "number" ? matched.followers_count : null;
    const mediaCount = typeof matched.media_count === "number" ? matched.media_count : null;

    // Fetch recent media within 7-day IST window (limit 25 to stay fast & light on Workers).
    const mediaRes = await fetch(
      `${base}/${encodeURIComponent(igUserId)}/media?fields=id,caption,media_type,permalink,timestamp,like_count,comments_count&limit=25`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    const topPosts: V1TopPost[] = [];
    const totals = emptyV1Totals();

    if (mediaRes.ok) {
      const mediaJson = (await mediaRes.json()) as {
        data?: Array<{
          id?: string;
          caption?: string;
          media_type?: string;
          permalink?: string;
          timestamp?: string;
          like_count?: number;
          comments_count?: number;
        }>;
      };
      const recent = (mediaJson.data ?? []).filter((m) => {
        const ts = m.timestamp ? Date.parse(m.timestamp) : NaN;
        if (!Number.isFinite(ts)) return false;
        return windowSet.has(v1IstDate(ts));
      });

      // Fetch per-media insights for up to 12 most recent posts (gentle sequential/tiny cap avoids Meta bursts).
      for (const m of recent.slice(0, 12)) {
        const postId = String(m.id ?? "");
        if (!postId) continue;
        const ts = Date.parse(m.timestamp!);
        const dateIst = v1IstDate(ts);
        const likes = typeof m.like_count === "number" ? m.like_count : 0;
        const comments = typeof m.comments_count === "number" ? m.comments_count : 0;
        let reach = 0;
        let views = 0;
        let saved = 0;
        let shares = 0;
        let totalInteractions = likes + comments;

        try {
          const insRes = await fetch(
            `${base}/${encodeURIComponent(postId)}/insights?metric=reach,saved,shares,views,total_interactions`,
            { headers, signal: AbortSignal.timeout(6_000) },
          );
          if (insRes.ok) {
            const insJson = (await insRes.json()) as {
              data?: Array<{ name?: string; values?: Array<{ value?: number }> }>;
            };
            for (const row of insJson.data ?? []) {
              const v = Number(row.values?.[0]?.value ?? 0);
              if (!Number.isFinite(v)) continue;
              if (row.name === "reach") reach = v;
              else if (row.name === "views") views = v;
              else if (row.name === "saved") saved = v;
              else if (row.name === "shares") shares = v;
              else if (row.name === "total_interactions") totalInteractions = Math.max(totalInteractions, v);
            }
          }
        } catch {
          // Best-effort per-post insights; keep likes/comments from media edge.
        }

        const day = dailyMap.get(dateIst);
        if (day) {
          day.posts += 1;
          day.views += views;
          day.reach += reach;
          day.likes += likes;
          day.saved += saved;
          day.shares += shares;
        }
        totals.posts += 1;
        totals.views += views;
        totals.reach += reach;
        totals.likes += likes;
        totals.comments += comments;
        totals.shares += shares;
        totals.saved += saved;
        totals.totalInteractions += totalInteractions;

        topPosts.push({
          id: postId,
          date_ist: dateIst,
          mediaType: String(m.media_type ?? "MEDIA"),
          caption: String(m.caption ?? "").slice(0, 140),
          url: String(m.permalink ?? ""),
          views,
          reach,
          likes,
          comments,
          shares,
          saved,
          totalInteractions,
        });
      }
    }

    // Account-level daily reach fallback if individual media returned 0 reach.
    if (totals.reach === 0) {
      try {
        const accInsRes = await fetch(
          `${base}/${encodeURIComponent(igUserId)}/insights?metric=reach&metric_type=total_value&period=day`,
          { headers, signal: AbortSignal.timeout(6_000) },
        );
        if (accInsRes.ok) {
          const j = (await accInsRes.json()) as { data?: Array<{ name?: string; total_value?: { value?: number } }> };
          const r = Number(j.data?.[0]?.total_value?.value ?? 0);
          if (Number.isFinite(r) && r > 0) totals.reach = r;
        }
      } catch {}
    }

    totals.engagementRate =
      totals.reach > 0
        ? Math.round((totals.totalInteractions / totals.reach) * 10000) / 100
        : 0;

    topPosts.sort((a, b) => (b.reach - a.reach) || (b.totalInteractions - a.totalInteractions));

    return {
      fetchedAtMs: nowMs,
      graphVersion: params.graphVersion,
      username,
      igUserId,
      followers,
      mediaCount,
      totals,
      daily: Array.from(dailyMap.values()),
      topPosts: topPosts.slice(0, 10),
      error: null,
    };
  } catch (err) {
    return { ...empty, error: err instanceof Error ? err.message : String(err) };
  }
}
