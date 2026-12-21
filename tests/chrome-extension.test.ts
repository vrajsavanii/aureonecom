import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const EXT_DIR = path.resolve("chrome-extension");

// Minimal valid 200x200 solid PNG as a data URL so <img> elements have naturalWidth = 200 without external network calls.
function solidPngDataUrl(): string {
  const { deflateSync } = require("node:zlib");
  const size = 160;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const px = row + 1 + x * 4;
      raw[px] = 24;
      raw[px + 1] = 160;
      raw[px + 2] = 72;
      raw[px + 3] = 255;
    }
  }
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
    return table;
  })();
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

function buildMockPixiiCampaignHtml(imgDataUrl: string, options: { initialPanel?: "tiles" | "video"; outOfCreditsAfter?: number } = {}) {
  const initialPanel = options.initialPanel ?? "tiles";
  const outOfCreditsAfter = options.outOfCreditsAfter ?? 99;
  const cards = Array.from({ length: 7 }, (_, i) => {
    return `<div class="card"><img alt="Generated ${i + 1}" src="${imgDataUrl}#initial-${i + 1}" style="width:260px;height:260px;display:block;object-fit:cover;" /></div>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Listing - B0HH59PG6W</title>
  <style>
    * { box-sizing: border-box; font-family: sans-serif; }
    body { margin: 0; display: flex; min-height: 100vh; background: #f8fafc; }
    aside { width: 210px; background: #fff; border-right: 1px solid #e5e7eb; padding: 14px; flex-shrink: 0; }
    .workspace { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    header { height: 52px; background: #fff; border-bottom: 1px solid #e5e7eb; display: flex; align-items: center; justify-content: center; gap: 16px; padding: 0 16px; }
    .upgrade-chip { background: #fff1ec; color: #ea580c; border: 1px solid #fed7aa; padding: 6px 14px; border-radius: 999px; font-weight: 600; }
    .content-row { flex: 1; display: flex; gap: 16px; padding: 16px; align-items: flex-start; }
    .gallery-grid { flex: 1; display: grid; grid-template-columns: repeat(2, minmax(220px, 1fr)); gap: 14px; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 8px; }
    .right-panel { width: 290px; background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 14px; flex-shrink: 0; }
    .tiles-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .tile { border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px 8px; text-align: center; cursor: pointer; background: #fff; font-size: 12px; font-weight: 600; }
    .panel-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
    .gen-btn { width: 100%; border: 0; border-radius: 999px; background: #ea580c; color: #fff; padding: 11px 14px; font-weight: 700; cursor: pointer; margin-top: 12px; }
    .gen-btn:disabled { opacity: 0.6; cursor: wait; }
    textarea { width: 100%; min-height: 90px; padding: 8px; border-radius: 8px; border: 1px solid #d1d5db; }
  </style>
</head>
<body>
  <aside>
    <div><strong>Brand 1</strong></div>
    <div style="margin-top:20px;font-size:12px;color:#6b7280;">Recent Work</div>
    <div style="margin-top:6px;font-size:12px;">Listing - B0HH59PG6W</div>
  </aside>
  <div class="workspace">
    <header>
      <button class="upgrade-chip" type="button">Upgrade</button>
    </header>
    <div class="content-row">
      <main id="galleryGrid" class="gallery-grid">
        ${cards}
      </main>
      <section id="rightPanel" class="right-panel"></section>
    </div>
  </div>
  <div id="toastHost" style="position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:99;"></div>
  <script>
    window.__submittedPrompts = [];
    window.__view = ${JSON.stringify(initialPanel)};
    window.__busy = false;
    window.__count = 0;

    function renderPanel() {
      const root = document.getElementById("rightPanel");
      if (window.__view === "tiles") {
        root.innerHTML = \`
          <div class="panel-head"><span></span><button type="button">Collapse &gt;&gt;</button></div>
          <div class="tiles-grid">
            <div class="tile" role="button" tabindex="0">A+ Content</div>
            <div class="tile" role="button" tabindex="0" id="tileGallery">Gallery Image</div>
            <div class="tile" role="button" tabindex="0" id="tileVideo">Video</div>
            <div class="tile" role="button" tabindex="0">Amazon Ads</div>
            <div class="tile" role="button" tabindex="0">Main Image</div>
            <div class="tile" role="button" tabindex="0">More options</div>
          </div>\`;
        document.getElementById("tileGallery").addEventListener("click", () => {
          window.__view = "gallery";
          renderPanel();
        });
        document.getElementById("tileVideo").addEventListener("click", () => {
          window.__view = "video";
          renderPanel();
        });
        return;
      }

      if (window.__view === "video") {
        root.innerHTML = \`
          <div class="panel-head">
            <button type="button" id="backBtn" aria-label="Back">←</button>
            <span>Video</span>
            <button type="button">Collapse &gt;&gt;</button>
          </div>
          <textarea placeholder="Describe your video idea"></textarea>
          <button type="button" class="gen-btn">Generate Video</button>\`;
        document.getElementById("backBtn").addEventListener("click", () => {
          window.__view = "tiles";
          renderPanel();
        });
        return;
      }

      root.innerHTML = \`
        <div class="panel-head">
          <button type="button" id="backBtn" aria-label="Back">←</button>
          <span>Gallery Image</span>
          <button type="button">Collapse &gt;&gt;</button>
        </div>
        <div style="font-size:12px;margin-bottom:4px;">Product angles</div>
        <button type="button" style="width:100%;text-align:left;padding:8px;border:1px solid #d1d5db;border-radius:8px;background:#fff;margin-bottom:10px;">Creative</button>
        <div style="font-size:12px;margin-bottom:4px;">Reference template</div>
        <div style="border:1px dashed #d1d5db;border-radius:8px;padding:12px;text-align:center;margin-bottom:10px;">Upload Template</div>
        <div style="font-size:12px;margin-bottom:4px;">Describe your idea</div>
        <textarea id="ideaBox" placeholder="Generate a lifestyle shot of my product"></textarea>
        <button type="button" id="genVisualBtn" class="gen-btn">Generate Visual</button>\`;

      document.getElementById("backBtn").addEventListener("click", () => {
        window.__view = "tiles";
        renderPanel();
      });

      const box = document.getElementById("ideaBox");
      const genBtn = document.getElementById("genVisualBtn");
      genBtn.addEventListener("click", () => {
        if (window.__busy) return;
        window.__count++;
        window.__submittedPrompts.push(box.value);
        if (window.__count > ${outOfCreditsAfter}) {
          const host = document.getElementById("toastHost");
          host.innerHTML = '<div role="alert" style="background:#dc2626;color:#fff;padding:10px 16px;border-radius:8px;">Out of credits — upgrade your plan to continue.</div>';
          return;
        }
        window.__busy = true;
        genBtn.disabled = true;
        genBtn.textContent = "Generating visual...";
        setTimeout(() => {
          const grid = document.getElementById("galleryGrid");
          const card = document.createElement("div");
          card.className = "card";
          const img = document.createElement("img");
          img.src = ${JSON.stringify(imgDataUrl)} + "#generated-" + window.__count + "-" + Date.now();
          img.style.cssText = "width:260px;height:260px;display:block;object-fit:cover;";
          card.appendChild(img);
          grid.appendChild(card);
          window.__busy = false;
          genBtn.disabled = false;
          genBtn.textContent = "Generate Visual";
        }, 350);
      });
    }

    renderPanel();
  </script>
</body>
</html>`;
}

describe("Pixii Gallery Image Chrome Extension", () => {
  test("passes all Manifest V3 static, CSP, permission, and PNG icon checks", () => {
    const manifest = JSON.parse(readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.background?.service_worker).toBe("background.js");
    expect(manifest.side_panel?.default_path).toBe("sidepanel.html");
    expect(manifest.action?.default_popup).toBeUndefined();
    expect(manifest.permissions).toEqual(expect.arrayContaining(["sidePanel", "tabs", "scripting", "storage"]));
    expect(manifest.host_permissions).toEqual(["https://platform.pixii.ai/*"]);

    for (const [sizeStr, relPath] of Object.entries(manifest.icons || {})) {
      const size = Number(sizeStr);
      const buf = readFileSync(path.join(EXT_DIR, String(relPath)));
      expect(buf.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(buf.readUInt32BE(16)).toBe(size);
      expect(buf.readUInt32BE(20)).toBe(size);
    }

    const html = readFileSync(path.join(EXT_DIR, "sidepanel.html"), "utf8");
    expect(html).not.toMatch(/<script[^>]*>[\s\S]+?<\/script>/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);

    const bg = readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
    expect(bg).toContain("openPanelOnActionClick");
    expect(bg).not.toContain("openPanelOnActionIconClick");
    expect(bg).toContain("return true");
    expect(bg).not.toMatch(/\.then\s*\(/);

    const panelJs = readFileSync(path.join(EXT_DIR, "sidepanel.js"), "utf8");
    expect(panelJs).not.toMatch(/\.then\s*\(/);

    const contentJs = readFileSync(path.join(EXT_DIR, "content.js"), "utf8");
    expect(contentJs).not.toMatch(/\.then\s*\(/);
    expect(contentJs).toContain("return true");
    expect(contentJs).toContain("requestAnimationFrame");
  });

  test("unpacked extension generates 3 Gallery Images from Side Panel against Pixii /campaign mock", async () => {
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), "pixii-ext-e2e-"));
    const pngDataUrl = solidPngDataUrl();
    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      headless: true,
      args: [
        `--disable-extensions-except=${EXT_DIR}`,
        `--load-extension=${EXT_DIR}`,
      ],
    });

    try {
      let sw = context.serviceWorkers()[0];
      if (!sw) {
        sw = await context.waitForEvent("serviceworker", { timeout: 15_000 });
      }
      const extId = new URL(sw.url()).hostname;
      expect(extId).toMatch(/^[a-p]{32}$/);

      let scenario = { initialPanel: "tiles" as "tiles" | "video", outOfCreditsAfter: 99 };
      await context.route("https://platform.pixii.ai/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: buildMockPixiiCampaignHtml(pngDataUrl, scenario),
        });
      });

      const pixiiPage = context.pages()[0] ?? (await context.newPage());
      await pixiiPage.setViewportSize({ width: 1280, height: 800 });
      await pixiiPage.goto("https://platform.pixii.ai/campaign?q=test123&b=19174", { waitUntil: "domcontentloaded" });

      // Open Side Panel page directly while keeping Pixii active tab accessible via window/tab fallback.
      const panelPage = await context.newPage();
      const panelErrors: string[] = [];
      panelPage.on("pageerror", (err) => panelErrors.push(err.message));

      await panelPage.goto(`chrome-extension://${extId}/sidepanel.html`, { waitUntil: "domcontentloaded" });
      await panelPage.bringToFront();
      await panelPage.waitForFunction(() => {
        const badge = document.getElementById("connBadge")?.textContent || "";
        return badge.includes("ready");
      }, { timeout: 10_000 });

      expect(await panelPage.locator("#connBadge").textContent()).toBe("Pixii /campaign ready");
      expect(await panelPage.locator("#pageCount").textContent()).toBe("7 images on page");
      expect(await panelPage.locator("#actionBtn").isEnabled()).toBe(true);

      // Run 1: click Generate 3 Images -> opens Gallery Image tile -> generates 3 varied images (7 -> 10).
      await panelPage.locator("#promptInput").fill("Show green marble stress cube cleanly in everyday use");
      await panelPage.locator("#actionBtn").click({ timeout: 10_000 });

      await panelPage.waitForFunction(
        () => (document.getElementById("counterText")?.textContent || "").trim() === "3 / 3" &&
          (document.getElementById("statusText")?.textContent || "").includes("Completed"),
        { timeout: 30_000 },
      );

      const totalImgs = await pixiiPage.locator("#galleryGrid img").count();
      expect(totalImgs).toBe(10);
      const prompts = await pixiiPage.evaluate(() => (window as unknown as { __submittedPrompts: string[] }).__submittedPrompts);
      expect(prompts).toHaveLength(3);
      expect(prompts[0]).toContain("Focus for image 1:");
      expect(prompts[1]).toContain("Focus for image 2:");
      expect(prompts[2]).toContain("Focus for image 3:");
      expect(new Set(prompts).size).toBe(3);

      // Run 2: starts inside Video panel -> navigates back -> opens Gallery Image, and stops cleanly when user hits Stop.
      scenario = { initialPanel: "video", outOfCreditsAfter: 99 };
      await pixiiPage.reload({ waitUntil: "domcontentloaded" });
      await panelPage.locator("#refreshTabBtn").click();
      await panelPage.waitForFunction(() => document.getElementById("pageCount")?.textContent === "7 images on page");

      await panelPage.locator("#actionBtn").click();
      await panelPage.waitForFunction(
        () => (document.getElementById("actionBtn")?.textContent || "").trim() === "Stop Generating",
        { timeout: 10_000 },
      );
      await panelPage.locator("#actionBtn").click();
      await panelPage.waitForFunction(
        () => (document.getElementById("statusText")?.textContent || "").includes("Stopped"),
        { timeout: 10_000 },
      );
      const countAfterStop = await pixiiPage.locator("#galleryGrid img").count();
      expect(countAfterStop).toBeLessThan(10);

      // Run 3: Out-of-credits dialog stops immediately and reports the exact credit error.
      scenario = { initialPanel: "tiles", outOfCreditsAfter: 0 };
      await pixiiPage.reload({ waitUntil: "domcontentloaded" });
      await panelPage.locator("#refreshTabBtn").click();
      await panelPage.locator("#actionBtn").click();
      await panelPage.waitForFunction(
        () => !document.getElementById("errorBox")?.classList.contains("hidden"),
        { timeout: 10_000 },
      );
      expect(await panelPage.locator("#errorBox").textContent()).toContain("Out of credits");
      expect(panelErrors).toEqual([]);
    } finally {
      await context.close().catch(() => {});
      rmSync(userDataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
