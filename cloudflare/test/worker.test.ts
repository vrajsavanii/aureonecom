import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import worker, { AutoDmPoller } from "../src/index";
import { computeAdaptivePollIntervalMs } from "../src/engine";
import type { Env } from "../cloudflare.config";

class MemoryKv {
  store = new Map<string, string | ArrayBuffer>();
  metas = new Map<string, unknown>();
  puts = 0;

  async get(key: string, type?: string): Promise<any> {
    const val = this.store.get(key) ?? null;
    if (val === null) return null;
    if (type === "arrayBuffer") {
      return val instanceof ArrayBuffer ? val : new TextEncoder().encode(val).buffer;
    }
    if (type === "json") return JSON.parse(String(val));
    return val;
  }

  async getWithMetadata(key: string, opts?: { type?: string }): Promise<{ value: any; metadata: any }> {
    const value = await this.get(key, opts?.type);
    return { value, metadata: this.metas.get(key) ?? null };
  }

  async put(key: string, value: string | ArrayBuffer, opts?: { metadata?: unknown }): Promise<void> {
    this.puts += 1;
    this.store.set(key, value);
    if (opts && "metadata" in opts) {
      this.metas.set(key, opts.metadata);
    }
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
    this.metas.delete(key);
  }
}

function makeEnv(kv: MemoryKv, overrides: Partial<Env> = {}): Env {
  return {
    AUTODM_KV: kv as unknown as KVNamespace,
    BRAND_HANDLE: "aurnecom",
    META_GRAPH_VERSION: "v23.0",
    META_IG_USER_ID: "17841422567308341",
    META_ACCESS_TOKEN: "EAA_TEST_TOKEN",
    META_APP_SECRET: "app_secret_123",
    META_VERIFY_TOKEN: "verify_secret_123",
    ADMIN_API_KEY: "admin_secret_123",
    GITHUB_REPO: "vrajsavanii/aureonecom",
    GITHUB_WORKFLOW_ID: "generate.yml",
    ...overrides,
  } as Env;
}

function makeCtx(): ExecutionContext {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
    props: {},
    async flush() {
      await Promise.all(pending);
    },
  } as unknown as ExecutionContext & { flush: () => Promise<void> };
}

async function signMetaBody(bodyText: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(bodyText));
  return "sha256=" + Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("Cloudflare 24/7 Auto-DM Worker", () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = realFetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("serves Meta App Review legal pages, webhook challenge, and Bearer-protected sync", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv);

    for (const p of ["/privacy", "/terms", "/data-deletion"]) {
      const res = await worker.fetch(new Request(`https://example.workers.dev${p}`), env, makeCtx());
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("aurnecom");
    }

    const delPost = await worker.fetch(new Request("https://example.workers.dev/data-deletion", { method: "POST" }), env, makeCtx());
    expect(delPost.status).toBe(200);
    const delJson = (await delPost.json()) as { confirmation_code: string; url: string };
    expect(delJson.confirmation_code).toMatch(/^del-/);

    const badVerify = await worker.fetch(
      new Request("https://example.workers.dev/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123"),
      env,
      makeCtx(),
    );
    expect(badVerify.status).toBe(403);

    const okVerify = await worker.fetch(
      new Request("https://example.workers.dev/webhook?hub.mode=subscribe&hub.verify_token=verify_secret_123&hub.challenge=98765"),
      env,
      makeCtx(),
    );
    expect(okVerify.status).toBe(200);
    expect(await okVerify.text()).toBe("98765");

    const unauthSync = await worker.fetch(
      new Request("https://example.workers.dev/api/sync", { method: "POST", body: "{}" }),
      env,
      makeCtx(),
    );
    expect(unauthSync.status).toBe(401);

    const authSync = await worker.fetch(
      new Request("https://example.workers.dev/api/sync", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer admin_secret_123" },
        body: JSON.stringify({
          rules: {
            reel_1: {
              mediaId: "reel_1",
              link: "https://www.amazon.in/dp/B0HN1X7HLV",
              variations: ["Hi {name}, var 1 {link} Regards @{brand}", "Hey {name}, var 2 {link} Regards @{brand}"],
              commentReplyEnabled: true,
              commentReplies: ["Hi {name}, check DM!", "Sent to your inbox, {name}!"],
              keywords: [],
              enabled: true,
            },
          },
          repliedCommentIds: { c_already: "2026-11-29T05:00:00Z" },
        }),
      }),
      env,
      makeCtx(),
    );
    expect(authSync.status).toBe(200);
    const syncData = (await authSync.json()) as { syncedRules: number; seededRepliedIds: number };
    expect(syncData.syncedRules).toBe(1);
    expect(syncData.seededRepliedIds).toBe(1);
  });

  test("handles cron poll with 0 idle KV writes, alternates DM variations, posts rotated comment replies, and verifies webhook HMAC", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv);

    await worker.fetch(
      new Request("https://example.workers.dev/api/sync", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer admin_secret_123" },
        body: JSON.stringify({
          rules: {
            reel_1: {
              mediaId: "reel_1",
              link: "https://www.amazon.in/dp/B0HN1X7HLV",
              variations: [
                "Hi {name}, DM 1: {link}\nRegards\n@{brand}",
                "Hey {name}, DM 2: {link}\nRegards\n@{brand}",
              ],
              commentReplyEnabled: true,
              commentReplies: ["Hi {name}, check your DM!", "Sent to your DMs, {name}!"],
              keywords: [],
              enabled: true,
            },
          },
          repliedCommentIds: {},
        }),
      }),
      env,
      makeCtx(),
    );

    const dmsSent: Array<{ commentId: string; text: string }> = [];
    const commentsSent: Array<{ url: string; body: string }> = [];
    const nowIso = new Date().toISOString();
    let commentSet: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg_1", access_token: "PAGE_TOK", instagram_business_account: { id: "17841422567308341" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/reel_1/comments")) {
        return new Response(JSON.stringify({ data: commentSet }), { status: 200 });
      }
      if (url.includes("/igsid_alice?")) {
        return new Response(JSON.stringify({ name: "Alice Patel", username: "alice" }), { status: 200 });
      }
      if (url.includes("/igsid_bob?")) {
        return new Response(JSON.stringify({ error: { code: 230, message: "User consent required" } }), { status: 400 });
      }
      if (url.includes("/pg_1/messages")) {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        dmsSent.push({ commentId: parsed.recipient.comment_id, text: parsed.message.text });
        return new Response(JSON.stringify({ recipient_id: "r1", message_id: `m_${dmsSent.length}` }), { status: 200 });
      }
      if (url.includes("/replies")) {
        commentsSent.push({ url, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ id: `cr_${commentsSent.length}` }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    // 1. Idle cron poll must NOT write anything to KV
    const putsBeforeIdle = kv.puts;
    const idleCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    await worker.scheduled({} as ScheduledController, env, idleCtx);
    await idleCtx.flush();
    expect(kv.puts).toBe(putsBeforeIdle);

    // 2. Cron tick with new comment from Alice (uses from.name -> Alice without extra profile lookup) sends DM variation 1 + comment reply 1
    commentSet = [{ id: "cm_1", text: "Need link", username: "alice", from: { id: "igsid_alice", name: "Alice Patel" }, timestamp: nowIso }];
    const cronCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    await worker.scheduled({} as ScheduledController, env, cronCtx);
    await cronCtx.flush();

    expect(dmsSent).toEqual([
      { commentId: "cm_1", text: "Hi Alice, DM 1: https://www.amazon.in/dp/B0HN1X7HLV\nRegards\n@aurnecom" },
    ]);
    expect(commentsSent.length).toBe(1);
    expect(new URLSearchParams(commentsSent[0].body).get("message")).toBe("Hi Alice, check your DM!");

    // 3. Real-time Webhook for Bob rejects forged HMAC and accepts valid HMAC -> sends DM variation 2 + comment reply 2
    const hookPayload = JSON.stringify({
      object: "instagram",
      entry: [
        {
          changes: [
            {
              field: "comments",
              value: { id: "cm_2", text: "Price?", from: { id: "igsid_bob", username: "bob_in" }, media: { id: "reel_1" } },
            },
          ],
        },
      ],
    });

    const badHook = await worker.fetch(
      new Request("https://example.workers.dev/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" },
        body: hookPayload,
      }),
      env,
      makeCtx(),
    );
    expect(badHook.status).toBe(401);

    const validSig = await signMetaBody(hookPayload, "app_secret_123");
    const hookCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    const okHook = await worker.fetch(
      new Request("https://example.workers.dev/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": validSig },
        body: hookPayload,
      }),
      env,
      hookCtx,
    );
    expect(okHook.status).toBe(200);
    await hookCtx.flush();

    expect(dmsSent[1]).toEqual({
      commentId: "cm_2",
      text: "Hey @bob_in, DM 2: https://www.amazon.in/dp/B0HN1X7HLV\nRegards\n@aurnecom",
    });
    expect(new URLSearchParams(commentsSent[1].body).get("message")).toBe("Sent to your DMs, @bob_in!");

    // 4. Subsequent cron poll with both cm_1 and cm_2 present must NOT duplicate either
    commentSet = [
      { id: "cm_1", text: "Need link", username: "alice", from: { id: "igsid_alice" }, timestamp: nowIso },
      { id: "cm_2", text: "Price?", username: "bob_in", from: { id: "igsid_bob" }, timestamp: nowIso },
    ];
    const putsBeforeDedupe = kv.puts;
    const dedupeCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    await worker.scheduled({} as ScheduledController, env, dedupeCtx);
    await dedupeCtx.flush();
    expect(dmsSent.length).toBe(2);
    expect(kv.puts).toBe(putsBeforeDedupe);
  });

  test("auto-discovers unconfigured new Reels via bundled feed and webhook, defaulting to ASIN links", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv);

    await worker.fetch(
      new Request("https://example.workers.dev/api/sync", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer admin_secret_123" },
        body: JSON.stringify({
          amazonDomain: "amazon.in",
          asinHints: [
            {
              asin: "B0HRX27M59",
              link: "https://www.amazon.in/dp/B0HRX27M59",
              title: "AUREON Garlic Peeler Tool",
              tokens: ["garlic", "peeler", "clove", "remover"],
            },
          ],
          deletedRuleIds: ["reel_deleted"],
          rules: {
            reel_no_link: {
              mediaId: "reel_no_link",
              asin: "B0HSJPVDPQ",
              enabled: true,
            },
          },
        }),
      }),
      env,
      makeCtx(),
    );

    const stateRes = await worker.fetch(
      new Request("https://example.workers.dev/api/state", { headers: { authorization: "Bearer admin_secret_123" } }),
      env,
      makeCtx(),
    );
    const stateJson = (await stateRes.json()) as { state: any };
    expect(stateJson.state.rules.reel_no_link.link).toBe("https://www.amazon.in/dp/B0HSJPVDPQ");

    const dmsSent: Array<{ commentId: string; text: string }> = [];
    const repliesSent: string[] = [];
    const nowIso = new Date().toISOString();

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg_1", access_token: "PAGE_TOK", instagram_business_account: { id: "17841422567308341" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/17841422567308341/media")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "reel_brand_new_1",
                media_product_type: "REELS",
                permalink: "https://www.instagram.com/reel/new1/",
                caption: "Peel garlic in seconds with our manual garlic peeler remover!",
                comments: {
                  data: [{ id: "cm_new_1", text: "link", username: "buyer1", timestamp: nowIso }],
                },
              },
              {
                id: "reel_deleted",
                media_product_type: "REELS",
                caption: "Manual garlic peeler remover",
                comments: {
                  data: [{ id: "cm_del_1", text: "link", username: "buyer2", timestamp: nowIso }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/reel_no_link/comments")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes("/reel_webhook_new?")) {
        return new Response(
          JSON.stringify({
            id: "reel_webhook_new",
            media_product_type: "REELS",
            permalink: "https://www.instagram.com/reel/hooknew/",
            caption: "Grab ASIN B0HMDCLDBB on Amazon!",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/pg_1/messages")) {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        dmsSent.push({ commentId: parsed.recipient.comment_id, text: parsed.message.text });
        return new Response(JSON.stringify({ recipient_id: "r1", message_id: `m_${dmsSent.length}` }), { status: 200 });
      }
      if (url.includes("/replies")) {
        repliesSent.push(url);
        return new Response(JSON.stringify({ id: `cr_${repliesSent.length}` }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    // 1. Cron bundled media fetch auto-discovers reel_brand_new_1 via asinHints and replies, while skipping deleted reel_deleted
    const cronCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    await worker.scheduled({} as ScheduledController, env, cronCtx);
    await cronCtx.flush();

    expect(dmsSent.length).toBe(1);
    expect(dmsSent[0].commentId).toBe("cm_new_1");
    expect(dmsSent[0].text).toContain("https://www.amazon.in/dp/B0HRX27M59");
    expect(repliesSent.length).toBe(1);

    // 2. Real-time webhook for an unseen Reel discovers ASIN B0HMDCLDBB from caption and replies immediately
    const hookPayload = JSON.stringify({
      object: "instagram",
      entry: [
        {
          changes: [
            {
              field: "comments",
              value: { id: "cm_hook_1", text: "want", from: { id: "u_1", username: "shopper" }, media: { id: "reel_webhook_new" } },
            },
          ],
        },
      ],
    });
    const sig = await signMetaBody(hookPayload, "app_secret_123");
    const hookCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    const hookRes = await worker.fetch(
      new Request("https://example.workers.dev/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": sig },
        body: hookPayload,
      }),
      env,
      hookCtx,
    );
    expect(hookRes.status).toBe(200);
    await hookCtx.flush();

    expect(dmsSent.length).toBe(2);
    expect(dmsSent[1].commentId).toBe("cm_hook_1");
    expect(dmsSent[1].text).toContain("https://www.amazon.in/dp/B0HMDCLDBB");
    expect(repliesSent.length).toBe(2);
  });

  test("auto-enables Auto-DM & comment reply for every newly uploaded Reel without ASIN, handles already-replied race, and clears history", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv);
    const dmsSent: Array<{ commentId: string; text: string }> = [];
    const repliesSent: string[] = [];
    const nowIso = new Date().toISOString();
    let simulateRace = false;

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg_1", access_token: "PAGE_TOK", instagram_business_account: { id: "17841422567308341" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/17841422567308341/media")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "reel_generic_new",
                media_product_type: "REELS",
                media_type: "VIDEO",
                permalink: "https://www.instagram.com/reel/generic/",
                caption: "New product drop! Comment below for info",
                comments: {
                  data: [
                    { id: "cm_gen_1", text: "Price please", username: "curious", timestamp: nowIso },
                    { id: "cm_race_1", text: "Details", username: "racer", timestamp: nowIso },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/pg_1/messages")) {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        if (simulateRace && parsed.recipient.comment_id === "cm_race_1") {
          return new Response(
            JSON.stringify({ error: { code: -1, error_subcode: 2534023, message: "(#-1) The comment you are trying to reply to, already has a reply." } }),
            { status: 400 },
          );
        }
        dmsSent.push({ commentId: parsed.recipient.comment_id, text: parsed.message.text });
        return new Response(JSON.stringify({ recipient_id: "r1", message_id: `m_${dmsSent.length}` }), { status: 200 });
      }
      if (url.includes("/replies")) {
        repliesSent.push(url);
        return new Response(JSON.stringify({ id: `cr_${repliesSent.length}` }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    simulateRace = true;
    const cronCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    await worker.scheduled({} as ScheduledController, env, cronCtx);
    await cronCtx.flush();

    expect(dmsSent.length).toBe(1);
    expect(dmsSent[0].commentId).toBe("cm_gen_1");
    expect(dmsSent[0].text).toContain("thanks for commenting");
    expect(repliesSent.length).toBe(1);

    const stateAfter = await (await worker.fetch(
      new Request("https://example.workers.dev/api/state", { headers: { authorization: "Bearer admin_secret_123" } }),
      env,
      makeCtx(),
    )).json() as { state: any; logs: any[] };
    expect(stateAfter.state.rules.reel_generic_new?.enabled).toBe(true);
    expect(stateAfter.state.rules.reel_generic_new?.lastError).toBe(null);
    expect(stateAfter.logs.length).toBe(1);
    expect(stateAfter.logs[0].ok).toBe(true);
    expect(await kv.get("replied:cm_race_1")).not.toBeNull();

    const clearRes = await worker.fetch(
      new Request("https://example.workers.dev/api/history/clear", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123" },
      }),
      env,
      makeCtx(),
    );
    expect(clearRes.status).toBe(200);
    const cleared = await (await worker.fetch(
      new Request("https://example.workers.dev/api/state", { headers: { authorization: "Bearer admin_secret_123" } }),
      env,
      makeCtx(),
    )).json() as { state: any; logs: any[] };
    expect(cleared.logs).toEqual([]);
    expect(cleared.state.rules.reel_generic_new.sentCount).toBe(0);
    expect(cleared.state.rules.reel_generic_new.enabled).toBe(true);
  });

  test("caches pageAuth in KV (self-healing on #190), skips failing profile lookups, adapts interval safely, and runs DO fast alarm", async () => {
    expect(computeAdaptivePollIntervalMs({ usagePct: 5, regainMinutes: 0 })).toBe(3_000);
    expect(computeAdaptivePollIntervalMs({ usagePct: 30, regainMinutes: 0 })).toBe(6_000);
    expect(computeAdaptivePollIntervalMs({ usagePct: 50, regainMinutes: 0 })).toBe(12_000);
    expect(computeAdaptivePollIntervalMs({ usagePct: 75, regainMinutes: 0 })).toBe(22_000);
    expect(computeAdaptivePollIntervalMs({ usagePct: 92, regainMinutes: 0 })).toBe(45_000);
    expect(computeAdaptivePollIntervalMs({ usagePct: 100, regainMinutes: 4 })).toBe(240_000);
    expect(computeAdaptivePollIntervalMs(undefined, "Instagram: Application request limit reached (4)")).toBe(60_000);

    const kv = new MemoryKv();
    await kv.put("autodm:page_auth", JSON.stringify({ pageId: "pg_stale", pageToken: "OLD_TOK", cachedAt: Date.now() }));
    let accountsCalls = 0;
    let profileCalls = 0;
    const dmPayloads: Array<{ pageId: string; commentId: string }> = [];
    const nowIso = new Date().toISOString();

    let nextAlarmAt: number | null = null;
    const mockState = {
      storage: {
        getAlarm: async () => nextAlarmAt,
        setAlarm: async (ts: number) => {
          nextAlarmAt = ts;
        },
        deleteAlarm: async () => {
          nextAlarmAt = null;
        },
      },
    } as unknown as DurableObjectState;

    const env = makeEnv(kv, { META_IG_USER_ID: "17841422999999999" });
    await worker.fetch(
      new Request("https://example.workers.dev/api/sync", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({
          pollingEnabled: true,
          rules: { reel_fast: { mediaId: "reel_fast", asin: "B0HSJPVDPQ", enabled: true } },
        }),
      }),
      env,
      makeCtx(),
    );

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("me/accounts")) {
        accountsCalls += 1;
        return new Response(
          JSON.stringify({ data: [{ id: "pg_fresh", access_token: "NEW_TOK", instagram_business_account: { id: "17841422999999999" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/igsid_")) {
        profileCalls += 1;
        return new Response(JSON.stringify({ error: { code: 230, message: "consent required" } }), { status: 403 });
      }
      if (url.includes("/17841422999999999/media")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "reel_fast",
                media_product_type: "REELS",
                comments: { data: [{ id: "cm_fast_1", text: "link", username: "fastbuyer", from: { id: "igsid_fast" }, timestamp: nowIso }] },
              },
            ],
          }),
          {
            status: 200,
            headers: { "x-business-use-case-usage": JSON.stringify({ "1": [{ type: "instagram", call_count: 8 }] }) },
          },
        );
      }
      if (url.includes("/pg_stale/messages")) {
        return new Response(JSON.stringify({ error: { code: 190, message: "Invalid OAuth access token" } }), { status: 400 });
      }
      if (url.includes("/pg_fresh/messages")) {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        dmPayloads.push({ pageId: "pg_fresh", commentId: parsed.recipient.comment_id });
        return new Response(JSON.stringify({ recipient_id: "r1", message_id: "m_fast" }), { status: 200 });
      }
      if (url.includes("/replies")) {
        return new Response(JSON.stringify({ id: "cr_fast" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const poller = new AutoDmPoller(mockState, env);
    await poller.fetch(new Request("https://poller/ensure", { method: "POST" }));
    expect(nextAlarmAt).not.toBeNull();

    // First alarm catches stale pg_stale -> refreshes me/accounts once -> succeeds via pg_fresh without touching profile lookup
    await poller.alarm();
    expect(accountsCalls).toBe(1);
    expect(profileCalls).toBe(0);
    expect(dmPayloads).toEqual([{ pageId: "pg_fresh", commentId: "cm_fast_1" }]);

    // Second idle alarm writes 0 KV entries and keeps polling at 3s cadence
    const putsAfterReply = kv.puts;
    await poller.alarm();
    expect(kv.puts).toBe(putsAfterReply);
    const st = (await (await poller.fetch(new Request("https://poller/status"))).json()) as { intervalMs: number; armed: boolean };
    expect(st.armed).toBe(true);
    expect(st.intervalMs).toBe(3_000);
  });

  test("registers PC mobile endpoints and routes mobile bridge commands via KV", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv);

    const epRes = await worker.fetch(
      new Request("https://example.workers.dev/api/mobile/endpoint", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({
          tunnelUrl: "https://demo-pc.trycloudflare.com",
          lanUrl: "http://192.168.1.14:4173",
          pcOnline: true,
          poolAvailable: 5,
          poolTotal: 15,
          appVersion: { versionCode: 2, versionName: "2.0" },
        }),
      }),
      env,
      makeCtx(),
    );
    expect(epRes.status).toBe(200);

    // Stale stored versionCode never downgrades newer bundled Worker appVersion
    const verJson = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/mobile/version", { headers: { authorization: "Bearer admin_secret_123" } }),
        env,
        makeCtx(),
      )
    ).json()) as { versionCode: number; versionName: string };
    expect(verJson.versionCode).toBe(8);
    expect(verJson.versionName).toBe("3.5");

    // Newer stored versionCode overrides bundled version cleanly
    await worker.fetch(
      new Request("https://example.workers.dev/api/mobile/endpoint", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ appVersion: { versionCode: 99, versionName: "9.9" } }),
      }),
      env,
      makeCtx(),
    );
    const newerVer = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/mobile/version", { headers: { authorization: "Bearer admin_secret_123" } }),
        env,
        makeCtx(),
      )
    ).json()) as { versionCode: number; versionName: string };
    expect(newerVer.versionCode).toBe(99);
    expect(newerVer.versionName).toBe("9.9");

    const statusJson = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/mobile/status", { headers: { authorization: "Bearer admin_secret_123" } }),
        env,
        makeCtx(),
      )
    ).json()) as { endpoint: any; health: any };
    expect(statusJson.endpoint.pcOnline).toBe(true);
    expect(statusJson.endpoint.tunnelUrl).toBe("https://demo-pc.trycloudflare.com");
    expect(statusJson.endpoint.lanUrl).toBe("http://192.168.1.14:4173");

    const reqRes = await worker.fetch(
      new Request("https://example.workers.dev/api/bridge/request", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ action: "generate", payload: { asins: ["B0HS9XKTQT"] } }),
      }),
      env,
      makeCtx(),
    );
    expect(reqRes.status).toBe(200);
    const reqJson = (await reqRes.json()) as { job: { id: string } };
    expect(reqJson.job.id).toMatch(/^job_/);

    const nextJson = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/bridge/next", { headers: { authorization: "Bearer admin_secret_123" } }),
        env,
        makeCtx(),
      )
    ).json()) as { job: { id: string; action: string } };
    expect(nextJson.job.id).toBe(reqJson.job.id);
    expect(nextJson.job.action).toBe("generate");

    await worker.fetch(
      new Request("https://example.workers.dev/api/bridge/complete", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ id: reqJson.job.id, action: "generate", ok: true, result: { queued: 1 } }),
      }),
      env,
      makeCtx(),
    );

    const jobJson = (await (
      await worker.fetch(
        new Request(`https://example.workers.dev/api/bridge/job?id=${reqJson.job.id}`, {
          headers: { authorization: "Bearer admin_secret_123" },
        }),
        env,
        makeCtx(),
      )
    ).json()) as { job: { status: string; result: { queued: number } } };
    expect(jobJson.job.status).toBe("done");
    expect(jobJson.job.result.queued).toBe(1);
  });

  test("powers Zero-PC Cloud Studio: dispatches GitHub Actions, runs Chat, and finishes async IG Reel publish via DO", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, { GITHUB_TOKEN: "ghp_mock_secret" } as any);

    const ghDispatches: any[] = [];
    const igPublished: string[] = [];

    globalThis.fetch = (async (input, init) => {
      const u = String(input);
      if (u.includes("api.github.com/repos/") && u.includes("/dispatches")) {
        ghDispatches.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(null, { status: 204 });
      }
      if (u.includes("graph.facebook.com") && u.includes("/media_publish")) {
        igPublished.push(u);
        return new Response(JSON.stringify({ id: "pub_reel_cloud_1" }), { status: 200 });
      }
      if (u.includes("graph.facebook.com") && u.includes("/media")) {
        return new Response(JSON.stringify({ id: "cont_reel_1" }), { status: 200 });
      }
      if (u.includes("status_code")) {
        return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
      }
      if (u.includes("fields=permalink")) {
        return new Response(JSON.stringify({ permalink: "https://instagram.com/reel/cloud1/" }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;

    // 1. Seed a synced Cloud run + Pixii pool
    const syncRes = await worker.fetch(
      new Request("https://example.workers.dev/api/cloud/sync-state", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({
          runs: [
            {
              id: "B0CLOUDA01/20261203-100000",
              asin: "B0CLOUDA01",
              generationId: "20261203-100000",
              item: "Cloud Garlic Tool",
              savedAt: "2026-12-03T10:00:00.000Z",
              carousels: [{ name: "carousels/01.jpg", label: "01.jpg", url: "https://files.catbox.moe/abc.jpg", size: 1000, kind: "image" }],
              reels: [{ name: "reels/reel1.mp4", label: "reel1.mp4", url: "https://files.catbox.moe/reel1.mp4", size: 2000, kind: "video" }],
              published: [],
            },
          ],
          pixiiPool: {
            rotateAfterNewGeneration: true,
            cursor: 0,
            accounts: [{ id: "px1", label: "c1", email: "c1@example.com", enabled: true, status: "ready", generations: 0, lastUsedAt: null, lastError: null, sessionExists: true }],
          },
        }),
      }),
      env,
      makeCtx(),
    );
    expect(syncRes.status).toBe(200);

    // 2. Dispatch GitHub Actions generation from phone API
    const genRes = await worker.fetch(
      new Request("https://example.workers.dev/api/cloud/generate", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ asins: ["B0CLOUDA02"], country: "IN" }),
      }),
      env,
      makeCtx(),
    );
    expect(genRes.status).toBe(200);
    expect(ghDispatches.length).toBe(1);
    expect(ghDispatches[0].inputs.asins).toBe("B0CLOUDA02");

    // 3. Publish Reel via Cloud Worker -> finishes in DO alarm -> updates published & Auto-DM
    const pubRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/publish", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ runId: "B0CLOUDA01/20261203-100000", asin: "B0CLOUDA01", mode: "reel", autoCaption: true }),
      }),
      env,
      makeCtx(),
    );
    expect(pubRes.status).toBe(202);

    const alarms: Array<number | null> = [];
    const doState = {
      storage: {
        getAlarm: async () => null,
        setAlarm: async (ts: number) => {
          alarms.push(ts);
        },
        deleteAlarm: async () => {},
      },
    } as unknown as DurableObjectState;
    const poller = new AutoDmPoller(doState, env);
    await poller.alarm();

    expect(igPublished.length).toBe(1);
    const ov = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/mobile/overview", { headers: { authorization: "Bearer admin_secret_123" } }),
        env,
        makeCtx(),
      )
    ).json()) as any;
    expect(ov.cloudStudioEnabled).toBe(true);
    expect(ov.runs[0].published.length).toBe(1);
    expect(ov.runs[0].published[0].permalink).toBe("https://instagram.com/reel/cloud1/");

    // 4. Cloud Chat handles status & ASIN commands directly
    const chatRes = await worker.fetch(
      new Request("https://example.workers.dev/api/chat", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ message: "Generate B0CLOUDA03" }),
      }),
      env,
      makeCtx(),
    );
    expect(chatRes.status).toBe(200);
    expect(ghDispatches.length).toBe(2);
  });

  test("supports direct Login with Instagram & Meta Facebook OAuth with single-use state and 60-day token upgrade", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, { META_APP_ID: "fb_app_123", META_APP_SECRET: "fb_secret_123" } as any);

    globalThis.fetch = (async (input) => {
      const u = String(input);
      if (u === "https://api.instagram.com/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "IG_SHORT_1", user_id: "998877" }), { status: 200 });
      }
      if (u.startsWith("https://graph.instagram.com/access_token")) {
        return new Response(JSON.stringify({ access_token: "IG_LONG_60D_TOKEN", expires_in: 5184000 }), { status: 200 });
      }
      if (u.startsWith("https://graph.instagram.com/") && u.includes("/me?")) {
        return new Response(JSON.stringify({ user_id: "998877", username: "oauth_creator" }), { status: 200 });
      }
      if (u.startsWith("https://graph.facebook.com/") && u.includes("/oauth/access_token") && u.includes("fb_exchange_token")) {
        return new Response(JSON.stringify({ access_token: "EAA_LONG_60D_TOKEN", expires_in: 5184000 }), { status: 200 });
      }
      if (u.startsWith("https://graph.facebook.com/") && u.includes("/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "EAA_SHORT_1" }), { status: 200 });
      }
      if (u.startsWith("https://graph.facebook.com/") && u.includes("me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "pg_1", instagram_business_account: { id: "17840000999", username: "fb_linked_brand" } }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;

    // 1. Configure Instagram Login App ID/Secret via protected endpoint
    const cfgRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/oauth/config", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ igAppId: "ig_app_999", igAppSecret: "ig_sec_999" }),
      }),
      env,
      makeCtx(),
    );
    expect(cfgRes.status).toBe(200);
    const cfgJson = (await cfgRes.json()) as { ok: boolean; igOAuth: { instagramReady: boolean; facebookReady: boolean } };
    expect(cfgJson.igOAuth.instagramReady).toBe(true);
    expect(cfgJson.igOAuth.facebookReady).toBe(true);

    // 2. Start Instagram direct OAuth
    const startIgRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/oauth/start", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ provider: "instagram" }),
      }),
      env,
      makeCtx(),
    );
    expect(startIgRes.status).toBe(200);
    const startIg = (await startIgRes.json()) as { authorizeUrl: string; redirectUri: string };
    expect(startIg.authorizeUrl).toContain("https://api.instagram.com/oauth/authorize");
    expect(startIg.authorizeUrl).toContain("instagram_business_content_publish");
    expect(startIg.redirectUri).toBe("https://example.workers.dev/auth/instagram/callback");

    const igState = new URL(startIg.authorizeUrl).searchParams.get("state")!;
    const cbIg = await worker.fetch(
      new Request(`https://example.workers.dev/auth/instagram/callback?code=ig_code_1&state=${igState}`),
      env,
      makeCtx(),
    );
    expect(cbIg.status).toBe(200);
    const cbHtml = await cbIg.text();
    expect(cbHtml).toContain("Connected @oauth_creator");
    expect(cbHtml).toContain("aureonstudio://ig-auth?ok=1");
    expect(cbHtml).toContain("username=oauth_creator");

    // State replay must be rejected
    const replayCb = await worker.fetch(
      new Request(`https://example.workers.dev/auth/instagram/callback?code=ig_code_1&state=${igState}`),
      env,
      makeCtx(),
    );
    expect(replayCb.status).toBe(400);

    // 3. Start Facebook/Meta Login OAuth for linked IG Business account
    const startFbRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/oauth/start", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ provider: "facebook" }),
      }),
      env,
      makeCtx(),
    );
    expect(startFbRes.status).toBe(200);
    const startFb = (await startFbRes.json()) as { authorizeUrl: string };
    expect(startFb.authorizeUrl).toContain("https://www.facebook.com/v23.0/dialog/oauth");
    const fbState = new URL(startFb.authorizeUrl).searchParams.get("state")!;

    const cbFb = await worker.fetch(
      new Request(`https://example.workers.dev/auth/instagram/callback?code=fb_code_1&state=${fbState}`),
      env,
      makeCtx(),
    );
    expect(cbFb.status).toBe(200);
    expect(await cbFb.text()).toContain("Connected @fb_linked_brand");

    // Both accounts should now appear in public bundle
    const listRes = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/instagram/accounts", { headers: { authorization: "Bearer admin_secret_123" } }),
        env,
        makeCtx(),
      )
    ).json()) as { accounts: Array<{ username: string }> };
    expect(listRes.accounts.map((a) => a.username)).toEqual(["aurnecom", "oauth_creator", "fb_linked_brand"]);
  });

  test("tracks previous generation timings, configures Google Drive storage, and serves signed 24/7 media proxy links", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, { GITHUB_TOKEN: "" } as any);

    globalThis.fetch = (async (input, init) => {
      const u = String(input);
      if (u.startsWith("https://files.catbox.moe/sample_proxy.mp4")) {
        expect(init?.headers && new Headers(init.headers as HeadersInit).get("range")).toBe("bytes=0-3");
        return new Response("MP4!", {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": "4",
            "content-range": "bytes 0-3/100",
            "accept-ranges": "bytes",
          },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    // 1. Seed 2 historical timing records and 1 Google Drive Apps Script URL
    const syncRes = await worker.fetch(
      new Request("https://example.workers.dev/api/cloud/sync-state", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({
          timingRecords: [
            {
              jobId: "gh_prev_1",
              asin: "B0PREV0001",
              mode: "cloud",
              startedAt: "2026-12-03T10:00:00.000Z",
              finishedAt: "2026-12-03T10:04:00.000Z",
              durationMs: 240_000,
            },
            {
              jobId: "gh_prev_2",
              asin: "B0PREV0002",
              mode: "cloud",
              startedAt: "2026-12-03T11:00:00.000Z",
              finishedAt: "2026-12-03T11:05:00.000Z",
              durationMs: 300_000,
            },
          ],
          runs: [
            {
              id: "B0PREV0001/r1",
              asin: "B0PREV0001",
              generationId: "r1",
              item: "Sample Item",
              savedAt: "2026-12-03T10:04:00.000Z",
              carousels: [],
              reels: [
                {
                  name: "reels/01-reel.mp4",
                  label: "01-reel.mp4",
                  url: "https://files.catbox.moe/sample_proxy.mp4",
                  size: 100,
                  kind: "video",
                  driveViewUrl: "https://drive.google.com/file/d/drive_1/view",
                },
              ],
              published: [],
            },
          ],
        }),
      }),
      env,
      makeCtx(),
    );
    expect(syncRes.status).toBe(200);

    const gdCfgRes = await worker.fetch(
      new Request("https://example.workers.dev/api/gdrive/config", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ scriptUrl: "https://script.google.com/macros/s/demo/exec", folderId: "fld_123" }),
      }),
      env,
      makeCtx(),
    );
    expect(gdCfgRes.status).toBe(200);
    const gdCfg = (await gdCfgRes.json()) as { gdrive: { connected: boolean; mode: string } };
    expect(gdCfg.gdrive.connected).toBe(true);
    expect(gdCfg.gdrive.mode).toBe("apps_script");

    // 2. Runner bundle must include gdrive settings cleanly
    const bundle = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/cloud/runner-bundle", {
          headers: { authorization: "Bearer admin_secret_123" },
        }),
        env,
        makeCtx(),
      )
    ).json()) as { gdrive?: { scriptUrl?: string; folderId?: string } };
    expect(bundle.gdrive?.scriptUrl).toBe("https://script.google.com/macros/s/demo/exec");
    expect(bundle.gdrive?.folderId).toBe("fld_123");

    // 3. Mobile overview returns real average timing stats + signed proxyUrl / downloadUrl
    const ov = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/mobile/overview", {
          headers: { authorization: "Bearer admin_secret_123" },
        }),
        env,
        makeCtx(),
      )
    ).json()) as {
      timingStats: { sampleCount: number; cloudSampleCount: number; cloudAvgMs: number };
      runs: Array<{ reels: Array<{ proxyUrl?: string; downloadUrl?: string; driveViewUrl?: string }> }>;
    };
    expect(ov.timingStats.sampleCount).toBe(2);
    expect(ov.timingStats.cloudSampleCount).toBe(2);
    expect(ov.timingStats.cloudAvgMs).toBe(270_000);

    const dlUrl = ov.runs[0].reels[0].downloadUrl!;
    expect(dlUrl).toContain("/media/proxy?");
    expect(dlUrl).toContain("sig=");

    // 4. Signed media proxy streams Range bytes with attachment header without Bearer
    const proxyRes = await worker.fetch(
      new Request(dlUrl, { headers: { range: "bytes=0-3" } }),
      env,
      makeCtx(),
    );
    expect(proxyRes.status).toBe(206);
    expect(proxyRes.headers.get("content-disposition")).toContain("attachment");
    expect(await proxyRes.text()).toBe("MP4!");

    // 5. Disallowed internal hosts are rejected (SSRF guard)
    const ssrfRes = await worker.fetch(
      new Request("https://example.workers.dev/api/media/proxy?u=http://127.0.0.1/secret", {
        headers: { authorization: "Bearer admin_secret_123" },
      }),
      env,
      makeCtx(),
    );
    expect(ssrfRes.status).toBe(400);
  });

  test("never hijacks newly dispatched Cloud jobs with stale failed GitHub runs and clears stale errors on running update", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, { GITHUB_TOKEN: "ghp_mock_secret" } as any);

    globalThis.fetch = (async (input) => {
      const u = String(input);
      if (u.includes("/dispatches")) {
        return new Response(null, { status: 204 });
      }
      if (u.includes("/actions/workflows/") && u.includes("/runs")) {
        // GitHub API initially returns only a 5-hour-old failed run while the new run is still registering
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 99901,
                status: "completed",
                conclusion: "failure",
                created_at: new Date(Date.now() - 5 * 3600_000).toISOString(),
                html_url: "https://github.com/vrajsavanii/aureonecom/actions/runs/99901",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const gen = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/cloud/generate", {
          method: "POST",
          headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
          body: JSON.stringify({ asins: ["B0GUARD123"], country: "IN" }),
        }),
        env,
        makeCtx(),
      )
    ).json()) as { enqueued: Array<{ id: string }> };
    const jobId = gen.enqueued[0].id;

    // Overview right after dispatch must NOT mark the new job as failed from the 5h-old run
    const ov1 = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/mobile/overview", {
          headers: { authorization: "Bearer admin_secret_123" },
        }),
        env,
        makeCtx(),
      )
    ).json()) as { snapshot: { jobs: Array<{ id: string; phase: string; error: string | null; finishedAt: string | null }> } };
    const j1 = ov1.snapshot.jobs.find((j) => j.id === jobId)!;
    expect(j1.phase).toBe("running");
    expect(j1.error).toBeNull();
    expect(j1.finishedAt).toBeNull();

    // Even if a transient error was recorded earlier, an incoming phase:"running" update clears stale error & finishedAt
    await worker.fetch(
      new Request("https://example.workers.dev/api/cloud/job-update", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ jobId, phase: "error", error: "Temporary glitch", finishedAt: new Date().toISOString() }),
      }),
      env,
      makeCtx(),
    );
    const updRes = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/cloud/job-update", {
          method: "POST",
          headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
          body: JSON.stringify({ jobId, phase: "running", note: "Generating Carousel Images" }),
        }),
        env,
        makeCtx(),
      )
    ).json()) as { job: { phase: string; error: string | null; finishedAt: string | null } };
    expect(updRes.job.phase).toBe("running");
    expect(updRes.job.error).toBeNull();
    expect(updRes.job.finishedAt).toBeNull();
  });

  test("manages per-page Brand Profiles, 1-product-1-page enforcement, and isolates primary Auto-DM state", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, {
      GITHUB_TOKEN: "ghp_mock_secret",
      META_IG_USER_ID: "17841422567308341",
    } as any);
    let dispatchedInputs: Record<string, string> | null = null;
    const publishedCalls: Array<{ url: string; body: any }> = [];

    globalThis.fetch = (async (input, init) => {
      const u = String(input);
      if (u.includes("me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "pg_1", name: "Page Alpha", instagram_business_account: { id: "17841422567308341", username: "page_alpha" } },
              { id: "pg_2", name: "Page Beta", instagram_business_account: { id: "17841499999999999", username: "page_beta" } },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/dispatches")) {
        dispatchedInputs = JSON.parse(String(init?.body ?? "{}")).inputs;
        return new Response(null, { status: 204 });
      }
      if (u.includes("/media_publish")) {
        return new Response(JSON.stringify({ id: "ig_media_901" }), { status: 200 });
      }
      if (u.includes("/media")) {
        publishedCalls.push({ url: u, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ id: `cont_${publishedCalls.length}` }), { status: 200 });
      }
      if (u.includes("cont_")) {
        return new Response(JSON.stringify({ status_code: "FINISHED", status: "FINISHED" }), { status: 200 });
      }
      if (u.includes("ig_media_901")) {
        return new Response(JSON.stringify({ permalink: "https://www.instagram.com/reel/MOCK901/" }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    // 1. Connect 1 Facebook token -> discovers BOTH pages
    const connRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/connect", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ token: "EAA_MULTI_PAGE_TOKEN" }),
      }),
      env,
      makeCtx(),
    );
    expect(connRes.status).toBe(200);
    const connJson = (await connRes.json()) as { igAccounts: { accounts: Array<{ igUserId: string; username: string }> } };
    expect(connJson.igAccounts.accounts.map((a) => a.username)).toEqual(["page_alpha", "page_beta"]);

    // 2. Configure Brand Profile for @page_beta
    const brandRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/accounts/branding", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({
          igUserId: "17841499999999999",
          brandName: "Beta Gadgets",
          niche: "Kitchen Tech",
          visualStyle: "Warm oak tabletop",
          watermarkText: "@page_beta",
          watermarkPosition: "top-right",
          watermarkEnabled: true,
          hashtags: "#betagadgets #kitchentools",
        }),
      }),
      env,
      makeCtx(),
    );
    expect(brandRes.status).toBe(200);

    // Reconnecting the FB token preserves saved brandProfile
    await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/connect", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ token: "EAA_REFRESHED_TOKEN" }),
      }),
      env,
      makeCtx(),
    );

    // 3. Runner bundle returns non-secret public IG branding with zero OAuth tokens
    const bundleRes = await worker.fetch(
      new Request("https://example.workers.dev/api/cloud/runner-bundle", {
        headers: { authorization: "Bearer admin_secret_123" },
      }),
      env,
      makeCtx(),
    );
    const bundleJson = (await bundleRes.json()) as {
      igAccounts: { accounts: Array<{ username: string; token?: string; brandProfile: { brandName: string; watermarkPosition: string } }> };
    };
    const betaBundle = bundleJson.igAccounts.accounts.find((a) => a.username === "page_beta")!;
    expect(betaBundle.token).toBeUndefined();
    expect(betaBundle.brandProfile.brandName).toBe("Beta Gadgets");
    expect(betaBundle.brandProfile.watermarkPosition).toBe("top-right");

    // 4. Cloud generation dispatch targets @page_beta and tags job
    const genBeta = (await (
      await worker.fetch(
        new Request("https://example.workers.dev/api/cloud/generate", {
          method: "POST",
          headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
          body: JSON.stringify({ asins: ["B0BETA0001"], country: "IN", targetIgUserId: "17841499999999999" }),
        }),
        env,
        makeCtx(),
      )
    ).json()) as { enqueued: Array<{ targetIgUserId: string; targetUsername: string }> };
    expect(genBeta.enqueued[0].targetUsername).toBe("page_beta");
    expect(dispatchedInputs?.targetIgUserId).toBe("17841499999999999");
    expect(dispatchedInputs?.targetUsername).toBe("page_beta");

    // 5. Seed a run assigned to @page_beta and verify 1-product-1-page lock prevents posting to @page_alpha
    await worker.fetch(
      new Request("https://example.workers.dev/api/cloud/sync-state", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({
          runs: [
            {
              id: "B0BETA0001/20261209-010000",
              asin: "B0BETA0001",
              generationId: "20261209-010000",
              item: "Smart Garlic Chopper",
              savedAt: "2026-12-09T01:00:00.000Z",
              targetIgUserId: "17841499999999999",
              targetUsername: "page_beta",
              brandName: "Beta Gadgets",
              watermarkApplied: true,
              watermarkedFor: "@page_beta",
              carousels: [{ name: "carousels/01.jpg", label: "01.jpg", url: "https://files.catbox.moe/c1.jpg", size: 12000, kind: "image" }],
              reels: [{ name: "reels/01.mp4", label: "01.mp4", url: "https://files.catbox.moe/r1.mp4", size: 95000, kind: "video" }],
              published: [],
            },
          ],
        }),
      }),
      env,
      makeCtx(),
    );

    const wrongPagePub = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/publish", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ runId: "B0BETA0001/20261209-010000", asin: "B0BETA0001", mode: "reel", igUserId: "17841422567308341" }),
      }),
      env,
      makeCtx(),
    );
    expect(wrongPagePub.status).toBe(400);
    const wrongJson = (await wrongPagePub.json()) as { error: string };
    expect(wrongJson.error).toContain("locked to @page_beta");

    // 6. Publishing Reel to @page_beta succeeds and does NOT hijack primary @page_alpha Auto-DM state
    const rightPagePub = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/publish", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ runId: "B0BETA0001/20261209-010000", asin: "B0BETA0001", mode: "reel", igUserId: "17841499999999999" }),
      }),
      env,
      makeCtx(),
    );
    expect(rightPagePub.status).toBe(202);

    // Advance DO alarm so container finalizes & records publish
    const id = { toString: () => "global" } as unknown as DurableObjectId;
    const poller = new AutoDmPoller({ id, storage: { setAlarm: async () => {}, get: async () => null, put: async () => {} } } as any, env);
    await poller.alarm();

    const dmStateAfter = await kv.get<{ igUserId?: string; rules?: Record<string, unknown> }>("autodm:state", "json");
    expect(dmStateAfter?.rules?.ig_media_901).toBeUndefined();
    expect((dmStateAfter?.igUserId ?? env.META_IG_USER_ID)).toBe("17841422567308341");

    // 7. Re-generating already-published ASIN B0BETA0001 for @page_alpha is rejected
    const dupGenRes = await worker.fetch(
      new Request("https://example.workers.dev/api/cloud/generate", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ asins: ["B0BETA0001"], country: "IN", targetIgUserId: "17841422567308341" }),
      }),
      env,
      makeCtx(),
    );
    expect(dupGenRes.status).toBe(400);
    const dupErr = (await dupGenRes.json()) as { error: string };
    expect(dupErr.error).toContain("already published on @page_beta");
  });

  test("isolates Aureon Auto-DM and comment replies from removed previous accounts and per-account Page cache", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, {
      BRAND_HANDLE: "aureonvendor",
      META_IG_USER_ID: "17841471235123751",
      META_ACCESS_TOKEN: "EAA_NEW_AUREON_TOKEN",
    });

    // Seed stale previous-account KV records (old @aurnecom page auth cache & old connected IG entry)
    await kv.put("autodm:page_auth", JSON.stringify({ pageId: "pg_old", pageToken: "OLD_PAGE_TOK", cachedAt: Date.now() }));
    await kv.put(
      "cloud:ig:accounts",
      JSON.stringify({
        activeIgUserId: "17841422567308341",
        accounts: [
          { igUserId: "17841422567308341", username: "aurnecom", token: "EAA_OLD_TOKEN", loginType: "facebook", addedAt: "2026-12-01T00:00:00Z" },
        ],
      }),
    );

    const dmsSent: Array<{ url: string; commentId: string; text: string }> = [];
    const repliesSent: Array<{ url: string; body: string }> = [];

    globalThis.fetch = (async (input, init) => {
      const u = String(input);
      if (u.includes("/17841471235123751?") || u.includes("/17841471235123751&")) {
        return new Response(JSON.stringify({ id: "17841471235123751", username: "aureonvendor" }), { status: 200 });
      }
      if (u.includes("me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "pg_noble", name: "Noble Value", access_token: "TOK_NOBLE", instagram_business_account: { id: "17841474578344533", username: "noble.value" } },
              { id: "pg_aureon", name: "Aureon", access_token: "TOK_AUREON", instagram_business_account: { id: "17841471235123751", username: "aureonvendor" } },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/reel_aureon_1?")) {
        return new Response(
          JSON.stringify({
            id: "reel_aureon_1",
            media_product_type: "REELS",
            permalink: "https://www.instagram.com/reel/AUREON1/",
            caption: "Try this product (ASIN B0HH59PG6W) today!",
          }),
          { status: 200 },
        );
      }
      if (u.includes("/pg_aureon/messages")) {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        dmsSent.push({ url: u, commentId: parsed.recipient.comment_id, text: parsed.message.text });
        return new Response(JSON.stringify({ recipient_id: "rcpt_1", message_id: "msg_1" }), { status: 200 });
      }
      if (u.includes("/replies")) {
        repliesSent.push({ url: u, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ id: "cr_aureon_1" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    // 1. Connect ONLY Aureon account (with igUserId hint) and disconnect old @aurnecom account
    const connRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/connect", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ token: "EAA_NEW_AUREON_TOKEN", igUserId: "17841471235123751" }),
      }),
      env,
      makeCtx(),
    );
    expect(connRes.status).toBe(200);

    const discRes = await worker.fetch(
      new Request("https://example.workers.dev/api/instagram/disconnect", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ igUserId: "17841422567308341" }),
      }),
      env,
      makeCtx(),
    );
    const discJson = (await discRes.json()) as { igAccounts: { activeIgUserId: string; accounts: Array<{ igUserId: string; username: string }> } };
    expect(discJson.igAccounts.activeIgUserId).toBe("17841471235123751");
    expect(discJson.igAccounts.accounts.map((a) => a.username)).toEqual(["aureonvendor"]);

    // 2. Webhook for unconnected @noble.value or removed @aurnecom is ignored; @aureonvendor triggers DM + public reply via pg_aureon
    const hookPayload = JSON.stringify({
      object: "instagram",
      entry: [
        {
          id: "17841474578344533",
          changes: [{ field: "comments", value: { id: "cm_other", text: "link", from: { id: "u0", username: "other" }, media: { id: "reel_aureon_1" } } }],
        },
        {
          id: "17841471235123751",
          changes: [{ field: "comments", value: { id: "cm_aureon", text: "link please", from: { id: "u1", username: "rahul_in", name: "Rahul" }, media: { id: "reel_aureon_1" } } }],
        },
      ],
    });
    const sig = await signMetaBody(hookPayload, "app_secret_123");
    const hookCtx = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    const hookRes = await worker.fetch(
      new Request("https://example.workers.dev/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": sig },
        body: hookPayload,
      }),
      env,
      hookCtx,
    );
    expect(hookRes.status).toBe(200);
    await hookCtx.flush();

    expect(dmsSent.length).toBe(1);
    expect(dmsSent[0].commentId).toBe("cm_aureon");
    expect(dmsSent[0].url).toContain("/pg_aureon/messages");
    expect(dmsSent[0].text).toContain("https://www.amazon.in/dp/B0HH59PG6W");
    expect(dmsSent[0].text).toContain("@aureonvendor");
    expect(repliesSent.length).toBe(1);
    expect(new URLSearchParams(repliesSent[0].body).get("message")).toContain("check your DM");
  });

  test("uploads and serves binary temp media with Content-Length and HTTP Range 206 support", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv);

    const unauth = await worker.fetch(
      new Request("https://example.workers.dev/api/media/upload?name=slide.jpg", {
        method: "POST",
        headers: { "content-type": "image/jpeg" },
        body: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]),
      }),
      env,
      makeCtx(),
    );
    expect(unauth.status).toBe(401);

    const sampleBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const upRes = await worker.fetch(
      new Request("https://example.workers.dev/api/media/upload?name=01-slide.ig.jpg", {
        method: "POST",
        headers: {
          authorization: "Bearer admin_secret_123",
          "content-type": "image/jpeg",
        },
        body: sampleBytes,
      }),
      env,
      makeCtx(),
    );
    expect(upRes.status).toBe(200);
    const upJson = (await upRes.json()) as { ok: boolean; url: string; size: number };
    expect(upJson.ok).toBe(true);
    expect(upJson.size).toBe(8);
    expect(upJson.url).toMatch(/^https:\/\/example\.workers\.dev\/media\/temp\/[a-f0-9]+\/01-slide\.ig\.jpg$/);

    const fullRes = await worker.fetch(new Request(upJson.url), env, makeCtx());
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-type")).toBe("image/jpeg");
    expect(fullRes.headers.get("content-length")).toBe("8");
    expect(new Uint8Array(await fullRes.arrayBuffer())).toEqual(sampleBytes);

    const rangeRes = await worker.fetch(
      new Request(upJson.url, { headers: { range: "bytes=0-3" } }),
      env,
      makeCtx(),
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 0-3/8");
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]));
  });

  test("translates 200/2534041 DM disabled error cleanly and cools down repeated fast-poll retries until fixed or run manually", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, { META_IG_USER_ID: "17841471235123751", META_ACCESS_TOKEN: "EAA_TEST_DM_2534041" });
    const nowIso = new Date().toISOString();
    let dmDisabled = true;
    let dmCalls = 0;
    let replyCalls = 0;

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg_dm", access_token: "PAGE_TOK", instagram_business_account: { id: "17841471235123751" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/17841471235123751/media")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "reel_dm_2534041",
                media_product_type: "REELS",
                media_type: "VIDEO",
                permalink: "https://www.instagram.com/reel/dm2534041/",
                caption: "Check this out! ASIN B0HN1X7HLV",
                comments: {
                  data: [{ id: "cm_blocked_1", text: "Link please", username: "vrajsavanii", timestamp: nowIso }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/pg_dm/messages")) {
        dmCalls += 1;
        if (dmDisabled) {
          return new Response(
            JSON.stringify({
              error: {
                code: 200,
                error_subcode: 2534041,
                message: "(#200) The account owner has disabled access to instagram direct messages.",
              },
            }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ recipient_id: "u1", message_id: "msg_ok_1" }), { status: 200 });
      }
      if (url.includes("/replies")) {
        replyCalls += 1;
        return new Response(JSON.stringify({ id: "rep_ok_1" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    // 1. First cron poll hits 200/2534041 -> clear actionable instructions + records error
    const ctx1 = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    await worker.scheduled({} as ScheduledController, env, ctx1);
    await ctx1.flush();
    expect(dmCalls).toBe(1);
    expect(replyCalls).toBe(0);

    const state1 = await (await worker.fetch(
      new Request("https://example.workers.dev/api/state", { headers: { authorization: "Bearer admin_secret_123" } }),
      env,
      makeCtx(),
    )).json() as { state: any; logs: any[] };
    expect(state1.logs.length).toBe(1);
    expect(state1.logs[0].ok).toBe(false);
    expect(state1.logs[0].error).toContain("Allow access to messages");
    expect(state1.state.rules.reel_dm_2534041.lastError).toContain("2534041");

    // 2. Immediate second cron poll must respect cooldown: no duplicate /messages API call or log spam
    const putsBeforeCooldown = kv.puts;
    const ctx2 = makeCtx() as ExecutionContext & { flush: () => Promise<void> };
    await worker.scheduled({} as ScheduledController, env, ctx2);
    await ctx2.flush();
    expect(dmCalls).toBe(1);
    expect(kv.puts).toBe(putsBeforeCooldown);

    // 3. Once IG owner flips "Allow access to messages" ON, manual /api/run immediately sends BOTH DM & comment reply cleanly
    dmDisabled = false;
    const runRes = await worker.fetch(
      new Request("https://example.workers.dev/api/run", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ dryRun: false }),
      }),
      env,
      makeCtx(),
    );
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as { report: { sent: number; commentReplied: number; failed: number } };
    expect(runJson.report.sent).toBe(1);
    expect(runJson.report.commentReplied).toBe(1);
    expect(runJson.report.failed).toBe(0);
    expect(dmCalls).toBe(2);
    expect(replyCalls).toBe(1);
  });

  test("falls back from /{pageId}/messages to /{igUserId}/messages cleanly when Meta returns #230 pages_messaging", async () => {
    const kv = new MemoryKv();
    const env = makeEnv(kv, { META_IG_USER_ID: "17841471235123999", META_ACCESS_TOKEN: "EAA_TEST_230_FALLBACK" });
    const nowIso = new Date().toISOString();
    const hitEndpoints: string[] = [];

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg_230", access_token: "PAGE_TOK", instagram_business_account: { id: "17841471235123999" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/17841471235123999/media")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "reel_230_test",
                media_product_type: "REELS",
                media_type: "VIDEO",
                permalink: "https://www.instagram.com/reel/230test/",
                caption: "Product ASIN B0HQ1BM77L",
                comments: { data: [{ id: "cm_230_1", text: "link", username: "buyer_230", timestamp: nowIso }] },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/pg_230/messages")) {
        hitEndpoints.push("page/messages");
        return new Response(
          JSON.stringify({ error: { code: 230, message: "(#230) Requires pages_messaging permission to manage the object" } }),
          { status: 400 },
        );
      }
      if (url.includes("/17841471235123999/messages")) {
        hitEndpoints.push("ig/messages");
        return new Response(JSON.stringify({ recipient_id: "u_230", message_id: "m_230_ok" }), { status: 200 });
      }
      if (url.includes("/cm_230_1/replies")) {
        hitEndpoints.push("comment/replies");
        return new Response(JSON.stringify({ id: "cr_230_ok" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const runRes = await worker.fetch(
      new Request("https://example.workers.dev/api/run", {
        method: "POST",
        headers: { authorization: "Bearer admin_secret_123", "content-type": "application/json" },
        body: JSON.stringify({ dryRun: false }),
      }),
      env,
      makeCtx(),
    );
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as { report: { sent: number; commentReplied: number; failed: number } };
    expect(runJson.report.sent).toBe(1);
    expect(runJson.report.commentReplied).toBe(1);
    expect(runJson.report.failed).toBe(0);
    expect(hitEndpoints).toEqual(["page/messages", "ig/messages", "comment/replies"]);
  });
});
