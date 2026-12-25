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
    expect(b.selectors.galleryTile).toContain("Gallery Image");
    expect(b.selectors.galleryGenerateButton).toContain("Generate Visual");
    expect(b.videoFormats).toEqual(["Talking UGC", "Talking UGC", "Listing Video"]);
    expect(b.galleryImageCount).toBe(0);
    expect(b.galleryPrompt).toBe(mod.DEFAULT_GALLERY_PROMPT);
    expect(mod.resolveGalleryPrompts("", 3)).toHaveLength(3);
    expect(mod.resolveGalleryPrompts("Clean marble countertop", 3).every((p) => p.includes("Clean marble countertop"))).toBe(true);
    expect(mod.resolveGalleryPrompts("Shot 1\nShot 2\nShot 3", 3)).toEqual(["Shot 1", "Shot 2", "Shot 3"]);
    expect(b.videoPrompt).toBe(mod.DEFAULT_VIDEO_PROMPT);
    expect(mod.DEFAULT_VIDEO_PROMPT).toContain("10s max");
    expect(mod.DEFAULT_VIDEO_PROMPT).toContain("0-2s Hook");
    expect(mod.DEFAULT_VIDEO_PROMPT).toContain("2-7s Demo");
    expect(mod.DEFAULT_VIDEO_PROMPT).toContain("7-10s CTA");
    expect(mod.DEFAULT_VIDEO_PROMPT).toContain("प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें");
    expect(mod.DEFAULT_VIDEO_PROMPT).toContain("comment anything to get the product link");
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
    cfg.galleryImageCount = 2;
    cfg.galleryPrompt = "Hero lifestyle shot\nMacro closeup shot";
    cfg.videoFormats = ["Listing Video"];
    cfg.videoPrompt = "Custom prompt";
    mod.saveConfig(cfg);

    const loaded = mod.loadConfig();
    expect(loaded.country).toBe("US");
    expect(loaded.selectors.readyMarker).toBe(".done");
    expect(loaded.galleryImageCount).toBe(2);
    expect(loaded.galleryPrompt).toBe("Hero lifestyle shot\nMacro closeup shot");
    expect(loaded.videoFormats).toEqual(["Listing Video"]);
    expect(loaded.videoPrompt).toBe("Custom prompt");
    expect(loaded.timing.resultTimeoutMs).toBe(900_000);
    expect(loaded.output.minBytes).toBe(8_000);

    await writeFile(path.join(sandbox, "config.local.json"), JSON.stringify({ country: "IN" }), "utf8");
    expect(mod.loadConfig().galleryImageCount).toBe(0);
    expect(mod.loadConfig().galleryPrompt).toBe(mod.DEFAULT_GALLERY_PROMPT);
    expect(mod.loadConfig().videoFormats).toEqual(["Talking UGC", "Talking UGC", "Listing Video"]);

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

  test("rejects tracking-only session.json, parses space/bullet bulk lines, and skips passwordless needs_login cursor", async () => {
    // 1. Add two bare emails with NO passwords (cannot auto-run without login/password)
    const bare = accMod.addAccountsBulk("1. empty1@example.com\n- empty2@example.com");
    expect(bare.added).toHaveLength(2);
    expect(bare.needsPasswordEmails).toEqual(["empty1@example.com", "empty2@example.com"]);

    // 2. Write tracking-only cookies + Default/Cookies to empty2 and set false "ready" on disk -> loadPool heals to needs_login
    const empty2Dir = path.join(sandbox, ".browser-profiles", "empty2");
    await mkdir(path.join(empty2Dir, "Default", "Network"), { recursive: true });
    await writeFile(path.join(empty2Dir, "Default", "Network", "Cookies"), "sqlite", "utf8");
    await writeFile(
      path.join(empty2Dir, "session.json"),
      JSON.stringify({
        cookies: [
          { name: "_gcl_au", value: "1.1.1" },
          { name: "ph_test", value: "abc" },
          { name: "_vid_t", value: "xyz" },
        ],
        origins: [{ origin: "https://platform.pixii.ai", localStorage: [{ name: "persist:root", value: "{}" }] }],
      }),
    );
    accMod.updateAccount("empty2", { status: "ready" });
    expect(accMod.hasSavedSession(accMod.getAccount("empty2")!)).toBe(false);
    expect(accMod.getAccount("empty2")?.status).toBe("needs_login");

    // 3. Adding a new space-separated usable account advances cursor to it automatically
    const addUsable = accMod.addAccountsBulk("usable@example.com MyPass99");
    expect(addUsable.added.map((a) => a.email)).toEqual(["usable@example.com"]);
    expect(accMod.pickAccount()?.email).toBe("usable@example.com");

    // 4. Supplying missing password updates empty1 without duplicating it, and Cognito localStorage marks session valid
    const upd = accMod.addAccountsBulk("empty1@example.com:LaterPass1");
    expect(upd.added).toHaveLength(0);
    expect(upd.updated).toBe(1);
    expect(accMod.getAccount("empty1")?.password).toBe("LaterPass1");
    await writeFile(
      path.join(empty2Dir, "session.json"),
      JSON.stringify({
        cookies: [{ name: "_gcl_au", value: "1.1.1" }],
        origins: [
          {
            origin: "https://platform.pixii.ai",
            localStorage: [{ name: "CognitoIdentityServiceProvider.abc.idToken", value: "jwt.token.payload.signature" }],
          },
        ],
      }),
    );
    expect(accMod.hasSavedSession(accMod.getAccount("empty2")!)).toBe(true);
  });

  test("parses inline and next-line shared-password bulk directives without corrupting passwords", () => {
    // 1. Trailing shared-password clause on the last email line applies to all bare lines while keeping per-line passwords
    const inlineRes = accMod.addAccountsBulk(
      [
        "first@goodto.be-confident.store",
        "second@goodto.be-confident.store:PerLinePw1",
        "third@goodto.be-confident.store all these accounts with same pass : Shared@#2007",
      ].join("\n"),
    );
    expect(inlineRes.added.map((a) => a.email)).toEqual([
      "first@goodto.be-confident.store",
      "second@goodto.be-confident.store",
      "third@goodto.be-confident.store",
    ]);
    expect(inlineRes.needsPasswordEmails).toEqual([]);
    expect(accMod.getAccount("first")?.password).toBe("Shared@#2007");
    expect(accMod.getAccount("second")?.password).toBe("PerLinePw1");
    expect(accMod.getAccount("third")?.password).toBe("Shared@#2007");

    // 2. Next-line & leading standalone shared-password directives ("same password: <pw>", "password for all: <pw>")
    const nextLineRes = accMod.addAccountsBulk(
      [
        "fourth@example.com",
        "fifth@example.com",
        "same password: NextLinePw99",
      ].join("\n"),
    );
    expect(nextLineRes.added).toHaveLength(2);
    expect(nextLineRes.needsPasswordEmails).toEqual([]);
    expect(accMod.getAccount("fourth")?.password).toBe("NextLinePw99");
    expect(accMod.getAccount("fifth")?.password).toBe("NextLinePw99");

    const leadingRes = accMod.addAccountsBulk(
      [
        "password for all: LeadPw@1.2",
        "sixth@example.com, same pass: LeadPw@1.2",
        "Custom Label | seventh@example.com | same pass: LeadPw@1.2",
      ].join("\n"),
    );
    expect(leadingRes.added).toHaveLength(2);
    expect(leadingRes.needsPasswordEmails).toEqual([]);
    expect(accMod.getAccount("sixth")?.password).toBe("LeadPw@1.2");
    expect(accMod.getAccount("seventh")?.password).toBe("LeadPw@1.2");
    expect(accMod.getAccount("seventh")?.label).toBe("Custom Label");
  });

  test("flags login-failure accounts in hasFailedAuthWithoutFix, skips them in pickAccount, and clears on password update", async () => {
    expect(accMod.classifyAccountError("Pixii login failed for a@b.com: Incorrect username or password.")).toBe("needs_login");
    expect(accMod.classifyAccountError("Pixii login failed for a@b.com: Attempt limit exceeded")).toBe("needs_login");
    expect(accMod.classifyAccountError("NotAuthorizedException")).toBe("needs_login");
    expect(accMod.classifyAccountError("User does not exist.")).toBe("needs_login");
    expect(accMod.classifyAccountError("User is not confirmed.")).toBe("needs_login");

    accMod.addAccountsBulk("bad1@example.com:WrongPw1\nbad2@example.com:WrongPw2\ngood@example.com:GoodPw1");
    accMod.setActiveAccount("bad1");

    // Even though bad1 still has a password string, login failure must keep it flagged & skipped in pickAccount
    for (const msg of [
      "Pixii login failed for bad1@example.com: Incorrect username or password. (still on https://platform.pixii.ai/login)",
      "NotAuthorizedException",
      "User does not exist.",
      "User is not confirmed.",
    ]) {
      accMod.updateAccount("bad1", { status: "needs_login", lastError: msg });
      const bad1 = accMod.getAccount("bad1")!;
      expect(accMod.hasFailedAuthWithoutFix(bad1)).toBe(true);
      expect(accMod.pickAccount()?.id).toBe("bad2");
    }

    // recordAccountUsage with login failure rotates past failed accounts and keeps failed account skipped
    const failUsage = accMod.recordAccountUsage(
      "bad2",
      false,
      "Pixii login failed for bad2@example.com: Attempt limit exceeded (still on https://platform.pixii.ai/login)",
    );
    expect(accMod.getAccount("bad2")?.status).toBe("needs_login");
    expect(accMod.hasFailedAuthWithoutFix(accMod.getAccount("bad2")!)).toBe(true);
    expect(failUsage.rotatedTo?.id).toBe("good");
    expect(accMod.pickAccount()?.id).toBe("good");

    // Updating password via updateAccount clears prior login/sign-in lastError automatically and restores runnability
    accMod.setActiveAccount("bad1");
    const fixed = accMod.updateAccount("bad1", { password: "FixedPassword123" }).account!;
    expect(fixed.password).toBe("FixedPassword123");
    expect(fixed.lastError).toBeNull();
    expect(accMod.hasFailedAuthWithoutFix(fixed)).toBe(false);
    expect(accMod.pickAccount()?.id).toBe("bad1");

    // Resetting lastError or status also clears hasFailedAuthWithoutFix
    accMod.updateAccount("bad2", { lastError: null });
    expect(accMod.hasFailedAuthWithoutFix(accMod.getAccount("bad2")!)).toBe(false);
    accMod.updateAccount("bad2", { status: "needs_login", lastError: "Pixii login failed: NotAuthorizedException" });
    expect(accMod.hasFailedAuthWithoutFix(accMod.getAccount("bad2")!)).toBe(true);
    accMod.updateAccount("bad2", { status: "ready" });
    expect(accMod.hasFailedAuthWithoutFix(accMod.getAccount("bad2")!)).toBe(false);

    // Expanded TRACKING_COOKIE_RE rejects Cloudflare/Hotjar/Clarity/Mixpanel/Google tracking cookies
    const bad1Dir = path.join(sandbox, ".browser-profiles", "bad1");
    await writeFile(
      path.join(bad1Dir, "session.json"),
      JSON.stringify({
        cookies: [
          { name: "cf_clearance", value: "tok" },
          { name: "_hjSessionUser_123", value: "hj" },
          { name: "_clck", value: "clck" },
          { name: "mp_abc_mixpanel", value: "mp" },
          { name: "NID", value: "nid" },
        ],
        origins: [],
      }),
    );
    expect(accMod.hasSavedSession(accMod.getAccount("bad1")!)).toBe(false);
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

    // Repeated scrapeAsin calls reuse saved out/scrape/<ASIN>.json without hitting Apify again
    let hitNetwork = false;
    globalThis.fetch = (async () => {
      hitNetwork = true;
      throw new Error("Should not call Apify when cached!");
    }) as typeof fetch;
    const cachedAgain = await amazon.scrapeAsin("B0HS9XKTQT");
    expect(hitNetwork).toBe(false);
    expect(cachedAgain.summary.title).toBe("Test Product");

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
    const partialCaps = await ig.checkDmCapabilities("EAA_test");
    expect(partialCaps.ready).toBe(false);
    expect(partialCaps.missing).toEqual(["pages_messaging"]);

    const origFetch2 = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("me/permissions")) {
        return new Response(
          JSON.stringify({
            data: [
              { permission: "instagram_basic", status: "granted" },
              { permission: "instagram_manage_comments", status: "granted" },
              { permission: "instagram_manage_messages", status: "granted" },
              { permission: "pages_messaging", status: "granted" },
            ],
          }),
          { status: 200 },
        );
      }
      return origFetch2(input);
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

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("me/accounts")) {
        return new Response(
          JSON.stringify({ data: [{ id: "pg_123", access_token: "PAGE_TOK", instagram_business_account: { id: "1" } }] }),
          { status: 200 },
        );
      }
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
    }) as typeof fetch;
    let dmDisabledMsg = "";
    try {
      await ig.sendCommentPrivateReply("EAA_test", { commentId: "cm_disabled", text: "Hello", igUserId: "1" });
    } catch (e) {
      dmDisabledMsg = (e as Error).message;
    }
    expect(dmDisabledMsg).toContain("2534041");
    expect(dmDisabledMsg).toContain("Allow access to messages");
  });

  test("publishToInstagram uploads local Reels via direct resumable upload and falls back when uri unavailable", async () => {
    const ig = await import(`../src/instagram.ts?t=${Date.now()}`);
    const box = await makeSandbox();
    const tmpReel = path.join(box, "clip.mp4");
    await writeFile(tmpReel, Buffer.from("00000018ftypmp42", "utf8"));

    const seen: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body instanceof URLSearchParams ? init.body.toString() : "";
      seen.push({ url, body });

      if (url.endsWith("/ig_1/media") && body.includes("upload_type=resumable")) {
        return new Response(JSON.stringify({ id: "cont_res_1", uri: "https://rupload.invalid.test/ig-api-upload/v23.0/cont_res_1" }), { status: 200 });
      }
      if (url.startsWith("https://rupload.invalid.test/")) {
        return new Response(JSON.stringify({ success: true, message: "Upload Successful." }), { status: 200 });
      }
      if (url.includes("/cont_res_1") && url.includes("status_code")) {
        return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
      }
      if (url.endsWith("/ig_1/media_publish")) {
        return new Response(JSON.stringify({ id: "pub_res_1" }), { status: 200 });
      }
      if (url.includes("/pub_res_1") && url.includes("permalink")) {
        return new Response(JSON.stringify({ permalink: "https://www.instagram.com/reel/RES1/" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const prevGraphOrigin = process.env.META_GRAPH_ORIGIN;
    const prevPubBase = process.env.PUBLIC_MEDIA_BASE;
    delete process.env.META_GRAPH_ORIGIN;
    delete process.env.PUBLIC_MEDIA_BASE;
    let fallbackCalled = false;
    try {
      const out = await ig.publishToInstagram({
        token: "EAA_test",
        igUserId: "ig_1",
        caption: "Fast direct Reel",
        media: [
          {
            url: "",
            kind: "video",
            localFile: tmpReel,
            fallbackUrl: async () => {
              fallbackCalled = true;
              return "https://fallback.example/clip.mp4";
            },
          },
        ],
      });
      expect(fallbackCalled).toBe(false);
      expect(out.mediaId).toBe("pub_res_1");
      expect(seen.some((c) => c.url.startsWith("https://rupload.invalid.test/"))).toBe(true);

      // Fallback path triggers cleanly when resumable init returns no uri
      seen.length = 0;
      globalThis.fetch = (async (input, init) => {
        const url = String(input);
        const body = init?.body instanceof URLSearchParams ? init.body.toString() : "";
        seen.push({ url, body });
        if (url.endsWith("/ig_1/media") && body.includes("upload_type=resumable")) {
          return new Response(JSON.stringify({ id: "only_id_no_uri" }), { status: 200 });
        }
        if (url.endsWith("/ig_1/media") && body.includes("fallback.example")) {
          return new Response(JSON.stringify({ id: "cont_fb_1" }), { status: 200 });
        }
        if (url.includes("status_code")) return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
        if (url.endsWith("/ig_1/media_publish")) return new Response(JSON.stringify({ id: "pub_fb_1" }), { status: 200 });
        if (url.includes("/pub_fb_1")) return new Response(JSON.stringify({ permalink: null }), { status: 200 });
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      const out2 = await ig.publishToInstagram({
        token: "EAA_test",
        igUserId: "ig_1",
        caption: "Fallback Reel",
        media: [
          {
            url: "",
            kind: "video",
            localFile: tmpReel,
            fallbackUrl: async () => {
              fallbackCalled = true;
              return "https://fallback.example/clip.mp4";
            },
          },
        ],
      });
      expect(fallbackCalled).toBe(true);
      expect(out2.mediaId).toBe("pub_fb_1");
      expect(seen.some((c) => c.body.includes("fallback.example"))).toBe(true);
    } finally {
      if (prevGraphOrigin === undefined) delete process.env.META_GRAPH_ORIGIN;
      else process.env.META_GRAPH_ORIGIN = prevGraphOrigin;
      if (prevPubBase === undefined) delete process.env.PUBLIC_MEDIA_BASE;
      else process.env.PUBLIC_MEDIA_BASE = prevPubBase;
      await rm(box, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("resolveLinkedFacebookPage and checkFacebookPageCapabilities inspect linked Page and missing permissions", async () => {
    const prevGraphOrigin = process.env.META_GRAPH_ORIGIN;
    delete process.env.META_GRAPH_ORIGIN;
    try {
      const ig = await import(`../src/instagram.ts?fbcap=${Date.now()}`);
      globalThis.fetch = (async (input) => {
        const url = String(input);
        if (url.includes("/me/permissions")) {
          return new Response(
            JSON.stringify({
              data: [
                { permission: "pages_show_list", status: "granted" },
                { permission: "pages_read_engagement", status: "granted" },
                { permission: "instagram_content_publish", status: "granted" },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/me/accounts")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "999999",
                  name: "Other Page",
                  access_token: "EAAPAGE_OTHER",
                  tasks: ["CREATE_CONTENT"],
                  instagram_business_account: { id: "ig_other", username: "other" },
                },
                {
                  id: "1151147124746073",
                  name: "Aureon",
                  access_token: "EAAPAGE_AUREON",
                  tasks: ["MANAGE", "CREATE_CONTENT"],
                  instagram_business_account: { id: "17841471235123751", username: "aureonvendor" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      const missingCaps = await ig.checkFacebookPageCapabilities("EAA_user", "17841471235123751");
      expect(missingCaps.ready).toBe(false);
      expect(missingCaps.missing).toEqual(["pages_manage_posts"]);
      expect(missingCaps.linkedPage).toEqual({
        pageId: "1151147124746073",
        pageName: "Aureon",
        canCreateContent: true,
      });
      expect(missingCaps.note).toContain("pages_manage_posts");

      const page = await ig.resolveLinkedFacebookPage("EAA_user", "17841471235123751");
      expect(page.pageId).toBe("1151147124746073");
      expect(page.pageName).toBe("Aureon");
      expect(page.pageToken).toBe("EAAPAGE_AUREON");

      globalThis.fetch = (async (input) => {
        const url = String(input);
        if (url.includes("/me/permissions")) {
          return new Response(
            JSON.stringify({
              data: [
                { permission: "pages_show_list", status: "granted" },
                { permission: "pages_read_engagement", status: "granted" },
                { permission: "pages_manage_posts", status: "granted" },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/me/accounts")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "1151147124746073",
                  name: "Aureon",
                  access_token: "EAAPAGE_AUREON",
                  tasks: ["CREATE_CONTENT"],
                  instagram_business_account: { id: "17841471235123751", username: "aureonvendor" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      const readyCaps = await ig.checkFacebookPageCapabilities("EAA_user", "17841471235123751");
      expect(readyCaps.ready).toBe(true);
      expect(readyCaps.missing).toEqual([]);
    } finally {
      if (prevGraphOrigin === undefined) delete process.env.META_GRAPH_ORIGIN;
      else process.env.META_GRAPH_ORIGIN = prevGraphOrigin;
    }
  });

  test("publishToFacebookPage publishes single photo, multi-photo album via /feed, and Video Reel via video_reels", async () => {
    const box = await makeSandbox();
    const img1 = path.join(box, "01.jpg");
    const img2 = path.join(box, "02.jpg");
    const vid1 = path.join(box, "01-reel.mp4");
    await writeFile(img1, Buffer.from("FFD8FFE000104A464946", "hex"));
    await writeFile(img2, Buffer.from("FFD8FFE000104A464946", "hex"));
    await writeFile(vid1, Buffer.from("00000018ftypmp42", "utf8"));

    const prevGraphOrigin = process.env.META_GRAPH_ORIGIN;
    delete process.env.META_GRAPH_ORIGIN;
    try {
      const ig = await import(`../src/instagram.ts?fbpub=${Date.now()}`);
      const page = {
        pageId: "1151147124746073",
        pageName: "Aureon",
        pageToken: "EAAPAGE_AUREON",
        tasks: ["MANAGE", "CREATE_CONTENT"],
        igUserId: "17841471235123751",
        igUsername: "aureonvendor",
      };
      const calls: Array<{ url: string; body: string }> = [];
      let photoSeq = 0;

      globalThis.fetch = (async (input, init) => {
        const url = String(input);
        let body = "";
        if (init?.body instanceof URLSearchParams) body = init.body.toString();
        else if (init?.body instanceof FormData) body = `FormData:${[...init.body.keys()].join(",")}`;
        calls.push({ url, body });

        if (url.endsWith("/1151147124746073/photos")) {
          photoSeq += 1;
          return new Response(JSON.stringify({ id: `fb_ph_${photoSeq}`, post_id: `1151147124746073_p_${photoSeq}` }), { status: 200 });
        }
        if (url.endsWith("/1151147124746073/feed")) {
          return new Response(JSON.stringify({ id: "1151147124746073_album_1" }), { status: 200 });
        }
        if (url.endsWith("/1151147124746073/video_reels") && body.includes("upload_phase=start")) {
          return new Response(JSON.stringify({ video_id: "fb_vid_1", upload_url: "https://rupload.invalid.test/fb/fb_vid_1" }), { status: 200 });
        }
        if (url.startsWith("https://rupload.invalid.test/fb/fb_vid_1")) {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (url.endsWith("/1151147124746073/video_reels") && body.includes("upload_phase=finish")) {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (url.includes("permalink_url")) {
          return new Response(JSON.stringify({ permalink_url: "https://www.facebook.com/Aureon/posts/test_permalink" }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      // 1. Single local photo
      const single = await ig.publishToFacebookPage({
        token: "EAA_user",
        page,
        caption: "Single Aureon Photo",
        media: [{ url: "", kind: "image", localFile: img1 }],
      });
      expect(single.postId).toBe("1151147124746073_p_1");
      expect(single.pageName).toBe("Aureon");
      expect(single.permalink).toBe("https://www.facebook.com/Aureon/posts/test_permalink");

      // 2. Multi-photo album via /feed attached_media (even when KV url is also set, prefers direct localFile FormData)
      const album = await ig.publishToFacebookPage({
        token: "EAA_user",
        page,
        caption: "Aureon Carousel Album",
        media: [
          { url: "https://kv.example/01.jpg", kind: "image", localFile: img1 },
          { url: "https://kv.example/02.jpg", kind: "image", localFile: img2 },
        ],
      });
      expect(album.postId).toBe("1151147124746073_album_1");
      const albumPhotoCalls = calls.filter((c) => c.url.endsWith("/1151147124746073/photos"));
      expect(albumPhotoCalls.every((c) => c.body.startsWith("FormData:"))).toBe(true);
      const feedCall = calls.find((c) => c.url.endsWith("/1151147124746073/feed"));
      expect(feedCall?.body).toContain("attached_media");
      expect(feedCall?.body).toContain("fb_ph_2");

      // 3. Facebook Page Reel (start -> rupload binary -> finish)
      const reel = await ig.publishToFacebookPage({
        token: "EAA_user",
        page,
        caption: "Aureon Reel Video",
        media: [{ url: "", kind: "video", localFile: vid1 }],
      });
      expect(reel.postId).toBe("fb_vid_1");
      expect(calls.some((c) => c.url.startsWith("https://rupload.invalid.test/fb/fb_vid_1"))).toBe(true);
      expect(calls.some((c) => c.body.includes("upload_phase=finish") && c.body.includes("video_state=PUBLISHED"))).toBe(true);

      // 4. Facebook error prefix always identifies Facebook Page cleanly (not Instagram)
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { code: 200, message: "(#200) The permission(s) pages_manage_posts are not available." } }), {
          status: 400,
        })) as typeof fetch;
      let errMsg = "";
      try {
        await ig.publishToFacebookPage({
          token: "EAA_user",
          page,
          caption: "Permission Test",
          media: [{ url: "", kind: "image", localFile: img1 }],
        });
      } catch (e) {
        errMsg = (e as Error).message;
      }
      expect(errMsg).toStartWith("Facebook Page:");
      expect(errMsg).toContain("pages_manage_posts");
    } finally {
      if (prevGraphOrigin === undefined) delete process.env.META_GRAPH_ORIGIN;
      else process.env.META_GRAPH_ORIGIN = prevGraphOrigin;
      await rm(box, { recursive: true, force: true }).catch(() => {});
    }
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

    // With verify+preferWorker, invalid cached tmpfiles HTML pages are bypassed and Cloudflare Worker upload is verified with real magic bytes
    const file3 = path.join(outRoot, "run-1", "03-verified.jpg");
    await writeFile(file3, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]));
    const prevWorkerUrl = process.env.CLOUDFLARE_WORKER_URL;
    const prevWorkerKey = process.env.CLOUDFLARE_WORKER_ADMIN_KEY;
    process.env.CLOUDFLARE_WORKER_URL = "https://worker.example.workers.dev";
    process.env.CLOUDFLARE_WORKER_ADMIN_KEY = "adm_test";
    const hostedCacheFile = path.join(outRoot, ".hosted.json");
    const cachedObj = JSON.parse(await readFile(hostedCacheFile, "utf8"));
    cachedObj["run-1/03-verified.jpg"] = { url: "https://tmpfiles.org/dl/stale/03-verified.jpg", size: 8 };
    await writeFile(hostedCacheFile, JSON.stringify(cachedObj));

    globalThis.fetch = (async (input) => {
      const u = String(input);
      if (u.startsWith("https://tmpfiles.org/")) {
        return new Response("<!doctype html><html>error</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (u.includes("/api/media/upload")) {
        return new Response(JSON.stringify({ ok: true, url: "https://worker.example.workers.dev/media/temp/abcdef1234567890/03-verified.jpg" }), { status: 200 });
      }
      if (u.includes("/media/temp/abcdef1234567890/")) {
        return new Response(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]), {
          status: 206,
          headers: { "content-type": "image/jpeg", "content-range": "bytes 0-7/8" },
        });
      }
      return new Response("err", { status: 500 });
    }) as typeof fetch;

    try {
      expect(await mh.publicUrl(file3, "run-1", outRoot, { preferWorker: true, verify: true })).toBe(
        "https://worker.example.workers.dev/media/temp/abcdef1234567890/03-verified.jpg",
      );
    } finally {
      if (prevWorkerUrl === undefined) delete process.env.CLOUDFLARE_WORKER_URL;
      else process.env.CLOUDFLARE_WORKER_URL = prevWorkerUrl;
      if (prevWorkerKey === undefined) delete process.env.CLOUDFLARE_WORKER_ADMIN_KEY;
      else process.env.CLOUDFLARE_WORKER_ADMIN_KEY = prevWorkerKey;
    }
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

  test("deterministic command router forwards platforms=['instagram','facebook'] when user requests Facebook + Instagram", async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    const { runChatTurn } = await import(`../src/agent.ts?fbchat=${Date.now()}`);
    let capturedPlatforms: unknown = null;
    let capturedModes: unknown = null;

    const deps: import("../src/agent").AgentDeps = {
      getSnapshot: async () => ({
        country: "IN",
        running: false,
        progress: { phase: "idle", item: null, note: "", runId: null },
        accounts: { rotateAfterNewGeneration: true, cursor: 0, total: 1, enabledCount: 1, readyCount: 1, usedCount: 0, activeAccountId: "a1", accounts: [] },
        instagram: { connected: true, username: "aureonvendor", igUserId: "17841471235123751", brand: "aureon", error: null },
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
      runPipeline: async (input) => {
        capturedPlatforms = input.platforms ?? null;
        capturedModes = input.publishModes;
        return {
          stage: "published_existing",
          runId: "B0DUALTEST/20261212-000000",
          asin: input.asin,
          published: [
            {
              mediaId: "ig_1",
              permalink: "https://instagram.com/p/ig_1/",
              mode: "reel",
              username: "aureonvendor",
              platforms: ["instagram", "facebook"],
              fbPageName: "Aureon",
              fbPostId: "fb_1",
              fbPermalink: "https://www.facebook.com/reel/fb_1",
            },
          ],
        };
      },
    };

    const res = await runChatTurn(
      [{ id: "1", role: "user", text: "post B0DUALTEST reel on facebook and instagram", createdAt: "" }],
      deps,
    );
    expect(capturedModes).toEqual(["reel"]);
    expect(capturedPlatforms).toEqual(["instagram", "facebook"]);
    expect(res.text).toContain("aureonvendor");
    expect(res.text).toContain("Aureon");
  });

  test("routes account pastes/password updates directly without calling LLMs or duplicating failed-step tool calls", async () => {
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const { runChatTurn } = await import(`../src/agent.ts?cred=${Date.now()}`);

    let llmFetchCount = 0;
    let addCalls = 0;
    let genCalls = 0;
    const baseDeps: import("../src/agent").AgentDeps = {
      getSnapshot: async () => ({
        country: "IN",
        running: false,
        progress: { phase: "idle", item: null, note: "", runId: null },
        accounts: { rotateAfterNewGeneration: true, cursor: 0, total: 1, enabledCount: 1, readyCount: 1, usedCount: 0, activeAccountId: "a1", accounts: [] },
        instagram: { connected: true, username: "aureonvendor", igUserId: "1", brand: "aureon", error: null },
        library: [],
        scrapes: [],
      }),
      addAccounts: async (input) => {
        addCalls++;
        return {
          added: input.bulk?.includes("nopass") ? 1 : 0,
          skipped: input.password ? 1 : 0,
          updated: input.password ? 1 : 0,
          needsPasswordEmails: input.bulk?.includes("nopass") ? ["nopass@example.com"] : [],
          accounts: [],
          nextAccountLabel: "nopass@example.com",
          nextAccountCanRun: !input.bulk?.includes("nopass"),
        };
      },
      manageAccount: async () => ({ message: "ok", pool: {} as any }),
      scrapeAsin: async (asin) => ({ asin, url: "", scrapedAt: "", summary: { asin, title: "", url: "", scrapedAt: "", brand: null, price: null, currency: null, listPrice: null, inStock: null, stockText: null, stars: null, reviews: null, category: null, thumbnail: null, imageCount: 0, seller: null }, item: {} }),
      startGeneration: async (input) => {
        genCalls++;
        return { queued: true, asin: input.asin, accountLabel: "a1", accountEmail: "a@b.com" };
      },
      publishAsin: async () => ({ runId: "", asin: "B0", published: [], captions: [] }),
      runPipeline: async () => ({ stage: "published_existing", runId: "r", asin: "B0", published: [] }),
    };

    // 1. Pasting bare email with stale generate ASIN in earlier history bypasses Groq/Gemini completely and warns about missing password
    globalThis.fetch = (async () => {
      llmFetchCount++;
      return new Response("{}", { status: 500 });
    }) as typeof fetch;

    const bareTurn = await runChatTurn(
      [
        { id: "old1", role: "user", text: "generate B0HM9MTP19", createdAt: "" },
        { id: "old2", role: "assistant", text: "Queued B0HM9MTP19", createdAt: "" },
        { id: "now1", role: "user", text: "nopass@example.com", createdAt: "" },
      ],
      baseDeps,
    );
    expect(llmFetchCount).toBe(0);
    expect(genCalls).toBe(0);
    expect(addCalls).toBe(1);
    expect(bareTurn.provider).toBe("router");
    expect(bareTurn.text).toContain("needs_login");
    expect(bareTurn.text).toContain("email:password");

    // 2. If Groq executes a tool on step 1 then throws on step 2, return executed actions ONCE without re-running via Gemini/router
    let groqStep = 0;
    globalThis.fetch = (async (input) => {
      const u = String(input);
      if (u.includes("groq.com")) {
        groqStep++;
        if (groqStep === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [{ id: "tc_gen", type: "function", function: { name: "start_generation", arguments: '{"asin":"B0SAFE1234"}' } }],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: { message: "transient 500" } }), { status: 500 });
      }
      throw new Error("Should not fall through to Gemini after Groq already mutated state");
    }) as typeof fetch;

    const partialGroq = await runChatTurn(
      [{ id: "g1", role: "user", text: "generate B0SAFE1234", createdAt: "" }],
      baseDeps,
    );
    expect(partialGroq.provider).toBe("groq");
    expect(genCalls).toBe(1);
    expect(partialGroq.actions).toHaveLength(1);
    expect(partialGroq.actions[0].tool).toBe("start_generation");
  });

  test("routes shared-password email pastes directly without dropping non-@ password directive lines", async () => {
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const { runChatTurn } = await import(`../src/agent.ts?sharedpw=${Date.now()}`);
    const sandbox = await makeSandbox();
    try {
      const accMod = await import(`${pathToFileURL(path.join(sandbox, "src", "accounts.ts")).href}?t=${Date.now()}`);
      let llmCalls = 0;
      const seenBulkPayloads: string[] = [];
      globalThis.fetch = (async () => {
        llmCalls++;
        return new Response("{}", { status: 500 });
      }) as typeof fetch;

      const deps: import("../src/agent").AgentDeps = {
        getSnapshot: async () => ({
          country: "IN",
          running: false,
          progress: { phase: "idle", item: null, note: "", runId: null },
          accounts: accMod.poolSnapshot(),
          instagram: { connected: false, username: null, igUserId: null, brand: "aurnecom", error: null },
          library: [],
          scrapes: [],
        }),
        addAccounts: async (input) => {
          if (input.bulk) seenBulkPayloads.push(input.bulk);
          const res = accMod.addAccountsBulk(input.bulk ?? "");
          const snap = accMod.poolSnapshot(res.pool);
          const nextAcc = snap.accounts.find((a) => a.isNext);
          return {
            added: res.added.length,
            skipped: res.skipped,
            updated: res.updated,
            needsPasswordEmails: res.needsPasswordEmails,
            nextAccountCanRun: Boolean(nextAcc?.canRun),
            accounts: snap.accounts,
            nextAccountLabel: nextAcc?.email || null,
          };
        },
        manageAccount: async () => ({ message: "ok", pool: accMod.poolSnapshot() }),
        scrapeAsin: async () => ({} as any),
        startGeneration: async (input) => ({ queued: true, asin: input.asin, accountLabel: null, accountEmail: null }),
        publishAsin: async () => ({ runId: "r", asin: "B0", published: [], captions: [] }),
        runPipeline: async () => ({ stage: "published_existing", runId: "r", asin: "B0", published: [] }),
      };

      const nextLineTurn = await runChatTurn(
        [
          {
            id: "s1",
            role: "user",
            text: "Please add these accounts:\nalpha@example.com\nbeta@example.com\nsame password: Shared@1.2",
            createdAt: "",
          },
        ],
        deps,
      );
      expect(llmCalls).toBe(0);
      expect(nextLineTurn.provider).toBe("router");
      expect(seenBulkPayloads[0]).toContain("same password: Shared@1.2");
      expect(nextLineTurn.text).toContain("added 2 mail(s)");
      expect(nextLineTurn.text).not.toContain("needs_login");
      expect(accMod.getAccount("alpha")?.password).toBe("Shared@1.2");
      expect(accMod.getAccount("beta")?.password).toBe("Shared@1.2");

      const inlineTurn = await runChatTurn(
        [
          {
            id: "s2",
            role: "user",
            text: "gamma@example.com\ndelta@example.com all these accounts with same pass : BatchPass99",
            createdAt: "",
          },
        ],
        deps,
      );
      expect(llmCalls).toBe(0);
      expect(inlineTurn.provider).toBe("router");
      expect(accMod.getAccount("gamma")?.password).toBe("BatchPass99");
      expect(accMod.getAccount("delta")?.password).toBe("BatchPass99");
      expect(inlineTurn.text).not.toContain("BatchPass99");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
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

  test("verifyRunCompleteness handles reused runs with priorExtraImagesCount without double-counting", async () => {
    const run = await import(`../src/run.ts?t=${Date.now()}`);
    const outRoot = path.join(sandbox, "out");
    const img = Buffer.alloc(10_000, 0x11);
    const vid = Buffer.alloc(12_000, 0x22);

    const completeReused = path.join(outRoot, "B0REUSE001", "20261220-120000");
    await mkdir(path.join(completeReused, "carousels"), { recursive: true });
    await mkdir(path.join(completeReused, "reels"), { recursive: true });
    for (let i = 1; i <= 9; i++) {
      await writeFile(path.join(completeReused, "carousels", `0${i}-carousel.png`), img);
    }
    await writeFile(path.join(completeReused, "reels", "01-reel.mp4"), vid);
    await writeFile(path.join(completeReused, "reels", "02-reel.mp4"), vid);
    await writeFile(
      path.join(completeReused, "meta.json"),
      JSON.stringify({
        asin: "B0REUSE001",
        site: "Pixii — Listing Builder",
        reused: true,
        priorExtraImagesCount: 2,
        galleryImageCount: 3,
        videoFormats: ["Talking UGC", "Listing Video"],
        defaultImages: Array.from({ length: 8 }, (_, i) => `carousels/0${i + 1}-carousel.png`),
        extraImages: ["carousels/09-carousel.png"],
        carousels: Array.from({ length: 9 }, (_, i) => `carousels/0${i + 1}-carousel.png`),
        reels: ["reels/01-reel.mp4", "reels/02-reel.mp4"],
      }),
    );

    const cfgPixii = {
      url: "https://platform.pixii.ai/listing-builder",
      videoFormats: ["Talking UGC", "Listing Video"],
      galleryImageCount: 3,
      output: { minBytes: 8_000 },
    };
    const vOk = await run.verifyRunCompleteness(completeReused, cfgPixii);
    expect(vOk.complete).toBe(true);
    expect(vOk.expectedCarousels).toBe(9);
    expect(vOk.missingCarousels).toBe(0);
    expect(vOk.missingReels).toBe(0);

    // Still detects missing extras when priorExtraImagesCount is 0 and only 6 defaults were saved
    const incompleteReused = path.join(outRoot, "B0REUSE002", "20261220-120001");
    await mkdir(path.join(incompleteReused, "carousels"), { recursive: true });
    for (let i = 1; i <= 6; i++) {
      await writeFile(path.join(incompleteReused, "carousels", `0${i}-carousel.png`), img);
    }
    await writeFile(
      path.join(incompleteReused, "meta.json"),
      JSON.stringify({
        asin: "B0REUSE002",
        site: "Pixii — Listing Builder",
        reused: true,
        priorExtraImagesCount: 0,
        galleryImageCount: 3,
        videoFormats: [],
        defaultImages: Array.from({ length: 6 }, (_, i) => `carousels/0${i + 1}-carousel.png`),
        extraImages: [],
        carousels: Array.from({ length: 6 }, (_, i) => `carousels/0${i + 1}-carousel.png`),
        reels: [],
      }),
    );
    const vMiss = await run.verifyRunCompleteness(incompleteReused, { ...cfgPixii, videoFormats: [] });
    expect(vMiss.complete).toBe(false);
    expect(vMiss.expectedCarousels).toBe(9);
    expect(vMiss.missingCarousels).toBe(3);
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

    const prevCarConc = process.env.IG_CAROUSEL_CONCURRENCY;
    const prevCarDelay = process.env.IG_CAROUSEL_DELAY_MS;
    process.env.IG_CAROUSEL_CONCURRENCY = "4";
    process.env.IG_CAROUSEL_DELAY_MS = "0";
    try {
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
    } finally {
      if (prevCarConc === undefined) delete process.env.IG_CAROUSEL_CONCURRENCY;
      else process.env.IG_CAROUSEL_CONCURRENCY = prevCarConc;
      if (prevCarDelay === undefined) delete process.env.IG_CAROUSEL_DELAY_MS;
      else process.env.IG_CAROUSEL_DELAY_MS = prevCarDelay;
    }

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
        const vidPath = path.join(runDir, "reels", "01-reel.mp4");
        const beforeCtaSize = (await stat(vidPath)).size;
        expect(beforeCtaSize).toBeGreaterThan(2000);

        const ctaOk = await branding.applyReelCtaOverlay(vidPath, {
          text: 'Comment "DM" for Link',
          sharedBrowser: browser,
        });
        expect(ctaOk).toBe(true);
        const afterCtaSize = (await stat(vidPath)).size;
        expect(afterCtaSize).toBeGreaterThan(2000);
        expect(afterCtaSize).not.toBe(beforeCtaSize);
      }
    } finally {
      await browser.close();
    }
  }, 45_000);

  test("buildBrandedVideoPrompt keeps [7-10s CTA] Hindi line at end and fitVideoPromptToMaxLength preserves CTA", async () => {
    const { DEFAULT_VIDEO_PROMPT } = await import(`${pathToFileURL(path.join(sandbox, "src", "config.ts")).href}?t=${Date.now()}`);
    const branding = await import(`${pathToFileURL(path.join(sandbox, "src", "branding.ts")).href}?t=${Date.now()}`);
    const run = await import(`${pathToFileURL(path.join(sandbox, "src", "run.ts")).href}?t=${Date.now()}`);

    const prompt = branding.buildBrandedVideoPrompt({
      baseVideoPrompt: DEFAULT_VIDEO_PROMPT,
      profile: { brandName: "Aureon Finds", niche: "Home Essentials", videoBrandNote: "Bold crisp Hindi" },
      username: "aureonvendor",
      userPrompt: "Show easy kitchen installation",
    });
    expect(prompt).toContain("Aureon Finds (@aureonvendor)");
    expect(prompt.endsWith('"प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें, लिंक DM में पाएं"')).toBe(true);
    expect(prompt.indexOf("Show easy kitchen installation")).toBeLessThan(prompt.indexOf("[7-10s CTA]"));

    const compact = run.fitVideoPromptToMaxLength(prompt, 240);
    expect(compact.length).toBeLessThanOrEqual(240);
    expect(compact).toContain("[7-10s CTA]");
    expect(compact).toContain("प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें");
  });
});

describe("src/server.ts product-research mount", () => {
  const origApiUrl = process.env.PRODUCT_RADAR_API_URL;
  const origWebUrl = process.env.PRODUCT_RADAR_WEB_URL;

  afterEach(() => {
    if (origApiUrl === undefined) delete process.env.PRODUCT_RADAR_API_URL;
    else process.env.PRODUCT_RADAR_API_URL = origApiUrl;
    if (origWebUrl === undefined) delete process.env.PRODUCT_RADAR_WEB_URL;
    else process.env.PRODUCT_RADAR_WEB_URL = origWebUrl;
  });

  test("matchProductRadarTarget matches exact prefixes and rejects Content Studio / lookalike routes", async () => {
    delete process.env.PRODUCT_RADAR_API_URL;
    delete process.env.PRODUCT_RADAR_WEB_URL;
    const { matchProductRadarTarget } = await import("../src/server.ts");

    expect(matchProductRadarTarget("/product-research")).toEqual({
      targetBaseUrl: "http://127.0.0.1:4174",
      label: "web",
      kind: "web",
    });
    expect(matchProductRadarTarget("/product-research/")).toEqual({
      targetBaseUrl: "http://127.0.0.1:4174",
      label: "web",
      kind: "web",
    });
    expect(matchProductRadarTarget("/product-research/opportunities")).toEqual({
      targetBaseUrl: "http://127.0.0.1:4174",
      label: "web",
      kind: "web",
    });
    expect(matchProductRadarTarget("/api/product-research")).toEqual({
      targetBaseUrl: "http://127.0.0.1:8000",
      label: "API",
      kind: "api",
    });
    expect(matchProductRadarTarget("/api/product-research/health")).toEqual({
      targetBaseUrl: "http://127.0.0.1:8000",
      label: "API",
      kind: "api",
    });

    process.env.PRODUCT_RADAR_API_URL = "http://127.0.0.1:18000/";
    process.env.PRODUCT_RADAR_WEB_URL = "http://127.0.0.1:14174///";
    expect(matchProductRadarTarget("/api/product-research/overview")?.targetBaseUrl).toBe("http://127.0.0.1:18000");
    expect(matchProductRadarTarget("/product-research/login")?.targetBaseUrl).toBe("http://127.0.0.1:14174");

    for (const nonMatch of [
      "/product-research-other",
      "/product-research-foo/bar",
      "/api/product-research-other",
      "/",
      "/index.html",
      "/api/state",
      "/api/health",
      "/api/media",
      "/login",
    ]) {
      expect(matchProductRadarTarget(nonMatch)).toBeNull();
    }
  });

  test("proxyToProductRadar forwards method, query, Cookie/Set-Cookie, headers, and JSON body while stripping hop-by-hop headers", async () => {
    const http = await import("node:http");
    const { matchProductRadarTarget, proxyToProductRadar } = await import("../src/server.ts");

    let captured: {
      method: string | undefined;
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    } | null = null;

    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      captured = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("set-cookie", [
        "radar_session=tok1; HttpOnly; SameSite=Lax; Path=/",
        "radar_prefs=compact; Path=/product-research",
      ]);
      res.setHeader("connection", "close, x-resp-hop");
      res.setHeader("x-resp-hop", "should-be-stripped");
      res.writeHead(201);
      res.end(JSON.stringify({ ok: true, echoed: JSON.parse(captured.body || "{}") }));
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddr = upstream.address() as { port: number };
    const upstreamBase = `http://127.0.0.1:${upstreamAddr.port}`;
    process.env.PRODUCT_RADAR_API_URL = upstreamBase;

    const proxy = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const target = matchProductRadarTarget(url.pathname);
      if (!target) {
        res.writeHead(404);
        res.end("no match");
        return;
      }
      proxyToProductRadar(req, res, target.targetBaseUrl, target.label);
    });

    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyAddr = proxy.address() as { port: number };

    try {
      const payload = { decision: "approve", note: "looks solid" };
      const res = await fetch(`http://127.0.0.1:${proxyAddr.port}/api/product-research/products/p1/decision?src=ui&dry=0`, {
        method: "POST",
        headers: {
          cookie: "radar_session=incoming-cookie",
          "content-type": "application/json",
          accept: "application/json",
          origin: "http://127.0.0.1:4173",
          referer: "http://127.0.0.1:4173/product-research/products/p1",
          "x-forwarded-proto": "https",
          connection: "keep-alive, x-req-hop",
          "x-req-hop": "drop-this",
        },
        body: JSON.stringify(payload),
      });

      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ ok: true, echoed: payload });
      expect(res.headers.get("x-resp-hop")).toBeNull();
      const setCookies =
        typeof (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === "function"
          ? (res.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
          : [res.headers.get("set-cookie") ?? ""];
      expect(setCookies).toEqual([
        "radar_session=tok1; HttpOnly; SameSite=Lax; Path=/",
        "radar_prefs=compact; Path=/product-research",
      ]);

      expect(captured).not.toBeNull();
      expect(captured!.method).toBe("POST");
      expect(captured!.url).toBe("/api/product-research/products/p1/decision?src=ui&dry=0");
      expect(captured!.headers.cookie).toBe("radar_session=incoming-cookie");
      expect(captured!.headers["content-type"]).toBe("application/json");
      expect(captured!.headers.accept).toBe("application/json");
      expect(captured!.headers.origin).toBe("http://127.0.0.1:4173");
      expect(captured!.headers.referer).toBe("http://127.0.0.1:4173/product-research/products/p1");
      expect(captured!.headers["x-forwarded-proto"]).toBe("https");
      expect(captured!.headers["x-req-hop"]).toBeUndefined();
      expect(JSON.parse(captured!.body)).toEqual(payload);
    } finally {
      proxy.close();
      upstream.close();
    }
  });

  test("proxyToProductRadar returns clean 503 JSON for API and HTML for web when upstream is closed", async () => {
    const http = await import("node:http");
    const { proxyToProductRadar } = await import("../src/server.ts");

    const getClosedPort = async (): Promise<number> => {
      const tmp = http.createServer();
      await new Promise<void>((resolve) => tmp.listen(0, "127.0.0.1", resolve));
      const port = (tmp.address() as { port: number }).port;
      await new Promise<void>((resolve) => tmp.close(() => resolve()));
      return port;
    };

    const closedApiPort = await getClosedPort();
    const closedWebPort = await getClosedPort();
    const closedApiUrl = `http://127.0.0.1:${closedApiPort}`;
    const closedWebUrl = `http://127.0.0.1:${closedWebPort}`;

    const proxy = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.startsWith("/api/product-research")) {
        proxyToProductRadar(req, res, closedApiUrl, "API");
        return;
      }
      proxyToProductRadar(req, res, closedWebUrl, "web");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyAddr = proxy.address() as { port: number };

    try {
      const apiRes = await fetch(`http://127.0.0.1:${proxyAddr.port}/api/product-research/health`);
      expect(apiRes.status).toBe(503);
      expect(apiRes.headers.get("content-type")).toContain("application/json");
      expect(await apiRes.json()).toEqual({
        ok: false,
        error: "Product Radar API is not running",
        upstream: closedApiUrl,
      });

      const webRes = await fetch(`http://127.0.0.1:${proxyAddr.port}/product-research/opportunities`);
      expect(webRes.status).toBe(503);
      expect(webRes.headers.get("content-type")).toContain("text/html");
      const html = await webRes.text();
      expect(html).toContain("Product Radar web is not running");
      expect(html).toContain(closedWebUrl);
      expect(html).toContain('href="/"');
    } finally {
      proxy.close();
    }
  });

  test("mounted src/server.ts isolates Product Radar routes from APP_ACCESS_PIN while keeping Content Studio protected", async () => {
    const http = await import("node:http");
    const getFreePort = async (): Promise<number> => {
      const tmp = http.createServer();
      await new Promise<void>((resolve) => tmp.listen(0, "127.0.0.1", resolve));
      const port = (tmp.address() as { port: number }).port;
      await new Promise<void>((resolve) => tmp.close(() => resolve()));
      return port;
    };

    const serverPort = await getFreePort();
    const closedApiPort = await getFreePort();
    const closedWebPort = await getFreePort();
    const proc = Bun.spawn([process.execPath, "run", "src/server.ts"], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        PORT: String(serverPort),
        HOST: "127.0.0.1",
        APP_ACCESS_PIN: "987654",
        PRODUCT_RADAR_API_URL: `http://127.0.0.1:${closedApiPort}`,
        PRODUCT_RADAR_WEB_URL: `http://127.0.0.1:${closedWebPort}`,
        DISABLE_TUNNEL: "1",
        INSTAFORGE_AUTO_TUNNEL: "0",
        INSTAFORGE_NO_BROWSER: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const base = `http://127.0.0.1:${serverPort}`;
      let ready = false;
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${base}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {}
        await Bun.sleep(100);
      }
      expect(ready).toBe(true);

      const remoteHeaders = { "x-forwarded-for": "203.0.113.10" };
      // Content Studio protected routes still require APP_ACCESS_PIN
      expect((await fetch(`${base}/api/state`, { headers: remoteHeaders })).status).toBe(401);
      expect((await fetch(`${base}/product-research-other`, { headers: remoteHeaders })).status).toBe(401);

      // Mounted Product Radar routes bypass APP_ACCESS_PIN (gated by Product Radar auth) and proxy cleanly
      const api503 = await fetch(`${base}/api/product-research/health`, { headers: remoteHeaders });
      expect(api503.status).toBe(503);
      expect((await api503.json()).error).toBe("Product Radar API is not running");

      const web503 = await fetch(`${base}/product-research`, { headers: remoteHeaders });
      expect(web503.status).toBe(503);
      expect(await web503.text()).toContain("Product Radar web is not running");
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 15_000);
});
