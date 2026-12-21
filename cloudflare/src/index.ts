/**
 * Cloudflare Worker entrypoint for 24/7 Instagram Reel Auto-DM + Comment Replies.
 *
 * - Scheduled Cron (`* * * * *`): polls active Reel rules cleanly within Meta & KV quotas.
 * - `GET / POST /webhook`: Meta verification + real-time HMAC-verified comment pushes.
 * - `GET /privacy`, `/terms`, `/data-deletion`: App Review compliance endpoints.
 * - `GET /api/state`, `POST /api/sync`, `POST /api/run`: Bearer-protected sync & control.
 */
import type { Env } from "../cloudflare.config";
import {
  advanceCloudPublishJobs,
  applyCloudJobUpdate,
  assignCloudRunAccount,
  buildCloudOverviewPayload,
  connectCloudIgToken,
  dispatchGithubGeneration,
  executeCloudChatTurn,
  getGDriveRunnerBundle,
  getGDriveStatus,
  getIgOAuthAvailability,
  handleCloudGDriveOAuthCallback,
  handleCloudIgOAuthCallback,
  handleMediaProxyRequest,
  handleTempMediaServe,
  handleTempMediaUpload,
  loadCloudIgStore,
  loadCloudPixiiPool,
  mutateCloudPixiiPool,
  normalizeCloudBrandProfile,
  publicIgAccountsSnapshot,
  publicPixiiPoolSnapshot,
  removeCloudIgAccount,
  resolveLatestAppVersion,
  saveGDriveConfig,
  saveIgOAuthConfig,
  selectCloudIgAccount,
  startCloudGDriveOAuth,
  startCloudIgOAuth,
  startCloudPublishJob,
  updateCloudIgBrandProfile,
  upsertCloudRuns,
  upsertCloudTimingRecords,
  type CloudEnv,
  type CloudGDriveConfig,
  type CloudPixiiPool,
  type CloudRunRecord,
  type CloudTimingRecord,
} from "./cloud-studio";
import {
  clearWorkerHistory,
  computeAdaptivePollIntervalMs,
  handleWebhookComment,
  loadWorkerLogs,
  loadWorkerState,
  runWorkerPollCycle,
  syncStateFromLocal,
  type AsinHint,
  type ReelAutoDmRule,
  type WorkerAutoDmState,
} from "./engine";

function getPollerStub(env: Env): DurableObjectStub | null {
  const ns = (env as Partial<Env>).AUTODM_POLLER;
  if (!ns) return null;
  return ns.get(ns.idFromName("global"));
}

async function resolveAutoDmAuth(
  env: Env,
  targetIgId?: string,
): Promise<{ token: string; igUserId: string; brand: string } | null> {
  const store = await loadCloudIgStore(env.AUTODM_KV, env as CloudEnv).catch(() => ({ activeIgUserId: null, accounts: [] }));
  const envBrand = (env.BRAND_HANDLE || "aureonvendor").replace(/^@+/, "");
  const envIgId = (env.META_IG_USER_ID || "").trim();
  const envToken = (env.META_ACCESS_TOKEN || "").trim();

  const cleanTarget = (targetIgId ?? "").trim();
  if (cleanTarget) {
    const matched = store.accounts.find((a) => a.igUserId === cleanTarget && a.token.trim());
    if (matched) {
      return {
        token: matched.token.trim(),
        igUserId: matched.igUserId,
        brand: matched.username.replace(/^@+/, "") || envBrand,
      };
    }
    if (store.accounts.length === 0 && envToken && (!envIgId || envIgId === cleanTarget)) {
      return { token: envToken, igUserId: envIgId || cleanTarget, brand: envBrand };
    }
    return null;
  }

  const active =
    store.accounts.find((a) => a.igUserId === store.activeIgUserId && a.token.trim()) ??
    store.accounts.find((a) => Boolean(a.token.trim()));
  if (active) {
    return {
      token: active.token.trim(),
      igUserId: active.igUserId,
      brand: active.username.replace(/^@+/, "") || envBrand,
    };
  }
  if (!envToken) return null;
  return { token: envToken, igUserId: envIgId, brand: envBrand };
}

export class AutoDmPoller {
  private memState: WorkerAutoDmState | null = null;
  private nextIntervalMs = 3_000;
  private lastUsagePct = 0;
  private lastFastPollAt: string | null = null;
  private hasPendingPublish = false;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {}

  private defaults() {
    return {
      brand: (this.env.BRAND_HANDLE || "aureonvendor").replace(/^@+/, ""),
      igUserId: this.env.META_IG_USER_ID || "",
    };
  }

  private async getState(forceReload = false, authDefaults?: { brand: string; igUserId: string }): Promise<WorkerAutoDmState> {
    const defs = authDefaults ?? this.defaults();
    if (!this.memState || forceReload || (defs.igUserId && this.memState.igUserId !== defs.igUserId)) {
      this.memState = await loadWorkerState(this.env.AUTODM_KV, defs);
    }
    return this.memState;
  }

  async alarm(): Promise<void> {
    const auth = await resolveAutoDmAuth(this.env);
    const token = auth?.token ?? "";
    const version = this.env.META_GRAPH_VERSION || "v23.0";

    const pubState = await advanceCloudPublishJobs(this.env.AUTODM_KV, this.env as CloudEnv).catch(() => ({ activeRemaining: 0 }));
    this.hasPendingPublish = pubState.activeRemaining > 0;

    const defs = auth ? { brand: auth.brand, igUserId: auth.igUserId } : this.defaults();
    const state = await this.getState(false, defs);
    if (!state.pollingEnabled || !token) {
      if (this.hasPendingPublish) {
        await this.ctx.storage.setAlarm(Date.now() + 3_000);
      }
      return;
    }

    try {
      const report = await runWorkerPollCycle({
        kv: this.env.AUTODM_KV,
        token,
        version,
        defaults: defs,
        source: "cron",
        dryRun: false,
        fastMode: true,
        stateOverride: state,
      });
      this.lastFastPollAt = new Date().toISOString();
      this.lastUsagePct = report.usage?.usagePct ?? this.lastUsagePct;
      this.nextIntervalMs = computeAdaptivePollIntervalMs(report.usage, state.lastError);
      if (report.sent > 0 || report.failed > 0) {
        console.log(
          JSON.stringify({
            event: "fast_poll",
            checkedRules: report.checkedRules,
            checkedComments: report.checkedComments,
            sent: report.sent,
            commentReplied: report.commentReplied,
            failed: report.failed,
            usagePct: this.lastUsagePct,
            nextIntervalMs: this.nextIntervalMs,
          }),
        );
      }
    } catch (err) {
      this.nextIntervalMs = computeAdaptivePollIntervalMs(undefined, err instanceof Error ? err.message : String(err));
      console.error(JSON.stringify({ event: "fast_poll_error", error: err instanceof Error ? err.message : String(err) }));
    } finally {
      const latestAuth = await resolveAutoDmAuth(this.env).catch(() => null);
      const latest = await this.getState(false, latestAuth ? { brand: latestAuth.brand, igUserId: latestAuth.igUserId } : undefined).catch(() => null);
      if (this.hasPendingPublish) {
        await this.ctx.storage.setAlarm(Date.now() + Math.min(3_000, this.nextIntervalMs));
      } else if (latest?.pollingEnabled && latestAuth?.token) {
        await this.ctx.storage.setAlarm(Date.now() + this.nextIntervalMs);
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const auth = await resolveAutoDmAuth(this.env).catch(() => null);
    const token = auth?.token ?? "";

    if (request.method === "POST" && url.pathname === "/ensure-publish") {
      this.hasPendingPublish = true;
      await this.ctx.storage.setAlarm(Date.now() + 1_800);
      return Response.json({ ok: true, scheduled: true });
    }

    if (request.method === "POST" && (url.pathname === "/sync" || url.pathname === "/ensure")) {
      const syncAuth = await resolveAutoDmAuth(this.env).catch(() => null);
      const state = await this.getState(
        url.pathname === "/sync",
        syncAuth ? { brand: syncAuth.brand, igUserId: syncAuth.igUserId } : undefined,
      );
      if (this.hasPendingPublish) {
        await this.ctx.storage.setAlarm(Date.now() + 1_500);
      } else if (!state.pollingEnabled || !token) {
        await this.ctx.storage.deleteAlarm();
      } else {
        const existingAlarm = await this.ctx.storage.getAlarm();
        if (url.pathname === "/sync" || existingAlarm === null || existingAlarm < Date.now() - 30_000) {
          await this.ctx.storage.setAlarm(Date.now() + 250);
        }
      }
      return Response.json({
        ok: true,
        pollingEnabled: state.pollingEnabled,
        nextIntervalMs: this.nextIntervalMs,
        lastUsagePct: this.lastUsagePct,
        lastFastPollAt: this.lastFastPollAt,
      });
    }

    if (request.method === "POST" && url.pathname === "/replied") {
      const body = (await request.json().catch(() => ({}))) as { commentId?: string };
      if (body.commentId && this.memState && !this.memState.recentRepliedIds.includes(body.commentId)) {
        this.memState.recentRepliedIds.push(body.commentId);
        if (this.memState.recentRepliedIds.length > 500) {
          this.memState.recentRepliedIds = this.memState.recentRepliedIds.slice(-500);
        }
      }
      return Response.json({ ok: true });
    }

    const alarmAt = await this.ctx.storage.getAlarm();
    return Response.json({
      armed: alarmAt !== null,
      alarmAt,
      intervalMs: this.nextIntervalMs,
      usagePct: this.lastUsagePct,
      lastFastPollAt: this.lastFastPollAt,
    });
  }
}

async function timingSafeStringEqual(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  if (va.length !== vb.length) return false;
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function verifyMetaSignature(rawBody: ArrayBuffer, headerSig: string | null, appSecret: string): Promise<boolean> {
  if (!headerSig || !headerSig.startsWith("sha256=")) return false;
  const hexProvided = headerSig.slice(7).trim().toLowerCase();
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, rawBody);
  const hexExpected = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return timingSafeStringEqual(hexProvided, hexExpected);
}

async function isAuthorizedAdmin(request: Request, env: Env): Promise<boolean> {
  const expected = (env.ADMIN_API_KEY ?? "").trim();
  if (!expected) return false;
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return timingSafeStringEqual(token, expected);
}

function htmlPage(title: string, bodyHtml: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;line-height:1.6;color:#111;background:#fafafa}h1{font-size:1.6rem}code{background:#eee;padding:2px 6px;border-radius:4px}</style></head><body>${bodyHtml}</body></html>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const activeAuth = await resolveAutoDmAuth(env).catch(() => null);
    const brand = activeAuth?.brand || (env.BRAND_HANDLE || "aureonvendor").replace(/^@+/, "");
    const igUserId = activeAuth?.igUserId || env.META_IG_USER_ID || "";
    const version = env.META_GRAPH_VERSION || "v23.0";

    try {
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        const poller = getPollerStub(env);
        const [state, pollerInfo] = await Promise.all([
          loadWorkerState(env.AUTODM_KV, { brand, igUserId }),
          poller
            ? poller
                .fetch("https://poller/ensure", { method: "POST" })
                .then((r) => r.json())
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        const enabledRules = Object.values(state.rules).filter((r) => r.enabled).length;
        return Response.json({
          ok: true,
          service: "aureon-autodm",
          pollingEnabled: state.pollingEnabled,
          brand: state.brand,
          activeRules: enabledRules,
          totalRules: Object.keys(state.rules).length,
          amazonDomain: state.amazonDomain,
          defaultLink: state.defaultLink,
          asinHints: state.asinHints.length,
          lastPollAt: state.lastPollAt,
          lastError: state.lastError,
          hasMetaToken: Boolean(env.META_ACCESS_TOKEN),
          hasWebhookSecret: Boolean(env.META_APP_SECRET),
          fastPoller: pollerInfo,
          endpoints: ["/webhook", "/privacy", "/terms", "/data-deletion", "/api/state", "/api/sync", "/api/run", "/api/history/clear"],
        });
      }

      // Meta App Review compliance pages
      if (request.method === "GET" && url.pathname === "/privacy") {
        return htmlPage(
          `Privacy Policy — ${brand}`,
          `<h1>Privacy Policy</h1><p>This automation service operates exclusively for the Instagram Professional account <strong>@${brand}</strong> via official Meta Graph API endpoints.</p><h2>Data We Process</h2><ul><li>Public Instagram Reel comments (comment ID, username, comment text, and timestamp) strictly to deliver the requested product link DM and public confirmation reply within Meta's 7-day Private Reply window.</li><li>Comment ID deduplication records retained temporarily (up to 8 days) so users receive at most one automated reply per comment.</li></ul><h2>Data Sharing & Retention</h2><p>No user data is sold, rented, or shared with third-party data brokers. Automated deduplication entries expire automatically after 8 days.</p><h2>Contact & Deletion Requests</h2><p>To request immediate data removal, visit <code>${url.origin}/data-deletion</code> or message <strong>@${brand}</strong> directly on Instagram.</p>`,
        );
      }

      if (request.method === "GET" && url.pathname === "/terms") {
        return htmlPage(
          `Terms of Service — ${brand}`,
          `<h1>Terms of Service</h1><p>Automated Instagram replies from <strong>@${brand}</strong> provide requested product links and information in direct response to user comments on published Reels, subject to Instagram Platform Terms and rate limits.</p>`,
        );
      }

      if (url.pathname === "/data-deletion") {
        if (request.method === "POST") {
          const code = `del-${crypto.randomUUID().slice(0, 12)}`;
          return Response.json({
            url: `${url.origin}/data-deletion?code=${code}`,
            confirmation_code: code,
          });
        }
        return htmlPage(
          `User Data Deletion — ${brand}`,
          `<h1>User Data Deletion</h1><p>Reply deduplication logs expire automatically within 8 days. To remove all cached entries immediately, DM <strong>@${brand}</strong> on Instagram or contact the page administrator.</p>`,
        );
      }

      // Direct Instagram / Meta OAuth 2.0 callback (verified via single-use KV state)
      if (request.method === "GET" && url.pathname === "/auth/instagram/callback") {
        return await handleCloudIgOAuthCallback(env.AUTODM_KV, env as CloudEnv, url.origin, url);
      }

      // Google Drive OAuth 2.0 callback (verified via single-use KV state)
      if (request.method === "GET" && url.pathname === "/auth/gdrive/callback") {
        return await handleCloudGDriveOAuthCallback(env.AUTODM_KV, env as CloudEnv, url.origin, url);
      }

      // 24/7 Edge Media Proxy & Download handler (requires Bearer admin token OR HMAC signed expiry token)
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/media/proxy") {
        return await handleMediaProxyRequest(request, env as CloudEnv, url);
      }

      // Public unguessable temporary media download endpoint for Instagram Graph API fetches
      const tempMatch = /^\/media\/temp\/([a-f0-9]{16,64})(?:\/[^/]+)?$/i.exec(url.pathname);
      if ((request.method === "GET" || request.method === "HEAD") && tempMatch) {
        return await handleTempMediaServe(request, env.AUTODM_KV, tempMatch[1]);
      }

      // Meta Webhook verification
      if (request.method === "GET" && url.pathname === "/webhook") {
        const mode = url.searchParams.get("hub.mode") ?? "";
        const token = url.searchParams.get("hub.verify_token") ?? "";
        const challenge = url.searchParams.get("hub.challenge") ?? "";
        const expectedVerify = (env.META_VERIFY_TOKEN ?? "").trim();
        if (mode === "subscribe" && expectedVerify && (await timingSafeStringEqual(token, expectedVerify))) {
          return new Response(challenge, { status: 200, headers: { "content-type": "text/plain" } });
        }
        return new Response("Forbidden", { status: 403 });
      }

      // Meta real-time Instagram `comments` Webhook event
      if (request.method === "POST" && url.pathname === "/webhook") {
        const rawBuf = await request.arrayBuffer();
        const appSecret = (env.META_APP_SECRET ?? "").trim();
        if (appSecret) {
          const sig = request.headers.get("x-hub-signature-256");
          const valid = await verifyMetaSignature(rawBuf, sig, appSecret);
          if (!valid) {
            console.error(JSON.stringify({ event: "webhook_invalid_signature" }));
            return new Response("Invalid signature", { status: 401 });
          }
        }

        const body = JSON.parse(new TextDecoder().decode(rawBuf) || "{}") as {
          object?: string;
          entry?: Array<{
            id?: string;
            changes?: Array<{
              field?: string;
              value?: {
                id?: string;
                text?: string;
                from?: { id?: string; username?: string };
                media?: { id?: string };
              };
            }>;
          }>;
        };

        if (body.object === "instagram" && Array.isArray(body.entry)) {
          ctx.waitUntil(
            (async () => {
              for (const ent of body.entry ?? []) {
                const entryIgId = typeof ent.id === "string" ? ent.id.trim() : "";
                const entryAuth = await resolveAutoDmAuth(env, entryIgId || undefined);
                if (!entryAuth?.token) {
                  if (entryIgId) {
                    console.log(JSON.stringify({ event: "webhook_ignored_unconnected_account", igUserId: entryIgId }));
                  }
                  continue;
                }
                for (const change of ent.changes ?? []) {
                  if (change.field !== "comments") continue;
                  const val = change.value;
                  const mediaId = String(val?.media?.id ?? "").trim();
                  const commentId = String(val?.id ?? "").trim();
                  if (!mediaId || !commentId) continue;
                  const entry = await handleWebhookComment({
                    kv: env.AUTODM_KV,
                    token: entryAuth.token,
                    version,
                    defaults: { brand: entryAuth.brand, igUserId: entryAuth.igUserId },
                    mediaId,
                    comment: {
                      id: commentId,
                      text: typeof val?.text === "string" ? val.text : "",
                      username: typeof val?.from?.username === "string" ? val.from.username : "",
                      fromId: typeof val?.from?.id === "string" ? val.from.id : null,
                      name: null,
                      timestamp: new Date().toISOString(),
                    },
                  });
                  if (entry) {
                    const poller = getPollerStub(env);
                    if (poller) {
                      await poller
                        .fetch("https://poller/replied", {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({ commentId }),
                        })
                        .catch(() => {});
                    }
                  }
                  console.log(
                    JSON.stringify({
                      event: "webhook_comment_handled",
                      mediaId,
                      commentId,
                      handled: Boolean(entry),
                      ok: entry?.ok ?? null,
                      commentReplyOk: entry?.commentReplyOk ?? null,
                      error: entry?.error ?? null,
                    }),
                  );
                }
              }
            })().catch((err) => {
              console.error(JSON.stringify({ event: "webhook_process_error", error: err instanceof Error ? err.message : String(err) }));
            }),
          );
        }
        return Response.json({ received: true });
      }

      // Admin APIs (require ADMIN_API_KEY Bearer auth)
      if (url.pathname.startsWith("/api/")) {
        if (!(await isAuthorizedAdmin(request, env))) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        if (request.method === "GET" && url.pathname === "/api/state") {
          const poller = getPollerStub(env);
          const [state, logs, fastPoller] = await Promise.all([
            loadWorkerState(env.AUTODM_KV, { brand, igUserId }),
            loadWorkerLogs(env.AUTODM_KV),
            poller
              ? poller
                  .fetch("https://poller/status")
                  .then((r) => r.json())
                  .catch(() => null)
              : Promise.resolve(null),
          ]);
          return Response.json({ state, logs, fastPoller });
        }

        if (request.method === "POST" && url.pathname === "/api/sync") {
          const payload = (await request.json().catch(() => ({}))) as {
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
          };
          const res = await syncStateFromLocal(env.AUTODM_KV, { brand, igUserId }, payload);
          const poller = getPollerStub(env);
          if (poller) {
            ctx.waitUntil(poller.fetch("https://poller/sync", { method: "POST" }).catch(() => {}));
          }
          console.log(
            JSON.stringify({
              event: "synced_rules",
              syncedRules: res.syncedRules,
              seededRepliedIds: res.seededRepliedIds,
              asinHints: res.state.asinHints.length,
              clearedLogs: Boolean(payload.clearLogs || payload.clearHistory),
            }),
          );
          return Response.json(res);
        }

        if (request.method === "POST" && url.pathname === "/api/history/clear") {
          const state = await clearWorkerHistory(env.AUTODM_KV, { brand, igUserId });
          const poller = getPollerStub(env);
          if (poller) {
            ctx.waitUntil(poller.fetch("https://poller/sync", { method: "POST" }).catch(() => {}));
          }
          console.log(JSON.stringify({ event: "cleared_history", totalRules: Object.keys(state.rules).length }));
          return Response.json({ ok: true, state, logs: [] });
        }

        if (request.method === "POST" && url.pathname === "/api/run") {
          const auth = await resolveAutoDmAuth(env);
          if (!auth?.token) return Response.json({ error: "META_ACCESS_TOKEN secret is not configured" }, { status: 400 });
          const body = (await request.json().catch(() => ({}))) as { dryRun?: boolean };
          const report = await runWorkerPollCycle({
            kv: env.AUTODM_KV,
            token: auth.token,
            version,
            defaults: { brand: auth.brand, igUserId: auth.igUserId },
            source: "manual",
            dryRun: body.dryRun === true,
            allRules: true,
          });
          console.log(JSON.stringify({ event: "manual_run", ...report, entriesCount: report.entries.length }));
          return Response.json({ report });
        }

        // Mobile APK <-> PC server discovery & fallback Cloudflare command bridge
        if (request.method === "POST" && url.pathname === "/api/mobile/endpoint") {
          const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
          const prev = (await env.AUTODM_KV.get<Record<string, unknown>>("mobile:endpoint", "json").catch(() => null)) ?? {};
          const next = {
            ...prev,
            tunnelUrl: typeof body.tunnelUrl === "string" || body.tunnelUrl === null ? body.tunnelUrl : prev.tunnelUrl ?? null,
            lanUrl: typeof body.lanUrl === "string" || body.lanUrl === null ? body.lanUrl : prev.lanUrl ?? null,
            lanUrls: Array.isArray(body.lanUrls) ? body.lanUrls : prev.lanUrls ?? [],
            localPort: typeof body.localPort === "number" ? body.localPort : prev.localPort ?? 4173,
            pcOnline: body.pcOnline !== false,
            igUsername: typeof body.igUsername === "string" || body.igUsername === null ? body.igUsername : prev.igUsername ?? null,
            poolAvailable: typeof body.poolAvailable === "number" ? body.poolAvailable : prev.poolAvailable ?? 0,
            poolTotal: typeof body.poolTotal === "number" ? body.poolTotal : prev.poolTotal ?? 0,
            activeJobs: typeof body.activeJobs === "number" ? body.activeJobs : prev.activeJobs ?? 0,
            appVersion: body.appVersion && typeof body.appVersion === "object" ? body.appVersion : prev.appVersion ?? null,
            snapshot: body.snapshot !== undefined ? body.snapshot : prev.snapshot ?? null,
            updatedAt: new Date().toISOString(),
          };
          await env.AUTODM_KV.put("mobile:endpoint", JSON.stringify(next));
          return Response.json({ ok: true, endpoint: next });
        }

        if (request.method === "GET" && url.pathname === "/api/mobile/status") {
          const poller = getPollerStub(env);
          const [rawEndpoint, state, logs, pollerInfo] = await Promise.all([
            env.AUTODM_KV.get<Record<string, any>>("mobile:endpoint", "json").catch(() => null),
            loadWorkerState(env.AUTODM_KV, { brand, igUserId }),
            loadWorkerLogs(env.AUTODM_KV),
            poller ? poller.fetch("https://poller/status").then((r) => r.json()).catch(() => null) : Promise.resolve(null),
          ]);
          const updatedMs = rawEndpoint?.updatedAt ? Date.parse(String(rawEndpoint.updatedAt)) : 0;
          const stale = !updatedMs || Date.now() - updatedMs > 180_000;
          const endpoint = rawEndpoint ? { ...rawEndpoint, pcOnline: Boolean(rawEndpoint.pcOnline && !stale) } : { pcOnline: false };
          return Response.json({
            endpoint,
            cloudStudioEnabled: true,
            hasGithubRunner: Boolean(((env as CloudEnv).GITHUB_TOKEN ?? "").trim()),
            health: {
              ok: true,
              pollingEnabled: state.pollingEnabled,
              activeRules: Object.values(state.rules).filter((r) => r.enabled).length,
              totalRules: Object.keys(state.rules).length,
              asinHints: state.asinHints.length,
              defaultLink: state.defaultLink,
              lastPollAt: state.lastPollAt,
              lastError: state.lastError,
              fastPoller: pollerInfo,
            },
            logs: logs.slice(-20),
          });
        }

        if (request.method === "GET" && url.pathname === "/api/mobile/overview") {
          const rawEndpoint = await env.AUTODM_KV.get<Record<string, any>>("mobile:endpoint", "json").catch(() => null);
          const updatedMs = rawEndpoint?.updatedAt ? Date.parse(String(rawEndpoint.updatedAt)) : 0;
          const stale = !updatedMs || Date.now() - updatedMs > 180_000;
          const endpoint = rawEndpoint ? { ...rawEndpoint, pcOnline: Boolean(rawEndpoint.pcOnline && !stale) } : null;
          return Response.json(await buildCloudOverviewPayload(env.AUTODM_KV, env as CloudEnv, endpoint, url.origin));
        }

        if (request.method === "POST" && url.pathname === "/api/cloud/generate") {
          const body = (await request.json().catch(() => ({}))) as {
            asins?: string[];
            country?: string;
            prompt?: string;
            galleryPrompt?: string;
            videoFormats?: string | string[];
            videoPrompt?: string;
            targetIgUserId?: string;
            targetUsername?: string;
            targetAccount?: string;
            allowCrossPost?: boolean;
          };
          const out = await dispatchGithubGeneration(env.AUTODM_KV, env as CloudEnv, {
            asins: Array.isArray(body.asins) ? body.asins : [],
            country: body.country,
            prompt: body.prompt,
            galleryPrompt: typeof body.galleryPrompt === "string" ? body.galleryPrompt : undefined,
            videoFormats:
              typeof body.videoFormats === "string"
                ? body.videoFormats
                : Array.isArray(body.videoFormats)
                  ? body.videoFormats.map(String).join(",")
                  : undefined,
            videoPrompt: typeof body.videoPrompt === "string" ? body.videoPrompt : undefined,
            targetIgUserId: typeof body.targetIgUserId === "string" ? body.targetIgUserId : undefined,
            targetUsername: typeof body.targetUsername === "string" ? body.targetUsername : typeof body.targetAccount === "string" ? body.targetAccount : undefined,
            allowCrossPost: body.allowCrossPost === true,
          });
          return Response.json(out);
        }

        if (request.method === "POST" && url.pathname === "/api/cloud/job-update") {
          const body = (await request.json().catch(() => ({}))) as Record<string, any>;
          const updated = await applyCloudJobUpdate(env.AUTODM_KV, body);
          return Response.json({ ok: Boolean(updated), job: updated });
        }

        if (request.method === "POST" && url.pathname === "/api/cloud/sync-state") {
          const body = (await request.json().catch(() => ({}))) as {
            runs?: CloudRunRecord[];
            timingRecords?: CloudTimingRecord[];
            pixiiPool?: CloudPixiiPool;
            igAccounts?: { activeIgUserId: string | null; accounts: any[] };
            appVersion?: Record<string, unknown>;
          };
          let syncedRuns = 0;
          if (Array.isArray(body.runs)) {
            const merged = await upsertCloudRuns(env.AUTODM_KV, body.runs);
            syncedRuns = merged.length;
          }
          if (Array.isArray(body.timingRecords) && body.timingRecords.length > 0) {
            await upsertCloudTimingRecords(env.AUTODM_KV, body.timingRecords);
          }
          if (body.pixiiPool && Array.isArray(body.pixiiPool.accounts)) {
            await env.AUTODM_KV.put("cloud:pixii:pool", JSON.stringify(body.pixiiPool));
          }
          if (body.igAccounts && Array.isArray(body.igAccounts.accounts)) {
            const valid = body.igAccounts.accounts.filter((a) => a && a.igUserId && a.token);
            if (valid.length > 0) {
              const existingStore = await loadCloudIgStore(env.AUTODM_KV, env as CloudEnv);
              const mergedAccounts = valid.map((a) => {
                const prev = existingStore.accounts.find((x) => x.igUserId === a.igUserId);
                return {
                  ...a,
                  brandProfile: a.brandProfile
                    ? normalizeCloudBrandProfile(a.brandProfile, a.username)
                    : prev?.brandProfile ?? normalizeCloudBrandProfile(null, a.username),
                };
              });
              await env.AUTODM_KV.put(
                "cloud:ig:accounts",
                JSON.stringify({ activeIgUserId: body.igAccounts.activeIgUserId ?? mergedAccounts[0].igUserId, accounts: mergedAccounts }),
              );
            }
          }
          if (body.appVersion && typeof body.appVersion === "object") {
            const prev = (await env.AUTODM_KV.get<Record<string, unknown>>("mobile:endpoint", "json").catch(() => null)) ?? {};
            await env.AUTODM_KV.put("mobile:endpoint", JSON.stringify({ ...prev, appVersion: body.appVersion }));
          }
          return Response.json({ ok: true, syncedRuns });
        }

        if (request.method === "GET" && url.pathname === "/api/cloud/runner-bundle") {
          const [pixiiPool, gdrive, igAccounts] = await Promise.all([
            loadCloudPixiiPool(env.AUTODM_KV),
            getGDriveRunnerBundle(env.AUTODM_KV, env as CloudEnv),
            publicIgAccountsSnapshot(env.AUTODM_KV, env as CloudEnv),
          ]);
          return Response.json({ pixiiPool, gdrive, igAccounts });
        }

        if (request.method === "GET" && url.pathname === "/api/gdrive/status") {
          return Response.json(await getGDriveStatus(env.AUTODM_KV, env as CloudEnv, url.origin));
        }

        if (request.method === "POST" && url.pathname === "/api/gdrive/config") {
          const body = (await request.json().catch(() => ({}))) as Partial<CloudGDriveConfig> & { clear?: boolean };
          const gdrive = await saveGDriveConfig(env.AUTODM_KV, env as CloudEnv, url.origin, body);
          return Response.json({ ok: true, gdrive });
        }

        if (request.method === "POST" && url.pathname === "/api/gdrive/oauth/start") {
          const body = (await request.json().catch(() => ({}))) as { returnUri?: string };
          return Response.json(await startCloudGDriveOAuth(env.AUTODM_KV, env as CloudEnv, url.origin, body.returnUri));
        }

        if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/media/proxy") {
          return await handleMediaProxyRequest(request, env as CloudEnv, url);
        }
        if (request.method === "POST" && url.pathname === "/api/media/upload") {
          return await handleTempMediaUpload(request, env.AUTODM_KV, url);
        }

        if (request.method === "POST" && url.pathname === "/api/chat") {
          const body = (await request.json().catch(() => ({}))) as { message?: string };
          const msg = String(body.message ?? "").trim();
          if (!msg) return Response.json({ error: "Empty message" }, { status: 400 });
          const ensurePublishAlarm = async () => {
            const poller = getPollerStub(env);
            if (poller) await poller.fetch("https://poller/ensure-publish", { method: "POST" }).catch(() => {});
          };
          return Response.json(await executeCloudChatTurn(env.AUTODM_KV, env as CloudEnv, msg, ensurePublishAlarm));
        }

        if (request.method === "POST" && url.pathname === "/api/chat/reset") {
          await env.AUTODM_KV.put("cloud:chat", "[]");
          return Response.json({ reset: true });
        }

        if (request.method === "POST" && url.pathname === "/api/instagram/publish") {
          const body = (await request.json().catch(() => ({}))) as Record<string, any>;
          const job = await startCloudPublishJob(env.AUTODM_KV, env as CloudEnv, body);
          const poller = getPollerStub(env);
          if (poller) {
            ctx.waitUntil(poller.fetch("https://poller/ensure-publish", { method: "POST" }).catch(() => {}));
          }
          return Response.json({ queued: true, job }, { status: 202 });
        }

        if (request.method === "GET" && url.pathname === "/api/instagram/accounts") {
          return Response.json(await publicIgAccountsSnapshot(env.AUTODM_KV, env as CloudEnv));
        }

        if (request.method === "GET" && url.pathname === "/api/instagram/bundle") {
          return Response.json(await loadCloudIgStore(env.AUTODM_KV, env as CloudEnv));
        }

        if (request.method === "GET" && url.pathname === "/api/instagram/oauth/status") {
          return Response.json(await getIgOAuthAvailability(env.AUTODM_KV, env as CloudEnv, url.origin));
        }

        if (request.method === "POST" && url.pathname === "/api/instagram/oauth/config") {
          const body = (await request.json().catch(() => ({}))) as {
            igAppId?: string;
            igAppSecret?: string;
            fbAppId?: string;
            fbAppSecret?: string;
          };
          const igOAuth = await saveIgOAuthConfig(env.AUTODM_KV, env as CloudEnv, url.origin, body);
          return Response.json({ ok: true, igOAuth });
        }

        if (request.method === "POST" && url.pathname === "/api/instagram/oauth/start") {
          const body = (await request.json().catch(() => ({}))) as {
            provider?: "instagram" | "facebook" | "auto";
            returnUri?: string;
          };
          return Response.json(await startCloudIgOAuth(env.AUTODM_KV, env as CloudEnv, url.origin, body));
        }

        if (request.method === "POST" && url.pathname === "/api/instagram/connect") {
          const body = (await request.json().catch(() => ({}))) as { token?: string; igUserId?: string };
          const res = await connectCloudIgToken(env.AUTODM_KV, env as CloudEnv, {
            token: String(body.token ?? ""),
            igUserId: body.igUserId,
          });
          const poller = getPollerStub(env);
          if (poller) ctx.waitUntil(poller.fetch("https://poller/sync", { method: "POST" }).catch(() => {}));
          return Response.json(res);
        }

        if (request.method === "POST" && url.pathname === "/api/instagram/accounts/select") {
          const body = (await request.json().catch(() => ({}))) as { igUserId?: string };
          const res = await selectCloudIgAccount(env.AUTODM_KV, env as CloudEnv, String(body.igUserId ?? ""));
          const poller = getPollerStub(env);
          if (poller) ctx.waitUntil(poller.fetch("https://poller/sync", { method: "POST" }).catch(() => {}));
          return Response.json(res);
        }

        if (request.method === "POST" && url.pathname === "/api/instagram/accounts/branding") {
          const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
          return Response.json(await updateCloudIgBrandProfile(env.AUTODM_KV, env as CloudEnv, body));
        }

        if (request.method === "POST" && url.pathname === "/api/runs/assign") {
          const body = (await request.json().catch(() => ({}))) as { runId?: string; igUserId?: string; targetAccount?: string };
          return Response.json(await assignCloudRunAccount(env.AUTODM_KV, env as CloudEnv, body));
        }

        if (request.method === "POST" && url.pathname === "/api/instagram/disconnect") {
          const body = (await request.json().catch(() => ({}))) as { igUserId?: string };
          const res = { igAccounts: await removeCloudIgAccount(env.AUTODM_KV, env as CloudEnv, body.igUserId) };
          const poller = getPollerStub(env);
          if (poller) ctx.waitUntil(poller.fetch("https://poller/sync", { method: "POST" }).catch(() => {}));
          return Response.json(res);
        }

        if (request.method === "POST" && url.pathname === "/api/accounts") {
          const body = (await request.json().catch(() => ({}))) as { bulk?: string };
          return Response.json(await mutateCloudPixiiPool(env.AUTODM_KV, "add_bulk", { text: String(body.bulk ?? "") }));
        }
        if (request.method === "POST" && url.pathname === "/api/accounts/rotate") {
          return Response.json(await mutateCloudPixiiPool(env.AUTODM_KV, "rotate"));
        }
        if (request.method === "POST" && url.pathname === "/api/accounts/delete-used") {
          return Response.json(await mutateCloudPixiiPool(env.AUTODM_KV, "remove_used"));
        }
        if (request.method === "POST" && url.pathname === "/api/accounts/delete") {
          const body = (await request.json().catch(() => ({}))) as { id?: string };
          return Response.json(await mutateCloudPixiiPool(env.AUTODM_KV, "delete", { id: String(body.id ?? "") }));
        }
        if (request.method === "POST" && url.pathname === "/api/accounts/update") {
          const body = (await request.json().catch(() => ({}))) as { id?: string; status?: string };
          const op = body.status === "used" ? "mark_used" : "mark_unused";
          return Response.json(await mutateCloudPixiiPool(env.AUTODM_KV, op, { id: String(body.id ?? "") }));
        }

        if (request.method === "GET" && url.pathname === "/api/mobile/version") {
          const ep = await env.AUTODM_KV.get<Record<string, any>>("mobile:endpoint", "json").catch(() => null);
          return Response.json(resolveLatestAppVersion(ep?.appVersion));
        }

        if (request.method === "POST" && url.pathname === "/api/bridge/request") {
          const body = (await request.json().catch(() => ({}))) as { action?: string; payload?: Record<string, unknown> };
          const action = String(body.action ?? "").trim();
          if (!action) return Response.json({ error: "Missing bridge action" }, { status: 400 });
          const id = `job_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
          const job = {
            id,
            action,
            payload: body.payload ?? {},
            status: "pending",
            createdAt: new Date().toISOString(),
          };
          const pending = (await env.AUTODM_KV.get<any[]>("mobile:bridge:pending", "json").catch(() => null)) ?? [];
          pending.push(job);
          await Promise.all([
            env.AUTODM_KV.put("mobile:bridge:pending", JSON.stringify(pending.slice(-20))),
            env.AUTODM_KV.put(`mobile:bridge:res:${id}`, JSON.stringify(job), { expirationTtl: 900 }),
          ]);
          return Response.json({ ok: true, job });
        }

        if (request.method === "GET" && url.pathname === "/api/bridge/next") {
          const pending = await env.AUTODM_KV.get<any[]>("mobile:bridge:pending", "json").catch(() => null);
          if (!Array.isArray(pending) || pending.length === 0) {
            return Response.json({ job: null });
          }
          const [job, ...rest] = pending;
          await env.AUTODM_KV.put("mobile:bridge:pending", JSON.stringify(rest));
          return Response.json({ job });
        }

        if (request.method === "POST" && url.pathname === "/api/bridge/complete") {
          const body = (await request.json().catch(() => ({}))) as {
            id?: string;
            action?: string;
            ok?: boolean;
            result?: unknown;
            error?: string;
          };
          const id = String(body.id ?? "").trim();
          if (!id) return Response.json({ error: "Missing bridge job id" }, { status: 400 });
          const done = {
            id,
            action: body.action ?? "",
            status: body.ok === false ? "error" : "done",
            result: body.result ?? null,
            error: body.error ?? null,
            finishedAt: new Date().toISOString(),
          };
          await env.AUTODM_KV.put(`mobile:bridge:res:${id}`, JSON.stringify(done), { expirationTtl: 900 });
          return Response.json({ ok: true, job: done });
        }

        if (request.method === "GET" && url.pathname === "/api/bridge/job") {
          const id = (url.searchParams.get("id") ?? "").trim();
          if (!id) return Response.json({ error: "Missing job id" }, { status: 400 });
          const job = await env.AUTODM_KV.get(`mobile:bridge:res:${id}`, "json").catch(() => null);
          if (!job) return Response.json({ error: "Job not found or expired" }, { status: 404 });
          return Response.json({ job });
        }

        return Response.json({ error: "Not found" }, { status: 404 });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ event: "fetch_error", path: url.pathname, error: msg }));
      if (url.pathname.startsWith("/api/") && (await isAuthorizedAdmin(request, env))) {
        return Response.json({ error: msg }, { status: 400 });
      }
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const auth = await resolveAutoDmAuth(env).catch(() => null);
    if (!auth?.token) {
      console.log(JSON.stringify({ event: "cron_skipped", reason: "missing_meta_token" }));
      return;
    }
    const { token, brand, igUserId } = auth;
    const version = env.META_GRAPH_VERSION || "v23.0";

    ctx.waitUntil(
      (async () => {
        const poller = getPollerStub(env);
        if (poller) {
          const pRes = await poller
            .fetch("https://poller/ensure", { method: "POST" })
            .then((r) => r.json() as Promise<{ lastFastPollAt?: string | null }>)
            .catch(() => null);
          const lastFastMs = pRes?.lastFastPollAt ? Date.parse(pRes.lastFastPollAt) : 0;
          // When Durable Object fast poller ran within the last 30s, skip duplicate cron polling to save Meta quota.
          if (lastFastMs && Date.now() - lastFastMs < 30_000) return;
        }
        const state = await loadWorkerState(env.AUTODM_KV, { brand, igUserId });
        if (!state.pollingEnabled) return;
        const report = await runWorkerPollCycle({
          kv: env.AUTODM_KV,
          token,
          version,
          defaults: { brand, igUserId },
          source: "cron",
          dryRun: false,
          allRules: false,
        });
        console.log(
          JSON.stringify({
            event: "cron_poll",
            checkedRules: report.checkedRules,
            checkedComments: report.checkedComments,
            sent: report.sent,
            commentReplied: report.commentReplied,
            failed: report.failed,
          }),
        );
      })().catch((err) => {
        console.error(JSON.stringify({ event: "cron_error", error: err instanceof Error ? err.message : String(err) }));
      }),
    );
  },
} satisfies ExportedHandler<Env>;
