import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");
const BUN_BIN = process.execPath;

async function createIsolatedProject(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "content-studio-e2e-"));
  await cp(path.join(PROJECT_ROOT, "src"), path.join(dir, "src"), { recursive: true });
  await cp(path.join(PROJECT_ROOT, "ui"), path.join(dir, "ui"), { recursive: true });
  await cp(path.join(PROJECT_ROOT, "package.json"), path.join(dir, "package.json"));
  await cp(path.join(PROJECT_ROOT, "tsconfig.json"), path.join(dir, "tsconfig.json"));
  await symlink(path.join(PROJECT_ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  await mkdir(path.join(dir, "out"), { recursive: true });
  await writeFile(path.join(dir, ".env"), "IG_BRAND=aureonclips\n", "utf8");
  return dir;
}

async function makeSampleAssets(): Promise<{ png: Buffer; jpg: Buffer; mp4: Buffer }> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const { pngB64, jpgB64 } = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 640;
      c.height = 800;
      const ctx = c.getContext("2d")!;
      const grad = ctx.createLinearGradient(0, 0, 640, 800);
      grad.addColorStop(0, "#7c5cff");
      grad.addColorStop(1, "#38d9a0");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 640, 800);
      ctx.fillStyle = "#fff";
      ctx.font = "40px sans-serif";
      ctx.fillText("TEST ASSET", 180, 400);
      return {
        pngB64: c.toDataURL("image/png").split(",")[1],
        jpgB64: c.toDataURL("image/jpeg", 0.92).split(",")[1],
      };
    });
    return {
      png: Buffer.from(pngB64, "base64"),
      jpg: Buffer.from(jpgB64, "base64"),
      mp4: Buffer.alloc(12_000, 0x41),
    };
  } finally {
    await browser.close();
  }
}

/** Mock Pixii Listing Builder server with login gate, Fresh Flow, Recent Work reuse, and Video panel. */
function startMockPixii(assets: { png: Buffer; jpg: Buffer; mp4: Buffer }) {
  let freshFlows = 0;
  let reuseFlows = 0;
  let failDeadGalleryOnce = true;
  const logins: string[] = [];
  const videoPrompts: Array<{ format: string; prompt: string }> = [];
  const galleryPrompts: string[] = [];

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const cookieHeader = req.headers.cookie ?? "";
    const authed = cookieHeader.includes("pixii_user=");
    const currentUser = (/pixii_user=([^;]+)/.exec(cookieHeader)?.[1] ?? "").trim();

    if (u.pathname === "/assets/logo.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end("<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'></svg>");
      return;
    }
    if (u.pathname === "/media/dead-gallery-3.png" && failDeadGalleryOnce) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("temporary origin error");
      return;
    }
    if (u.pathname === "/media/gen-1.png" || u.pathname.startsWith("/media/gallery-") || u.pathname === "/media/dead-gallery-3.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(assets.png);
      return;
    }
    if (u.pathname === "/media/gen-2.jpg") {
      res.writeHead(200, { "content-type": "image/jpeg" });
      res.end(assets.jpg);
      return;
    }
    if (u.pathname === "/media/vid-1.mp4" || u.pathname === "/media/vid-2.mp4") {
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(assets.mp4);
      return;
    }
    if (u.pathname === "/login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <h1>Pixii Login</h1>
        <input type="email" id="em" />
        <input type="password" id="pw" />
        <button type="button" onclick="doLogin()">Login</button>
        <script>
          function doLogin() {
            const email = document.getElementById('em').value;
            document.cookie = 'pixii_user=' + encodeURIComponent(email) + '; path=/';
            fetch('/track-login?email=' + encodeURIComponent(email)).then(() => {
              location.href = '/listing-builder';
            });
          }
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === "/track-login") {
      logins.push(u.searchParams.get("email") ?? "");
      res.writeHead(200);
      res.end("ok");
      return;
    }
    if (u.pathname === "/track-video") {
      videoPrompts.push({
        format: u.searchParams.get("format") ?? "",
        prompt: u.searchParams.get("prompt") ?? "",
      });
      res.writeHead(200);
      res.end("ok");
      return;
    }
    if (u.pathname === "/track-gallery") {
      galleryPrompts.push(u.searchParams.get("prompt") ?? "");
      res.writeHead(200);
      res.end("ok");
      return;
    }

    if (u.pathname === "/listing-builder" && u.searchParams.get("requireAuth") === "1" && !authed) {
      res.writeHead(302, { location: "/login" });
      res.end();
      return;
    }

    if (u.pathname === "/campaign") {
      const partialRecent = u.searchParams.get("partial") === "1";
      const failThird = u.searchParams.get("failThird") === "1";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="display:flex;gap:16px;margin:0;padding:12px">
        <nav id="recent">
          <button type="button" onclick="location.href='/wrong-sidebar-video'">Video - B0OLD0001</button>
        </nav>
        <main style="flex:1">
          <img src="/assets/logo.svg" />
          <img src="https://m.media-amazon.com/images/I/ignored.jpg" />
          <img src="/media/gen-1.png" />
          <img src="/media/gen-2.jpg" />
          ${partialRecent ? `<img src="/media/gallery-prior-1.png" />` : ""}
          <div id="videos">${partialRecent ? `<div><video src="/media/vid-1.mp4"></video></div>` : ""}</div>
        </main>
        <aside style="margin-left:auto;width:320px">
          <p>5 min install stainless mesh drain guard</p>
          <div id="tilesGrid">
            <button type="button" id="btnGallery" onclick="openGallery()">Gallery Image</button>
            <button type="button" id="btnVideo" onclick="openVideo()">Video</button>
          </div>
          <div id="gpanel" hidden>
            <div><button type="button" aria-label="Back" onclick="backToTiles()">← Back</button><span>Gallery Image</span> · <span>Product angles</span></div>
            <textarea placeholder="Generate a lifestyle shot of my product" id="galleryIdea"></textarea>
            <div id="gbanner"></div>
            <button type="button" id="genVisualBtn" onclick="genVisual()">Generate Visual</button>
          </div>
          <div id="vpanel" hidden>
            <div><button type="button" aria-label="Back" onclick="backToTiles()">← Back</button> <span>Video</span></div>
            <div><span>Format</span><button type="button" id="fmtTrigger" onclick="document.getElementById('fmtMenu').hidden=false">Talking UGC</button></div>
            <div id="fmtMenu" role="menu" hidden>
              <button type="button" role="menuitem" onclick="selectFmt('Talking UGC')">Talking UGC</button>
              <button type="button" role="menuitem" onclick="selectFmt('Listing Video')">Listing Video</button>
            </div>
            <textarea aria-label="Describe your idea" id="videoIdea"></textarea>
            <div id="banner"></div>
            <button type="button" onclick="genVideo()">Generate Video</button>
          </div>
        </aside>
        <script>
          let vc = ${partialRecent ? 1 : 0};
          let gc = 0;
          const failThird = ${failThird ? "true" : "false"};
          function backToTiles() {
            document.getElementById('gpanel').hidden = true;
            document.getElementById('vpanel').hidden = true;
            document.getElementById('tilesGrid').hidden = false;
          }
          function openGallery() {
            document.getElementById('tilesGrid').hidden = true;
            document.getElementById('vpanel').hidden = true;
            document.getElementById('gpanel').hidden = false;
          }
          function openVideo() {
            document.getElementById('tilesGrid').hidden = true;
            document.getElementById('gpanel').hidden = true;
            document.getElementById('vpanel').hidden = false;
          }
          function genVisual() {
            gc++;
            const idea = document.getElementById('galleryIdea');
            const btn = document.getElementById('genVisualBtn');
            const banner = document.getElementById('gbanner');
            btn.disabled = true;
            banner.textContent = 'Generating · 10 sec left';
            fetch('/track-gallery?prompt=' + encodeURIComponent(idea.value));
            setTimeout(() => {
              banner.textContent = '';
              btn.disabled = false;
              const img = document.createElement('img');
              img.src = (failThird && gc === 3) ? '/media/dead-gallery-3.png' : ('/media/gallery-' + gc + '.png');
              document.querySelector('main').appendChild(img);
            }, 180);
          }
          function selectFmt(name) {
            document.getElementById('fmtTrigger').textContent = name;
            document.getElementById('fmtMenu').hidden = true;
          }
          function genVideo() {
            vc++;
            const idea = document.getElementById('videoIdea');
            const fmt = document.getElementById('fmtTrigger').textContent || '';
            fetch('/track-video?format=' + encodeURIComponent(fmt) + '&prompt=' + encodeURIComponent(idea.value));
            const b = document.getElementById('banner');
            b.textContent = 'Rendering · 1 min left';
            setTimeout(() => {
              b.textContent = '';
              idea.value = '';
              const w = document.createElement('div');
              const v = document.createElement('video');
              v.src = '/media/vid-' + vc + '.mp4';
              w.appendChild(v);
              document.getElementById('videos').appendChild(w);
            }, 250);
          }
        </script>
      </body></html>`);
      return;
    }

    const showRecent = u.searchParams.get("recent") === "1";
    const partialCampaign = u.searchParams.get("partial") === "1";
    const failThirdCampaign = u.searchParams.get("failThird") === "1";
    const campaignHref = failThirdCampaign ? "/campaign?failThird=1" : partialCampaign ? "/campaign?recent=1&partial=1" : "/campaign?recent=1";
    const recentAsin = u.searchParams.get("recentAsin") || "B0MOCK1234";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <div id="who">${currentUser}</div>
      <nav id="sidebar">
        ${showRecent ? `<a href="${campaignHref}" onclick="fetch('/track-reuse')">Listing - ${recentAsin}</a>` : ""}
      </nav>
      <main id="app">
        <div id="step1"><button type="button" onclick="goStep2()">Listings</button></div>
        <div id="step2" hidden><button type="button" onclick="goStep3()">Amazon</button></div>
        <div id="step3" hidden>
          <div role="combobox" aria-label="Amazon country" id="countryChip" onclick="document.getElementById('cOpts').hidden=false">US</div>
          <div id="cOpts" hidden>
            <div role="option" onclick="pickCountry('India')">India</div>
            <div role="option" onclick="pickCountry('United States')">United States</div>
          </div>
          <input type="text" placeholder="Enter Amazon ASIN or product URL" id="asinBox" />
          <button type="button" onclick="goStep4()">Continue</button>
        </div>
        <div id="step4" hidden>
          <textarea aria-label="Describe what you want to generate" id="promptBox"></textarea>
          <button type="button" aria-label="Generate visuals" onclick="goAnalyze()">Generate visuals</button>
        </div>
        <div id="step5" hidden>
          <p id="analyzing">Analyzing your product...</p>
          <button type="button" id="goVis" hidden onclick="location.href='/campaign'">Go to Visuals</button>
        </div>
      </main>
      <script>
        function goStep2() { document.getElementById('step1').hidden=true; document.getElementById('step2').hidden=false; }
        function goStep3() { document.getElementById('step2').hidden=true; document.getElementById('step3').hidden=false; }
        function pickCountry(name) { document.getElementById('countryChip').textContent = name; document.getElementById('cOpts').hidden=true; }
        function goStep4() { document.getElementById('step3').hidden=true; document.getElementById('step4').hidden=false; }
        function goAnalyze() {
          fetch('/track-fresh');
          document.getElementById('step4').hidden=true;
          document.getElementById('step5').hidden=false;
          setTimeout(() => {
            document.getElementById('analyzing').hidden = true;
            document.getElementById('goVis').hidden = false;
          }, 200);
        }
      </script>
    </body></html>`);
  });

  srv.on("request", (req) => {
    if (req.url === "/track-fresh") freshFlows++;
    if (req.url === "/track-reuse") reuseFlows++;
  });

  return new Promise<{
    url: string;
    close: () => Promise<void>;
    resetTracking: () => void;
    setFailDeadGalleryOnce: (v: boolean) => void;
    stats: () => { freshFlows: number; reuseFlows: number; logins: string[]; videoPrompts: Array<{ format: string; prompt: string }>; galleryPrompts: string[] };
  }>((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => srv.close(() => r())),
        resetTracking: () => {
          galleryPrompts.length = 0;
          videoPrompts.length = 0;
        },
        setFailDeadGalleryOnce: (v: boolean) => {
          failDeadGalleryOnce = v;
        },
        stats: () => ({ freshFlows, reuseFlows, logins, videoPrompts, galleryPrompts }),
      });
    });
  });
}

describe("E2E: src/run.ts Playwright automation + account login + cookie persistence", () => {
  let sandbox = "";
  let assets: { png: Buffer; jpg: Buffer; mp4: Buffer };
  let pixii: Awaited<ReturnType<typeof startMockPixii>>;
  const origCwd = process.cwd();

  beforeAll(async () => {
    sandbox = await createIsolatedProject();
    assets = await makeSampleAssets();
    pixii = await startMockPixii(assets);
  }, 30_000);

  afterAll(async () => {
    process.chdir(origCwd);
    await pixii?.close();
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("generateOne completes default images + 3 high-conversion prompt images + 2 Hindi DM-link reels and writes meta.json", async () => {
    process.chdir(sandbox);
    const { defaultConfig } = await import(`${pathToFileURL(path.join(sandbox, "src/config.ts")).href}?t=${Date.now()}`);
    const { generateOne, launch } = await import(`${pathToFileURL(path.join(sandbox, "src/run.ts")).href}?t=${Date.now()}`);

    const cfg = defaultConfig();
    cfg.url = `${pixii.url}/listing-builder`;
    cfg.country = "IN";
    cfg.selectors.recentWorkItem = ""; // skip sidebar wait to exercise direct Fresh Flow fast
    cfg.galleryImageCount = 3;
    cfg.galleryPrompt = "Hero problem shot\nHand size closeup\nKitchen counter flatlay";
    cfg.videoFormats = ["Talking UGC", "Listing Video"];
    cfg.timing.settleMs = 200;
    cfg.timing.resultTimeoutMs = 30_000;
    cfg.timing.videoTimeoutMs = 30_000;

    const events: string[] = [];
    const ctx = await launch(false, 1280, 800, path.join(sandbox, ".browser-profile"));
    try {
      const res = await generateOne(ctx, cfg, "B0MOCK1234", path.join(sandbox, "out"), false, "Focus on durability", (e) =>
        events.push(`${e.kind}:${"step" in e ? e.step : e.detail}`),
      );
      expect(res.asin).toBe("B0MOCK1234");
      expect(res.reused).toBe(false);
      expect(res.newVideos).toBe(2);
      expect(res.newExtraImages).toBe(3);
      expect(res.didGenerate).toBe(true);
      expect(res.defaultImages).toEqual(["carousels/01-carousel.png", "carousels/02-carousel.jpg"]);
      expect(res.extraImages).toEqual(["carousels/03-carousel.png", "carousels/04-carousel.png", "carousels/05-carousel.png"]);
      expect(res.carousels).toEqual([
        "carousels/01-carousel.png",
        "carousels/02-carousel.jpg",
        "carousels/03-carousel.png",
        "carousels/04-carousel.png",
        "carousels/05-carousel.png",
      ]);
      expect(res.reels).toEqual(["reels/01-reel.mp4", "reels/02-reel.mp4"]);
      expect([...res.files].sort()).toEqual([...res.carousels, ...res.reels].sort());
      const meta = JSON.parse(await readFile(path.join(res.dir, "meta.json"), "utf8"));
      expect(meta.input).toBe("B0MOCK1234");
      expect(meta.asin).toBe("B0MOCK1234");
      expect(meta.defaultImages).toEqual(res.defaultImages);
      expect(meta.extraImages).toEqual(res.extraImages);
      expect(meta.galleryPromptUsed).toBe("Hero problem shot\nHand size closeup\nKitchen counter flatlay");
      expect(meta.videoFormats).toEqual(["Talking UGC", "Listing Video"]);
      expect(meta.carousels).toEqual(res.carousels);
      expect(meta.reels).toEqual(res.reels);
      expect(meta.reused).toBe(false);
      expect(events).toContain("finish:images");
      expect(events).toContain("finish:gallery-1");
      expect(events).toContain("finish:gallery-2");
      expect(events).toContain("finish:gallery-3");
      expect(events).toContain("finish:video-1");
      expect(events).toContain("finish:video-2");
      expect(events).toContain("finish:save");
      expect(pixii.stats().galleryPrompts).toEqual(["Hero problem shot", "Hand size closeup", "Kitchen counter flatlay"]);
      expect(pixii.stats().videoPrompts).toHaveLength(2);
      expect(pixii.stats().videoPrompts.map((v) => v.format)).toEqual(["Talking UGC", "Listing Video"]);
      expect(pixii.stats().videoPrompts[0].prompt).toContain("प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें");
    } finally {
      await ctx.close();
    }
  }, 60_000);

  test("generateOne auto-logs in an account, extends 25y cookies, and handles Recent Work reuse", async () => {
    process.chdir(sandbox);
    const { defaultConfig } = await import(`${pathToFileURL(path.join(sandbox, "src/config.ts")).href}?t=${Date.now()}`);
    const { generateOne, launch } = await import(`${pathToFileURL(path.join(sandbox, "src/run.ts")).href}?t=${Date.now()}`);
    const { addAccount, extendContextCookies25Years, resolveProfileDir } = await import(
      `${pathToFileURL(path.join(sandbox, "src/accounts.ts")).href}?t=${Date.now()}`
    );

    const { account } = addAccount({ email: "pool1@example.com", password: "pw1", label: "Pool 1" });
    const profileDir = resolveProfileDir(account);

    const cfg = defaultConfig();
    cfg.url = `${pixii.url}/listing-builder?requireAuth=1`;
    cfg.selectors.recentWorkItem = "";
    cfg.galleryImageCount = 0;
    cfg.videoFormats = [];
    cfg.timing.settleMs = 100;

    const ctx = await launch(false, 1280, 800, profileDir);
    try {
      const res = await generateOne(ctx, cfg, "B0MOCK1234", path.join(sandbox, "out"), false, "", () => {}, account);
      expect(res.carousels).toEqual(["carousels/01-carousel.png", "carousels/02-carousel.jpg"]);
      expect(res.reels).toEqual([]);
      expect(res.files).toEqual(["carousels/01-carousel.png", "carousels/02-carousel.jpg"]);
      const cookiesCount = await extendContextCookies25Years(ctx, profileDir);
      expect(cookiesCount).toBeGreaterThan(0);
      const session = JSON.parse(await readFile(path.join(profileDir, "session.json"), "utf8"));
      expect(session.cookies[0].expires).toBeGreaterThan(Math.floor(Date.now() / 1000) + 20 * 365 * 24 * 3600);
      expect(pixii.stats().logins).toContain("pool1@example.com");
    } finally {
      await ctx.close();
    }

    // Recent Work reuse returns didGenerate = false when 0 new extra images/videos run
    const cfgReuse = defaultConfig();
    cfgReuse.url = `${pixii.url}/listing-builder?recent=1`;
    cfgReuse.galleryImageCount = 0;
    cfgReuse.videoFormats = [];
    cfgReuse.timing.settleMs = 100;
    const ctx2 = await launch(false, 1280, 800, path.join(sandbox, ".browser-profile"));
    try {
      const res2 = await generateOne(ctx2, cfgReuse, "B0MOCK1234", path.join(sandbox, "out"), false);
      expect(res2.reused).toBe(true);
      expect(res2.didGenerate).toBe(false);
    } finally {
      await ctx2.close();
    }
  }, 60_000);

  test("generateOne post-save check regenerates missing gallery shot and resumeExisting finishes partial Recent Work on same account", async () => {
    process.chdir(sandbox);
    const { defaultConfig } = await import(`${pathToFileURL(path.join(sandbox, "src/config.ts")).href}?t=${Date.now()}`);
    const { generateOne, launch } = await import(`${pathToFileURL(path.join(sandbox, "src/run.ts")).href}?t=${Date.now()}`);

    // 1) Third gallery image returns HTTP 500 permanently during save -> post-save check detects 2/3 extras,
    //    regenerates shot 3 on the same page, saves replacement, clears superseded dead URL, verifies complete.
    pixii.resetTracking();
    pixii.setFailDeadGalleryOnce(true);
    const cfgReplace = defaultConfig();
    cfgReplace.url = `${pixii.url}/listing-builder?recent=1&failThird=1&recentAsin=B0REPLAC01`;
    cfgReplace.galleryImageCount = 3;
    cfgReplace.galleryPrompt = "Shot one\nShot two\nShot three";
    cfgReplace.videoFormats = [];
    cfgReplace.timing.settleMs = 100;
    cfgReplace.timing.resultTimeoutMs = 30_000;

    const ctx1 = await launch(false, 1280, 800, path.join(sandbox, ".browser-profile"));
    try {
      const res = await generateOne(ctx1, cfgReplace, "B0REPLAC01", path.join(sandbox, "out"), false, "", () => {}, null, {
        resumeExisting: true,
        galleryPrompt: "Shot one\nShot two\nShot three",
        galleryImageCount: 3,
        videoFormats: [],
      });
      expect(res.reused).toBe(true);
      expect(res.carousels).toHaveLength(5);
      expect(res.extraImages).toHaveLength(3);
      expect(res.postSaveRetries).toBeGreaterThanOrEqual(1);
      expect(res.verification.complete).toBe(true);
      expect(pixii.stats().galleryPrompts).toEqual(["Shot one", "Shot two", "Shot three", "Shot three"]);
    } finally {
      await ctx1.close();
    }

    // 2) Same-account resume (generations === 0) opens partial Recent Work (2 default + 1 prior extra + 1 prior video),
    //    generates ONLY the missing 2 gallery shots + 1 missing video, and verifies 5/5 images + 2/2 reels complete.
    pixii.resetTracking();
    const cfgPartial = defaultConfig();
    cfgPartial.url = `${pixii.url}/listing-builder?recent=1&partial=1&recentAsin=B0RESUME01`;
    cfgPartial.galleryImageCount = 3;
    cfgPartial.galleryPrompt = "Shot one\nShot two\nShot three";
    cfgPartial.videoFormats = ["Talking UGC", "Listing Video"];
    cfgPartial.timing.settleMs = 100;
    cfgPartial.timing.resultTimeoutMs = 30_000;
    cfgPartial.timing.videoTimeoutMs = 30_000;

    const ctx2 = await launch(false, 1280, 800, path.join(sandbox, ".browser-profile"));
    try {
      const zeroGenAccount = { id: "same1", label: "Same 1", email: "same1@example.com", password: "pw", generations: 0 };
      const res = await generateOne(
        ctx2,
        cfgPartial,
        "B0RESUME01",
        path.join(sandbox, "out"),
        false,
        "",
        () => {},
        zeroGenAccount,
        {
          resumeExisting: true,
          galleryPrompt: "Shot one\nShot two\nShot three",
          galleryImageCount: 3,
          videoFormats: ["Talking UGC", "Listing Video"],
        },
      );
      expect(res.reused).toBe(true);
      expect(res.newExtraImages).toBe(2);
      expect(res.newVideos).toBe(1);
      expect(res.carousels).toHaveLength(5);
      expect(res.reels).toHaveLength(2);
      expect(res.verification.complete).toBe(true);
      expect(pixii.stats().galleryPrompts).toEqual(["Shot two", "Shot three"]);
      expect(pixii.stats().videoPrompts).toHaveLength(1);
    } finally {
      await ctx2.close();
    }
  }, 60_000);
});

describe("E2E: src/server.ts API + Account Pool + Playwright UI", () => {
  let sandbox = "";
  let port = 0;
  let serverProc: ReturnType<typeof Bun.spawn> | null = null;
  let assets: { png: Buffer; jpg: Buffer; mp4: Buffer };
  let pixii: Awaited<ReturnType<typeof startMockPixii>>;

  beforeAll(async () => {
    sandbox = await createIsolatedProject();
    assets = await makeSampleAssets();
    pixii = await startMockPixii(assets);

    const runDir = path.join(sandbox, "out", "20261128-120000-b0test1234");
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, "01-result.png"), assets.png);
    await writeFile(path.join(runDir, "01-result.ig.jpg"), assets.jpg); // should be ignored by listRuns!
    await writeFile(path.join(runDir, "02-result.webp"), assets.png); // should be classified as image!
    await writeFile(path.join(runDir, "03-result.mp4"), assets.mp4);
    await writeFile(
      path.join(runDir, "meta.json"),
      JSON.stringify({
        input: "B0TEST1234",
        prompt: "B0TEST1234",
        country: "IN",
        site: "Pixii — Listing Builder",
        savedAt: "2026-11-28T12:00:00.000Z",
        files: ["01-result.png", "02-result.webp", "03-result.mp4"],
      }),
    );

    // Seed a structured multi-generation ASIN: two independent generations with separated carousels/ and reels/
    const multiGen1 = path.join(sandbox, "out", "B0MULTI999", "20261127-100000");
    await mkdir(path.join(multiGen1, "carousels"), { recursive: true });
    await mkdir(path.join(multiGen1, "reels"), { recursive: true });
    await writeFile(path.join(multiGen1, "carousels", "01-carousel.png"), assets.png);
    await writeFile(path.join(multiGen1, "reels", "01-reel.mp4"), assets.mp4);
    await writeFile(
      path.join(multiGen1, "meta.json"),
      JSON.stringify({
        input: "B0MULTI999",
        asin: "B0MULTI999",
        generationId: "20261127-100000",
        savedAt: "2026-11-27T10:00:00.000Z",
      }),
    );

    const multiGen2 = path.join(sandbox, "out", "B0MULTI999", "20261128-110000");
    await mkdir(path.join(multiGen2, "carousels"), { recursive: true });
    await mkdir(path.join(multiGen2, "reels"), { recursive: true });
    await writeFile(path.join(multiGen2, "carousels", "01-carousel.jpg"), assets.jpg);
    await writeFile(path.join(multiGen2, "carousels", "02-carousel.png"), assets.png);
    await writeFile(path.join(multiGen2, "reels", "01-reel.mp4"), assets.mp4);
    await writeFile(
      path.join(multiGen2, "meta.json"),
      JSON.stringify({
        input: "B0MULTI999",
        asin: "B0MULTI999",
        generationId: "20261128-110000",
        savedAt: "2026-11-28T11:00:00.000Z",
      }),
    );

    const scrapeDir = path.join(sandbox, "out", "scrape");
    await mkdir(scrapeDir, { recursive: true });
    await writeFile(
      path.join(scrapeDir, "B0TEST1234.json"),
      JSON.stringify({
        asin: "B0TEST1234",
        url: "https://www.amazon.in/dp/B0TEST1234",
        scrapedAt: "2026-11-28T11:50:00.000Z",
        summary: {
          asin: "B0TEST1234",
          title: "Test Stainless Steel Strainer",
          brand: "AUREON",
          url: "https://www.amazon.in/dp/B0TEST1234",
          scrapedAt: "2026-11-28T11:50:00.000Z",
          price: 265,
          currency: "₹",
          listPrice: 699,
          inStock: true,
          stockText: "In stock",
          stars: 4.7,
          reviews: 42,
          category: "Home > Hardware",
          thumbnail: "",
          imageCount: 0,
          seller: "AUREON",
        },
        item: {
          features: ["Rust-resistant steel", "Tool-free fit"],
          attributes: [{ key: "Material", value: "Stainless Steel" }],
          description: "Detailed description for E2E test.",
        },
      }),
    );

    // Point sandbox server config to mock Pixii without video formats for fast server rotation test
    await writeFile(
      path.join(sandbox, "config.local.json"),
      JSON.stringify({
        name: "Mock Pixii",
        url: `${pixii.url}/listing-builder`,
        country: "IN",
        selectors: {
          recentWorkItem: "",
        },
        galleryImageCount: 0,
        videoFormats: [],
      }),
    );

    port = await new Promise<number>((resolve) => {
      const s = http.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });

    serverProc = Bun.spawn([BUN_BIN, "run", "src/server.ts"], {
      cwd: sandbox,
      env: {
        ...process.env,
        PORT: String(port),
        PIXII_HEADLESS: "1",
        META_ACCESS_TOKEN: "",
        META_IG_USER_ID: "",
        CLOUDFLARE_WORKER_URL: "",
        CLOUDFLARE_WORKER_ADMIN_KEY: "",
        ADMIN_API_KEY: "",
        GEMINI_API_KEY: "",
        GROQ_API_KEY: "",
        APIFY_TOKEN: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/state`);
        if (res.ok) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await fetch(`http://127.0.0.1:${port}/api/browser/close`, { method: "POST" }).catch(() => {});
    serverProc?.kill();
    await serverProc?.exited.catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    await pixii?.close();
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
  });

  test("HTTP API fixes: scrape excluded, .ig.jpg ignored, .webp=image, caption uses cached scrape", async () => {
    const base = `http://127.0.0.1:${port}`;

    const results = await (await fetch(`${base}/api/results`)).json();
    // out/scrape must NOT appear in /api/results
    expect(results.some((r: any) => r.id === "scrape")).toBe(false);

    const run = results.find((r: any) => r.id === "20261128-120000-b0test1234");
    expect(run).toBeDefined();
    expect(run.files.some((f: any) => f.name === "01-result.ig.jpg")).toBe(false);
    expect(run.files.find((f: any) => f.name === "02-result.webp")?.kind).toBe("image");
    expect(run.carousels.map((f: any) => f.name)).toEqual(["01-result.png", "02-result.webp"]);
    expect(run.reels.map((f: any) => f.name)).toEqual(["03-result.mp4"]);

    // Duplicate ASIN generation (B0MULTI999/20261127-100000) is auto-removed, keeping ONLY the latest 1 per ASIN
    const lib = await (await fetch(`${base}/api/library`)).json();
    const multiEntry = lib.find((e: any) => e.asin === "B0MULTI999");
    expect(multiEntry?.generationCount).toBe(1);
    expect(multiEntry?.generations.map((g: any) => g.runId)).toEqual(["B0MULTI999/20261128-110000"]);
    expect(multiEntry?.generations[0].carousels.map((f: any) => f.name)).toEqual([
      "carousels/01-carousel.jpg",
      "carousels/02-carousel.png",
    ]);
    expect(multiEntry?.generations[0].reels.map((f: any) => f.name)).toEqual(["reels/01-reel.mp4"]);
    expect(existsSync(path.join(sandbox, "out", "B0MULTI999", "20261127-100000"))).toBe(false);
    expect(existsSync(path.join(sandbox, "out", "B0MULTI999", "20261128-110000"))).toBe(true);

    const traversal = await fetch(`${base}/api/media?p=${encodeURIComponent("../package.json")}`);
    expect(traversal.status).toBe(403);

    // Byte-range 206 streaming for media/videos (including nested ASIN/gen/reels path)
    const rangeRes = await fetch(`${base}/api/media?p=${encodeURIComponent("20261128-120000-b0test1234/03-result.mp4")}`, {
      headers: { range: "bytes=0-1023" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toContain("bytes 0-1023/");

    // Reel publish validation rejects images; Carousel publish validation rejects videos
    const badReelImg = await fetch(`${base}/api/instagram/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "20261128-120000-b0test1234", mode: "reel", files: ["01-result.png"], caption: "hi" }),
    });
    expect(badReelImg.status).toBe(400);

    const badCarouselVid = await fetch(`${base}/api/instagram/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: "B0MULTI999/20261128-110000",
        mode: "carousel",
        files: ["carousels/01-carousel.jpg", "reels/01-reel.mp4"],
        caption: "hi",
      }),
    });
    expect(badCarouselVid.status).toBe(400);
    expect((await badCarouselVid.json()).error).toContain("generated images only");

    // Structured nested runId + carousels/ path passes format validation up to IG auth
    const structuredValid = await fetch(`${base}/api/instagram/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: "B0MULTI999/20261128-110000",
        mode: "carousel",
        files: ["carousels/01-carousel.jpg"],
        caption: "hi",
      }),
    });
    expect(structuredValid.status).toBe(400);
    expect((await structuredValid.json()).error).toContain("Connect an Instagram account first");

    // Caption endpoint without product name automatically pulls title & Apify facts from cached out/scrape/B0TEST1234.json
    const capRes = await fetch(`${base}/api/caption`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asin: "B0TEST1234", count: 2, mode: "reel" }),
    });
    const capJson = await capRes.json();
    expect(capJson.provider).toBe("template");
    expect(capJson.product).toBe("Test Stainless Steel Strainer");
    expect(capJson.usedScrape).toBe(true);
    expect(capJson.cta).toContain('DM "link"');
    expect(capJson.cta).not.toContain("B0TEST1234");
    expect(capJson.text).not.toContain("Search B0TEST1234");
    expect(capJson.scrape?.summary?.brand).toBe("AUREON");
    expect(capJson.text).toContain("Watch it in action");
  });

  test("Playwright UI E2E exercises Accounts pool, Scrape, History, Content, Posts, and Settings", async () => {
    const base = `http://127.0.0.1:${port}`;
    const browser = await chromium.launch({ headless: true });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(base, { waitUntil: "networkidle" });
      await page.waitForSelector("#status.ok");

      // 1. Accounts view: add two accounts, verify Next up badge, rotate manually
      await page.click('button[data-goto="accounts"]');
      await page.waitForSelector("#viewAccounts:not([hidden])");
      await page.fill("#accLabel", "Pixii One");
      await page.fill("#accEmail", "one@example.com");
      await page.fill("#accPass", "secret1");
      await page.click('#accAddForm button[type="submit"]');
      await page.waitForSelector(".acc-card");

      await page.fill("#accLabel", "Pixii Two");
      await page.fill("#accEmail", "two@example.com");
      await page.click('#accAddForm button[type="submit"]');
      await page.waitForFunction(() => document.querySelectorAll(".acc-card").length === 2);

      // Next up is Pixii One initially -> click Switch next -> becomes Pixii Two
      expect(await page.textContent(".acc-card.next")).toContain("Pixii One");
      await page.click("#accRotateBtn");
      await page.waitForFunction(() => document.querySelector(".acc-card.next")?.textContent?.includes("Pixii Two"));

      // Mark Pixii Two as Used -> shows Used badge & auto-switches Next up back to Pixii One; Mark unused resets it
      await page.locator(".acc-card", { hasText: "Pixii Two" }).locator(".acc-used-btn").click();
      await page.waitForFunction(() => document.querySelector(".acc-card.next")?.textContent?.includes("Pixii One"));
      expect(await page.locator(".acc-card", { hasText: "Pixii Two" }).locator(".chip.used").textContent()).toBe("Used");
      await page.locator(".acc-card", { hasText: "Pixii Two" }).locator(".acc-used-btn").click();
      await page.waitForFunction(() => document.querySelectorAll(".chip.used").length === 0);

      // 2. Amazon Scraping Studio
      await page.click('button[data-goto="scrape"]');
      await page.waitForSelector("#viewScrape:not([hidden])");
      expect(await page.textContent("#scrapeDetail")).toContain("Test Stainless Steel Strainer");

      // 3. History must NOT contain "scrape" and keeps only the latest generation per ASIN
      await page.click('button[data-goto="history"]');
      await page.waitForSelector("#viewHistory:not([hidden])");
      expect(await page.locator("#asinCards .asin-group").count()).toBe(2);
      const historyTitles = await page.locator("#asinCards .aitem").allTextContents();
      expect(historyTitles).toEqual(["B0TEST1234", "B0MULTI999"]);

      // Open Types -> Images (2 images: png + webp!) -> Select + Lightbox
      await page.locator("#asinCards .acard", { hasText: "B0TEST1234" }).click();
      await page.waitForSelector("#viewTypes:not([hidden])");
      await page.locator("#typeCards .tcard", { hasText: "Images" }).click();
      await page.waitForSelector("#viewContent:not([hidden])");
      expect(await page.locator("#grid .tile").count()).toBe(2);

      await page.locator("#grid .tile").first().click();
      expect(await page.locator("#strip .scard").count()).toBe(1);
      await page.locator("#grid .tile .peek").first().click();
      await page.waitForSelector("#lightbox:not([hidden])");
      await page.locator("#lightbox").click({ position: { x: 10, y: 10 } });
      await page.waitForSelector("#lightbox[hidden]", { state: "attached" });

      // Content -> Compose Carousel bridge transfers selection into Posts Carousel mode
      await page.click("#sendToPosts");
      await page.waitForSelector("#viewPosts:not([hidden])");
      expect(await page.locator("#postStrip .scard").count()).toBe(1);

      // Top ASIN product info card renders Apify data for AI captions & CTA
      const asinCardText = await page.textContent("#asinCard");
      expect(asinCardText).toContain("Test Stainless Steel Strainer");
      expect(asinCardText).toContain("AUREON");
      expect(await page.textContent("#asinBullets")).toContain("Rust-resistant steel");

      // 4. Posts composer: Carousel strictly excludes videos (only images); drag/reorder + AI caption + Reel mode + separate ASIN generations
      expect(await page.locator("#postGrid .tile").count()).toBe(2);
      expect(await page.locator("#postGrid .tile.video").count()).toBe(0);
      await page.locator("#postGrid .tile").nth(1).dragTo(page.locator("#postStrip"));
      expect(await page.locator("#postStrip .scard").count()).toBe(2);
      const beforeOrder = await page.locator("#postStrip .scard img").evaluateAll((els) => els.map((e) => (e as HTMLImageElement).alt));
      await page.locator("#postStrip .scard").nth(1).dragTo(page.locator("#postStrip .scard").nth(0));
      const afterOrder = await page.locator("#postStrip .scard img").evaluateAll((els) => els.map((e) => (e as HTMLImageElement).alt));
      expect(afterOrder).toEqual([beforeOrder[1], beforeOrder[0]]);

      await page.click("#aiCaption");
      await page.waitForFunction(() => (document.getElementById("caption") as HTMLTextAreaElement).value.includes("swipe through"));
      expect(await page.textContent("#publish")).toBe("Publish Carousel to Instagram");
      expect(await page.isDisabled("#publish")).toBe(true);
      expect(await page.isVisible("#pubBlocker")).toBe(true);
      expect(await page.textContent("#pubBlocker")).toContain("Instagram is not connected");
      expect(await page.isVisible("#pubReconnectBtn")).toBe(true);

      // Switch to Reel mode -> inline video player + Reel AI caption + independent draft preserved
      await page.click("#tabReel");
      await page.waitForSelector("#reelPane:not([hidden])");
      expect(await page.locator("#reelPlayerWrap video").count()).toBe(1);
      await page.click("#aiCaption");
      await page.waitForFunction(() => (document.getElementById("caption") as HTMLTextAreaElement).value.includes("Watch it in action"));
      expect(await page.textContent("#publish")).toBe("Publish Reel to Instagram");

      // Switching back to Carousel keeps carousel caption intact
      await page.click("#tabCarousel");
      expect(await page.inputValue("#caption")).toContain("swipe through");

      // Auto-deduped ASIN keeps only the latest generation (20261128-110000) in #postList
      const multiBtns = page.locator('#postList .pgroup[data-asin="B0MULTI999"] .pitem');
      expect(await multiBtns.count()).toBe(1);
      await multiBtns.first().click();
      expect(await page.locator("#postGrid .tile").count()).toBe(2);
      expect(await page.textContent("#composerGen")).toContain("20261128-110000");

      // 5. Settings drawer: Hindi DM-link reels & Save visible WITHOUT Advanced (extra Gallery Images moved under Advanced)
      await page.click("#openSettings");
      await page.waitForSelector("#drawer:not([hidden])");
      expect(await page.inputValue("#fVideoPrompt")).toContain("प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें");
      await page.click("#advancedSettingsDetails > summary");
      expect(await page.inputValue("#fGalleryPrompt")).toContain("High-conversion");
      expect(await page.inputValue("#fGalleryCount")).toBe("0");
      await page.selectOption("#fGalleryCount", "3");
      await page.fill("#fGalleryPrompt", "Indian home lifestyle use\nMacro durability shot\nClean benefits flatlay");
      await page.fill("#fVideoFormats", "Talking UGC, Listing Video");
      expect(await page.isVisible("#saveCfg")).toBe(true);
      await page.click("#saveCfg");
      await page.waitForSelector("#drawer[hidden]", { state: "attached" });
      const savedSt = await (await fetch(`${base}/api/state`)).json();
      expect(savedSt.galleryImageCount).toBe(3);
      expect(savedSt.videoFormats).toEqual(["Talking UGC", "Listing Video"]);

      // Reset server galleryImageCount back to 0 so fast rotation tests keep default 2-image speed
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ galleryImageCount: 0, videoFormats: [] }),
      });

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  test("CLI src/index.ts accounts & check work cleanly", () => {
    const checkProc = Bun.spawnSync([BUN_BIN, "run", "src/index.ts", "check"], { cwd: sandbox });
    expect(checkProc.exitCode).toBe(0);
    expect(checkProc.stdout.toString()).toContain("Config looks complete");

    const accProc = Bun.spawnSync([BUN_BIN, "run", "src/index.ts", "accounts", "list"], { cwd: sandbox });
    expect(accProc.exitCode).toBe(0);
    expect(accProc.stdout.toString()).toContain("Auto-rotate after new generation");
  });

  test("server startRun automatically switches Pixii account for each generation", async () => {
    const base = `http://127.0.0.1:${port}`;
    await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ videoFormats: [] }),
    });
    const accCheck = await (await fetch(`${base}/api/accounts`)).json();
    if (!accCheck.accounts.some((a: any) => a.id === "one")) {
      await fetch(`${base}/api/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Pixii One", email: "one@example.com", password: "secret1" }),
      });
      await fetch(`${base}/api/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Pixii Two", email: "two@example.com" }),
      });
    }

    async function runAndWait(asin: string) {
      const start = await fetch(`${base}/api/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: [asin] }),
      });
      expect(start.status).toBe(202);
      const deadline = Date.now() + 90_000;
      let lastState: any = null;
      while (Date.now() < deadline) {
        const st = await (await fetch(`${base}/api/state`)).json();
        lastState = st;
        if (!st.running && st.progress?.item === asin && st.progress?.phase !== "running") return st;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`Timed out waiting for ${asin}: ${JSON.stringify(lastState?.progress)}`);
    }

    const s1 = await runAndWait("B0AUTO1111");
    expect(s1.progress.phase).toBe("done");
    expect(s1.browser.open).toBe(false);
    expect(s1.accounts.accounts.find((a: any) => a.id === "one")?.status).toBe("used");
    expect(s1.accounts.activeAccountId).toBe("two");

    // Verify background generation in UI: Start ASIN on Home -> Progress keeps .rail visible & offers Posts/Home background switch -> user uses Posts & Home freely while generating
    const uiBrowser = await chromium.launch({ headless: true });
    try {
      const uiPage = await uiBrowser.newPage({ viewport: { width: 1280, height: 860 } });
      await uiPage.goto(base, { waitUntil: "networkidle" });
      expect(await uiPage.locator("#homeGalleryCard").count()).toBe(0);
      await uiPage.selectOption("#videoPresetSel", "Talking UGC, Listing Video");
      expect(await uiPage.inputValue("#homeVideoPrompt")).toContain("प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें");
      await uiPage.fill("#asin", "B0AUTO2222");
      await uiPage.click("#generate");
      await uiPage.waitForSelector("#viewProgress:not([hidden])");

      // Rail stays visible and background action buttons work while running
      expect(await uiPage.isVisible("#rail")).toBe(true);
      expect(await uiPage.isVisible("#pBgPosts")).toBe(true);
      expect(await uiPage.isVisible("#pBgHome")).toBe(true);

      // Navigate back to Home -> live background card is visible
      await uiPage.click("#pBgHome");
      await uiPage.waitForSelector("#viewStart:not([hidden])");
      expect(await uiPage.isVisible("#bgRunCard")).toBe(true);

      // Navigate to Posts while generating in background -> edit caption without getting yanked back to Progress
      await uiPage.click("#bgRunPosts");
      await uiPage.waitForSelector("#viewPosts:not([hidden])");
      await uiPage.fill("#caption", "Typing while B0AUTO2222 generates in background");
      await uiPage.waitForTimeout(800);
      expect(await uiPage.isVisible("#viewPosts")).toBe(true);
      expect(await uiPage.inputValue("#caption")).toBe("Typing while B0AUTO2222 generates in background");

      // Wait for background generation to finish without leaving Posts, then verify new ASIN appears in #postList and draft stayed intact
      const deadline2 = Date.now() + 90_000;
      let s2: any = null;
      while (Date.now() < deadline2) {
        s2 = await (await fetch(`${base}/api/state`)).json();
        if (!s2.running && s2.progress?.item === "B0AUTO2222" && s2.progress?.phase !== "running") break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(s2?.progress?.phase).toBe("done");
      expect(s2?.browser?.open).toBe(false);
      expect(s2?.accounts?.accounts?.find((a: any) => a.id === "two")?.status).toBe("used");
      expect(s2?.accounts?.activeAccountId).toBeNull();

      await uiPage.waitForFunction(() => Boolean(document.querySelector('#postList .pgroup[data-asin="B0AUTO2222"]')));
      expect(await uiPage.inputValue("#caption")).toBe("Typing while B0AUTO2222 generates in background");
      await uiPage.locator('#postList .pgroup[data-asin="B0AUTO2222"] .pitem').first().click();
      await uiPage.waitForFunction(() => document.querySelectorAll("#postGrid .tile").length === 5);
      expect(await uiPage.locator("#postGrid .src-badge.prompt").count()).toBe(3);
      expect(await uiPage.locator("#postGrid .src-badge").count()).toBe(5);
    } finally {
      await uiBrowser.close();
    }

    const lib = await (await fetch(`${base}/api/library`)).json();
    const g1 = lib.find((e: any) => e.asin === "B0AUTO1111")?.generations[0];
    const g2 = lib.find((e: any) => e.asin === "B0AUTO2222")?.generations[0];
    const m1 = JSON.parse(await readFile(path.join(sandbox, "out", g1.runId, "meta.json"), "utf8"));
    const m2 = JSON.parse(await readFile(path.join(sandbox, "out", g2.runId, "meta.json"), "utf8"));
    expect(m1.account.id).toBe("one");
    expect(m2.account.id).toBe("two");
    expect(m2.defaultImages).toHaveLength(2);
    expect(m2.extraImages).toHaveLength(3);
    expect(m2.reels).toHaveLength(2);
    expect(m2.videoFormats).toEqual(["Talking UGC", "Listing Video"]);
    expect(pixii.stats().videoPrompts.some((v) => v.prompt.includes("प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें"))).toBe(true);
  }, 180_000);

  test("Assistant chatbot adds account mails, checks status, and starts ASIN generation via UI", async () => {
    const base = `http://127.0.0.1:${port}`;
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });

      await page.click('button[data-goto="chat"]');
      await page.waitForSelector("#viewChat:not([hidden])");

      // 1. Add accounts pool via pasted lines in chat
      await page.fill("#chatInput", "chat1@example.com:pw1\nchat2@example.com:pw2");
      await page.click("#chatSendBtn");
      await page.waitForFunction(() => document.querySelector("#chatFeed")?.textContent?.includes("added 2 mail"));

      const poolState = await (await fetch(`${base}/api/accounts`)).json();
      expect(poolState.accounts.some((a: any) => a.email === "chat1@example.com")).toBe(true);
      expect(poolState.accounts.some((a: any) => a.email === "chat2@example.com")).toBe(true);

      // 2. Ask status via chat
      await page.fill("#chatInput", "status");
      await page.click("#chatSendBtn");
      await page.waitForFunction(() => document.querySelector("#chatFeed")?.textContent?.includes("B0AUTO2222"));

      // 3. Trigger generation via chat and confirm it runs on chat1@example.com then marks chat1 used
      await page.fill("#chatInput", "generate B0CHAT3333");
      await page.click("#chatSendBtn");
      await page.waitForFunction(() => document.querySelector("#chatFeed")?.textContent?.includes("B0CHAT3333"));

      const deadline = Date.now() + 90_000;
      let st: any = null;
      while (Date.now() < deadline) {
        st = await (await fetch(`${base}/api/state`)).json();
        if (!st.running && st.progress?.item === "B0CHAT3333" && st.progress?.phase !== "running") break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(st?.progress?.phase).toBe("done");
      expect(st?.accounts?.accounts?.find((a: any) => a.email === "chat1@example.com")?.status).toBe("used");
      expect(st?.accounts?.activeAccountId).toBe("chat2");

      // 4. Reset chat
      await page.click("#chatResetBtn");
      await page.waitForFunction(() => document.querySelectorAll("#chatFeed .cmsg").length === 0);
    } finally {
      await browser.close();
    }
  }, 150_000);

  test("Published Reels Auto-DM shows only published Reels, maps links via UI/API, and rejects unpublished items", async () => {
    const base = `http://127.0.0.1:${port}`;
    const lib = await (await fetch(`${base}/api/library`)).json();
    const g1 = lib.find((e: any) => e.asin === "B0AUTO1111")?.generations[0];
    expect(g1).toBeDefined();

    // Write one published Carousel and one published Reel to g1/published.json while leaving B0AUTO2222 unpublished
    await mkdir(path.join(sandbox, "out", g1.runId, "reels"), { recursive: true });
    await writeFile(path.join(sandbox, "out", g1.runId, "reels", "01-reel.mp4"), assets.mp4);
    await writeFile(
      path.join(sandbox, "out", g1.runId, "published.json"),
      JSON.stringify([
        {
          publishedAt: "2026-11-29T10:00:00.000Z",
          mode: "carousel",
          username: "aurnecom",
          mediaId: "carousel_only_111",
          permalink: "https://instagram.com/p/car111",
          files: ["carousels/01-carousel.png"],
          caption: "Carousel",
        },
        {
          publishedAt: "2026-11-29T10:05:00.000Z",
          mode: "reel",
          username: "aurnecom",
          mediaId: "reel_pub_999",
          permalink: "https://instagram.com/reel/reel999",
          files: ["reels/01-reel.mp4"],
          caption: "Reel for B0AUTO1111",
        },
      ]),
    );

    const apiList = await (await fetch(`${base}/api/autodm`)).json();
    expect(apiList.reels.map((r: any) => r.mediaId)).toEqual(["reel_pub_999"]);

    // Reject mapping an unpublished / unknown reel
    const badRule = await fetch(`${base}/api/autodm/rule`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mediaId: "unpublished_reel_0", link: "https://amazon.in/dp/B0AUTO2222" }),
    });
    expect(badRule.status).toBe(404);

    // Map per-Reel link via Playwright UI
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });
      await page.click('button[data-goto="autodm"]');
      await page.waitForSelector("#viewAutoDm:not([hidden])");
      await page.waitForSelector('.dm-card[data-media-id="reel_pub_999"]');

      const card = page.locator('.dm-card[data-media-id="reel_pub_999"]');
      await card.locator(".dm-gen-btn").click();
      await page.waitForFunction(() => document.querySelector("#dmNote")?.textContent?.includes("Generated"));
      const v1 = await card.locator(".dm-msg-1").inputValue();
      const v2 = await card.locator(".dm-msg-2").inputValue();
      const creplyVal = await card.locator(".dm-creply-input").inputValue();
      expect(v1).toContain("{name}");
      expect(v1).toContain("{link}");
      expect(v1.toLowerCase()).toContain("regards");
      expect(v2).toContain("{name}");
      expect(v2).toContain("{link}");
      expect(v2.toLowerCase()).toContain("regards");
      expect(creplyVal).toContain("{name}");
      expect(await card.locator(".dm-creply-enabled").isChecked()).toBe(true);

      await card.locator(".dm-link-input").fill("https://www.amazon.in/dp/B0AUTO1111");
      await card.locator(".dm-kw-input").fill("link, price");
      await card.locator(".dm-save-btn").click();
      await page.waitForFunction(() => document.querySelector("#dmNote")?.textContent?.includes("Saved Auto-DM link"));

      const saved = await (await fetch(`${base}/api/autodm`)).json();
      expect(saved.state.rules.reel_pub_999.link).toBe("https://www.amazon.in/dp/B0AUTO1111");
      expect(saved.state.rules.reel_pub_999.keywords).toEqual(["link", "price"]);
      expect(saved.state.rules.reel_pub_999.variations.length).toBe(2);
      expect(saved.state.rules.reel_pub_999.commentReplyEnabled).toBe(true);
      expect(saved.state.rules.reel_pub_999.commentReplies.length).toBeGreaterThanOrEqual(2);
      expect(saved.state.rules.reel_pub_999.enabled).toBe(true);
    } finally {
      await browser.close();
    }
  }, 60_000);

  test("Parallel batch runs multiple ASINs simultaneously across distinct Pixii accounts without locking UI", async () => {
    const base = `http://127.0.0.1:${port}`;
    // Mark earlier leftover unused pool accounts used so par1 & par2 are clean test subjects
    const curPool = await (await fetch(`${base}/api/accounts`)).json();
    for (const acc of curPool.accounts) {
      if (acc.status !== "used") {
        await fetch(`${base}/api/accounts/update`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: acc.id, status: "used" }),
        });
      }
    }
    const addRes = await fetch(`${base}/api/accounts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bulk: "par1@example.com:pw1\npar2@example.com:pw2" }),
    });
    expect(addRes.ok).toBe(true);

    const uiBrowser = await chromium.launch({ headless: true });
    try {
      const page = await uiBrowser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });
      await page.click("#batchBox summary");
      await page.fill("#batchAsins", "B0PAR11111\nB0PAR22222");
      await page.selectOption("#concurrencySel", "2");
      await page.click("#batchStartBtn");

      // Both ASINs must become active in parallel (2 workers + 2 open browser contexts + distinct accountIds)
      await page.waitForSelector("#bgRunCard:not([hidden])");
      const deadline = Date.now() + 120_000;
      let sawOverlap = false;
      let finalState: any = null;
      while (Date.now() < deadline) {
        const st = await (await fetch(`${base}/api/state`)).json();
        finalState = st;
        const parJobs = (st.jobs ?? []).filter((j: any) => j.asin === "B0PAR11111" || j.asin === "B0PAR22222");
        if (parJobs.filter((j: any) => j.phase === "running").length === 2) {
          const ids = new Set(parJobs.map((j: any) => j.accountId).filter(Boolean));
          if (ids.size === 2 && (st.browser?.count ?? 0) === 2) sawOverlap = true;
        }
        if (parJobs.length === 2 && parJobs.every((j: any) => j.phase === "done") && !st.running) break;
        await new Promise((r) => setTimeout(r, 200));
      }

      if (!sawOverlap) {
        throw new Error(
          `Expected 2 overlapping parallel workers; finalState=${JSON.stringify({
            running: finalState?.running,
            runningCount: finalState?.runningCount,
            queuedCount: finalState?.queuedCount,
            concurrency: finalState?.concurrency,
            browser: finalState?.browser,
            jobs: finalState?.jobs?.map((j: any) => ({
              asin: j.asin,
              phase: j.phase,
              acc: j.accountId,
              note: j.note,
              err: j.error,
              startedAt: j.startedAt,
              finishedAt: j.finishedAt,
            })),
            accounts: finalState?.accounts?.accounts?.map((a: any) => ({ id: a.id, status: a.status, err: a.lastError })),
          })}`,
        );
      }
      expect(sawOverlap).toBe(true);
      const j1 = finalState.jobs.find((j: any) => j.asin === "B0PAR11111");
      const j2 = finalState.jobs.find((j: any) => j.asin === "B0PAR22222");
      expect(j1?.phase).toBe("done");
      expect(j2?.phase).toBe("done");
      expect(j1?.accountId).not.toBe(j2?.accountId);

      // UI stays on Home with parallel job cards rendered
      expect(await page.isVisible("#viewStart")).toBe(true);
      await page.waitForFunction(() => document.querySelectorAll("#bgJobsList .bgjob.done").length >= 2);
      expect(finalState.browser?.open).toBe(false);
    } finally {
      await uiBrowser.close();
    }

    const lib = await (await fetch(`${base}/api/library`)).json();
    const g1 = lib.find((e: any) => e.asin === "B0PAR11111")?.generations[0];
    const g2 = lib.find((e: any) => e.asin === "B0PAR22222")?.generations[0];
    expect(g1?.carousels.length).toBeGreaterThan(0);
    expect(g2?.carousels.length).toBeGreaterThan(0);
    const m1 = JSON.parse(await readFile(path.join(sandbox, "out", g1.runId, "meta.json"), "utf8"));
    const m2 = JSON.parse(await readFile(path.join(sandbox, "out", g2.runId, "meta.json"), "utf8"));
    expect(m1.account.email).not.toBe(m2.account.email);
  }, 180_000);

  test("supports up to 5 parallel workers, verifies incomplete runs, repairs saved URLs, and reruns to complete", async () => {
    const base = `http://127.0.0.1:${port}`;

    // 1. Default max concurrency is 5 and UI dropdown exposes 1..5 with 5 selected
    const concRes = await fetch(`${base}/api/concurrency`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concurrency: 5 }),
    });
    expect(concRes.status).toBe(200);
    const concState = await concRes.json();
    expect(concState.concurrency).toBe(5);

    const clampTest = await fetch(`${base}/api/concurrency`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concurrency: 9 }),
    });
    expect((await clampTest.json()).concurrency).toBe(5);

    // 2. Incomplete run with recoverable mediaUrl (gen-2.jpg & reels missing on disk) repairs cleanly with 0 Pixii runs
    await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ videoFormats: ["Talking UGC", "Listing Video"] }),
    });

    const curLib = await (await fetch(`${base}/api/library`)).json();
    const sampleGen = curLib.find((x: any) => x.asin === "B0PAR11111")?.generations[0];
    const samplePng = await readFile(path.join(sandbox, "out", sampleGen.runId, "carousels", "01-carousel.png"));

    const repairDir = path.join(sandbox, "out", "B0FIXURL11", "20261129-100000");
    await mkdir(path.join(repairDir, "carousels"), { recursive: true });
    await mkdir(path.join(repairDir, "reels"), { recursive: true });
    await writeFile(path.join(repairDir, "carousels", "01-carousel.png"), samplePng);
    await writeFile(
      path.join(repairDir, "meta.json"),
      JSON.stringify({
        asin: "B0FIXURL11",
        generationId: "20261129-100000",
        savedAt: "2026-11-29T10:00:00.000Z",
        mediaUrls: [`${pixii.url}/media/gen-1.png`, `${pixii.url}/media/gen-2.jpg`, `${pixii.url}/media/vid-1.mp4`, `${pixii.url}/media/vid-2.mp4`],
        carousels: ["carousels/01-carousel.png"],
        reels: [],
      }),
    );

    const repairRes = await fetch(`${base}/api/runs/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asin: "B0FIXURL11", autoQueue: false }),
    });
    expect(repairRes.status).toBe(200);
    const repairJson = await repairRes.json();
    expect(repairJson.repairedFiles).toBe(3);
    const fixedEntry = repairJson.library.find((e: any) => e.asin === "B0FIXURL11")?.generations[0];
    expect(fixedEntry?.verification?.complete).toBe(true);
    expect(fixedEntry?.carousels.length).toBe(2);
    expect(fixedEntry?.reels.length).toBe(2);

    // 3. Another incomplete run (no video URLs at all) triggers rerun from History UI to produce 2 reels
    const rerunDir = path.join(sandbox, "out", "B0RERUN999", "20261129-100000");
    await mkdir(path.join(rerunDir, "carousels"), { recursive: true });
    await mkdir(path.join(rerunDir, "reels"), { recursive: true });
    await writeFile(path.join(rerunDir, "carousels", "01-carousel.png"), samplePng);
    await writeFile(
      path.join(rerunDir, "meta.json"),
      JSON.stringify({
        asin: "B0RERUN999",
        generationId: "20261129-100000",
        savedAt: "2026-11-29T10:00:00.000Z",
        mediaUrls: [`${pixii.url}/media/gen-1.png`, `${pixii.url}/media/gen-2.jpg`],
        carousels: ["carousels/01-carousel.png"],
        reels: [],
      }),
    );

    await fetch(`${base}/api/accounts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bulk: "rerun1@example.com:pw1" }),
    });

    const uiBrowser = await chromium.launch({ headless: true });
    try {
      const page = await uiBrowser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });
      await page.click("#batchBox summary");
      expect(await page.$eval("#concurrencySel", (el: HTMLSelectElement) => el.value)).toBe("5");
      expect(await page.$eval("#studioSummary", (el) => el.textContent)).toContain("up to 5 parallel");

      await page.click('button[data-goto="history"]');
      await page.waitForSelector('.asin-group[data-asin="B0RERUN999"] .asin-rerun-btn');
      const chipTxt = await page.textContent('.asin-group[data-asin="B0RERUN999"] .chip');
      expect(chipTxt).toContain("Incomplete");

      await page.click('.asin-group[data-asin="B0RERUN999"] .asin-rerun-btn');
      await page.waitForSelector("#verifyStatusNote:not([hidden])");

      const deadline = Date.now() + 90_000;
      let fixedRerun: any = null;
      while (Date.now() < deadline) {
        const st = await (await fetch(`${base}/api/state`)).json();
        if (!st.running) {
          const lib = await (await fetch(`${base}/api/library`)).json();
          const bRerun = lib.find((e: any) => e.asin === "B0RERUN999")?.generations[0];
          if (bRerun?.verification?.complete) {
            fixedRerun = bRerun;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 300));
      }

      expect(fixedRerun?.carousels.length).toBe(2);
      expect(fixedRerun?.reels.length).toBe(2);
      expect(fixedRerun?.verification?.complete).toBe(true);
    } finally {
      await uiBrowser.close();
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ videoFormats: [] }),
      });
    }
  }, 120_000);

  test("Parallel Instagram publishing & Carousel instrumental music presets/delivery work end-to-end", async () => {
    const pubBox = await createIsolatedProject();
    await mkdir(path.join(pubBox, "out", "B0PARPUB01", "20261201-100000", "carousels"), { recursive: true });
    await mkdir(path.join(pubBox, "out", "B0PARPUB01", "20261201-100000", "reels"), { recursive: true });
    await mkdir(path.join(pubBox, "out", "B0PARPUB02", "20261201-100500", "carousels"), { recursive: true });

    await writeFile(path.join(pubBox, "out", "B0PARPUB01", "20261201-100000", "meta.json"), JSON.stringify({ asin: "B0PARPUB01", country: "IN" }));
    await writeFile(path.join(pubBox, "out", "B0PARPUB01", "20261201-100000", "carousels", "01.jpg"), assets.jpg);
    await writeFile(path.join(pubBox, "out", "B0PARPUB01", "20261201-100000", "carousels", "02.jpg"), assets.jpg);
    await writeFile(path.join(pubBox, "out", "B0PARPUB01", "20261201-100000", "reels", "01-reel.mp4"), assets.mp4);

    await writeFile(path.join(pubBox, "out", "B0PARPUB02", "20261201-100500", "meta.json"), JSON.stringify({ asin: "B0PARPUB02", country: "IN" }));
    await mkdir(path.join(pubBox, "out", "B0PARPUB02", "20261201-100500", "reels"), { recursive: true });
    await writeFile(path.join(pubBox, "out", "B0PARPUB02", "20261201-100500", "carousels", "01.jpg"), assets.jpg);
    await writeFile(path.join(pubBox, "out", "B0PARPUB02", "20261201-100500", "carousels", "02.jpg"), assets.jpg);
    await writeFile(path.join(pubBox, "out", "B0PARPUB02", "20261201-100500", "reels", "01-reel.mp4"), assets.mp4);

    // Mock Meta Graph API + Public Media Host server on localhost
    let activeMetaPublishes = 0;
    let maxConcurrentMetaPublishes = 0;
    let seq = 0;
    const publishedPayloads: Array<{ mediaType: string; children?: string; audioConfig?: string }> = [];

    const mockMeta = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname.startsWith("/public/")) {
        res.writeHead(200, { "content-type": u.pathname.endsWith(".mp4") ? "video/mp4" : "image/jpeg" });
        res.end(Buffer.from("ok"));
        return;
      }
      let raw = "";
      for await (const c of req) raw += c;
      const form = new URLSearchParams(raw);

      if (u.pathname === "/v23.0/17841422567308341") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ username: "aurnecom", followers_count: 100 }));
        return;
      }
      if (u.pathname === "/v23.0/ig_audio") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            audio: [
              { audio_id: "ig_inst_99", title: "Sunset Acoustic (Instrumental)", display_artist: "Indie", duration_in_ms: 90000, download_url: "" },
            ],
          }),
        );
        return;
      }
      if (u.pathname.endsWith("/17841422567308341/media")) {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        seq += 1;
        const mType = form.get("media_type") || "IMAGE";
        const isChild = form.get("is_carousel_item") === "true";
        if (!isChild) {
          activeMetaPublishes += 1;
          maxConcurrentMetaPublishes = Math.max(maxConcurrentMetaPublishes, activeMetaPublishes);
          await new Promise((r) => setTimeout(r, 120));
          activeMetaPublishes -= 1;
          publishedPayloads.push({
            mediaType: mType,
            children: form.get("children") || undefined,
            audioConfig: form.get("audio_configuration") || undefined,
          });
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `cont_${seq}` }));
        return;
      }
      if (u.searchParams.get("fields")?.includes("status_code")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status_code: "FINISHED" }));
        return;
      }
      if (u.pathname.endsWith("/17841422567308341/media_publish")) {
        activeMetaPublishes += 1;
        maxConcurrentMetaPublishes = Math.max(maxConcurrentMetaPublishes, activeMetaPublishes);
        await new Promise((r) => setTimeout(r, 400));
        activeMetaPublishes -= 1;
        seq += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `pub_ig_${seq}` }));
        return;
      }
      if (u.searchParams.get("fields")?.includes("permalink")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ permalink: `https://instagram.com/p/${u.pathname.split("/").pop()}` }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });

    await new Promise<void>((resolve) => mockMeta.listen(0, "127.0.0.1", resolve));
    const metaPort = (mockMeta.address() as { port: number }).port;
    const mockOrigin = `http://127.0.0.1:${metaPort}`;

    const pubPort = await new Promise<number>((resolve) => {
      const s = http.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });

    await writeFile(
      path.join(pubBox, ".env"),
      `IG_BRAND=aurnecom\nMETA_ACCESS_TOKEN=EAA_MOCK_TOKEN\nMETA_IG_USER_ID=17841422567308341\n`,
      "utf8",
    );

    const proc = Bun.spawn([BUN_BIN, "run", "src/server.ts"], {
      cwd: pubBox,
      env: {
        ...process.env,
        PORT: String(pubPort),
        META_GRAPH_ORIGIN: mockOrigin,
        PUBLIC_MEDIA_BASE: `${mockOrigin}/public`,
        META_ACCESS_TOKEN: "EAA_MOCK_TOKEN",
        META_IG_USER_ID: "17841422567308341",
        CLOUDFLARE_WORKER_URL: "",
        CLOUDFLARE_WORKER_ADMIN_KEY: "",
        ADMIN_API_KEY: "",
        META_APP_ID: "",
        META_APP_SECRET: "",
        META_VERIFY_TOKEN: "",
        GEMINI_API_KEY: "",
        GROQ_API_KEY: "",
        APIFY_TOKEN: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const browser = await chromium.launch({ headless: true });
    try {
      const base = `http://127.0.0.1:${pubPort}`;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          if ((await fetch(`${base}/api/state`)).ok) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }

      // 1. Verify audio presets & IG music catalog search endpoints
      const presetsRes = await (await fetch(`${base}/api/audio/presets`)).json();
      expect(presetsRes.ffmpegAvailable).toBe(true);
      expect(presetsRes.presets.length).toBeGreaterThanOrEqual(4);

      const searchRes = await (await fetch(`${base}/api/audio/search?q=instrumental`)).json();
      expect(searchRes.supported).toBe(true);
      expect(searchRes.tracks[0].audioId).toBe("ig_inst_99");

      // 2. Playwright UI check for Parallel Publish controls & Carousel Music Picker
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });
      await page.click('button[data-goto="posts"]');
      await page.waitForSelector("#viewPosts:not([hidden])");
      await page.waitForSelector("#pubBatchBar");
      await page.waitForSelector("#musicBox");
      await page.click("#musicTabPreset");
      await page.waitForSelector("#musicPresetPane .mtrack");
      expect(await page.textContent("#publish")).toContain("Carousel + Song");
      await page.selectOption("#musicDeliverySel", "slideshow_reel");
      expect(await page.textContent("#publish")).toContain("Musical Slideshow Reel");

      // 3. Batch Parallel Publish (4 jobs across 2 ASINs: B0PARPUB01 Carousel+Slide1 Music, B0PARPUB01 Reel, B0PARPUB02 Slideshow Reel w/ IG Audio, B0PARPUB02 Reel)
      const batchRes = await fetch(`${base}/api/instagram/publish/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          concurrency: 4,
          items: [
            {
              asin: "B0PARPUB01",
              mode: "carousel",
              caption: "Slide 1 musical carousel",
              music: { source: "preset", presetId: "lofi-chill", delivery: "carousel_slide1", title: "Warm Lo-Fi Chords" },
            },
            {
              asin: "B0PARPUB01",
              mode: "reel",
              caption: "Regular reel parallel",
            },
            {
              asin: "B0PARPUB02",
              mode: "carousel",
              caption: "Slideshow musical reel",
              music: { source: "ig", audioId: "ig_inst_99", delivery: "slideshow_reel", title: "Sunset Acoustic (Instrumental)" },
            },
            {
              asin: "B0PARPUB02",
              mode: "reel",
              caption: "Second reel parallel",
            },
          ],
        }),
      });
      expect(batchRes.status).toBe(202);
      const batchJson = await batchRes.json();
      expect(batchJson.queuedCount).toBe(4);

      // Wait until all 4 parallel publish jobs complete
      let finalJobs: any[] = [];
      const pollEnd = Date.now() + 30_000;
      while (Date.now() < pollEnd) {
        const st = await (await fetch(`${base}/api/instagram/publish/jobs`)).json();
        finalJobs = st.jobs;
        if (finalJobs.length === 4 && finalJobs.every((j: any) => j.phase === "done" || j.phase === "error")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      expect(finalJobs.every((j) => j.phase === "done")).toBe(true);
      expect(maxConcurrentMetaPublishes).toBeGreaterThanOrEqual(2);
      expect(publishedPayloads.some((p) => p.mediaType === "CAROUSEL")).toBe(true);
      expect(publishedPayloads.some((p) => p.audioConfig?.includes("ig_inst_99"))).toBe(true);

      // Ensure per-runDir lock kept BOTH Carousel and Reel in B0PARPUB01's published.json
      const pub1 = JSON.parse(await readFile(path.join(pubBox, "out", "B0PARPUB01", "20261201-100000", "published.json"), "utf8"));
      expect(pub1.length).toBe(2);
      expect(pub1.map((p: any) => p.mode).sort()).toEqual(["carousel", "reel"]);

      // 4. Multi-IG accounts list & 1-button autoCaption publish with target igUserId
      const igAccList = await (await fetch(`${base}/api/instagram/accounts`)).json();
      expect(igAccList.accounts.length).toBeGreaterThanOrEqual(1);
      const pickedIgId = igAccList.accounts[0].igUserId;
      const runInfo = (await (await fetch(`${base}/api/results`)).json()).find((r: any) => r.asin === "B0PARPUB01");
      const autoCapPubRes = await fetch(`${base}/api/instagram/publish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runId: runInfo.id,
          asin: "B0PARPUB01",
          mode: "reel",
          files: [runInfo.reels[0].name],
          caption: "",
          autoCaption: true,
          igUserId: pickedIgId,
        }),
      });
      expect(autoCapPubRes.status).toBe(200);
      const autoCapJson = await autoCapPubRes.json();
      expect(autoCapJson.mediaId).toBeTruthy();
    } finally {
      await browser.close();
      proc.kill();
      await proc.exited.catch(() => {});
      await new Promise<void>((resolve) => mockMeta.close(() => resolve()));
      await rm(pubBox, { recursive: true, force: true });
    }
  }, 90_000);

  test("Scraped ASIN info is cached once and never re-scraped across concurrent or repeated caption requests", async () => {
    const capBox = await createIsolatedProject();
    const outAsinDir = path.join(capBox, "out", "B0ONCESCR1", "20261201-110000");
    await mkdir(path.join(outAsinDir, "carousels"), { recursive: true });
    await mkdir(path.join(outAsinDir, "reels"), { recursive: true });
    await writeFile(path.join(outAsinDir, "carousels", "01.jpg"), assets.jpg);
    await writeFile(path.join(outAsinDir, "reels", "01-reel.mp4"), assets.mp4);
    await writeFile(
      path.join(outAsinDir, "meta.json"),
      JSON.stringify({ asin: "B0ONCESCR1", generationId: "20261201-110000", savedAt: "2026-12-01T11:00:00.000Z" }),
    );
    await writeFile(path.join(capBox, ".env"), "IG_BRAND=aurnecom\n", "utf8");

    let apifyRunCount = 0;
    const mockApify = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && u.pathname.includes("/acts/") && u.pathname.endsWith("/runs")) {
        apifyRunCount += 1;
        await new Promise((r) => setTimeout(r, 120));
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: `apify_run_${apifyRunCount}`, status: "SUCCEEDED", defaultDatasetId: "ds_once" } }));
        return;
      }
      if (u.pathname === "/v2/datasets/ds_once/items") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              asin: "B0ONCESCR1",
              title: "Once-Scraped Bamboo Organizer",
              brand: "AUREON",
              price: { value: 799, currency: "₹" },
              inStock: true,
              features: ["Eco-friendly bamboo dividers", "Non-slip base pads"],
              attributes: [{ key: "Material", value: "Natural Bamboo" }],
              description: "Keeps drawers tidy without re-scraping.",
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => mockApify.listen(0, "127.0.0.1", resolve));
    const apifyPort = (mockApify.address() as { port: number }).port;
    const testPort = await new Promise<number>((resolve) => {
      const s = http.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });

    const proc = Bun.spawn([BUN_BIN, "run", "src/server.ts"], {
      cwd: capBox,
      env: {
        ...process.env,
        PORT: String(testPort),
        APIFY_TOKEN: "test_apify_token",
        APIFY_API_BASE: `http://127.0.0.1:${apifyPort}/v2`,
        GEMINI_API_KEY: "",
        GROQ_API_KEY: "",
        META_ACCESS_TOKEN: "",
        META_IG_USER_ID: "",
        CLOUDFLARE_WORKER_URL: "",
        CLOUDFLARE_WORKER_ADMIN_KEY: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const base = `http://127.0.0.1:${testPort}`;
    const browser = await chromium.launch({ headless: true });
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (await fetch(`${base}/api/state`).then((r) => r.ok).catch(() => false)) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      // 1. Two concurrent /api/caption calls for an uncached ASIN share ONE single-flight Apify run
      const [c1, c2] = await Promise.all([
        fetch(`${base}/api/caption`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ asin: "B0ONCESCR1", count: 1, mode: "carousel" }),
        }).then((r) => r.json()),
        fetch(`${base}/api/caption`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ asin: "https://www.amazon.in/dp/B0ONCESCR1", count: 1, mode: "reel" }),
        }).then((r) => r.json()),
      ]);
      expect(apifyRunCount).toBe(1);
      expect(c1.usedScrape).toBe(true);
      expect(c2.usedScrape).toBe(true);
      expect(c1.product).toBe("Once-Scraped Bamboo Organizer");
      expect(c2.product).toBe("Once-Scraped Bamboo Organizer");

      // 2. Repeated /api/caption + /api/caption with useApify=false + UI Write Carousel/Reel caption NEVER re-scrape
      const c3 = await fetch(`${base}/api/caption`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ asin: "B0ONCESCR1", count: 1, mode: "carousel", useApify: false }),
      }).then((r) => r.json());
      expect(c3.usedScrape).toBe(true);
      expect(c3.scrapeCached).toBe(true);
      expect(apifyRunCount).toBe(1);

      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });
      await page.click('button[data-goto="posts"]');
      await page.waitForSelector("#viewPosts:not([hidden])");
      await page.waitForFunction(() => document.getElementById("asinCardMeta")?.textContent?.includes("Cached"));

      await page.click("#aiCaption");
      await page.waitForFunction(() => document.getElementById("pubNote")?.textContent?.includes("cached ASIN data"));
      await page.click("#tabReel");
      await page.click("#aiCaption");
      await page.waitForFunction(() => (document.getElementById("caption") as HTMLTextAreaElement)?.value?.includes("Watch it in action"));
      expect(apifyRunCount).toBe(1);
    } finally {
      await browser.close();
      proc.kill();
      await proc.exited.catch(() => {});
      await new Promise<void>((resolve) => mockApify.close(() => resolve()));
      await rm(capBox, { recursive: true, force: true });
    }
  }, 60_000);

  test("UI & API CRUD operations work across Accounts, Scrapes, Media files, Audio uploads, History, and Auto-DM logs", async () => {
    const crudBox = await createIsolatedProject();
    await mkdir(path.join(crudBox, "out", "B0CRUDUI01", "20261201-120000", "carousels"), { recursive: true });
    await mkdir(path.join(crudBox, "out", "B0CRUDUI01", "20261201-120000", "reels"), { recursive: true });
    await writeFile(path.join(crudBox, "out", "B0CRUDUI01", "20261201-120000", "carousels", "01.jpg"), assets.jpg);
    await writeFile(path.join(crudBox, "out", "B0CRUDUI01", "20261201-120000", "carousels", "02.png"), assets.png);
    await writeFile(
      path.join(crudBox, "out", "B0CRUDUI01", "20261201-120000", "meta.json"),
      JSON.stringify({ asin: "B0CRUDUI01", generationId: "20261201-120000", savedAt: "2026-12-01T12:00:00.000Z" }),
    );
    await writeFile(
      path.join(crudBox, "out", ".auto-dm.json"),
      JSON.stringify({
        pollingEnabled: false,
        pollIntervalSec: 30,
        lastPollAt: null,
        rules: {},
        logs: [{ id: "l1", at: "2026-12-01T12:00:00.000Z", mediaId: "m1", commentId: "c1", username: "buyer", commentText: "link", replyText: "sent", ok: true }],
      }),
    );

    const crudPort = await new Promise<number>((resolve) => {
      const s = http.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });

    const proc = Bun.spawn([BUN_BIN, "run", "src/server.ts"], {
      cwd: crudBox,
      env: {
        ...process.env,
        PORT: String(crudPort),
        APIFY_TOKEN: "",
        GEMINI_API_KEY: "",
        GROQ_API_KEY: "",
        META_ACCESS_TOKEN: "",
        META_IG_USER_ID: "",
        CLOUDFLARE_WORKER_URL: "",
        CLOUDFLARE_WORKER_ADMIN_KEY: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const base = `http://127.0.0.1:${crudPort}`;
    const browser = await chromium.launch({ headless: true });
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (await fetch(`${base}/api/state`).then((r) => r.ok).catch(() => false)) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });

      // 1. Accounts CRUD: Add -> inline Edit -> save -> verify updated
      await page.click('button[data-goto="accounts"]');
      await page.waitForSelector("#viewAccounts:not([hidden])");
      await page.fill("#accLabel", "First Label");
      await page.fill("#accEmail", "crud@example.com");
      await page.click('#accAddForm button[type="submit"]');
      await page.waitForSelector(".acc-card");
      await page.click(".acc-card .acc-edit-btn");
      await page.fill('.acc-edit-form input[placeholder="Label"]', "Edited Label");
      await page.click('.acc-edit-form button[type="submit"]');
      await page.waitForFunction(() => document.querySelector(".acc-card")?.textContent?.includes("Edited Label"));
      // Add a second account marked Used -> Remove used removes only the used one
      await page.fill("#accLabel", "Used To Remove");
      await page.fill("#accEmail", "used2@example.com");
      await page.click('#accAddForm button[type="submit"]');
      await page.waitForFunction(() => document.querySelectorAll(".acc-card").length === 2);
      await page.locator(".acc-card", { hasText: "Used To Remove" }).locator(".acc-used-btn").click();
      await page.waitForSelector("#accDeleteUsedBtn:not([hidden])");
      await page.click("#accDeleteUsedBtn");
      await page.waitForFunction(() => document.querySelectorAll(".acc-card").length === 1);
      expect(await page.textContent(".acc-card")).toContain("Edited Label");

      // 2. Scrapes CRUD: Add manual -> Edit -> Delete
      await page.click('button[data-goto="scrape"]');
      await page.waitForSelector("#viewScrape:not([hidden])");
      await page.click("#scrapeManualBtn");
      await page.waitForSelector(".sd-edit-form");
      await page.fill('.sd-edit-form input[placeholder*="ASIN"]', "B0CRUDUI01");
      await page.fill('.sd-edit-form input[placeholder="Product title"]', "Initial Manual Product");
      await page.fill('.sd-edit-form input[placeholder*="Price"]', "299");
      await page.click(".sd-save-btn");
      await page.waitForFunction(() => document.querySelector("#scrapeDetail")?.textContent?.includes("Initial Manual Product"));

      await page.click(".sd-edit-btn");
      await page.fill('.sd-edit-form input[placeholder="Product title"]', "Edited Manual Product");
      await page.click(".sd-save-btn");
      await page.waitForFunction(() => document.querySelector("#scrapeDetail")?.textContent?.includes("Edited Manual Product"));

      await page.click(".sd-del-btn");
      await page.waitForFunction(() => document.querySelector("#scrapeList")?.textContent?.includes("Nothing scraped yet."));

      // Re-create scrape so we verify Clear all media preserves out/scrape
      const reScrape = await fetch(`${base}/api/scrape`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ asin: "B0CRUDUI01", title: "Preserved Product" }),
      });
      expect(reScrape.status).toBe(200);

      // 3. Media CRUD: Delete 1 file via API/Content, Upload custom image, then Clear all media in History
      await page.click('button[data-goto="history"]');
      await page.waitForSelector("#viewHistory:not([hidden])");
      await page.locator("#asinCards .acard", { hasText: "B0CRUDUI01" }).click();
      await page.locator("#typeCards .tcard", { hasText: "Images" }).click();
      await page.waitForSelector("#viewContent:not([hidden])");
      expect(await page.locator("#grid .tile").count()).toBe(2);

      // Delete first image via tile delete control
      await page.locator("#grid .tile .del-tile").first().click();
      await page.waitForFunction(() => document.querySelectorAll("#grid .tile").length === 1);

      // Upload a new custom image via API
      const upRes = await fetch(`${base}/api/media/upload?runId=B0CRUDUI01/20261201-120000&name=custom.png`, {
        method: "POST",
        headers: { "x-filename": "custom.png" },
        body: assets.png,
      });
      expect(upRes.status).toBe(200);
      await page.waitForFunction(() => document.querySelectorAll("#grid .tile").length === 2);

      // History two-step Clear all media keeps out/scrape
      await page.click('button[data-goto="history"]');
      await page.waitForSelector("#clearAllMediaBtn:not([hidden])");
      await page.click("#clearAllMediaBtn");
      await page.waitForFunction(() => document.getElementById("clearAllMediaBtn")?.textContent?.includes("Confirm"));
      await page.click("#clearAllMediaBtn");
      await page.waitForFunction(() => document.getElementById("asinCards")?.textContent?.includes("Nothing generated yet"));
      expect((await (await fetch(`${base}/api/scrapes`)).json()).length).toBe(1);

      // 4. Audio upload & delete + Auto-DM clear logs
      const auRes = await fetch(`${base}/api/audio/upload?name=crud-song.mp3`, {
        method: "POST",
        headers: { "x-filename": "crud-song.mp3" },
        body: Buffer.from("ID3-crud-audio"),
      });
      const auJson = await auRes.json();
      expect(auRes.status).toBe(200);
      const delAu = await fetch(`${base}/api/audio/delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: auJson.name }),
      });
      expect((await delAu.json()).uploads.length).toBe(0);

      await page.click('button[data-goto="autodm"]');
      await page.waitForSelector("#dmClearLogsBtn");
      await page.click("#dmClearLogsBtn");
      await page.waitForFunction(() => document.getElementById("dmLogCount")?.textContent === "0");

      // 5. Mobile APK discovery, version check, IG accounts endpoint, & remote proxy security check
      const mobInfoRes = await fetch(`${base}/api/mobile/info`);
      expect(mobInfoRes.status).toBe(200);
      const mobInfo = await mobInfoRes.json();
      expect(mobInfo.pcOnline).toBe(true);
      expect(typeof mobInfo.appVersion?.versionCode).toBe("number");
      const mobVerRes = await fetch(`${base}/api/mobile/version`);
      expect(mobVerRes.status).toBe(200);
      const mobVer = await mobVerRes.json();
      expect(mobVer.versionCode).toBeGreaterThanOrEqual(1);
      const mobOverRes = await fetch(`${base}/api/mobile/overview`);
      expect(mobOverRes.status).toBe(200);
      const mobOver = await mobOverRes.json();
      expect(Array.isArray(mobOver.igAccounts?.accounts)).toBe(true);
      const igAccsRes = await fetch(`${base}/api/instagram/accounts`);
      expect(igAccsRes.status).toBe(200);
      const igSelBad = await fetch(`${base}/api/instagram/accounts/select`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(igSelBad.status).toBe(400);

      // Seed 2 IG accounts in ig-accounts.local.json and verify branding, run assignment & 1-product-1-page lock on PC server
      await writeFile(
        path.join(crudBox, "ig-accounts.local.json"),
        JSON.stringify({
          activeIgUserId: "ig_e2e_1",
          accounts: [
            { igUserId: "ig_e2e_1", username: "alpha_shop", token: "EAA_ALPHA", loginType: "facebook", addedAt: "2026-12-09T00:00:00.000Z" },
            { igUserId: "ig_e2e_2", username: "beta_shop", token: "EAA_BETA", loginType: "facebook", addedAt: "2026-12-09T00:00:00.000Z" },
          ],
        }),
      );
      const brandUpdRes = await fetch(`${base}/api/instagram/accounts/branding`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          igUserId: "ig_e2e_2",
          brandName: "Beta Shop Studio",
          niche: "Kitchen Finds",
          watermarkText: "@beta_shop",
          watermarkPosition: "bottom-left",
          hashtags: "#betashop #kitchendecor",
        }),
      });
      expect(brandUpdRes.status).toBe(200);
      const brandUpdJson = await brandUpdRes.json();
      expect(brandUpdJson.brandProfile?.brandName).toBe("Beta Shop Studio");
      expect(brandUpdJson.brandProfile?.watermarkPosition).toBe("bottom-left");

      const capBetaRes = await fetch(`${base}/api/caption`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ asin: "B0CRUD0001", product: "Smart Mini Sealer", mode: "carousel", useApify: false, igUserId: "ig_e2e_2" }),
      });
      expect(capBetaRes.status).toBe(200);
      const capBetaJson = await capBetaRes.json();
      expect(capBetaJson.text).toContain("#betashop");

      const runAssignDir = path.join(crudBox, "out", "B0PAGE0001", "20261209-010000");
      await mkdir(path.join(runAssignDir, "carousels"), { recursive: true });
      await writeFile(path.join(runAssignDir, "carousels", "01.png"), Buffer.from("89504e470d0a1a0a", "hex"));
      await writeFile(path.join(runAssignDir, "meta.json"), JSON.stringify({ asin: "B0PAGE0001", generationId: "20261209-010000", savedAt: "2026-12-09T01:00:00.000Z" }));

      const assignRes = await fetch(`${base}/api/runs/assign`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: "B0PAGE0001/20261209-010000", igUserId: "ig_e2e_2" }),
      });
      expect(assignRes.status).toBe(200);
      expect((await assignRes.json()).targetUsername).toBe("beta_shop");

      const crossPubRes = await fetch(`${base}/api/instagram/publish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: "B0PAGE0001/20261209-010000", asin: "B0PAGE0001", mode: "carousel", files: ["carousels/01.png"], caption: "Test", igUserId: "ig_e2e_1", wait: false }),
      });
      expect(crossPubRes.status).toBe(409);
      const crossPubJson = await crossPubRes.json();
      expect(crossPubJson.error).toContain("locked to @beta_shop");

      const proxiedDenied = await fetch(`${base}/api/mobile/overview`, { headers: { "cf-connecting-ip": "8.8.8.8" } });
      expect(proxiedDenied.status).toBe(401);
      const healthRes = await fetch(`${base}/api/health`, { headers: { "cf-connecting-ip": "8.8.8.8" } });
      expect(healthRes.status).toBe(200);
      const healthJson = await healthRes.json();
      expect(healthJson.ok).toBe(true);
    } finally {
      await browser.close();
      proc.kill();
      await proc.exited.catch(() => {});
      await rm(crudBox, { recursive: true, force: true });
    }
  }, 60_000);

  test("Dual publishing posts Carousel albums and Reels to both @aureonvendor and Facebook Page Aureon and persists both links", async () => {
    const dualBox = await createIsolatedProject();
    const outDir = path.join(dualBox, "out", "B0DUAL9999", "20261212-120000");
    await mkdir(path.join(outDir, "carousels"), { recursive: true });
    await mkdir(path.join(outDir, "reels"), { recursive: true });
    await writeFile(path.join(outDir, "carousels", "01.jpg"), assets.jpg);
    await writeFile(path.join(outDir, "carousels", "02.jpg"), assets.jpg);
    await writeFile(path.join(outDir, "reels", "01-reel.mp4"), assets.mp4);
    await writeFile(
      path.join(outDir, "meta.json"),
      JSON.stringify({ asin: "B0DUAL9999", generationId: "20261212-120000", savedAt: "2026-12-12T12:00:00.000Z" }),
    );

    const calls: string[] = [];
    let igContSeq = 0;
    let igPubSeq = 0;
    let fbPhotoSeq = 0;
    let mockOrigin = "";

    const mockMeta = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname.startsWith("/public/")) {
        res.writeHead(200, { "content-type": u.pathname.endsWith(".mp4") ? "video/mp4" : "image/jpeg" });
        res.end(u.pathname.endsWith(".mp4") ? assets.mp4 : assets.jpg);
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      calls.push(`${req.method} ${u.pathname}`);

      if (u.pathname === "/v23.0/me/permissions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { permission: "pages_show_list", status: "granted" },
              { permission: "pages_read_engagement", status: "granted" },
              { permission: "pages_manage_posts", status: "granted" },
              { permission: "instagram_basic", status: "granted" },
              { permission: "instagram_content_publish", status: "granted" },
            ],
          }),
        );
        return;
      }
      if (u.pathname === "/v23.0/me/accounts") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "1151147124746073",
                name: "Aureon",
                access_token: "EAAPAGE_DUAL_MOCK",
                tasks: ["MANAGE", "CREATE_CONTENT"],
                instagram_business_account: { id: "17841471235123751", username: "aureonvendor" },
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === "/v23.0/17841471235123751") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "17841471235123751", username: "aureonvendor" }));
        return;
      }
      if (u.pathname === "/v23.0/17841471235123751/media") {
        igContSeq += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (raw.includes("upload_type=resumable")) {
          res.end(JSON.stringify({ id: `cont_ig_${igContSeq}`, uri: `${mockOrigin}/rupload/ig_${igContSeq}` }));
        } else {
          res.end(JSON.stringify({ id: `cont_ig_${igContSeq}` }));
        }
        return;
      }
      if (u.pathname.startsWith("/rupload/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (/^\/v23\.0\/cont_ig_\d+$/.test(u.pathname)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status_code: "FINISHED" }));
        return;
      }
      if (u.pathname === "/v23.0/17841471235123751/media_publish") {
        igPubSeq += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `ig_pub_${igPubSeq}` }));
        return;
      }
      if (/^\/v23\.0\/ig_pub_\d+$/.test(u.pathname)) {
        const num = u.pathname.split("_").pop();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ permalink: `https://www.instagram.com/p/IG_DUAL_${num}/` }));
        return;
      }
      if (u.pathname === "/v23.0/1151147124746073/photos") {
        fbPhotoSeq += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `fb_ph_${fbPhotoSeq}` }));
        return;
      }
      if (u.pathname === "/v23.0/1151147124746073/feed") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "fb_album_1" }));
        return;
      }
      if (u.pathname === "/v23.0/1151147124746073/video_reels") {
        res.writeHead(200, { "content-type": "application/json" });
        if (raw.includes("upload_phase=start")) {
          res.end(JSON.stringify({ video_id: "fb_vid_1", upload_url: `${mockOrigin}/rupload/fb_vid_1` }));
        } else {
          res.end(JSON.stringify({ success: true }));
        }
        return;
      }
      if (u.pathname === "/v23.0/fb_album_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ permalink_url: "https://www.facebook.com/Aureon/posts/fb_album_1" }));
        return;
      }
      if (u.pathname === "/v23.0/fb_vid_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ permalink_url: "https://www.facebook.com/reel/fb_vid_1" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });

    await new Promise<void>((resolve) => mockMeta.listen(0, "127.0.0.1", resolve));
    const metaPort = (mockMeta.address() as { port: number }).port;
    mockOrigin = `http://127.0.0.1:${metaPort}`;

    const appPort = await new Promise<number>((resolve) => {
      const s = http.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });

    const proc = Bun.spawn([BUN_BIN, "run", "src/server.ts"], {
      cwd: dualBox,
      env: {
        ...process.env,
        PORT: String(appPort),
        META_GRAPH_ORIGIN: mockOrigin,
        PUBLIC_MEDIA_BASE: `${mockOrigin}/public`,
        META_ACCESS_TOKEN: "EAA_MOCK_DUAL",
        META_IG_USER_ID: "17841471235123751",
        CLOUDFLARE_WORKER_URL: "",
        CLOUDFLARE_WORKER_ADMIN_KEY: "",
        ADMIN_API_KEY: "",
        META_APP_ID: "",
        META_APP_SECRET: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const base = `http://127.0.0.1:${appPort}`;
    const browser = await chromium.launch({ headless: true });
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${base}/api/health`);
          if (r.ok) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }

      const igStat = await (await fetch(`${base}/api/instagram?refresh=1`)).json();
      expect(igStat.username).toBe("aureonvendor");
      expect(igStat.fbPage?.ready).toBe(true);
      expect(igStat.fbPage?.linkedPage?.pageName).toBe("Aureon");

      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(base, { waitUntil: "networkidle" });
      await page.click('button[data-goto="posts"]');
      await page.waitForSelector("#viewPosts:not([hidden])");

      await page.waitForSelector("#publishTargetsSel:not([hidden])");
      expect(await page.inputValue("#publishTargetsSel")).toBe("both");
      expect(await page.textContent("#fbCapBanner")).toContain("Aureon");
      expect(await page.textContent("#publish")).toBe("Publish Carousel to IG + FB (Aureon)");

      // Switching selector to Instagram only preserves exact IG label
      await page.selectOption("#publishTargetsSel", "instagram");
      expect(await page.textContent("#publish")).toBe("Publish Carousel to Instagram");

      // Switch back to Both and publish live in UI
      await page.selectOption("#publishTargetsSel", "both");
      expect(await page.textContent("#publish")).toBe("Publish Carousel to IG + FB (Aureon)");
      await page.fill("#caption", "Dual Carousel Post across IG + Aureon FB Page");
      await page.click("#publish");

      await page.waitForFunction(() => document.getElementById("pubNote")?.textContent?.includes("Open FB"));
      const noteText = await page.textContent("#pubNote");
      expect(noteText).toContain("@aureonvendor");
      expect(noteText).toContain("FB:Aureon");
      expect(noteText).toContain("Open IG");
      expect(noteText).toContain("Open FB");

      await page.waitForSelector("#pubHistory:not([hidden])");
      const histText = await page.textContent("#pubHistory");
      expect(histText).toContain("Open IG ↗");
      expect(histText).toContain("Open FB ↗");

      // Publish Reel across both IG + FB Page
      const reelRes = await fetch(`${base}/api/instagram/publish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runId: "B0DUAL9999/20261212-120000",
          asin: "B0DUAL9999",
          mode: "reel",
          files: ["reels/01-reel.mp4"],
          caption: "Dual Reel Post across IG + Aureon FB Page",
          platforms: ["instagram", "facebook"],
        }),
      });
      expect(reelRes.status).toBe(200);
      const reelJson = await reelRes.json();
      expect(reelJson.platforms).toEqual(["instagram", "facebook"]);
      expect(reelJson.fbPageId).toBe("1151147124746073");
      expect(reelJson.fbPageName).toBe("Aureon");
      expect(reelJson.fbPostId).toBe("fb_vid_1");
      expect(reelJson.fbPermalink).toBe("https://www.facebook.com/reel/fb_vid_1");

      const publishedRaw = JSON.parse(await readFile(path.join(outDir, "published.json"), "utf8")) as Array<Record<string, unknown>>;
      expect(publishedRaw.length).toBe(2);
      expect(publishedRaw[0].platforms).toEqual(["instagram", "facebook"]);
      expect(publishedRaw[0].fbPostId).toBe("fb_vid_1");
      expect(publishedRaw[1].platforms).toEqual(["instagram", "facebook"]);
      expect(publishedRaw[1].fbPostId).toBe("fb_album_1");
      expect(calls.some((c) => c === "POST /v23.0/1151147124746073/feed")).toBe(true);
      expect(calls.some((c) => c === "POST /v23.0/1151147124746073/video_reels")).toBe(true);
    } finally {
      await browser.close();
      proc.kill();
      await proc.exited.catch(() => {});
      await new Promise<void>((resolve) => mockMeta.close(() => resolve()));
      await rm(dualBox, { recursive: true, force: true });
    }
  }, 60_000);
});
