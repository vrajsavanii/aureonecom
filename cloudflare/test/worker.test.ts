import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import worker from "../src/index";
import type { Env } from "../cloudflare.config";

class MemoryKv {
  store = new Map<string, string>();
  puts = 0;

  async get(key: string, type?: string): Promise<any> {
    const val = this.store.get(key) ?? null;
    if (val === null) return null;
    if (type === "json") return JSON.parse(val);
    return val;
  }

  async put(key: string, value: string): Promise<void> {
    this.puts += 1;
    this.store.set(key, value);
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
    ...overrides,
  };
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

    // 2. Cron tick with new comment from Alice (resolved full name -> Alice) sends DM variation 1 + comment reply 1
    commentSet = [{ id: "cm_1", text: "Need link", username: "alice", from: { id: "igsid_alice" }, timestamp: nowIso }];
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
});
