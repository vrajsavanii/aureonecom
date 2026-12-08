import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");

/** Creates a temp sandbox copy of the project so file-mutating modules run in isolation. */
async function makeSandbox(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "content-studio-unit-"));
  await cp(path.join(PROJECT_ROOT, "src"), path.join(dir, "src"), { recursive: true });
  await cp(path.join(PROJECT_ROOT, "ui"), path.join(dir, "ui"), { recursive: true });
  await cp(path.join(PROJECT_ROOT, "package.json"), path.join(dir, "package.json"));
  await cp(path.join(PROJECT_ROOT, "tsconfig.json"), path.join(dir, "tsconfig.json"));
  await symlink(path.join(PROJECT_ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  return dir;
}

describe("src/config.ts", () => {
  let sandbox = "";
  let mod: typeof import("../src/config");

  beforeEach(async () => {
    sandbox = await makeSandbox();
    mod = await import(`${pathToFileURL(path.join(sandbox, "src", "config.ts")).href}?t=${Date.now()}-${Math.random()}`);
  });

  afterEach(async () => {
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("defaultConfig returns isolated clones and passes configProblems", () => {
    const a = mod.defaultConfig();
    const b = mod.defaultConfig();
    a.selectors.listingsTile = "";
    a.videoFormats.push("Extra");
    expect(b.selectors.listingsTile).not.toBe("");
    expect(b.videoFormats).toEqual(["Talking UGC", "Talking UGC", "Listing Video"]);
    expect(b.videoPrompt).toBe(mod.DEFAULT_VIDEO_PROMPT);
    expect(b.videoPrompt).toContain("10s max");
    expect(b.videoPrompt).toContain("0-2s Hook");
    expect(b.videoPrompt).toContain("2-7s Demo");
    expect(b.videoPrompt).toContain("7-10s CTA");
    expect(b.videoPrompt).toContain("प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें");
    expect(b.videoPrompt).toContain("comment anything to get the product link");
    expect(mod.configProblems(b)).toEqual([]);
  });

  test("configProblems catches invalid URL, empty required selectors, and bare 'img'", () => {
    const cfg = mod.defaultConfig();
    cfg.url = "ftp://example.com/path";
    cfg.selectors.listingsTile = "   ";
    cfg.selectors.amazonTile = "";
    cfg.selectors.productInput = "";
    cfg.selectors.continueButton = "";
    cfg.selectors.resultMedia = "img";
    const probs = mod.configProblems(cfg);
    expect(probs).toContain("Site URL must start with http:// or https://");
    expect(probs).toContain("Site URL is still the placeholder");
    expect(probs).toContain("Listings tile selector is empty");
    expect(probs).toContain("Amazon tile selector is empty");
    expect(probs).toContain("ASIN input selector is empty");
    expect(probs).toContain("Continue button selector is empty");
    expect(probs).toContain("Result media selector is still just 'img' — narrow it to the generated visuals");
  });

  test("saveConfig and loadConfig round-trip overrides and ignore corrupt JSON", async () => {
    const cfg = mod.defaultConfig();
    cfg.country = "US";
    cfg.selectors.readyMarker = ".done";
    cfg.videoFormats = ["Listing Video"];
    cfg.videoPrompt = "Custom prompt";
    mod.saveConfig(cfg);

    const loaded = mod.loadConfig();
    expect(loaded.country).toBe("US");
    expect(loaded.selectors.readyMarker).toBe(".done");
    expect(loaded.videoFormats).toEqual(["Listing Video"]);
    expect(loaded.videoPrompt).toBe("Custom prompt");
    expect(loaded.timing.resultTimeoutMs).toBe(900_000);
    expect(loaded.output.minBytes).toBe(8_000);

    await writeFile(path.join(sandbox, "config.local.json"), JSON.stringify({ country: "IN" }), "utf8");
    expect(mod.loadConfig().videoPrompt).toBe(mod.DEFAULT_VIDEO_PROMPT);

    await writeFile(path.join(sandbox, "config.local.json"), "{not json", "utf8");
    expect(mod.loadConfig().country).toBe("IN");
  });
});

describe("src/accounts.ts", () => {
  let sandbox = "";
  let accMod: typeof import("../src/accounts");

  beforeEach(async () => {
    sandbox = await makeSandbox();
    accMod = await import(`${pathToFileURL(path.join(sandbox, "src", "accounts.ts")).href}?t=${Date.now()}-${Math.random()}`);
  });

  afterEach(async () => {
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("empty pool falls back cleanly to null", () => {
    expect(accMod.pickAccount()).toBeNull();
    expect(accMod.poolSnapshot().total).toBe(0);
  });

  test("adds accounts, bulk imports, and marks each account used once after a new generation", () => {
    const { added } = accMod.addAccountsBulk(
      "# comment\nFirst | one@example.com | pass1\ntwo@example.com:pass2\nthree@example.com,pass3",
    );
    expect(added.length).toBe(3);
    expect(accMod.pickAccount()?.id).toBe("one");

    // Reuse (didGenerate = false) does NOT mark used or rotate
    const reuse = accMod.recordAccountUsage("one", false);
    expect(reuse.rotatedTo).toBeNull();
    expect(accMod.getAccount("one")?.status).toBe("ready");
    expect(accMod.pickAccount()?.id).toBe("one");

    // New generation (didGenerate = true) marks "one" as used once and advances to "two"
    const gen1 = accMod.recordAccountUsage("one", true);
    expect(accMod.getAccount("one")?.status).toBe("used");
    expect(accMod.getAccount("one")?.generations).toBe(1);
    expect(gen1.rotatedTo?.id).toBe("two");
    expect(accMod.pickAccount()?.id).toBe("two");

    // Disable "three", then complete a generation on "two" -> ALL accounts used/disabled, pickAccount returns null!
    accMod.updateAccount("three", { enabled: false });
    const gen2 = accMod.recordAccountUsage("two", true);
    expect(accMod.getAccount("two")?.status).toBe("used");
    expect(gen2.rotatedTo).toBeNull();
    expect(accMod.pickAccount()).toBeNull();
    expect(accMod.poolSnapshot().usedCount).toBe(2);

    // Manually resetting "one" back to ready allows using it again; exhaustion marks exhausted
    accMod.updateAccount("one", { status: "ready" });
    expect(accMod.pickAccount()?.id).toBe("one");
    accMod.recordAccountUsage("one", false, "Insufficient credits");
    expect(accMod.getAccount("one")?.status).toBe("exhausted");
    expect(accMod.pickAccount()).toBeNull();

    // Auto-failover marks the stuck mail as used and rotates to "two" while excluding triedIds
    accMod.updateAccount("one", { status: "ready" });
    accMod.updateAccount("two", { status: "ready" });
    accMod.updateAccount("three", { enabled: true, status: "ready" });
    accMod.setActiveAccount("one");
    const tried = new Set(["one"]);
    const fail = accMod.recordAccountUsage("one", false, "Could not find Go to Visuals button", tried);
    expect(fail.failover).toBe(true);
    expect(accMod.getAccount("one")?.status).toBe("used");
    expect(fail.rotatedTo?.id).toBe("two");
    expect(accMod.pickAccount(accMod.loadPool(), tried)?.id).toBe("two");

    // Re-importing or adding a mail already marked "used" keeps its "used" status instead of duplicating it
    const dup = accMod.addAccount({ email: "ONE@example.com", password: "pass1" });
    expect(dup.alreadyExisted).toBe(true);
    expect(dup.account.status).toBe("used");
    const bulkDup = accMod.addAccountsBulk("one@example.com:pass1\nfour@example.com:pass4");
    expect(bulkDup.skipped).toBe(1);
    expect(bulkDup.added.map((a) => a.email)).toEqual(["four@example.com"]);
    expect(accMod.getAccount("one")?.status).toBe("used");
  });

  test("public snapshot redacts passwords and supports importDefaultProfile", async () => {
    await mkdir(path.join(sandbox, ".browser-profile", "Default"), { recursive: true });
    await writeFile(path.join(sandbox, ".browser-profile", "Default", "Cookies"), "sqlite", "utf8");

    const imp = accMod.importDefaultProfile("main@example.com", "Main Profile");
    expect(imp.alreadyExisted).toBe(false);
    expect(accMod.importDefaultProfile().alreadyExisted).toBe(true);

    accMod.addAccount({ email: "secret@example.com", password: "super-secret-password" });
    const snap = accMod.poolSnapshot();
    const json = JSON.stringify(snap);
    expect(json).not.toContain("super-secret-password");
    expect(snap.accounts.find((a) => a.email === "secret@example.com")?.hasPassword).toBe(true);
    expect(snap.accounts.find((a) => a.id === "default")?.sessionExists).toBe(true);
  });
});

describe("src/captions.ts", () => {
  const realFetch = globalThis.fetch;
  const envBackup: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ["GEMINI_API_KEY", "GEMINI_MODEL", "GROQ_API_KEY", "GROQ_MODEL"]) {
      envBackup[k] = process.env[k];
    }
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("fetchProductTitle rejects invalid ASIN and decodes HTML entities", async () => {
    const { fetchProductTitle } = await import(`../src/captions.ts?t=${Date.now()}-${Math.random()}`);
    expect(await fetchProductTitle("bad")).toBeNull();

    globalThis.fetch = (async () =>
      new Response(
        "<html><head><title>AUREON &amp; Co &#039;Steel&#039; Guard &quot;Pro&quot; : Amazon.in: Home Improvement</title></head></html>",
        { status: 200 },
      )) as typeof fetch;

    expect(await fetchProductTitle("B0HS9XKTQT")).toBe(`AUREON & Co 'Steel' Guard "Pro"`);

    globalThis.fetch = (async () => new Response("blocked", { status: 503 })) as typeof fetch;
    expect(await fetchProductTitle("B0HS9XKTQT")).toBeNull();
  });

  test("writeCaption tries Gemini -> Groq -> template with brand hashtag", async () => {
    const { writeCaption } = await import(`../src/captions.ts?t=${Date.now()}-${Math.random()}`);

    process.env.GEMINI_API_KEY = "test-gem";
    process.env.GROQ_API_KEY = "test-groq";
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        caption: "Keep rodents out effortlessly.",
                        cta: "Search B0HS9XKTQT on Amazon.in.",
                        hashtags: ["##aureonclips", "drain guard!", "aureonclips", "home_finds"],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error("Unexpected fetch: " + url);
    }) as typeof fetch;

    const r1 = await writeCaption({ asin: "B0HS9XKTQT", product: "Drain Guard", brand: "@aureonclips", count: 3 });
    expect(r1.provider).toBe("gemini");
    expect(r1.text).toContain("#aureonclips #drainguard #home_finds");

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503 });
      }
      if (url.includes("api.groq.com")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    caption: "Groq crafted copy.",
                    cta: "Tap link in bio.",
                    hashtags: ["amazonindia", "stainlesssteel"],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error("Unexpected fetch: " + url);
    }) as typeof fetch;

    const r2 = await writeCaption({ asin: "B0HS9XKTQT", product: "Drain Guard", brand: "aureonclips", count: 2 });
    expect(r2.provider).toBe("groq");

    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    const r3 = await writeCaption({ asin: "B0HS9XKTQT", product: "Drain Guard", brand: "@mycustombrand", count: 2, mode: "carousel" });
    expect(r3.provider).toBe("template");
    expect(r3.text).toContain("#mycustombrand");
    expect(r3.text).toContain("swipe through");

    const r4 = await writeCaption({ asin: "B0HS9XKTQT", product: "Drain Guard", brand: "@mycustombrand", count: 1, mode: "reel" });
    expect(r4.provider).toBe("template");
    expect(r4.text).toContain("Watch it in action");
    expect(r4.text).not.toContain("swipe through");

    let capturedPrompt = "";
    process.env.GROQ_API_KEY = "test-groq";
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      capturedPrompt = (body.messages ?? []).map((m: any) => m.content ?? "").join("\n");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  caption: "Heavy-duty steel guard.",
                  cta: "Search B0HS9XKTQT on amazon.in.",
                  hashtags: ["draincover", "homecare"],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const r5 = await writeCaption({
      asin: "B0HS9XKTQT",
      brand: "@aureonclips",
      count: 3,
      marketplace: "IN",
      mode: "carousel",
      scrape: {
        asin: "B0HS9XKTQT",
        url: "https://www.amazon.in/dp/B0HS9XKTQT",
        scrapedAt: "2026-11-28T09:34:58.516Z",
        summary: {
          asin: "B0HS9XKTQT",
          title: "AUREON Stainless Drain Strainer",
          brand: "AUREON",
          url: "https://www.amazon.in/dp/B0HS9XKTQT",
          scrapedAt: "2026-11-28T09:34:58.516Z",
          price: 265,
          currency: "₹",
          listPrice: 699,
          inStock: true,
          stockText: "In stock",
          stars: 4.5,
          reviews: 12,
          category: "Home Improvement > Drain Strainers",
          thumbnail: "",
          imageCount: 8,
          seller: "AUREON",
        },
        item: {
          features: ["Rust-resistant SS wire mesh blocks pests", "Tool-free expandable fit"],
          attributes: [{ key: "Material", value: "Stainless Steel" }],
          description: "Fits 3-inch to 5-inch outdoor drain pipes securely.",
        },
      },
    });
    expect(r5.usedScrape).toBe(true);
    expect(r5.cta).toContain("link");
    expect(r5.cta).not.toContain("B0HS9XKTQT");
    expect(r5.text).not.toMatch(/\bsearch\s+B0/i);
    expect(r5.product).toBe("AUREON Stainless Drain Strainer");
    expect(capturedPrompt).toContain('DM "link" or comment "link"');
    expect(capturedPrompt).not.toContain("ASIN: B0HS9XKTQT");
    expect(capturedPrompt).toContain("Verified Amazon product facts (Apify):");
    expect(capturedPrompt).toContain("Brand: AUREON");
    expect(capturedPrompt).toContain("Key Features:");
    expect(capturedPrompt).toContain("Rust-resistant SS wire mesh blocks pests");
    expect(capturedPrompt).toContain("Key Specs: Material: Stainless Steel");
    expect(capturedPrompt).toContain("Description: Fits 3-inch to 5-inch outdoor drain pipes securely.");
  });
});

describe("src/amazon.ts", () => {
  let sandbox = "";
  const realFetch = globalThis.fetch;
  const origApifyToken = process.env.APIFY_TOKEN;

  beforeEach(async () => {
    sandbox = await makeSandbox();
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (origApifyToken === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = origApifyToken;
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("scrapeAsin validates ASIN and missing token before network calls", async () => {
    const amazon = await import(`${pathToFileURL(path.join(sandbox, "src", "amazon.ts")).href}?t=${Date.now()}`);
    expect(amazon.amazonDomain("US")).toBe("amazon.com");
    expect(amazon.amazonDomain("UK")).toBe("amazon.co.uk");
    expect(amazon.amazonDomain("IN")).toBe("amazon.in");
    await expect(amazon.scrapeAsin("bad")).rejects.toThrow("10-character Amazon ASIN");
    delete process.env.APIFY_TOKEN;
    await expect(amazon.scrapeAsin("B0HS9XKTQT")).rejects.toThrow("No Apify token saved");
  });

  test("scrapeAsin runs mocked Apify flow, caches to out/scrape, and listScrapes/loadScrape read it", async () => {
    process.env.APIFY_TOKEN = "apify_test_token";
    const amazon = await import(`${pathToFileURL(path.join(sandbox, "src", "amazon.ts")).href}?t=${Date.now()}`);

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("/acts/") && url.includes("/runs")) {
        return new Response(JSON.stringify({ data: { id: "run-1", status: "READY", defaultDatasetId: "ds-1" } }), { status: 201 });
      }
      if (url.includes("/actor-runs/run-1")) {
        return new Response(JSON.stringify({ data: { id: "run-1", status: "SUCCEEDED", defaultDatasetId: "ds-1" } }), { status: 200 });
      }
      if (url.includes("/datasets/ds-1/items")) {
        return new Response(
          JSON.stringify([
            {
              asin: "B0HS9XKTQT",
              title: "Test Product",
              brand: "AUREON",
              price: { value: 265, currency: "₹" },
              listPrice: { value: 699, currency: "₹" },
              inStock: true,
              inStockText: "In stock",
              stars: 4.5,
              reviewsCount: 12,
              breadCrumbs: "Home > Hardware",
              thumbnailImage: "https://example.com/thumb.jpg",
              highResolutionImages: ["https://example.com/1.jpg", "https://example.com/2.jpg"],
              seller: { name: "AUREON" },
            },
          ]),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const rec = await amazon.scrapeAsin("b0hs9xktqt");
    expect(rec.asin).toBe("B0HS9XKTQT");
    expect(rec.summary.price).toBe(265);
    expect((await amazon.loadScrape("B0HS9XKTQT"))?.summary.title).toBe("Test Product");

    await writeFile(path.join(sandbox, "out", "scrape", "BROKEN.json"), "{bad", "utf8");
    const list = await amazon.listScrapes();
    expect(list.length).toBe(1);
  }, 15_000);
});

describe("src/instagram.ts", () => {
  const realFetch = globalThis.fetch;
  const igEnvBackup: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ["META_APP_ID", "META_APP_SECRET", "META_IG_APP_SECRET"]) {
      igEnvBackup[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(igEnvBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("resolveAccount routes IG tokens vs FB tokens and explicit hints", async () => {
    const ig = await import(`../src/instagram.ts?t=${Date.now()}`);
    const seenUrls: string[] = [];

    globalThis.fetch = (async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("graph.instagram.com") && url.includes("/me?")) {
        return new Response(JSON.stringify({ user_id: "12345", username: "aureonclips" }), { status: 200 });
      }
      if (url.includes("graph.facebook.com") && url.includes("/me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg1", instagram_business_account: { id: "999", username: "biz_acc" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/555?")) {
        return new Response(JSON.stringify({ username: "hint_acc", followers_count: 42 }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { message: "bad" } }), { status: 400 });
    }) as typeof fetch;

    expect(await ig.resolveAccount("IGAA_test")).toEqual({ igUserId: "12345", username: "aureonclips" });
    expect(seenUrls[0]).toContain("https://graph.instagram.com/");
    expect(await ig.resolveAccount("EAA_test")).toEqual({ igUserId: "999", username: "biz_acc" });
    expect(seenUrls[1]).toContain("https://graph.facebook.com/");
    expect(await ig.resolveAccount("EAA_test", "555")).toEqual({ igUserId: "555", username: "hint_acc", followers: 42 });
  });

  test("publishToInstagram handles carousel (image + video) and enforces limits", async () => {
    const ig = await import(`../src/instagram.ts?t=${Date.now()}`);

    await expect(ig.publishToInstagram({ token: "IG_x", igUserId: "1", caption: "hi", media: [] })).rejects.toThrow("Pick at least one");
    const eleven = Array.from({ length: 11 }, (_, i) => ({ url: `https://x/${i}.jpg`, kind: "image" as const }));
    await expect(ig.publishToInstagram({ token: "IG_x", igUserId: "1", caption: "hi", media: eleven })).rejects.toThrow("at most 10");

    const calls: Array<{ url: string; body: string }> = [];
    let seq = 0;

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body ? String(init.body) : "";
      calls.push({ url, body });

      if (url.endsWith("/1/media")) {
        seq++;
        return new Response(JSON.stringify({ id: `c-${seq}` }), { status: 200 });
      }
      if (url.includes("/c-1?") || url.includes("/c-2?") || url.includes("/c-3?")) {
        return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
      }
      if (url.endsWith("/1/media_publish")) return new Response(JSON.stringify({ id: "pub-99" }), { status: 200 });
      if (url.includes("/pub-99?")) return new Response(JSON.stringify({ permalink: "https://instagram.com/p/abc" }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const res = await ig.publishToInstagram({
      token: "IG_x",
      igUserId: "1",
      caption: "Hello IG",
      media: [
        { url: "https://cdn.example.com/1.jpg", kind: "image" },
        { url: "https://cdn.example.com/2.mp4", kind: "video" },
      ],
    });

    expect(res).toEqual({ mediaId: "pub-99", permalink: "https://instagram.com/p/abc" });
    const videoCall = calls.find((c) => c.body.includes("2.mp4"));
    expect(videoCall?.body).toContain("media_type=VIDEO");
    expect(videoCall?.body).toContain("is_carousel_item=true");
  });

  test("exchangeLongLivedToken exchanges short-lived EAA/IG tokens when credentials are present", async () => {
    const ig = await import(`../src/instagram.ts?t=${Date.now()}`);
    expect(await ig.exchangeLongLivedToken("EAA_short")).toBeNull();

    const seen: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("fb_exchange_token")) {
        return new Response(JSON.stringify({ access_token: "EAA_60DAY", expires_in: 5184000 }), { status: 200 });
      }
      if (url.includes("ig_exchange_token")) {
        return new Response(JSON.stringify({ access_token: "IG_60DAY", expires_in: 5184000 }), { status: 200 });
      }
      return new Response("{}", { status: 400 });
    }) as typeof fetch;

    const fb = await ig.exchangeLongLivedToken("EAA_short", { appId: "123", appSecret: "sec" });
    expect(fb).toEqual({ accessToken: "EAA_60DAY", expiresIn: 5184000 });
    expect(seen[0]).toContain("grant_type=fb_exchange_token");

    const igRes = await ig.exchangeLongLivedToken("IG_short", { igAppSecret: "igsec" });
    expect(igRes).toEqual({ accessToken: "IG_60DAY", expiresIn: 5184000 });
    expect(seen[1]).toContain("grant_type=ig_exchange_token");
  });

  test("publishToInstagram retries transient 9007 media_publish on Carousels and surfaces parent ERROR", async () => {
    const ig = await import(`../src/instagram.ts?t=${Date.now()}`);
    let pubAttempts = 0;

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body ? String(init.body) : "";
      if (url.endsWith("/1/media")) {
        const isParent = body.includes("media_type=CAROUSEL");
        return new Response(JSON.stringify({ id: isParent ? "parent-1" : `child-${Math.random()}` }), { status: 200 });
      }
      if (url.includes("fields=status_code")) {
        return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
      }
      if (url.endsWith("/1/media_publish")) {
        pubAttempts++;
        if (pubAttempts === 1) {
          return new Response(JSON.stringify({ error: { message: "Media ID is not available", code: 9007, error_subcode: 2207027 } }), {
            status: 400,
          });
        }
        return new Response(JSON.stringify({ id: "car-pub-1" }), { status: 200 });
      }
      if (url.includes("/car-pub-1?")) return new Response(JSON.stringify({ permalink: "https://instagram.com/p/car" }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const ok = await ig.publishToInstagram({
      token: "EAA_test",
      igUserId: "1",
      caption: "Carousel test",
      media: [
        { url: "https://cdn.example.com/1.jpg", kind: "image" },
        { url: "https://cdn.example.com/2.jpg", kind: "image" },
      ],
    });
    expect(pubAttempts).toBe(2);
    expect(ok).toEqual({ mediaId: "car-pub-1", permalink: "https://instagram.com/p/car" });

    // Explicit ERROR status on parent container must fail immediately instead of silent ignore
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body ? String(init.body) : "";
      if (url.endsWith("/1/media")) {
        return new Response(JSON.stringify({ id: body.includes("CAROUSEL") ? "parent-bad" : "child-ok" }), { status: 200 });
      }
      if (url.includes("/parent-bad?")) {
        return new Response(JSON.stringify({ status_code: "ERROR", status: "Invalid image dimensions" }), { status: 200 });
      }
      if (url.includes("/child-ok?")) {
        return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    await expect(
      ig.publishToInstagram({
        token: "EAA_test",
        igUserId: "1",
        caption: "Bad carousel",
        media: [
          { url: "https://cdn.example.com/1.jpg", kind: "image" },
          { url: "https://cdn.example.com/2.jpg", kind: "image" },
        ],
      }),
    ).rejects.toThrow("Invalid image dimensions");
  }, 15_000);

  test("fetchPublishedReels filters only Reels, checkDmCapabilities reports scopes, and sendCommentPrivateReply routes FB vs IG", async () => {
    const ig = await import(`../src/instagram.ts?t=${Date.now()}`);
    const sentCalls: Array<{ url: string; body: string }> = [];

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/1/media?")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "car-1", media_product_type: "FEED", media_type: "CAROUSEL_ALBUM", permalink: "https://instagram.com/p/c1", caption: "carousel" },
              { id: "reel-1", media_product_type: "REELS", media_type: "VIDEO", permalink: "https://instagram.com/reel/r1", caption: "B0HSJPVDPQ comb" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("me/permissions")) {
        return new Response(
          JSON.stringify({ data: [{ permission: "instagram_basic", status: "granted" }, { permission: "instagram_manage_comments", status: "granted" }] }),
          { status: 200 },
        );
      }
      if (url.includes("me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg_123", access_token: "PAGE_TOK", instagram_business_account: { id: "1" } }] }),
          { status: 200 },
        );
      }
      if (url.includes("/pg_123/messages") || url.includes("graph.instagram.com/v23.0/me/messages")) {
        sentCalls.push({ url, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ recipient_id: "u1", message_id: "m1" }), { status: 200 });
      }
      if (url.includes("/cm_1/replies")) {
        sentCalls.push({ url, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ id: "cr_1" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const reels = await ig.fetchPublishedReels("EAA_test", "1");
    expect(reels.map((r) => r.mediaId)).toEqual(["reel-1"]);

    const caps = await ig.checkDmCapabilities("EAA_test");
    expect(caps.ready).toBe(false);
    expect(caps.missing).toContain("pages_messaging");

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("me/permissions")) {
        return new Response(
          JSON.stringify({
            data: [
              { permission: "instagram_basic", status: "granted" },
              { permission: "instagram_manage_comments", status: "granted" },
              { permission: "instagram_manage_messages", status: "granted" },
            ],
          }),
          { status: 200 },
        );
      }
      return origFetch(input);
    }) as typeof fetch;
    const readyCaps = await ig.checkDmCapabilities("EAA_test");
    expect(readyCaps.ready).toBe(true);
    expect(readyCaps.missing).toEqual([]);
    globalThis.fetch = origFetch;

    const fbReply = await ig.sendCommentPrivateReply("EAA_test", { commentId: "cm_1", text: "Link: https://example.com", igUserId: "1" });
    expect(fbReply.messageId).toBe("m1");
    expect(sentCalls[0].url).toContain("/pg_123/messages");
    expect(sentCalls[0].url).toContain("access_token=PAGE_TOK");
    expect(sentCalls[0].body).toContain('"comment_id":"cm_1"');

    const igReply = await ig.sendCommentPrivateReply("IG_test", { commentId: "cm_2", text: "Hello" });
    expect(igReply.messageId).toBe("m1");
    expect(sentCalls[1].url).toContain("graph.instagram.com");
    expect(sentCalls[1].body).toContain('"comment_id":"cm_2"');

    const pubReply = await ig.replyToComment("EAA_test", { commentId: "cm_1", text: "Hi @alice, check your DM!" });
    expect(pubReply.id).toBe("cr_1");
    expect(sentCalls[2].url).toContain("/cm_1/replies");
    expect(sentCalls[2].body).toContain("check+your+DM");
  });
});

describe("src/mediahost.ts", () => {
  let sandbox = "";
  const origPublicBase = process.env.PUBLIC_MEDIA_BASE;
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    sandbox = await makeSandbox();
    await mkdir(path.join(sandbox, "out", "run-1"), { recursive: true });
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (origPublicBase === undefined) delete process.env.PUBLIC_MEDIA_BASE;
    else process.env.PUBLIC_MEDIA_BASE = origPublicBase;
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("publicUrl uses PUBLIC_MEDIA_BASE or caches catbox uploads by size", async () => {
    const mh = await import(`${pathToFileURL(path.join(sandbox, "src", "mediahost.ts")).href}?t=${Date.now()}`);
    const outRoot = path.join(sandbox, "out");
    const file = path.join(outRoot, "run-1", "01-result.jpg");
    await writeFile(file, Buffer.from("fake-jpg-bytes"));

    process.env.PUBLIC_MEDIA_BASE = "https://cdn.example.com/out/";
    expect(await mh.publicUrl(file, "run-1", outRoot)).toBe("https://cdn.example.com/out/run-1/01-result.jpg");

    delete process.env.PUBLIC_MEDIA_BASE;
    let uploads = 0;
    globalThis.fetch = (async () => {
      uploads++;
      return new Response("https://files.catbox.moe/abc123.jpg", { status: 200 });
    }) as typeof fetch;

    expect(await mh.publicUrl(file, "run-1", outRoot)).toBe("https://files.catbox.moe/abc123.jpg");
    expect(await mh.publicUrl(file, "run-1", outRoot)).toBe("https://files.catbox.moe/abc123.jpg");
    expect(uploads).toBe(1);

    await writeFile(file, Buffer.from("updated-fake-jpg-bytes-longer"));
    expect(await mh.publicUrl(file, "run-1", outRoot)).toBe("https://files.catbox.moe/abc123.jpg");
    expect(uploads).toBe(2);
    expect(mh.fileId(file)).toMatch(/^[0-9a-f]{8}$/);

    // Rejects 0-byte size mismatch from primary host (uguu) and falls back cleanly to tmpfiles /dl/
    const file2 = path.join(outRoot, "run-1", "02-fallback.jpg");
    await writeFile(file2, Buffer.from("real-image-bytes"));
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("uguu.se")) {
        return new Response(JSON.stringify({ success: true, files: [{ url: "https://d.uguu.se/bad.jpg", size: 0 }] }), {
          status: 200,
        });
      }
      if (url.includes("tmpfiles.org")) {
        return new Response(JSON.stringify({ status: "success", data: { url: "https://tmpfiles.org/12345/02-fallback.jpg" } }), {
          status: 200,
        });
      }
      return new Response("bad", { status: 500 });
    }) as typeof fetch;
    expect(await mh.publicUrl(file2, "run-1", outRoot)).toBe("https://tmpfiles.org/dl/12345/02-fallback.jpg");
  });

  test("toJpeg pads (never crops) tall and wide images into 0.8..1.91 ratio", async () => {
    const mh = await import(`${pathToFileURL(path.join(sandbox, "src", "mediahost.ts")).href}?t=${Date.now()}`);
    const dir = path.join(sandbox, "out", "run-1");

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const makePng = async (w: number, h: number, dest: string) => {
        const b64 = await page.evaluate(
          ({ w, h }) => {
            const c = document.createElement("canvas");
            c.width = w;
            c.height = h;
            const ctx = c.getContext("2d")!;
            ctx.fillStyle = "#ff0000";
            ctx.fillRect(0, 0, w, h);
            return c.toDataURL("image/png").split(",")[1];
          },
          { w, h },
        );
        await writeFile(dest, Buffer.from(b64, "base64"));
      };

      const squarePng = path.join(dir, "square.png");
      const tallPng = path.join(dir, "tall.png");
      const widePng = path.join(dir, "wide.png");
      await makePng(100, 100, squarePng);
      await makePng(100, 300, tallPng);
      await makePng(400, 100, widePng);

      expect(await mh.toJpeg(path.join(dir, "already.jpg"))).toBe(path.join(dir, "already.jpg"));

      const squareJpg = await mh.toJpeg(squarePng);
      expect(squareJpg.endsWith(".ig.jpg")).toBe(true);
      expect((await stat(squareJpg)).size).toBeGreaterThan(200);

      const readDims = async (jpgPath: string) => {
        const b64 = (await readFile(jpgPath)).toString("base64");
        return page.evaluate(async (d) => {
          const i = new Image();
          i.src = `data:image/jpeg;base64,${d}`;
          await i.decode();
          return { width: i.naturalWidth, height: i.naturalHeight };
        }, b64);
      };

      const tallDims = await readDims(await mh.toJpeg(tallPng));
      const wideDims = await readDims(await mh.toJpeg(widePng));

      // Tall (100x300) pads width -> 240x300 (4:5); Wide (400x100) pads height -> 400x209 (1.91:1)
      expect(tallDims).toEqual({ width: 240, height: 300 });
      expect(wideDims).toEqual({ width: 400, height: 209 });

      // A PNG disguised as .jpg must still be converted into a real FF D8 FF .ig.jpg
      const fakeJpg = path.join(dir, "disguised.jpg");
      await writeFile(fakeJpg, await readFile(squarePng));
      const fixedFake = await mh.toJpeg(fakeJpg);
      expect(fixedFake.endsWith(".ig.jpg")).toBe(true);
    } finally {
      await browser.close();
    }
  }, 30_000);
});

describe("src/run.ts", () => {
  let sandbox = "";

  beforeEach(async () => {
    sandbox = await makeSandbox();
  });

  afterEach(async () => {
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("asinFolderName normalizes ASINs and migrateLegacyOutputs separates carousels & reels per ASIN generation", async () => {
    const run = await import(`${pathToFileURL(path.join(sandbox, "src", "run.ts")).href}?t=${Date.now()}`);
    expect(run.asinFolderName(" b0hsjpvdpq ")).toBe("B0HSJPVDPQ");

    const outRoot = path.join(sandbox, "out");
    const legacyRun = path.join(outRoot, "20261128-100000-b0hs9xktqt");
    const emptyStub = path.join(outRoot, "20261127-202200-b0hs9xktqt");
    await mkdir(legacyRun, { recursive: true });
    await mkdir(emptyStub, { recursive: true });

    await writeFile(path.join(legacyRun, "01-result.png"), Buffer.from("img"));
    await writeFile(path.join(legacyRun, "02-result.mp4"), Buffer.from("vid"));
    await writeFile(
      path.join(legacyRun, "meta.json"),
      JSON.stringify({ input: "B0HS9XKTQT", savedAt: "2026-11-28T10:00:00.000Z" }),
    );
    await writeFile(
      path.join(legacyRun, "published.json"),
      JSON.stringify([{ publishedAt: "2026-11-28T10:05:00.000Z", mode: "carousel", files: ["01-result.png"] }]),
    );

    const res = await run.migrateLegacyOutputs(outRoot);
    expect(res.removedEmpty).toEqual(["20261127-202200-b0hs9xktqt"]);
    expect(res.moved).toEqual([
      { from: "20261128-100000-b0hs9xktqt", to: "B0HS9XKTQT/20261128-100000", carousels: 1, reels: 1 },
    ]);

    const destDir = path.join(outRoot, "B0HS9XKTQT", "20261128-100000");
    expect(existsSync(path.join(destDir, "carousels", "01-result.png"))).toBe(true);
    expect(existsSync(path.join(destDir, "reels", "02-result.mp4"))).toBe(true);

    const meta = JSON.parse(await readFile(path.join(destDir, "meta.json"), "utf8"));
    expect(meta.asin).toBe("B0HS9XKTQT");
    expect(meta.carousels).toEqual(["carousels/01-result.png"]);
    expect(meta.reels).toEqual(["reels/02-result.mp4"]);

    const pub = JSON.parse(await readFile(path.join(destDir, "published.json"), "utf8"));
    expect(pub[0].files).toEqual(["carousels/01-result.png"]);

    // Second call is idempotent
    const second = await run.migrateLegacyOutputs(outRoot);
    expect(second.moved).toEqual([]);
    expect(second.removedEmpty).toEqual([]);
  });

  test("dedupeAsinGenerations keeps only the latest populated generation per ASIN and deletes older duplicates", async () => {
    const run = await import(`${pathToFileURL(path.join(sandbox, "src", "run.ts")).href}?t=${Date.now()}`);
    const outRoot = path.join(sandbox, "out");
    const older = path.join(outRoot, "B0DUP12345", "20261127-100000");
    const latest = path.join(outRoot, "B0DUP12345", "20261128-110000");
    const emptyFailed = path.join(outRoot, "B0DUP12345", "20261128-120000");

    await mkdir(path.join(older, "carousels"), { recursive: true });
    await mkdir(path.join(latest, "carousels"), { recursive: true });
    await mkdir(emptyFailed, { recursive: true });

    await writeFile(path.join(older, "carousels", "01-carousel.png"), Buffer.from("old"));
    await writeFile(path.join(older, "meta.json"), JSON.stringify({ asin: "B0DUP12345", savedAt: "2026-11-27T10:00:00.000Z" }));

    await writeFile(path.join(latest, "carousels", "01-carousel.png"), Buffer.from("new"));
    await writeFile(path.join(latest, "meta.json"), JSON.stringify({ asin: "B0DUP12345", savedAt: "2026-11-28T11:00:00.000Z" }));

    await writeFile(path.join(emptyFailed, "meta.json"), JSON.stringify({ asin: "B0DUP12345", savedAt: "2026-11-28T12:00:00.000Z", files: [] }));

    await writeFile(
      path.join(outRoot, ".hosted.json"),
      JSON.stringify({
        "B0DUP12345/20261127-100000/carousels/01-carousel.png": { url: "https://files.catbox.moe/old.jpg", size: 3 },
        "B0DUP12345/20261128-110000/carousels/01-carousel.png": { url: "https://files.catbox.moe/new.jpg", size: 3 },
      }),
    );

    const reports = await run.dedupeAsinGenerations(outRoot);
    expect(reports).toHaveLength(1);
    expect(reports[0].asin).toBe("B0DUP12345");
    expect(reports[0].kept).toBe("B0DUP12345/20261128-110000");
    expect(reports[0].removed.sort()).toEqual(["B0DUP12345/20261127-100000", "B0DUP12345/20261128-120000"]);

    expect(existsSync(older)).toBe(false);
    expect(existsSync(emptyFailed)).toBe(false);
    expect(existsSync(latest)).toBe(true);

    const hosted = JSON.parse(await readFile(path.join(outRoot, ".hosted.json"), "utf8"));
    expect(Object.keys(hosted)).toEqual(["B0DUP12345/20261128-110000/carousels/01-carousel.png"]);
  });
});

describe("src/agent.ts", () => {
  const realFetch = globalThis.fetch;
  const envBackup: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ["GROQ_API_KEY", "GROQ_MODEL", "GEMINI_API_KEY", "GEMINI_MODEL"]) {
      envBackup[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("deterministic router adds accounts, starts generation, and triggers ASIN Instagram pipeline", async () => {
    const { runChatTurn } = await import("../src/agent");
    const calls: string[] = [];
    const deps: import("../src/agent").AgentDeps = {
      getSnapshot: async () => ({
        country: "IN",
        running: false,
        progress: { phase: "idle", item: null, note: "", runId: null },
        accounts: {
          rotateAfterNewGeneration: true,
          cursor: 0,
          total: 1,
          enabledCount: 1,
          readyCount: 1,
          usedCount: 0,
          activeAccountId: "a1",
          accounts: [],
        },
        instagram: { connected: true, username: "aurnecom", igUserId: "123", brand: "aurnecom", error: null },
        library: [],
        scrapes: [],
      }),
      addAccounts: async (input) => {
        calls.push(`add:${input.bulk}`);
        return { added: 2, skipped: 0, accounts: [], nextAccountLabel: "a@b.com" };
      },
      manageAccount: async (input) => {
        calls.push(`manage:${input.action}`);
        return {
          message: "ok",
          pool: {
            rotateAfterNewGeneration: true,
            cursor: 0,
            total: 0,
            enabledCount: 0,
            readyCount: 0,
            usedCount: 0,
            activeAccountId: null,
            accounts: [],
          },
        };
      },
      scrapeAsin: async (asin) => ({ asin, url: "", scrapedAt: "", summary: { asin, title: "Demo", url: "", scrapedAt: "", brand: null, price: null, currency: null, listPrice: null, inStock: null, stockText: null, stars: null, reviews: null, category: null, thumbnail: null, imageCount: 0, seller: null }, item: {} }),
      startGeneration: async (input) => {
        const list = input.asins?.length ? input.asins : [input.asin];
        calls.push(`gen:${list.join(",")}`);
        return { queued: true, asin: input.asin, queuedAsins: list, accountLabel: "a@b.com", accountEmail: "a@b.com" };
      },
      publishAsin: async (input) => ({
        runId: `${input.asin}/20261128`,
        asin: input.asin,
        published: [{ mediaId: "m1", permalink: "https://www.instagram.com/p/test/", mode: "carousel", username: "aurnecom" }],
        captions: [],
      }),
      runPipeline: async (input) => {
        calls.push(`pipe:${input.asin}:${input.publishModes.join("+")}`);
        return { stage: "started_background", asin: input.asin, accountLabel: "a@b.com", publishModes: input.publishModes };
      },
    };

    const addTurn = await runChatTurn(
      [{ id: "1", role: "user", text: "a@b.com:pw1\nc@d.com:pw2", createdAt: "" }],
      deps,
    );
    expect(addTurn.provider).toBe("router");
    expect(addTurn.actions[0].tool).toBe("add_accounts_pool");
    expect(calls[0]).toContain("a@b.com:pw1");

    const genTurn = await runChatTurn(
      [{ id: "2", role: "user", text: "generate B0DEMO1234", createdAt: "" }],
      deps,
    );
    expect(genTurn.actions[0].tool).toBe("start_generation");
    expect(calls[1]).toBe("gen:B0DEMO1234");

    const multiGenTurn = await runChatTurn(
      [{ id: "2b", role: "user", text: "generate B0MULTI111 B0MULTI222", createdAt: "" }],
      deps,
    );
    expect(multiGenTurn.actions[0].tool).toBe("start_generation");
    expect(calls[2]).toBe("gen:B0MULTI111,B0MULTI222");

    const pipeTurn = await runChatTurn(
      [{ id: "3", role: "user", text: "generate B0PIPE9999 and share carousel & reel on instagram", createdAt: "" }],
      deps,
    );
    expect(pipeTurn.actions[0].tool).toBe("run_asin_pipeline");
    expect(calls[3]).toBe("pipe:B0PIPE9999:carousel+reel");
  });

  test("Groq tool-calling loop executes requested tool and summarizes output", async () => {
    const { runChatTurn } = await import("../src/agent");
    process.env.GROQ_API_KEY = "test-groq-key";
    let step = 0;
    globalThis.fetch = (async () => {
      step++;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "tc_1", type: "function", function: { name: "get_studio_status", arguments: "{}" } }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "You have 1 unused Pixii account ready." } }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const deps: import("../src/agent").AgentDeps = {
      getSnapshot: async () => ({
        country: "IN",
        running: false,
        progress: { phase: "idle", item: null, note: "", runId: null },
        accounts: { rotateAfterNewGeneration: true, cursor: 0, total: 1, enabledCount: 1, readyCount: 1, usedCount: 0, activeAccountId: "a1", accounts: [] },
        instagram: { connected: true, username: "aurnecom", igUserId: "123", brand: "aurnecom", error: null },
        library: [],
        scrapes: [],
      }),
      addAccounts: async () => ({ added: 0, skipped: 0, accounts: [], nextAccountLabel: null }),
      manageAccount: async () => ({
        message: "ok",
        pool: { rotateAfterNewGeneration: true, cursor: 0, total: 0, enabledCount: 0, readyCount: 0, usedCount: 0, activeAccountId: null, accounts: [] },
      }),
      scrapeAsin: async (asin) => ({ asin, url: "", scrapedAt: "", summary: { asin, title: "", url: "", scrapedAt: "", brand: null, price: null, currency: null, listPrice: null, inStock: null, stockText: null, stars: null, reviews: null, category: null, thumbnail: null, imageCount: 0, seller: null }, item: {} }),
      startGeneration: async (input) => ({ queued: true, asin: input.asin, accountLabel: null, accountEmail: null }),
      publishAsin: async (input) => ({ runId: "", asin: input.asin, published: [], captions: [] }),
      runPipeline: async (input) => ({ stage: "started_background", asin: input.asin, accountLabel: null, publishModes: input.publishModes }),
    };

    const res = await runChatTurn([{ id: "1", role: "user", text: "status please", createdAt: "" }], deps);
    expect(res.provider).toBe("groq");
    expect(res.actions).toHaveLength(1);
    expect(res.actions[0].tool).toBe("get_studio_status");
    expect(res.text).toContain("1 unused Pixii account ready");
  });
});

describe("src/autodm.ts", () => {
  let sandbox = "";
  let prevGemini: string | undefined;
  let prevGroq: string | undefined;
  let prevFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    sandbox = await makeSandbox();
    prevGemini = process.env.GEMINI_API_KEY;
    prevGroq = process.env.GROQ_API_KEY;
    prevFetch = globalThis.fetch;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
  });

  afterEach(async () => {
    globalThis.fetch = prevFetch;
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    else delete process.env.GEMINI_API_KEY;
    if (prevGroq !== undefined) process.env.GROQ_API_KEY = prevGroq;
    else delete process.env.GROQ_API_KEY;
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("writeDmReplies generates 1-2 short Name + CTA + Regards variations", async () => {
    const cap = await import(`../src/captions.ts?dm=${Date.now()}`);
    const fallback = await cap.writeDmReplies({
      asin: "B0HSJPVDPQ",
      product: "Stainless Steel Soap Dispenser Pump",
      brand: "aurnecom",
      count: 2,
    });
    expect(fallback.provider).toBe("template");
    expect(fallback.variations.length).toBe(2);
    for (const v of fallback.variations) {
      expect(v.length).toBeLessThanOrEqual(360);
      expect(v).toContain("{name}");
      expect(v).toContain("{link}");
      expect(v.toLowerCase()).toContain("regards");
      expect(v).toContain("@aurnecom");
    }
    expect(fallback.commentReplies.length).toBe(3);
    for (const cr of fallback.commentReplies) {
      expect(cr.length).toBeLessThanOrEqual(140);
      expect(cr).toContain("{name}");
      expect(cr).not.toContain("{link}");
    }

    process.env.GEMINI_API_KEY = "test-gem-key";
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      variations: [
                        "Hey {name}! Love the interest — tap below for the Stainless Steel Soap Dispenser:\n{link}\nRegards,\n@aurnecom",
                        "Hi {name}! Grab full specs and today's price here:\n{link}\nRegards,\n@aurnecom",
                      ],
                      commentReplies: [
                        "Hi {name}, check your DM — just sent the link!",
                        "Link dropped in your DMs, {name}!",
                        "Sent it over to your inbox, {name}!",
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const aiOut = await cap.writeDmReplies({
      asin: "B0HSJPVDPQ",
      product: "Stainless Steel Soap Dispenser Pump",
      brand: "aurnecom",
      count: 2,
    });
    expect(aiOut.provider).toBe("gemini");
    expect(aiOut.variations.length).toBe(2);
    expect(aiOut.variations[0]).toContain("{name}");
    expect(aiOut.variations[1]).toContain("Regards");
    expect(aiOut.commentReplies.length).toBe(3);
    expect(aiOut.commentReplies[0]).toContain("check your DM");
  });

  test("maps per-Reel variations, resolves commenter name or @username, posts rotated comment reply after DM, and deduplicates replies", async () => {
    const dm = await import(`../src/autodm.ts?t=${Date.now()}`);
    const outRoot = path.join(sandbox, "out");

    expect(() =>
      dm.upsertAutoDmRule(outRoot, { mediaId: "r1", link: "not-a-url", enabled: true }),
    ).toThrow("valid link");

    expect(dm.displayNameForComment({ name: "Vraj Shah", username: "vraj" })).toBe("Vraj");
    expect(dm.displayNameForComment({ username: "alice" })).toBe("@alice");

    const { rule } = dm.upsertAutoDmRule(outRoot, {
      mediaId: "r1",
      permalink: "https://instagram.com/reel/r1",
      asin: "B0HSJPVDPQ",
      link: "https://www.amazon.in/dp/B0HSJPVDPQ",
      variations: [
        "Hi {name}! Here is your direct link:\n{link}\nRegards\n@{brand}",
        "Hey {name}! Check out full details here:\n{link}\nRegards\n@{brand}",
      ],
      commentReplyEnabled: true,
      commentReplies: [
        "Hi {name}, check your DM — link sent!",
        "Sent to your DMs, {name}! Check requests too.",
      ],
      keywords: "link, price",
      enabled: true,
    });
    expect(rule.keywords).toEqual(["link", "price"]);
    expect(rule.variations.length).toBe(2);
    expect(rule.commentReplyEnabled).toBe(true);
    expect(rule.commentReplies.length).toBe(2);
    expect(dm.renderDmText(rule, { username: "alice" }, { brand: "aurnecom", variationIndex: 0 })).toBe(
      "Hi @alice! Here is your direct link:\nhttps://www.amazon.in/dp/B0HSJPVDPQ\nRegards\n@aurnecom",
    );

    const sent: Array<{ commentId: string; text: string }> = [];
    const commentRepliesSent: Array<{ commentId: string; text: string }> = [];
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 10 * 86_400_000).toISOString();

    const deps: import("../src/autodm").AutoDmRunnerDeps = {
      ownUsername: "aurnecom",
      brand: "aurnecom",
      fetchComments: async () => [
        { id: "c_own", text: "link", username: "aurnecom", timestamp: nowIso },
        { id: "c_old", text: "price pls", username: "bob", timestamp: oldIso },
        { id: "c_nomatch", text: "nice video!", username: "carol", timestamp: nowIso },
        { id: "c_ok1", text: "Send link please", username: "dave", fromId: "igsid_dave", timestamp: nowIso },
        { id: "c_ok2", text: "Price?", username: "eve", fromId: "igsid_eve", timestamp: nowIso },
      ],
      resolveUserName: async (comment) => (comment.fromId === "igsid_dave" ? "Dave Patel" : null),
      sendReply: async (commentId, text) => {
        sent.push({ commentId, text });
        return { messageId: `msg_${sent.length}` };
      },
      sendCommentReply: async (commentId, text) => {
        commentRepliesSent.push({ commentId, text });
        return { id: `cr_${commentRepliesSent.length}` };
      },
    };

    const first = await dm.processAutoDmRules(outRoot, deps);
    expect(first.matched).toBe(2);
    expect(first.sent).toBe(2);
    expect(first.commentReplied).toBe(2);
    expect(sent).toEqual([
      {
        commentId: "c_ok1",
        text: "Hi Dave! Here is your direct link:\nhttps://www.amazon.in/dp/B0HSJPVDPQ\nRegards\n@aurnecom",
      },
      {
        commentId: "c_ok2",
        text: "Hey @eve! Check out full details here:\nhttps://www.amazon.in/dp/B0HSJPVDPQ\nRegards\n@aurnecom",
      },
    ]);
    expect(commentRepliesSent).toEqual([
      { commentId: "c_ok1", text: "Hi Dave, check your DM — link sent!" },
      { commentId: "c_ok2", text: "Sent to your DMs, @eve! Check requests too." },
    ]);

    // When DM fails, public comment reply must NOT be posted
    const failingPass = await dm.processAutoDmRules(outRoot, {
      ...deps,
      fetchComments: async () => [{ id: "c_fail", text: "link", username: "frank", timestamp: nowIso }],
      sendReply: async () => {
        throw new Error("DM delivery blocked");
      },
    });
    expect(failingPass.failed).toBe(1);
    expect(failingPass.commentReplied).toBe(0);
    expect(commentRepliesSent.length).toBe(2);

    // Second pass must skip already-replied comments
    const second = await dm.processAutoDmRules(outRoot, deps);
    expect(second.matched).toBe(0);
    expect(second.sent).toBe(0);
    expect(dm.loadAutoDmState(outRoot).rules.r1.sentCount).toBe(2);

    dm.deleteAutoDmRule(outRoot, "r1");
    expect(dm.loadAutoDmState(outRoot).rules.r1).toBeUndefined();
    expect(dm.loadAutoDmState(outRoot).deletedRuleIds).toContain("r1");

    // Defaults to Amazon ASIN link whenever no explicit link is configured
    const defOut = dm.upsertAutoDmRule(outRoot, {
      mediaId: "r_def",
      asin: "B0HMDCLDBB",
      country: "IN",
      enabled: true,
    });
    expect(defOut.rule.link).toBe("https://www.amazon.in/dp/B0HMDCLDBB");
    expect(dm.resolveProductLink({ link: "", asin: "B0HMDCLDBB" })).toBe("https://www.amazon.in/dp/B0HMDCLDBB");
  });
});

describe("verifyRunCompleteness + repairRunFromMetaUrls + dedupe preservation", () => {
  let sandbox = "";
  let server: import("node:http").Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
    sandbox = "";
  });

  test("detects incomplete images/reels, repairs missing URLs without duplicates, and prefers complete runs during dedupe", async () => {
    const http = await import("node:http");
    sandbox = await makeSandbox();
    const run = await import(`${pathToFileURL(path.join(sandbox, "src", "run.ts")).href}?t=${Date.now()}`);
    const outRoot = path.join(sandbox, "out");
    const incompleteDir = path.join(outRoot, "B0VERIFY11", "20261129-100000");
    await mkdir(path.join(incompleteDir, "carousels"), { recursive: true });
    await mkdir(path.join(incompleteDir, "reels"), { recursive: true });

    const img1 = Buffer.alloc(12_000, 1);
    const img2 = Buffer.alloc(14_000, 2);
    const vid1 = Buffer.alloc(18_000, 3);
    const vid2 = Buffer.alloc(22_000, 4);

    await new Promise<void>((resolve) => {
      server = http.createServer((req, res) => {
        const send = (buf: Buffer, mime: string) => {
          res.writeHead(200, { "content-type": mime, "content-length": String(buf.byteLength) });
          if (req.method === "HEAD") return res.end();
          res.end(buf);
        };
        if (req.url === "/img1.png") return send(img1, "image/png");
        if (req.url === "/img2.png") return send(img2, "image/png");
        if (req.url === "/vid1.mp4") return send(vid1, "video/mp4");
        if (req.url === "/vid2.mp4") return send(vid2, "video/mp4");
        res.writeHead(404).end();
      });
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server!.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // Legacy partial run: only 1 of 2 images & 1 of 2 videos saved on disk
    await writeFile(path.join(incompleteDir, "carousels", "01-carousel.png"), img1);
    await writeFile(path.join(incompleteDir, "reels", "01-reel.mp4"), vid1);
    await writeFile(
      path.join(incompleteDir, "meta.json"),
      JSON.stringify({
        asin: "B0VERIFY11",
        generationId: "20261129-100000",
        savedAt: "2026-11-29T10:00:00.000Z",
        mediaUrls: [`${base}/img1.png`, `${base}/img2.png`, `${base}/vid1.mp4`, `${base}/vid2.mp4`],
        carousels: ["carousels/01-carousel.png"],
        reels: ["reels/01-reel.mp4"],
      }),
    );

    const cfgLike = {
      url: "http://127.0.0.1/listing-builder",
      videoFormats: ["Talking UGC", "Listing Video"],
      output: { minBytes: 8_000 },
    };

    const before = await run.verifyRunCompleteness(incompleteDir, cfgLike);
    expect(before.complete).toBe(false);
    expect(before.missingCarousels).toBe(1);
    expect(before.missingReels).toBe(1);
    expect(before.recoverableUrls).toBeGreaterThanOrEqual(2);

    const repaired = await run.repairRunFromMetaUrls(incompleteDir, cfgLike);
    expect(repaired.repaired).toBe(2);
    expect(repaired.verification.complete).toBe(true);
    expect(repaired.verification.carouselsSaved).toBe(2);
    expect(repaired.verification.reelsSaved).toBe(2);

    // Newer broken partial rerun (only 1 file) must NOT overwrite complete run
    const worseNewerDir = path.join(outRoot, "B0VERIFY11", "20261129-110000");
    await mkdir(path.join(worseNewerDir, "carousels"), { recursive: true });
    await writeFile(path.join(worseNewerDir, "carousels", "01-carousel.png"), img1);
    await writeFile(
      path.join(worseNewerDir, "meta.json"),
      JSON.stringify({
        asin: "B0VERIFY11",
        generationId: "20261129-110000",
        savedAt: "2026-11-29T11:00:00.000Z",
        verification: { complete: false },
      }),
    );

    const reports = await run.dedupeAsinGenerations(outRoot, { onlyAsin: "B0VERIFY11" });
    expect(reports).toHaveLength(1);
    expect(reports[0].kept).toBe("B0VERIFY11/20261129-100000");
    expect(reports[0].removed).toEqual(["B0VERIFY11/20261129-110000"]);
    expect(existsSync(incompleteDir)).toBe(true);
    expect(existsSync(worseNewerDir)).toBe(false);
  });
});

describe("src/audio.ts + parallel Instagram publish + agent batch publish", () => {
  let sandbox = "";
  const realFetch = globalThis.fetch;
  let prevGemini: string | undefined;
  let prevGroq: string | undefined;

  beforeEach(async () => {
    sandbox = await makeSandbox();
    prevGemini = process.env.GEMINI_API_KEY;
    prevGroq = process.env.GROQ_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    else delete process.env.GEMINI_API_KEY;
    if (prevGroq !== undefined) process.env.GROQ_API_KEY = prevGroq;
    else delete process.env.GROQ_API_KEY;
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("synthesizes instrumental presets, validates uploads, and renders musical Slide 1 & slideshow videos", async () => {
    const audio = await import(`../src/audio.ts?t=${Date.now()}`);
    const outRoot = path.join(sandbox, "out");
    const ff = await audio.findFfmpeg();
    expect(ff).toBeTruthy();

    const presetFile = await audio.ensurePresetAudioFile(outRoot, "lofi-chill");
    expect(existsSync(presetFile)).toBe(true);
    expect((await stat(presetFile)).size).toBeGreaterThan(10_000);

    await expect(audio.saveUploadedAudio(outRoot, "bad.exe", Buffer.from("nope"))).rejects.toThrow("Supported audio");
    const saved = await audio.saveUploadedAudio(outRoot, "chill-beat.mp3", Buffer.from("ID3-mock-mp3-data"));
    expect(saved.name).toContain("chill-beat-");
    expect((await audio.listUploadedAudio(outRoot)).length).toBe(1);

    // Create 2 small valid PNGs using minimal Playwright canvas or 1x1 valid PNG -> upscale cleanly in ffmpeg
    // 1x1 red PNG bytes scaled cleanly by ffmpeg scale=1080:1350
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABQCAIAAAAm3eQSAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAmElEQVR4nNXOQQ0AIBDAsJFMJVIQTxBxD7Iq6Dr7UiZxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEufvwNQDgBUDEKrKFroAAAAASUVORK5CYII=",
      "base64",
    );
    const img1 = path.join(outRoot, "s1.png");
    const img2 = path.join(outRoot, "s2.png");
    await writeFile(img1, tinyPng);
    await writeFile(img2, tinyPng);

    const coverMp4 = await audio.renderCoverSlideWithAudio({
      outRoot,
      imagePath: img1,
      audioPath: presetFile,
      durationSec: 4,
    });
    expect(existsSync(coverMp4)).toBe(true);
    expect((await stat(coverMp4)).size).toBeGreaterThan(10_000);

    const reelMp4 = await audio.renderCarouselSlideshowVideo({
      outRoot,
      imagePaths: [img1, img2],
      audioPath: presetFile,
      slideSec: 2,
    });
    expect(existsSync(reelMp4)).toBe(true);
    expect((await stat(reelMp4)).size).toBeGreaterThan(10_000);
  }, 45_000);

  test("searchIgAudio queries catalog, publishToInstagram parallelizes child containers while keeping order, and Reel attaches audio_configuration", async () => {
    const ig = await import(`../src/instagram.ts?t=${Date.now()}`);
    const order: string[] = [];
    let activeChildren = 0;
    let maxChildren = 0;
    let capturedAudioConfig = "";
    let seq = 0;

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body ? String(init.body) : "";
      if (url.includes("/ig_audio?")) {
        return new Response(
          JSON.stringify({
            audio: [
              { audio_id: "aud_1", title: "Peaceful Piano", display_artist: "Dr. Pheel", duration_in_ms: 176000, audio_type: "music", download_url: "https://cdn.example.com/p.m4a" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/1/media")) {
        if (body.includes("is_carousel_item=true")) {
          activeChildren += 1;
          maxChildren = Math.max(maxChildren, activeChildren);
          await new Promise((r) => setTimeout(r, 25));
          activeChildren -= 1;
          seq += 1;
          const idxMatch = /slide-(\d+)\./.exec(body);
          if (idxMatch) order.push(`${seq}:${idxMatch[1]}`);
          return new Response(JSON.stringify({ id: `child_${idxMatch?.[1] ?? seq}` }), { status: 200 });
        }
        const params = new URLSearchParams(body);
        if (params.get("audio_configuration")) capturedAudioConfig = params.get("audio_configuration") || "";
        return new Response(JSON.stringify({ id: body.includes("CAROUSEL") ? `parent_${params.get("children")}` : "reel_c1" }), { status: 200 });
      }
      if (url.includes("fields=status_code")) {
        return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
      }
      if (url.endsWith("/1/media_publish")) {
        const cid = new URLSearchParams(body).get("creation_id") || "pub";
        return new Response(JSON.stringify({ id: `pub_${cid}` }), { status: 200 });
      }
      if (url.includes("fields=permalink")) {
        return new Response(JSON.stringify({ permalink: "https://instagram.com/p/parallel" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const igOnly = await ig.searchIgAudio("IG_tok", "1", "piano");
    expect(igOnly.supported).toBe(false);

    const search = await ig.searchIgAudio("EAA_tok", "1", "piano");
    expect(search.supported).toBe(true);
    expect(search.tracks[0].audioId).toBe("aud_1");

    const pubCar = await ig.publishToInstagram({
      token: "EAA_tok",
      igUserId: "1",
      caption: "Parallel carousel",
      media: [
        { url: "https://cdn.example.com/slide-1.mp4", kind: "video" },
        { url: "https://cdn.example.com/slide-2.jpg", kind: "image" },
        { url: "https://cdn.example.com/slide-3.jpg", kind: "image" },
        { url: "https://cdn.example.com/slide-4.jpg", kind: "image" },
      ],
    });
    expect(maxChildren).toBeGreaterThanOrEqual(2);
    expect(pubCar.mediaId).toBe("pub_parent_child_1,child_2,child_3,child_4");

    await ig.publishToInstagram({
      token: "EAA_tok",
      igUserId: "1",
      caption: "Musical reel",
      media: [{ url: "https://cdn.example.com/slideshow.mp4", kind: "video" }],
      audioId: "aud_1",
      audioVolume: 100,
      videoVolume: 0,
    });
    expect(JSON.parse(capturedAudioConfig)).toEqual({ audio_id: "aud_1", audio_volume: 100, video_volume: 0 });
  });

  test("agent deterministic router supports multi-ASIN parallel publishing with instrumental music", async () => {
    const agent = await import(`../src/agent.ts?t=${Date.now()}`);
    let capturedBatch: any = null;
    const mockDeps: import("../src/agent").AgentDeps = {
      getSnapshot: async () => ({
        country: "IN",
        running: false,
        progress: { phase: "idle", item: null, note: "", runId: null },
        accounts: { total: 0, readyCount: 0, usedCount: 0, disabledCount: 0, exhaustedCount: 0, needsLoginCount: 0, activeAccountId: null, nextAccountId: null, rotateAfterNewGeneration: true, accounts: [] },
        instagram: { connected: true, username: "aurnecom", igUserId: "1", brand: "aurnecom", error: null },
        library: [],
        scrapes: [],
      }),
      addAccounts: async () => ({ added: 0, skipped: 0, accounts: [], nextAccountId: null } as any),
      manageAccount: async () => ({ message: "ok", pool: {} as any }),
      scrapeAsin: async () => ({} as any),
      startGeneration: async () => ({ queued: true, asin: "B0", accountLabel: null, accountEmail: null }),
      publishAsin: async () => ({ runId: "r", asin: "B0", published: [], captions: [] }),
      runPipeline: async () => ({ stage: "published_existing", runId: "r", asin: "B0", published: [] }),
      publishBatch: async (input) => {
        capturedBatch = input;
        return {
          queuedCount: 4,
          skipped: [],
          jobs: [
            { id: "p1", asin: "B0AAA11111", mode: "carousel", phase: "queued" },
            { id: "p2", asin: "B0BBB22222", mode: "carousel", phase: "queued" },
          ],
        };
      },
    };

    const res = await agent.runChatTurn(
      [{ id: "1", role: "user", text: "Publish B0AAA11111 and B0BBB22222 carousel and reel in parallel with instrumental music", createdAt: new Date().toISOString() }],
      mockDeps,
    );
    expect(res.provider).toBe("router");
    expect(capturedBatch.asins).toEqual(["B0AAA11111", "B0BBB22222"]);
    expect(capturedBatch.modes).toEqual(["carousel", "reel"]);
    expect(capturedBatch.music).toEqual({ source: "preset", presetId: "lofi-chill", delivery: "carousel_slide1" });
    expect(res.text).toContain("Queued 4 parallel Instagram publish job(s)");
  });

  test("extractAsin, cached scrape caption reuse, and agent write_caption skip redundant scrapes", async () => {
    const amazon = await import(`../src/amazon.ts?t=${Date.now()}`);
    expect(amazon.extractAsin("https://www.amazon.in/Some-Product/dp/b0hs9xktqt/ref=sr_1_1")).toBe("B0HS9XKTQT");
    expect(amazon.extractAsin("https://www.amazon.com/gp/product/B0TEST9999?tag=abc")).toBe("B0TEST9999");
    expect(amazon.extractAsin("bad")).toBeNull();

    const realFetch = globalThis.fetch;
    let htmlFetches = 0;
    globalThis.fetch = (async () => {
      htmlFetches += 1;
      return new Response("<title>Should not be fetched</title>", { status: 200 });
    }) as typeof fetch;
    try {
      const { writeCaption } = await import(`../src/captions.ts?t=${Date.now()}-${Math.random()}`);
      const cap = await writeCaption({
        asin: "B0CACHED01",
        brand: "@aureonclips",
        count: 3,
        scrape: {
          asin: "B0CACHED01",
          url: "https://www.amazon.in/dp/B0CACHED01",
          scrapedAt: "2026-12-01T10:00:00.000Z",
          summary: {
            asin: "B0CACHED01",
            title: "Cached Steel Dispenser",
            brand: "AUREON",
            url: "https://www.amazon.in/dp/B0CACHED01",
            scrapedAt: "2026-12-01T10:00:00.000Z",
            price: 499,
            currency: "₹",
            listPrice: 899,
            inStock: true,
            stockText: "In stock",
            stars: 4.7,
            reviews: 44,
            category: "Home",
            thumbnail: "",
            imageCount: 5,
            seller: "AUREON",
          },
          item: { features: ["Rustproof body"] },
        },
      });
      expect(htmlFetches).toBe(0);
      expect(cap.usedScrape).toBe(true);
      expect(cap.product).toBe("Cached Steel Dispenser");
    } finally {
      globalThis.fetch = realFetch;
    }

    const agent = await import(`../src/agent.ts?t=${Date.now()}`);
    let scrapeCalls = 0;
    let captionCalls = 0;
    const mockDeps: import("../src/agent").AgentDeps = {
      getSnapshot: async () => ({
        country: "IN",
        running: false,
        progress: { phase: "idle", item: null, note: "", runId: null },
        accounts: { total: 0, readyCount: 0, usedCount: 0, disabledCount: 0, exhaustedCount: 0, needsLoginCount: 0, activeAccountId: null, nextAccountId: null, rotateAfterNewGeneration: true, accounts: [] },
        instagram: { connected: true, username: "aurnecom", igUserId: "1", brand: "aurnecom", error: null },
        library: [],
        scrapes: [],
      }),
      addAccounts: async () => ({ added: 0, skipped: 0, accounts: [], nextAccountId: null } as any),
      manageAccount: async () => ({ message: "ok", pool: {} as any }),
      scrapeAsin: async () => {
        scrapeCalls += 1;
        return {} as any;
      },
      writeCaption: async ({ asin, mode }) => {
        captionCalls += 1;
        return {
          text: `Cached ${mode} copy for ${asin}`,
          cta: `Search ${asin}`,
          provider: "template",
          product: "Cached Product",
          usedScrape: true,
          scrapeCached: true,
        };
      },
      startGeneration: async () => ({ queued: true, asin: "B0", accountLabel: null, accountEmail: null }),
      publishAsin: async () => ({ runId: "r", asin: "B0", published: [], captions: [] }),
      runPipeline: async () => ({ stage: "published_existing", runId: "r", asin: "B0", published: [] }),
    };

    const reply = await agent.runChatTurn(
      [{ id: "c1", role: "user", text: "Write a reel caption for B0CACHED01", createdAt: new Date().toISOString() }],
      mockDeps,
    );
    expect(reply.provider).toBe("router");
    expect(scrapeCalls).toBe(0);
    expect(captionCalls).toBe(1);
    expect(reply.text).toContain("reused cached ASIN info");
    expect(reply.text).toContain("Cached reel copy for B0CACHED01");
  });

  test("CRUD helpers handle manual scrape create/edit/delete, uploaded audio delete, and Auto-DM log clear", async () => {
    const box = await makeSandbox();
    try {
      const amazon = await import(`${pathToFileURL(path.join(box, "src", "amazon.ts")).href}?t=${Date.now()}`);
      const created = await amazon.saveManualScrape({
        asin: "b0crud0001",
        title: "Manual Organizer",
        brand: "AUREON",
        price: 399,
        currency: "₹",
        features: ["Point one", "Point two"],
        description: "Initial description",
      });
      expect(created.asin).toBe("B0CRUD0001");
      expect(created.summary.price).toBe(399);

      const updated = await amazon.saveManualScrape({
        asin: "B0CRUD0001",
        title: "Updated Organizer Pro",
        price: 449,
      });
      expect(updated.summary.title).toBe("Updated Organizer Pro");
      expect(updated.summary.brand).toBe("AUREON");
      expect((updated.item.features ?? []).length).toBe(2);
      expect(await amazon.deleteScrape("B0CRUD0001")).toBe(1);
      expect(await amazon.loadScrape("B0CRUD0001")).toBeNull();

      const audio = await import(`${pathToFileURL(path.join(box, "src", "audio.ts")).href}?t=${Date.now()}`);
      const up = await audio.saveUploadedAudio(path.join(box, "out"), "demo.mp3", Buffer.from("ID3-test-audio"));
      expect((await audio.listUploadedAudio(path.join(box, "out"))).some((x) => x.name === up.name)).toBe(true);
      expect(await audio.deleteUploadedAudio(path.join(box, "out"), up.name)).toBe(true);
      expect(await audio.listUploadedAudio(path.join(box, "out"))).toEqual([]);

      const autodm = await import(`${pathToFileURL(path.join(box, "src", "autodm.ts")).href}?t=${Date.now()}`);
      const outDir = path.join(box, "out");
      autodm.upsertAutoDmRule(outDir, { mediaId: "m1", enabled: true });
      const withLog = autodm.loadAutoDmState(outDir);
      withLog.rules.m1.sentCount = 3;
      withLog.logs = [{ at: new Date().toISOString(), mediaId: "m1", commentId: "c1", username: "u1", commentText: "hi", replyText: "hello", ok: true }];
      autodm.saveAutoDmState(outDir, withLog);
      expect(autodm.clearAutoDmLogs(outDir).logs).toEqual([]);
      const clearedHist = autodm.clearAutoDmHistory(outDir, ["m1", "m_other"]);
      expect(clearedHist.logs).toEqual([]);
      expect(clearedHist.rules.m1.sentCount).toBe(0);
      expect(clearedHist.rules.m1.enabled).toBe(true);
      expect(clearedHist.archivedMediaIds).toEqual(["m1", "m_other"]);
      expect(autodm.setAutoDmDefaultLink(outDir, "https://www.amazon.in/shop/test").defaultLink).toBe("https://www.amazon.in/shop/test");
      expect(autodm.unarchiveAutoDmMedia(outDir).archivedMediaIds).toEqual([]);

      const accMod = await import(`${pathToFileURL(path.join(box, "src", "accounts.ts")).href}?t=${Date.now()}`);
      const a1 = accMod.addAccount({ email: "used@example.com", label: "UsedOne" }).account;
      accMod.addAccount({ email: "fresh@example.com", label: "FreshOne" });
      accMod.updateAccount(a1.id, { status: "used" });
      const rem = accMod.removeUsedAccounts(true);
      expect(rem.removedIds).toEqual([a1.id]);
      expect(accMod.loadPool().accounts.map((a) => a.email)).toEqual(["fresh@example.com"]);

      const tunnelMod = await import(`../src/tunnel.ts?t=${Date.now()}`);
      expect(Array.isArray(tunnelMod.getLanUrls(4173))).toBe(true);
      const bin = tunnelMod.findCloudflaredBinary();
      expect(bin === null || typeof bin === "string").toBe(true);
      let seenPublicUrl: string | null = null;
      const staticHandle = tunnelMod.startCloudflareTunnel(4173, {
        publicUrl: "https://vm.aureon.test/",
        onUrl: (u: string | null) => {
          seenPublicUrl = u;
        },
      });
      expect(seenPublicUrl).toBe("https://vm.aureon.test");
      expect(staticHandle.getUrl()).toBe("https://vm.aureon.test");
      staticHandle.stop();

      const gdriveMod = await import(`${pathToFileURL(path.join(box, "src", "gdrive.ts")).href}?t=${Date.now()}`);
      const urls = gdriveMod.buildGDriveUrls("drv_123", true);
      expect(urls.viewUrl).toBe("https://drive.google.com/file/d/drv_123/view");
      expect(urls.directUrl).toContain("id=drv_123");

      const upFile = path.join(box, "out", "B0GD123456", "slide.jpg");
      await mkdir(path.dirname(upFile), { recursive: true });
      await writeFile(upFile, Buffer.from("jpeg-test-bytes"));
      globalThis.fetch = (async (input) => {
        const u = String(input);
        if (u.startsWith("https://script.google.com/")) {
          return new Response(JSON.stringify({ ok: true, fileId: "drv_script_99" }), { status: 200 });
        }
        if (u.includes("catbox.moe")) {
          return new Response("https://files.catbox.moe/drv_cdn.jpg", { status: 200 });
        }
        return new Response("err", { status: 500 });
      }) as typeof fetch;

      const mh2 = await import(`${pathToFileURL(path.join(box, "src", "mediahost.ts")).href}?t=${Date.now()}`);
      const asset = await mh2.publicMediaAsset(upFile, "B0GD123456", path.join(box, "out"), {
        permanent: true,
        gdrive: { scriptUrl: "https://script.google.com/macros/s/test/exec" },
      });
      expect(asset.url).toBe("https://files.catbox.moe/drv_cdn.jpg");
      expect(asset.driveFileId).toBe("drv_script_99");
      expect(asset.driveViewUrl).toBe("https://drive.google.com/file/d/drv_script_99/view");
    } finally {
      await rm(box, { recursive: true, force: true });
    }
  });
});

describe("src/branding.ts", () => {
  let sandbox = "";

  beforeEach(async () => {
    sandbox = await makeSandbox();
  });

  afterEach(async () => {
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("normalizes brand profiles, Pixii visual/video prompts, and page hashtags", async () => {
    const branding = await import(`${pathToFileURL(path.join(sandbox, "src", "branding.ts")).href}?t=${Date.now()}`);
    const prof = branding.normalizeBrandProfile(
      {
        brandName: "HomeSpark Finds",
        niche: "Smart Kitchen & Home Tools",
        visualStyle: "Bright clean minimalist aesthetic",
        watermarkText: "@homespark.in",
        watermarkPosition: "top-left",
        videoBrandNote: "Crisp upbeat Hindi demo",
        hashtags: "homespark smartkitchen #B0IGNOREME #kitchengadgets",
      },
      "@homespark.in",
    );
    expect(prof.brandName).toBe("HomeSpark Finds");
    expect(prof.watermarkText).toBe("@homespark.in");
    expect(prof.watermarkPosition).toBe("top-left");
    expect(branding.parseBrandHashtags(prof.hashtags)).toEqual(["#homespark", "#smartkitchen", "#kitchengadgets"]);

    const vp = branding.buildPixiiVisualPrompt({
      userPrompt: "Highlight silicone grip",
      profile: prof,
      username: "homespark.in",
    });
    expect(vp).toContain("Highlight silicone grip");
    expect(vp).toContain("Brand page: HomeSpark Finds (@homespark.in)");
    expect(vp).toContain("Smart Kitchen & Home Tools");
    expect(vp).toContain("Bright clean minimalist aesthetic");

    const vidPrompt = branding.buildBrandedVideoPrompt({
      baseVideoPrompt: "10s max Hindi product Reel",
      profile: prof,
      username: "homespark.in",
    });
    expect(vidPrompt).toContain("10s max Hindi product Reel");
    expect(vidPrompt).toContain("HomeSpark Finds (@homespark.in)");
    expect(vidPrompt).toContain("Crisp upbeat Hindi demo");
  });

  test("stamps frosted @handle watermarks onto Carousel images and MP4 Reels", async () => {
    const branding = await import(`${pathToFileURL(path.join(sandbox, "src", "branding.ts")).href}?t=${Date.now()}`);
    const audio = await import(`${pathToFileURL(path.join(sandbox, "src", "audio.ts")).href}?t=${Date.now()}`);

    const runDir = path.join(sandbox, "out", "B0BRAND123", "20261209-010000");
    await mkdir(path.join(runDir, "carousels"), { recursive: true });
    await mkdir(path.join(runDir, "reels"), { recursive: true });

    const browser = await chromium.launch({ headless: true });
    try {
      // Create a 640x800 PNG carousel image
      const page = await browser.newPage();
      const pngB64 = await page.evaluate(() => {
        const c = document.createElement("canvas");
        c.width = 640;
        c.height = 800;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillRect(0, 0, 640, 800);
        ctx.fillStyle = "#2563eb";
        ctx.fillRect(80, 120, 480, 480);
        return c.toDataURL("image/png").split(",")[1];
      });
      await page.close();

      const imgPath = path.join(runDir, "carousels", "01-carousel.png");
      const rawBuf = Buffer.from(pngB64, "base64");
      await writeFile(imgPath, rawBuf);

      const reels: string[] = [];
      const ffmpegPath = await audio.findFfmpeg().catch(() => null);
      if (ffmpegPath) {
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        const execAsync = promisify(execFile);
        const vidPath = path.join(runDir, "reels", "01-reel.mp4");
        await execAsync(ffmpegPath, [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=360x640:d=1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          vidPath,
        ]);
        reels.push("reels/01-reel.mp4");
      }

      const res = await branding.applyBrandingToRunMedia(runDir, {
        carousels: ["carousels/01-carousel.png"],
        reels,
        username: "page_two",
        profile: { watermarkText: "@page_two", watermarkEnabled: true, watermarkPosition: "bottom-right" },
        browser,
      });

      expect(res.watermarkText).toBe("@page_two");
      expect(res.stampedImages).toBe(1);
      const afterImg = await readFile(imgPath);
      expect(afterImg.subarray(0, 4).toString("hex")).toBe("89504e47");
      expect(afterImg.equals(rawBuf)).toBe(false);

      if (reels.length === 1) {
        expect(res.stampedVideos).toBe(1);
        const vidStat = await stat(path.join(runDir, "reels", "01-reel.mp4"));
        expect(vidStat.size).toBeGreaterThan(2000);
      }
    } finally {
      await browser.close();
    }
  }, 45_000);
});
