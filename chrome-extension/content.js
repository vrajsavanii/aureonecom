(() => {
  if (window.__pixiiGalleryExtLoaded) {
    return;
  }
  window.__pixiiGalleryExtLoaded = true;

  const IMAGE_TIMEOUT_MS = 180_000;
  const POLL_MS = 700;
  const PANEL_OPEN_TIMEOUT_MS = 10_000;
  const INTER_IMAGE_DELAY_MS = 1_500;

  const SHOT_ANGLES = [
    "Lifestyle scene showing natural everyday use in an aesthetic real-world environment.",
    "Hand-held size & scale context shot demonstrating compact ergonomic fit and practical dimensions.",
    "Crisp macro close-up highlighting key product benefits, material finish, and premium craftsmanship.",
    "Clean infographic-ready hero angle with balanced composition and clear visual focal point.",
    "In-action problem-solving close-up highlighting ease of use and durable design.",
    "Studio flat-lay paired with complementary daily essentials under soft natural lighting.",
  ];

  let activeRun = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normText(el) {
    if (!el) return "";
    return String(el.textContent || el.innerText || "").replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return true;
    const style = window.getComputedStyle(el);
    return style.pointerEvents === "none";
  }

  function clickEl(el) {
    if (!el) return;
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const opts = { bubbles: true, cancelable: true, view: window };
    try {
      el.dispatchEvent(new PointerEvent("pointerdown", opts));
      el.dispatchEvent(new MouseEvent("mousedown", opts));
      el.dispatchEvent(new PointerEvent("pointerup", opts));
      el.dispatchEvent(new MouseEvent("mouseup", opts));
    } catch {
      // Some environments do not expose PointerEvent identically; fallback to .click().
    }
    el.click();
  }

  function setNativeTextareaValue(textarea, value) {
    textarea.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    textarea.focus();
    const proto = Object.getPrototypeOf(textarea);
    const descriptor =
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value") ||
      Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(textarea, value);
    } else {
      textarea.value = value;
    }
    try {
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    } catch {
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function findLeftSidebarRoot() {
    const asides = Array.from(document.querySelectorAll("aside, nav"));
    for (const el of asides) {
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.left < 120 && rect.width <= 360 && rect.height >= 240) {
        return el;
      }
    }
    const markers = Array.from(document.querySelectorAll("*")).filter(
      (el) => isVisible(el) && /^Recent\s+Work$/i.test(normText(el)) && el.getBoundingClientRect().left < 320,
    );
    for (const marker of markers) {
      let cur = marker;
      for (let step = 0; step < 6 && cur && cur.parentElement; step++) {
        cur = cur.parentElement;
        const rect = cur.getBoundingClientRect();
        if (rect.height > window.innerHeight * 0.5 && rect.width > 160 && rect.width <= 360 && rect.left < 60) {
          return cur;
        }
      }
    }
    return null;
  }

  function findAnyPanelActionAnchor() {
    const exactVisual = findGenerateVisualButton();
    if (exactVisual) return exactVisual;
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => isVisible(el));
    const genFallback = buttons.find((el) => /^Generate\s+(Video|Image|Content|Ad|Visual)$/i.test(normText(el)));
    if (genFallback) return genFallback;
    return findTileElement("Gallery Image") || findTileElement("Video") || findTileElement("Main Image");
  }

  function findRightPanelRoot() {
    const anchor = findAnyPanelActionAnchor();
    if (!anchor) return null;
    const maxWidth = Math.max(320, Math.min(480, window.innerWidth * 0.56));
    let best = null;
    let cur = anchor;
    for (let step = 0; step < 8 && cur && cur !== document.body; step++) {
      const rect = cur.getBoundingClientRect();
      const text = normText(cur);
      if (
        rect.left >= window.innerWidth * 0.42 &&
        rect.width >= 180 &&
        rect.width <= maxWidth &&
        rect.height >= 200 &&
        !/Recent\s+Work/i.test(text)
      ) {
        best = cur;
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function findGenerateVisualButton() {
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => isVisible(el));
    const exactVisual = buttons.find((el) => /^Generate\s+Visual$/i.test(normText(el)));
    if (exactVisual) return exactVisual;
    const partialRight = buttons.find((el) => {
      const rect = el.getBoundingClientRect();
      return rect.left >= window.innerWidth * 0.45 && /^Generate(\s+Visual|\s+Image)?$/i.test(normText(el));
    });
    return partialRight || null;
  }

  function findPromptTextarea() {
    const rightRoot = findRightPanelRoot();
    const scope = rightRoot || document;
    const textareas = Array.from(scope.querySelectorAll("textarea")).filter((el) => isVisible(el));
    if (textareas.length === 0) return null;
    const preferred = textareas.find((el) => {
      const ph = (el.getAttribute("placeholder") || "").toLowerCase();
      const aria = (el.getAttribute("aria-label") || "").toLowerCase();
      return /idea|lifestyle|product|prompt|describe/.test(`${ph} ${aria}`);
    });
    if (preferred) return preferred;
    const rightSide = textareas.find((el) => el.getBoundingClientRect().left >= window.innerWidth * 0.45);
    return rightSide || textareas[0];
  }

  function findTileElement(titleText) {
    const regex = new RegExp(`^${titleText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}$`, "i");
    const candidates = Array.from(
      document.querySelectorAll('button, [role="button"], a, div[tabindex], div[class*="cursor"], div'),
    ).filter((el) => {
      if (!isVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.left < window.innerWidth * 0.45) return false;
      if (rect.width > 340 || rect.height > 260) return false;
      return regex.test(normText(el));
    });
    if (candidates.length === 0) return null;

    const interactive = candidates.find(
      (el) => el.tagName === "BUTTON" || el.getAttribute("role") === "button" || el.tagName === "A",
    );
    if (interactive) return interactive;

    // Pick the clickable card wrapper (largest card that still only says "Gallery Image").
    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    return candidates[0];
  }

  function findExpandButton() {
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => {
      if (!isVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.left < window.innerWidth * 0.7) return false;
      const text = `${normText(el)} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`;
      return /expand|open\s+panel|tools/i.test(text);
    });
    return buttons[0] || null;
  }

  function isGalleryPanelOpen() {
    const genBtn = findGenerateVisualButton();
    const box = findPromptTextarea();
    if (!genBtn || !box) return false;
    const rightRoot = findRightPanelRoot();
    const panelText = normText(rightRoot);
    if (/Gallery\s+Image/i.test(panelText) && /Product\s+angles/i.test(panelText)) {
      return true;
    }
    // Fallback if header matches Gallery Image even without "Product angles" label.
    return Boolean(
      rightRoot &&
        Array.from(rightRoot.querySelectorAll("h1, h2, h3, span, div, p")).some(
          (el) => isVisible(el) && /^Gallery\s+Image$/i.test(normText(el)),
        ),
    );
  }

  function findPanelBackButton() {
    const rightRoot = findRightPanelRoot();
    if (!rightRoot) return null;
    const rootRect = rightRoot.getBoundingClientRect();
    const buttons = Array.from(rightRoot.querySelectorAll('button, [role="button"]')).filter((el) => {
      if (!isVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      const aria = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${normText(el)}`.trim();
      if (/back/i.test(aria) || /^←$/.test(aria)) return true;
      // Top-left compact arrow icon button right beside the panel heading.
      return (
        rect.top <= rootRect.top + 80 &&
        rect.left <= rootRect.left + 80 &&
        rect.width <= 48 &&
        rect.height <= 48 &&
        !/collapse/i.test(aria)
      );
    });
    return buttons[0] || null;
  }

  async function ensureGalleryPanelOpen(run) {
    if (isGalleryPanelOpen()) return;

    emitProgress({ message: "Opening Gallery Image panel…", log: "Locating Gallery Image panel on /campaign…" });

    let tile = findTileElement("Gallery Image");
    if (!tile) {
      const backBtn = findPanelBackButton();
      if (backBtn) {
        clickEl(backBtn);
        await sleep(500);
        tile = findTileElement("Gallery Image");
      }
    }
    if (!tile) {
      const expandBtn = findExpandButton();
      if (expandBtn) {
        clickEl(expandBtn);
        await sleep(500);
        tile = findTileElement("Gallery Image");
      }
    }

    if (!tile) {
      throw new Error('Could not find the "Gallery Image" option in the right-hand panel on Pixii.');
    }

    clickEl(tile);
    const deadline = Date.now() + PANEL_OPEN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (run.aborted) return;
      if (isGalleryPanelOpen()) return;
      await sleep(250);
    }

    if (!isGalleryPanelOpen()) {
      throw new Error('Clicked "Gallery Image", but the "Describe your idea" box and "Generate Visual" button did not appear.');
    }
  }

  function collectCampaignImages() {
    const leftRoot = findLeftSidebarRoot();
    const rightRoot = findRightPanelRoot();
    const seen = new Set();
    const list = [];

    for (const img of document.querySelectorAll("img")) {
      if (!isVisible(img)) continue;
      if (leftRoot && leftRoot.contains(img)) continue;
      if (rightRoot && rightRoot.contains(img)) continue;
      if (img.closest('header, nav, aside, [role="dialog"], [role="alert"], [data-sonner-toast]')) continue;

      const rect = img.getBoundingClientRect();
      if (rect.width < 110 || rect.height < 110) continue;
      if (!img.complete || img.naturalWidth < 100) continue;

      const src = String(img.currentSrc || img.getAttribute("src") || "").trim();
      if (!src) continue;
      if (/^data:image\/svg\+xml/i.test(src) && src.length < 3_000) continue;

      if (!seen.has(src)) {
        seen.add(src);
        list.push({ src, el: img });
      }
    }
    return list;
  }

  function detectCreditOrErrorDialog() {
    const containers = Array.from(
      document.querySelectorAll('[role="alert"], [data-sonner-toast], [role="dialog"], .sonner-toast, .toast'),
    ).filter((el) => isVisible(el));
    for (const el of containers) {
      const txt = normText(el);
      if (
        /(out of credits|insufficient credits|no credits|0 credits|not enough credits|credits? exhausted|credit limit|upgrade your plan|upgrade to continue|upgrade to pro|limit reached)/i.test(
          txt,
        )
      ) {
        return txt.slice(0, 160);
      }
    }
    return null;
  }

  function isGenerationBusyInDom(genBtn) {
    if (genBtn && isVisible(genBtn)) {
      const txt = normText(genBtn);
      if (isDisabled(genBtn) || /\b(generating|creating|loading|processing|rendering)\b/i.test(txt)) {
        return true;
      }
    }
    const rightRoot = findRightPanelRoot();
    if (rightRoot) {
      const statusNodes = Array.from(rightRoot.querySelectorAll("button, span, p, div, label")).filter(
        (el) =>
          isVisible(el) &&
          !el.matches("textarea, input") &&
          !el.querySelector("textarea, input, button") &&
          el.children.length <= 2,
      );
      for (const el of statusNodes) {
        const t = normText(el);
        if (/\b(generating|creating visual|rendering|please wait)\b|~\s*\d+\s*(?:sec|min)/i.test(t)) {
          return true;
        }
      }
    }
    // Check main center pane for active skeleton/generating banners.
    const badges = Array.from(document.querySelectorAll("span, p, div, button")).filter((el) => {
      if (!isVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width > 420 || rect.height > 120) return false;
      const t = normText(el);
      return (
        /^generating(?:\s+(?:visual|image|your))?[.!…]*$/i.test(t) ||
        /^~?\s*\d+\s*(?:min|mins|sec|secs)\s*(?:left|remaining)?[.!…]*$/i.test(t)
      );
    });
    return badges.length > 0;
  }

  function nextFrameOrTick(fn) {
    let settled = false;
    const run = () => {
      if (settled) return;
      settled = true;
      fn();
    };
    const fallback = setTimeout(run, 80);
    if (typeof requestAnimationFrame === "function" && document.visibilityState === "visible") {
      requestAnimationFrame(() => {
        clearTimeout(fallback);
        run();
      });
    }
  }

  async function nudgeLazyImagesInMainArea() {
    await new Promise((resolve) =>
      nextFrameOrTick(() => {
        const leftRoot = findLeftSidebarRoot();
        const rightRoot = findRightPanelRoot();
        const imgs = Array.from(document.querySelectorAll("img"));
        for (const img of imgs) {
          if (leftRoot && leftRoot.contains(img)) continue;
          if (rightRoot && rightRoot.contains(img)) continue;
          const rect = img.getBoundingClientRect();
          if (rect.width >= 110 && rect.height >= 110 && (!img.complete || img.naturalWidth === 0)) {
            img.scrollIntoView({ block: "center", behavior: "instant" });
            break;
          }
        }
        resolve();
      }),
    );
  }

  function buildShotPrompts(rawPrompt, count, varyAngles) {
    const trimmed = String(rawPrompt || "").trim();
    if (trimmed) {
      const blocks = trimmed.includes("\n---")
        ? trimmed
            .split(/\n-{3,}\n/g)
            .map((s) => s.trim())
            .filter(Boolean)
        : trimmed
            .split(/\r?\n+/)
            .map((s) => s.trim())
            .filter(Boolean);

      if (blocks.length >= count) {
        return blocks.slice(0, count);
      }
    }

    const prompts = [];
    for (let i = 0; i < count; i++) {
      const cue = SHOT_ANGLES[i % SHOT_ANGLES.length];
      if (!trimmed) {
        prompts.push(varyAngles ? cue : SHOT_ANGLES[0]);
      } else if (varyAngles) {
        prompts.push(`${trimmed}\nFocus for image ${i + 1}: ${cue}`);
      } else {
        prompts.push(trimmed);
      }
    }
    return prompts;
  }

  function emitProgress(payload) {
    try {
      chrome.runtime.sendMessage({ type: "PIXII_PROGRESS", ...payload }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore if side panel / worker disconnected briefly.
    }
  }

  async function waitForNewGalleryImage(run, beforeSrcSet, beforeCount, index, total) {
    const started = Date.now();
    const deadline = started + IMAGE_TIMEOUT_MS;
    let sawBusy = false;

    // Brief grace period to catch immediate credit dialogs and initial React busy transition.
    await sleep(900);
    const earlyErr = detectCreditOrErrorDialog();
    if (earlyErr) {
      throw new Error(earlyErr);
    }

    while (Date.now() < deadline) {
      if (run.aborted) {
        return { status: "stopped" };
      }

      const creditErr = detectCreditOrErrorDialog();
      if (creditErr) {
        throw new Error(creditErr);
      }

      const genBtn = findGenerateVisualButton();
      const busy = isGenerationBusyInDom(genBtn);
      if (busy) sawBusy = true;

      const elapsedMs = Date.now() - started;
      if ((sawBusy && !busy) || elapsedMs > 6_000) {
        await nudgeLazyImagesInMainArea();
      }

      const current = collectCampaignImages();
      const newOnes = current.filter((item) => !beforeSrcSet.has(item.src));
      const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));

      if ((newOnes.length > 0 || current.length > beforeCount) && !busy) {
        const newest = newOnes[newOnes.length - 1] || current[current.length - 1];
        if (newest && newest.el) {
          nextFrameOrTick(() => {
            newest.el.scrollIntoView({ block: "center", behavior: "smooth" });
          });
        }
        return { status: "done", url: newest ? newest.src : "" };
      }

      emitProgress({
        running: true,
        phase: "generating",
        completed: index,
        total,
        message: `Waiting for image ${index + 1} of ${total}… (${elapsedSec}s)`,
      });

      await sleep(POLL_MS);
    }

    throw new Error(`Timed out after 3 minutes waiting for image ${index + 1} to finish.`);
  }

  async function runGenerationWorkflow({ count, prompt, varyAngles }) {
    if (activeRun) {
      activeRun.aborted = true;
    }
    const run = { aborted: false };
    activeRun = run;

    const total = Math.max(1, Math.min(6, Number(count) || 3));
    const shotPrompts = buildShotPrompts(prompt, total, varyAngles);

    try {
      await ensureGalleryPanelOpen(run);
      if (run.aborted) {
        emitProgress({ running: false, phase: "stopped", completed: 0, total, message: "Stopped." });
        return;
      }

      let generated = 0;
      for (let i = 0; i < total; i++) {
        if (run.aborted) {
          emitProgress({
            running: false,
            phase: "stopped",
            completed: generated,
            total,
            message: `Stopped (${generated}/${total} generated)`,
          });
          return;
        }

        await ensureGalleryPanelOpen(run);
        if (run.aborted) return;

        const beforeList = collectCampaignImages();
        const beforeSet = new Set(beforeList.map((x) => x.src));
        const beforeCount = beforeList.length;

        const textarea = findPromptTextarea();
        if (!textarea) {
          throw new Error('Could not find the "Describe your idea" prompt box inside Gallery Image.');
        }

        const shotPrompt = shotPrompts[i] || "";
        emitProgress({
          running: true,
          phase: "filling",
          completed: generated,
          total,
          message: `Preparing image ${i + 1} of ${total}…`,
          log: `Generating image ${i + 1}/${total}…`,
        });

        setNativeTextareaValue(textarea, shotPrompt);
        await sleep(250);

        const genBtn = findGenerateVisualButton();
        if (!genBtn) {
          throw new Error('Could not find the "Generate Visual" button.');
        }
        if (isDisabled(genBtn)) {
          // Wait briefly in case React enables the button asynchronously or a previous job is settling.
          const enableDeadline = Date.now() + 15_000;
          while (Date.now() < enableDeadline && isDisabled(genBtn) && !run.aborted) {
            await sleep(300);
          }
          if (run.aborted) return;
          if (isDisabled(genBtn)) {
            throw new Error('"Generate Visual" button stayed disabled — check credits or active generation.');
          }
        }

        clickEl(genBtn);
        emitProgress({
          running: true,
          phase: "generating",
          completed: generated,
          total,
          message: `Clicked Generate Visual (${i + 1}/${total})…`,
        });

        const outcome = await waitForNewGalleryImage(run, beforeSet, beforeCount, i, total);
        if (outcome.status === "stopped" || run.aborted) {
          emitProgress({
            running: false,
            phase: "stopped",
            completed: generated,
            total,
            message: `Stopped (${generated}/${total} generated)`,
          });
          return;
        }

        generated++;
        emitProgress({
          running: i + 1 < total,
          phase: i + 1 < total ? "generating" : "done",
          completed: generated,
          total,
          message: i + 1 < total ? `Image ${generated}/${total} ready! Starting next…` : `Done — ${generated}/${total} images generated!`,
          log: `Image ${generated}/${total} ready.`,
        });

        if (i + 1 < total) {
          await sleep(INTER_IMAGE_DELAY_MS);
        }
      }

      emitProgress({
        running: false,
        phase: "done",
        completed: total,
        total,
        error: "",
        message: `Completed! Generated ${total}/${total} Gallery Images.`,
        log: `Finished generating all ${total} images.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emitProgress({
        running: false,
        phase: "error",
        error: msg,
        message: msg,
        log: `Failed: ${msg}`,
      });
    } finally {
      if (activeRun === run) {
        activeRun = null;
      }
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      try {
        if (!message || typeof message.type !== "string") {
          sendResponse({ ok: false, error: "Invalid message" });
          return;
        }

        if (message.type === "PIXII_PING") {
          const images = collectCampaignImages();
          sendResponse({
            ok: true,
            url: location.href,
            galleryOpen: isGalleryPanelOpen(),
            hasGalleryTile: Boolean(findTileElement("Gallery Image")),
            hasGenerateButton: Boolean(findGenerateVisualButton()),
            existingImages: images.length,
            running: Boolean(activeRun),
          });
          return;
        }

        if (message.type === "PIXII_START") {
          if (activeRun) {
            sendResponse({ ok: false, error: "Generation is already running on this tab." });
            return;
          }
          void runGenerationWorkflow({
            count: message.count,
            prompt: message.prompt,
            varyAngles: message.varyAngles !== false,
          });
          sendResponse({ ok: true });
          return;
        }

        if (message.type === "PIXII_STOP") {
          if (activeRun) {
            activeRun.aborted = true;
          }
          sendResponse({ ok: true });
          return;
        }

        sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  });
})();
