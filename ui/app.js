const $ = (id) => document.getElementById(id);

let state = null;
let runs = [];
let view = "start";
let currentRunId = null;
let currentType = null; // "reels" | "images"
let selection = { order: [] };
let dragFrom = null;
let firstState = true;
let settingsDirty = false;
let dismissed = false; // user pressed "New ASIN" while a run was showing

const VIEWS = {
  start: "viewStart",
  chat: "viewChat",
  accounts: "viewAccounts",
  scrape: "viewScrape",
  posts: "viewPosts",
  autodm: "viewAutoDm",
  progress: "viewProgress",
  history: "viewHistory",
  types: "viewTypes",
  content: "viewContent",
};

/** The content sections a listing produces — Images, optional Extra Prompt Shots, and Hindi DM-link Reels. */
const TYPES = [
  { id: "images", label: "Images", kind: "image", icon: "▣" },
  { id: "extra", label: "High-Conversion Prompt (+3)", kind: "image", icon: "✦" },
  { id: "reels", label: "Reels (Hindi DM-Link)", kind: "video", icon: "▶" },
];

async function api(path, init) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(body.error || res.statusText);
  return body;
}

const fmtTime = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

const visibleFiles = (run) =>
  (run?.files ?? []).filter(
    (f) => f.name !== "debug.png" && !/\.ig\.jpg$/i.test(f.name) && (f.kind === "image" || f.kind === "video"),
  );
const currentRun = () => runs.find((r) => r.id === currentRunId) ?? null;

function extractAsin(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) return "";
  const urlMatch = /\/(?:DP|GP\/PRODUCT)\/([A-Z0-9]{10})/i.exec(s);
  if (urlMatch) return urlMatch[1].toUpperCase();
  const b0Match = /\b(B0[A-Z0-9]{8})\b/.exec(s);
  if (b0Match) return b0Match[1].toUpperCase();
  const exact = /^([A-Z0-9]{10})$/.exec(s);
  return exact ? exact[1].toUpperCase() : "";
}

const DEFAULT_GALLERY_PROMPT = [
  "High-conversion lifestyle hero: show the product actively solving a real everyday problem in a bright modern Indian home, natural hand interaction, clean composition with clear focal point",
  "Conversion trust close-up: crisp macro studio angle showing durable build quality, real hand-held size scale context, and top ergonomic benefits with minimal bold callouts",
  "Ready-to-buy upgrade shot: aesthetic flat-lay with daily essentials under warm natural light showing effortless daily convenience and clear value contrast",
].join("\n");
const runAsinKey = (run) =>
  extractAsin(run?.asin) ||
  extractAsin(run?.item) ||
  (run?.asin || run?.item || run?.prompt || run?.id || "").trim().toUpperCase();
const formatGenLabel = (run) => fmtTime(run?.savedAt) || run?.generationId || run?.id || "";

/** Images mapped strictly for Instagram Carousels for one ASIN generation. */
function carouselFilesOf(run = currentRun()) {
  if (!run) return [];
  const source = Array.isArray(run.carousels)
    ? run.carousels
    : visibleFiles(run).filter((file) => file.kind === "image");
  return [...source].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Videos mapped strictly for Instagram Reels for one ASIN generation. */
function reelFilesOf(run = currentRun()) {
  if (!run) return [];
  const source = Array.isArray(run.reels)
    ? run.reels
    : visibleFiles(run).filter((file) => file.kind === "video");
  return [...source].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Filtered view of one generation (all images, high-conversion prompt shots, or reels). */
function filesOf(typeId, run = currentRun()) {
  if (typeId === "reels") return reelFilesOf(run);
  if (typeId === "extra") return carouselFilesOf(run).filter((f) => f.source === "prompt");
  if (typeId === "images") return carouselFilesOf(run);
  return [];
}

// ------------------------------------------------------------------ views

function show(name) {
  view = name;
  for (const [key, id] of Object.entries(VIEWS)) $(id).hidden = key !== name;
  document.body.dataset.view = name;
  for (const button of document.querySelectorAll(".rbtn")) {
    button.classList.toggle("on", button.dataset.goto === name);
  }
}

function renderState() {
  if (!state) return;
  if (Array.isArray(state.publishJobs)) {
    publishQueueState = {
      publishConcurrency: state.publishConcurrency ?? publishQueueState.publishConcurrency,
      activeCount: state.publishActiveCount ?? 0,
      queuedCount: state.publishQueuedCount ?? 0,
      jobs: state.publishJobs,
    };
    if (view === "posts") {
      renderPublishQueue();
      updateBatchControls();
      updatePublishButton();
    }
  }
  const p = state.progress;
  const jobsList = Array.isArray(state.jobs) ? state.jobs : [];
  const activeJobs = jobsList.filter((j) => j.phase === "running" || j.phase === "queued");
  const runningCount = state.runningCount ?? activeJobs.filter((j) => j.phase === "running").length;
  const queuedCount = state.queuedCount ?? activeJobs.filter((j) => j.phase === "queued").length;
  const ready = state.problems.length === 0;
  const running = Boolean(state.running) || p?.phase === "running" || activeJobs.length > 0;

  const status = $("status");
  const canOpenProgress = running || (p?.phase && p.phase !== "idle" && view !== "progress");
  if (!ready) {
    status.className = `status status-btn warn${canOpenProgress ? " clickable" : ""}`;
    $("statusText").textContent = "Settings needed";
  } else if (running) {
    status.className = "status status-btn busy clickable";
    $("statusText").textContent =
      activeJobs.length > 1
        ? `Generating ${runningCount} parallel${queuedCount ? ` · ${queuedCount} queued` : ""}`
        : p?.item
          ? `Generating ${p.item}`
          : "Generating";
  } else {
    status.className = `status status-btn ok${canOpenProgress ? " clickable" : ""}`;
    $("statusText").textContent = "Ready";
  }

  $("generate").disabled = !ready;
  $("asin").disabled = false;
  if ($("batchStartBtn")) $("batchStartBtn").disabled = !ready;
  $("sessionChip").textContent = state.browser.open
    ? `${state.browser.count || 1} browser window${(state.browser.count || 1) === 1 ? "" : "s"} open`
    : "Session saved on this computer";
  $("sessionChip").className = `chip${state.browser.open ? " ok" : ""}`;
  $("closeBrowser").disabled = !state.browser.open;

  if (!settingsDirty) {
    if ($("fGalleryCount")) $("fGalleryCount").value = String(state.galleryImageCount ?? 0);
    if ($("fGalleryPrompt")) $("fGalleryPrompt").value = state.galleryPrompt ?? state.defaultGalleryPrompt ?? DEFAULT_GALLERY_PROMPT;
    if ($("fVideoFormats")) $("fVideoFormats").value = Array.isArray(state.videoFormats) ? state.videoFormats.join(", ") : "";
    if ($("fVideoPrompt")) $("fVideoPrompt").value = state.videoPrompt ?? state.defaultVideoPrompt ?? "";
    if ($("fReelOverlayEnabled")) $("fReelOverlayEnabled").checked = state.reelCtaOverlayEnabled !== false;
    if ($("fReelOverlayText")) $("fReelOverlayText").value = state.reelCtaOverlayText ?? state.defaultReelCtaOverlay ?? 'Comment "DM" for Link';
    renderFields();
  }
  const homePromptEl = $("homeGalleryPrompt");
  if (homePromptEl && document.activeElement !== homePromptEl && !homePromptEl.dataset.dirty) {
    homePromptEl.value = state.galleryPrompt ?? state.defaultGalleryPrompt ?? DEFAULT_GALLERY_PROMPT;
  }
  const homeCountEl = $("galleryCountSel");
  if (homeCountEl && document.activeElement !== homeCountEl && !homeCountEl.dataset.dirty) {
    homeCountEl.value = String(state.galleryImageCount ?? 0);
  }
  const homeVideoPromptEl = $("homeVideoPrompt");
  if (homeVideoPromptEl && document.activeElement !== homeVideoPromptEl && !homeVideoPromptEl.dataset.dirty) {
    homeVideoPromptEl.value = state.videoPrompt ?? state.defaultVideoPrompt ?? "";
  }
  const homeReelOverlayEnabledEl = $("homeReelOverlayEnabled");
  if (homeReelOverlayEnabledEl && !homeReelOverlayEnabledEl.dataset.dirty) {
    homeReelOverlayEnabledEl.checked = state.reelCtaOverlayEnabled !== false;
  }
  const homeReelOverlayTextEl = $("homeReelOverlayText");
  if (homeReelOverlayTextEl && document.activeElement !== homeReelOverlayTextEl && !homeReelOverlayTextEl.dataset.dirty) {
    homeReelOverlayTextEl.value = state.reelCtaOverlayText ?? state.defaultReelCtaOverlay ?? 'Comment "DM" for Link';
  }
  const homeVideoSel = $("videoPresetSel");
  if (homeVideoSel && document.activeElement !== homeVideoSel && !homeVideoSel.dataset.dirty) {
    const fmts = Array.isArray(state.videoFormats) ? state.videoFormats : [];
    const val = fmts.length > 0 ? fmts.join(", ") : "Talking UGC, Talking UGC, Listing Video";
    if (![...homeVideoSel.options].some((o) => o.value === val)) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = `${fmts.length} reel${fmts.length === 1 ? "" : "s"} (${val})`;
      homeVideoSel.appendChild(opt);
    }
    homeVideoSel.value = val;
  }

  renderStart();
  if (view === "accounts") renderAccounts();

  if (p) {
    renderProgress(p);
    if (!dismissed) {
      if (p.phase === "running" && ((activeJobs.length <= 1 && view === "start") || view === "progress")) {
        show("progress");
      } else if (p.phase === "done" && p.runId && view === "progress" && activeJobs.length === 0) {
        openTypes(p.runId);
      }
    }
  }
}

// ------------------------------------------------------------------ start screen

function verificationChipState(run) {
  const v = run?.verification;
  if (!v) return null;
  if (v.complete) {
    const split =
      typeof v.extraCarousels === "number" && v.extraCarousels > 0 && typeof v.defaultCarousels === "number"
        ? ` (${v.defaultCarousels} default + ${v.extraCarousels} prompt${v.reelsSaved > 0 ? ` · ${v.reelsSaved} reels` : ""})`
        : v.reelsSaved > 0
          ? ` (${v.carouselsSaved} imgs · ${v.reelsSaved} reels)`
          : ` (${v.carouselsSaved} imgs)`;
    return { cls: "ok", text: `Verified ✓${split}` };
  }
  const summary = Array.isArray(v.reasons) && v.reasons.length ? v.reasons.join(", ") : "incomplete assets";
  return { cls: "warn", text: `Incomplete · ${summary}` };
}

function applyVerifyChip(el, run) {
  if (!el) return;
  const info = verificationChipState(run);
  if (!info) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = `chip ${info.cls}`;
  el.textContent = info.text;
}

async function rerunAsin(asin, btn) {
  const clean = String(asin || "").trim().toUpperCase();
  if (!clean) return;
  const prevText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Checking…";
  }
  $("startError").hidden = true;
  try {
    dismissed = true;
    const concurrency = Number($("concurrencySel")?.value || state?.concurrency || 5);
    const res = await api("/api/runs/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asin: clean, autoQueue: true, forceFresh: true, concurrency }),
    });
    if ($("verifyStatusNote")) {
      $("verifyStatusNote").hidden = false;
      $("verifyStatusNote").textContent = res.queuedAsins?.length
        ? `Queued fresh rerun for ${res.queuedAsins.join(", ")}${res.repairedFiles ? ` (recovered ${res.repairedFiles} file(s) from saved URLs first)` : ""}.`
        : `${clean} verified complete (${res.repairedFiles || 0} file(s) recovered).`;
    }
    await loadResults();
  } catch (err) {
    if ($("verifyStatusNote")) {
      $("verifyStatusNote").hidden = false;
      $("verifyStatusNote").textContent = err.message;
    }
    $("startError").hidden = false;
    $("startError").textContent = err.message;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

async function verifyAndCompleteAll(btn) {
  const prevText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Verifying…";
  }
  const noteEl = $("verifyStatusNote");
  try {
    dismissed = true;
    const concurrency = Number($("concurrencySel")?.value || state?.concurrency || 5);
    const res = await api("/api/runs/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoQueue: true, concurrency }),
    });
    const msgs = [];
    if (res.repairedFiles > 0) msgs.push(`Recovered ${res.repairedFiles} missing file(s) from saved URLs`);
    if (res.queuedAsins?.length > 0) msgs.push(`Queued ${res.queuedAsins.length} incomplete ASIN(s) to rerun: ${res.queuedAsins.join(", ")}`);
    else if (res.skippedActive?.length > 0) msgs.push(`Already running: ${res.skippedActive.join(", ")}`);
    else msgs.push(`All ${res.scanned} ASIN(s) verified complete ✓`);
    if (noteEl) {
      noteEl.hidden = false;
      noteEl.textContent = msgs.join(" · ");
    }
    await loadResults();
  } catch (err) {
    if (noteEl) {
      noteEl.hidden = false;
      noteEl.textContent = err.message;
    }
    $("startError").hidden = false;
    $("startError").textContent = err.message;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

function renderStart() {
  if (state) {
    const country = state.site?.country || "IN";
    const extraCount = Number(state.galleryImageCount ?? 0);
    const videoCount = Array.isArray(state.videoFormats) ? state.videoFormats.length : 0;
    const conc = state.concurrency || 5;
    $("studioSummary").textContent =
      extraCount > 0
        ? `Amazon ${country} · Default + ${extraCount} prompt image${extraCount === 1 ? "" : "s"} + ${videoCount} Hindi reel${videoCount === 1 ? "" : "s"} · up to ${conc} parallel`
        : `Amazon ${country} · Default images + ${videoCount} Hindi reel${videoCount === 1 ? "" : "s"} · up to ${conc} parallel`;
    const concSel = $("concurrencySel");
    if (concSel && document.activeElement !== concSel && String(conc) !== concSel.value) {
      concSel.value = String(conc);
    }
    const pool = state.accounts;
    const accBtn = $("studioAccountLink");
    if (pool && pool.total > 0) {
      const next = pool.accounts.find((a) => a.isNext);
      const unused = pool.accounts.filter((a) => a.enabled && a.status !== "used" && a.status !== "exhausted").length;
      accBtn.hidden = false;
      accBtn.textContent = next
        ? `Account: ${next.label} (${unused} unused of ${pool.total}) →`
        : `Account pool: ${pool.total} (all used — reset or add) →`;
      accBtn.onclick = () => openAccounts();
    } else {
      accBtn.hidden = false;
      accBtn.textContent = "Account pool: single profile →";
      accBtn.onclick = () => openAccounts();
    }
  }
  const bgCard = $("bgRunCard");
  if (bgCard) {
    const p = state?.progress;
    const jobsList = Array.isArray(state?.jobs) ? state.jobs : [];
    const activeJobs = jobsList.filter((j) => j.phase === "running" || j.phase === "queued");
    const isRunning = Boolean(state?.running) || p?.phase === "running" || activeJobs.length > 0;
    const showCard = isRunning || jobsList.length > 1;
    bgCard.hidden = !showCard;
    if (showCard) {
      const rCount = activeJobs.filter((j) => j.phase === "running").length;
      const qCount = activeJobs.filter((j) => j.phase === "queued").length;
      const doneCount = jobsList.filter((j) => j.phase === "done").length;
      $("bgRunTitle").textContent = isRunning
        ? activeJobs.length > 1
          ? `Generating ${rCount} ASIN${rCount === 1 ? "" : "s"} in parallel${qCount ? ` · ${qCount} queued` : ""}`
          : `Generating ${p?.item || activeJobs[0]?.asin || "ASIN"} in background`
        : `Batch finished · ${doneCount} completed`;
      $("bgRunNote").textContent = isRunning
        ? "Running in parallel background — queue more ASINs above or use Posts, History, Scrape, and Accounts freely."
        : "All parallel jobs finished — click any completed ASIN below or open Posts.";
      bgCard.querySelector(".spinner").hidden = !isRunning;
      $("bgRunElapsed").textContent = p ? elapsedText(p) : "";

      const listEl = $("bgJobsList");
      if (listEl) {
        listEl.textContent = "";
        for (const job of jobsList.slice().reverse().slice(0, 8)) {
          const row = document.createElement("div");
          row.className = `bgjob${job.phase === "done" ? " done" : job.phase === "error" ? " err" : ""}`;
          const code = document.createElement("span");
          code.className = "bgjob-asin";
          code.textContent = job.asin;
          const badge = document.createElement("span");
          const incompleteDone = job.phase === "done" && job.verified === false;
          badge.className = `chip ${job.phase === "done" ? (incompleteDone ? "warn" : "ok") : job.phase === "error" ? "warn" : ""}`;
          badge.textContent =
            job.phase === "running"
              ? "Running"
              : job.phase === "queued"
                ? "Queued"
                : job.phase === "done"
                  ? incompleteDone
                    ? "Incomplete"
                    : "Verified"
                  : "Failed";
          const acc = document.createElement("span");
          acc.className = "muted small";
          acc.textContent = job.accountLabel ? `${job.accountLabel} · ` : "";
          const note = document.createElement("span");
          note.className = "small";
          note.style.flex = "1";
          note.style.minWidth = "140px";
          note.textContent = `${acc.textContent}${job.note || job.error || ""}`;
          const tm = document.createElement("span");
          tm.className = "muted small";
          tm.textContent = elapsedText(job);
          const act = document.createElement("button");
          act.type = "button";
          act.className = "btn ghost small";
          act.textContent = job.phase === "done" && job.runId ? "Open" : "Watch";
          act.addEventListener("click", async () => {
            if (job.phase === "done" && job.runId) return openTypes(job.runId);
            await api("/api/run/focus", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jobId: job.id }),
            }).catch(() => {});
            openProgressView();
          });
          row.append(code, badge, note, tm, act);
          if (job.phase === "error" || incompleteDone) {
            const retryBtn = document.createElement("button");
            retryBtn.type = "button";
            retryBtn.className = "btn small";
            retryBtn.textContent = "↻ Rerun";
            retryBtn.addEventListener("click", () => rerunAsin(job.asin, retryBtn));
            row.appendChild(retryBtn);
          }
          listEl.appendChild(row);
        }
      }
    }
  }
  const groups = historyGroups();
  const incompleteGroups = groups.filter((g) => g.latest?.verification && !g.latest.verification.complete);
  const fixBtn = $("verifyIncompleteBtn");
  if (fixBtn) {
    fixBtn.hidden = incompleteGroups.length === 0;
    fixBtn.textContent = `⚠ Fix ${incompleteGroups.length} incomplete ASIN${incompleteGroups.length === 1 ? "" : "s"} →`;
    fixBtn.onclick = () => verifyAndCompleteAll(fixBtn);
  }
  const btn = $("historyLink");
  btn.hidden = groups.length === 0;
  btn.textContent = `History · ${groups.length} ASIN${groups.length === 1 ? "" : "s"} →`;
  btn.onclick = () => openHistory();
}

// ------------------------------------------------------------------ progress

function renderProgress(p) {
  const jobsList = Array.isArray(state?.jobs) ? state.jobs : [];
  const bar = $("pJobsBar");
  if (bar) {
    bar.textContent = "";
    bar.hidden = jobsList.length <= 1;
    if (jobsList.length > 1) {
      for (const job of jobsList) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `pjob-tab${p.item === job.item ? " on" : ""}`;
        b.textContent = `${job.asin} · ${job.phase}`;
        b.addEventListener("click", async () => {
          await api("/api/run/focus", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jobId: job.id }),
          }).catch(() => {});
        });
        bar.appendChild(b);
      }
    }
  }

  const running = p.phase === "running";
  $("pEyebrow").textContent = p.phase === "error" ? "Stopped" : running ? "Generating" : "Done";
  $("pTitle").textContent = p.item || "Listing";

  const list = $("steps");
  list.textContent = "";
  for (const step of p.steps ?? []) {
    const li = document.createElement("li");
    li.className = `step ${step.state}`;
    const mark = document.createElement("span");
    mark.className = "mark";
    const label = document.createElement("span");
    label.textContent = step.label;
    li.append(mark, label);
    list.appendChild(li);
  }

  const noteRow = $("pNoteRow");
  noteRow.className = `note${p.phase === "error" ? " err" : ""}`;
  noteRow.querySelector(".spinner").hidden = !running;
  $("pNote").textContent =
    p.phase === "error" ? p.error || "Something went wrong." : p.note || (running ? "Working…" : "Finished");
  $("pBack").hidden = running;
  $("pBgPosts").hidden = !running;
  $("pBgHome").hidden = !running;
  $("elapsed").textContent = elapsedText(p);
}

function elapsedText(p) {
  if (!p.startedAt) return "";
  const end = p.finishedAt ? new Date(p.finishedAt).getTime() : Date.now();
  const secs = Math.max(0, Math.round((end - new Date(p.startedAt).getTime()) / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

setInterval(() => {
  if (state?.progress?.phase === "running") {
    const t = elapsedText(state.progress);
    $("elapsed").textContent = t;
    if ($("bgRunElapsed")) $("bgRunElapsed").textContent = t;
  }
}, 1000);

// ------------------------------------------------------------------ log

const seenLogs = new Set();

function appendLog(line) {
  const key = `${line.at}|${line.level}|${line.text}`;
  if (seenLogs.has(key)) return;
  seenLogs.add(key);
  if (seenLogs.size > 400) seenLogs.clear();

  const pre = $("log");
  const span = document.createElement("span");
  span.className = line.level === "error" ? "l-error" : line.level === "warn" ? "l-warn" : "";
  span.textContent = `${line.text.replace(/^\s*\n+|\n+\s*$/g, "")}\n`;
  pre.appendChild(span);
  while (pre.childElementCount > 80) pre.removeChild(pre.firstChild);
  pre.scrollTop = pre.scrollHeight;
}

// ------------------------------------------------------------------ history

/** Every ASIN grouped cleanly with each generation kept separate (newest first). */
function historyGroups() {
  const map = new Map();
  for (const run of runs) {
    const carousels = carouselFilesOf(run);
    const reels = reelFilesOf(run);
    if (carousels.length === 0 && reels.length === 0) continue;
    const item = runAsinKey(run);
    let found = map.get(item);
    if (!found) {
      found = { item, latest: run, runs: 0, generations: [], files: [] };
      map.set(item, found);
    }
    found.runs += 1;
    found.generations.push(run);
  }
  for (const group of map.values()) {
    group.generations.sort((a, b) =>
      `${b.savedAt ?? ""}|${b.generationId ?? b.id}`.localeCompare(`${a.savedAt ?? ""}|${a.generationId ?? a.id}`),
    );
    group.latest = group.generations[0];
    group.files = [...carouselFilesOf(group.latest), ...reelFilesOf(group.latest)];
  }
  return [...map.values()].sort((a, b) =>
    `${b.latest.savedAt ?? ""}|${b.latest.generationId ?? b.latest.id}`.localeCompare(
      `${a.latest.savedAt ?? ""}|${a.latest.generationId ?? a.latest.id}`,
    ),
  );
}

function openHistory() {
  dismissed = true;
  currentType = null;
  show("history");
  renderHistory();
}

function renderHistory() {
  const groups = historyGroups();
  const totalGens = groups.reduce((sum, g) => sum + g.generations.length, 0);
  $("hMeta").textContent = groups.length
    ? `${groups.length} ASIN${groups.length === 1 ? "" : "s"} · ${totalGens} generation${totalGens === 1 ? "" : "s"}`
    : "";
  if ($("clearAllMediaBtn")) $("clearAllMediaBtn").hidden = groups.length === 0;

  const box = $("asinCards");
  box.textContent = "";

  if (groups.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "Nothing generated yet — enter an ASIN to start.";
    box.appendChild(empty);
    return;
  }

  for (const group of groups) {
    const section = document.createElement("section");
    section.className = "asin-group";
    section.dataset.asin = group.item;

    const head = document.createElement("div");
    head.className = "asin-group-head";
    const h3 = document.createElement("h3");
    h3.textContent = group.item;
    const scraped = scrapes.find((s) => s.asin === group.item);
    const metaRight = document.createElement("span");
    metaRight.className = "muted small";
    metaRight.textContent = [
      `${group.generations.length} generation${group.generations.length === 1 ? "" : "s"}`,
      scraped?.summary?.title ? scraped.summary.title.slice(0, 64) + (scraped.summary.title.length > 64 ? "…" : "") : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const vChip = document.createElement("span");
    vChip.className = "chip";
    applyVerifyChip(vChip, group.latest);
    const rerunBtn = document.createElement("button");
    rerunBtn.type = "button";
    rerunBtn.className = "btn ghost small asin-rerun-btn";
    rerunBtn.style.marginLeft = "auto";
    rerunBtn.textContent = group.latest?.verification?.complete === false ? "⚡ Complete missing" : "↻ Rerun";
    rerunBtn.addEventListener("click", () => rerunAsin(group.item, rerunBtn));

    const delAsinBtn = document.createElement("button");
    delAsinBtn.type = "button";
    delAsinBtn.className = "btn ghost small danger asin-del-btn";
    delAsinBtn.textContent = "🗑 Delete";
    delAsinBtn.addEventListener("click", () => deleteRunOrAsin({ asin: group.item, btn: delAsinBtn }));
    head.append(h3, vChip, metaRight, rerunBtn, delAsinBtn);

    const grid = document.createElement("div");
    grid.className = "asins";

    group.generations.forEach((gen, idx) => {
      const images = carouselFilesOf(gen);
      const reels = reelFilesOf(gen);

      const card = document.createElement("button");
      card.type = "button";
      card.className = "acard";

      const cover = document.createElement("div");
      cover.className = "acover";
      const previews = [...images.slice(0, 2), ...reels.slice(0, 1)];
      for (const file of previews.slice(0, 3)) {
        const cell = document.createElement("div");
        cell.appendChild(thumbEl(file));
        cover.appendChild(cell);
      }

      const body = document.createElement("div");
      body.className = "abody";
      const name = document.createElement("span");
      name.className = "aitem";
      name.textContent = group.item;
      const genLine = document.createElement("span");
      genLine.className = "ameta";
      const genNum = group.generations.length - idx;
      genLine.textContent = `Generation #${genNum} · ${formatGenLabel(gen)}`;
      const mediaLine = document.createElement("span");
      mediaLine.className = "ameta";
      const extraCnt = images.filter((f) => f.source === "prompt").length;
      const defCnt = images.length - extraCnt;
      const imgLabel =
        images.length === 0
          ? ""
          : extraCnt > 0
            ? `${images.length} imgs (${defCnt} default + ${extraCnt} prompt)`
            : `${images.length} carousel img${images.length === 1 ? "" : "s"}`;
      mediaLine.textContent = [imgLabel, reels.length ? `${reels.length} reel${reels.length === 1 ? "" : "s"}` : ""]
        .filter(Boolean)
        .join(" · ");
      body.append(name, genLine, mediaLine);

      card.append(cover, body);
      card.addEventListener("click", () => openTypes(gen.id));
      grid.appendChild(card);
    });

    section.append(head, grid);
    box.appendChild(section);
  }
}

// ------------------------------------------------------------------ type chooser

function openTypes(runId) {
  const run = runs.find((r) => r.id === runId);
  if (!run || (carouselFilesOf(run).length === 0 && reelFilesOf(run).length === 0)) {
    if (runId) loadResults();
    return;
  }
  currentRunId = runId;
  currentType = null;
  dismissed = false;
  show("types");
  renderTypes();
}

function renderTypes() {
  const run = currentRun();
  if (!run) return;

  $("tTitle").textContent = `${runAsinKey(run)} · ${formatGenLabel(run)}`;
  $("tTitle").title = run.id;
  applyVerifyChip($("typeVerifyChip"), run);
  const rerunBtn = $("typeRerunBtn");
  if (rerunBtn) {
    rerunBtn.textContent = run.verification?.complete === false ? "⚡ Complete missing" : "↻ Rerun ASIN";
    rerunBtn.onclick = () => rerunAsin(runAsinKey(run), rerunBtn);
  }
  const typeDelBtn = $("typeDeleteBtn");
  if (typeDelBtn) {
    typeDelBtn.onclick = () => deleteRunOrAsin({ runId: run.id, btn: typeDelBtn, onDone: openHistory });
  }
  const allImages = carouselFilesOf(run);
  const extraCount = allImages.filter((f) => f.source === "prompt").length;
  const images = allImages.length;
  const reels = reelFilesOf(run).length;
  $("tMeta").textContent = [
    images ? (extraCount > 0 ? `${images} images (${images - extraCount} default + ${extraCount} prompt)` : `${images} carousel images`) : "",
    reels ? `${reels} reels` : "",
    run.generationId ? `gen ${run.generationId}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const box = $("typeCards");
  box.textContent = "";

  for (const type of TYPES) {
    const items = filesOf(type.id, run);
    if ((type.id === "extra" || type.id === "reels") && items.length === 0) continue;

    const card = document.createElement("button");
    card.type = "button";
    card.className = "tcard";
    card.disabled = items.length === 0;

    const cover = document.createElement("div");
    cover.className = "tcover";
    if (items.length === 0) {
      const none = document.createElement("div");
      none.className = "tnone";
      none.textContent = "Nothing generated";
      cover.appendChild(none);
    } else {
      for (const file of items.slice(0, 3)) {
        const cell = document.createElement("div");
        if (file.kind === "image" && items.length === 1) cell.className = "wide";
        cell.appendChild(thumbEl(file));
        cover.appendChild(cell);
      }
    }

    const body = document.createElement("div");
    body.className = "tbody";
    const name = document.createElement("span");
    name.className = "tname";
    name.textContent = type.label;
    const count = document.createElement("span");
    count.className = "tcount";
    count.textContent = items.length
      ? `${items.length} → ${type.id === "reels" ? "Instagram Reels" : "Instagram Carousel"}`
      : "empty";
    body.append(name, count);

    card.append(cover, body);
    card.addEventListener("click", () => openContent(type.id));
    box.appendChild(card);
  }
}

// ------------------------------------------------------------------ content page

const selKey = (runId, typeId) => `studio:selection:${runId}:${typeId}`;

function loadSel(runId, typeId) {
  try {
    const raw = localStorage.getItem(selKey(runId, typeId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.order)) return { order: parsed.order };
    }
  } catch {
    /* a corrupt entry just starts empty */
  }
  return { order: [] };
}

function saveSel() {
  if (!currentRunId || !currentType) return;
  try {
    localStorage.setItem(selKey(currentRunId, currentType), JSON.stringify(selection));
  } catch {
    /* storage can be blocked; the selection still works for this visit */
  }
}

function openContent(typeId) {
  currentType = typeId;
  const items = filesOf(typeId);
  selection = loadSel(currentRunId, typeId);
  selection.order = selection.order.filter((name) => items.some((f) => f.name === name));
  show("content");
  renderContent();
}

function renderContent() {
  const type = TYPES.find((t) => t.id === currentType);
  const items = filesOf(currentType);
  const run = currentRun();
  if (!type) return;

  $("cTitle").textContent = `${type.label} · ${items.length}`;
  const extraCount = items.filter((f) => f.source === "prompt").length;
  const splitNote = extraCount > 0 && currentType === "images" ? ` (${items.length - extraCount} default + ${extraCount} prompt)` : "";
  $("cMeta").textContent = `${selection.order.length} selected${splitNote} · ${fmtTime(run?.savedAt)}`;
  $("cHint").textContent =
    currentType === "reels" ? "Drag to set the reel order" : "Drag to set the image order";
  $("sendToPosts").textContent =
    currentType === "reels" ? "Post as Reel →" : "Compose Carousel →";
  $("grid").className = `grid${currentType === "reels" ? " reels" : ""}`;

  renderStrip(items);
  renderGrid(items);
}

function thumbEl(file) {
  if (file.kind === "video") {
    const video = document.createElement("video");
    video.src = `${file.url}#t=0.1`;
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    return video;
  }
  const img = document.createElement("img");
  img.src = file.url;
  img.alt = file.name;
  img.decoding = "async";
  return img;
}

function renderStrip(items) {
  const wrap = $("strip");
  wrap.textContent = "";

  if (selection.order.length === 0) {
    const empty = document.createElement("div");
    empty.className = "strip-empty";
    empty.textContent =
      currentType === "reels"
        ? "Nothing picked yet — select the reels you want to post."
        : "Nothing picked yet — select the images below, drag to reorder.";
    wrap.appendChild(empty);
    return;
  }

  selection.order.forEach((name, index) => {
    const file = items.find((f) => f.name === name);
    if (!file) return;

    const card = document.createElement("div");
    card.className = "scard";
    card.draggable = true;
    card.title = "Drag to reorder";
    card.append(thumbEl(file));

    const num = document.createElement("span");
    num.className = "num";
    num.textContent = String(index + 1);

    const remove = document.createElement("button");
    remove.className = "rm";
    remove.type = "button";
    remove.textContent = "✕";
    remove.title = "Remove";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      toggle(name);
    });

    card.append(num, remove);

    card.addEventListener("dragstart", (event) => {
      dragFrom = index;
      event.dataTransfer.effectAllowed = "move";
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => card.classList.remove("dragging"));
    card.addEventListener("dragover", (event) => {
      event.preventDefault();
      card.classList.add("over");
    });
    card.addEventListener("dragleave", () => card.classList.remove("over"));
    card.addEventListener("drop", (event) => {
      event.preventDefault();
      card.classList.remove("over");
      if (dragFrom === null || dragFrom === index) return;
      const [moved] = selection.order.splice(dragFrom, 1);
      selection.order.splice(index, 0, moved);
      dragFrom = null;
      saveSel();
      renderContent();
    });

    wrap.appendChild(card);
  });
}

function appendTileSourceBadge(tile, file) {
  if (file.source !== "prompt" && file.source !== "default") return;
  const badge = document.createElement("span");
  badge.className = `src-badge${file.source === "prompt" ? " prompt" : ""}`;
  badge.textContent = file.source === "prompt" ? "★ Prompt" : "Default";
  tile.appendChild(badge);
}

function renderGrid(items) {
  const grid = $("grid");
  grid.textContent = "";

  for (const file of items) {
    const index = selection.order.indexOf(file.name);
    const on = index >= 0;

    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = `tile${on ? " on" : ""}${file.kind === "video" ? " video" : ""}`;
    tile.title = on ? "Click to remove" : "Click to select";
    tile.append(thumbEl(file));
    appendTileSourceBadge(tile, file);

    const check = document.createElement("span");
    check.className = "check";
    check.textContent = "✓";
    tile.appendChild(check);

    if (on) {
      const order = document.createElement("span");
      order.className = "order";
      order.textContent = String(index + 1);
      tile.appendChild(order);
    }

    const peek = document.createElement("span");
    peek.className = "peek";
    peek.textContent = file.kind === "video" ? "▶" : "⤢";
    peek.title = "Preview";
    peek.addEventListener("click", (event) => {
      event.stopPropagation();
      openLightbox(file);
    });
    tile.appendChild(peek);

    const del = document.createElement("span");
    del.className = "del-tile";
    del.textContent = "✕";
    del.title = "Delete file";
    del.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteMediaFile(currentRunId, file.name);
    });
    tile.appendChild(del);

    tile.addEventListener("click", () => toggle(file.name));
    grid.appendChild(tile);
  }
}

async function deleteRunOrAsin({ all = false, asin = "", runId = "", btn = null, onDone = null } = {}) {
  if (btn) btn.disabled = true;
  try {
    await api("/api/runs/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(all ? { all: true } : runId ? { runId } : { asin }),
    });
    if (runId && postRunId === runId) postRunId = null;
    if (runId && currentRunId === runId) currentRunId = null;
    if (asin) batchSelectedAsins.delete(asin.toUpperCase());
    await loadResults();
    if (typeof onDone === "function") onDone();
  } catch (err) {
    alert(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteMediaFile(runId, fileName) {
  if (!runId || !fileName) return;
  try {
    await api("/api/media/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId, file: fileName }),
    });
    selection.order = selection.order.filter((x) => x !== fileName);
    postOrder = postOrder.filter((x) => x !== fileName);
    if (postReel === fileName) postReel = null;
    saveSel();
    savePostDraft();
    await loadResults();
  } catch (err) {
    alert(err.message);
  }
}

async function uploadMediaFiles(fileList, { runId = "", asin = "", target = "carousel", noteEl = null } = {}) {
  const files = [...(fileList ?? [])];
  if (files.length === 0) return;
  for (const file of files) {
    if (noteEl) noteEl.textContent = `Uploading ${file.name}…`;
    const qs = new URLSearchParams();
    if (runId) qs.set("runId", runId);
    if (asin) qs.set("asin", asin);
    if (target) qs.set("target", target);
    qs.set("name", file.name);
    await api(`/api/media/upload?${qs.toString()}`, {
      method: "POST",
      headers: { "x-filename": file.name },
      body: file,
    });
  }
  await loadResults();
  if (noteEl) noteEl.textContent = `Added ${files.length} media file${files.length === 1 ? "" : "s"} ✓`;
}

function attachTwoStepConfirm(button, defaultLabel, confirmLabel, action) {
  if (!button) return;
  let timer = null;
  button.addEventListener("click", async () => {
    if (button.dataset.confirming !== "1") {
      button.dataset.confirming = "1";
      button.textContent = confirmLabel;
      clearTimeout(timer);
      timer = setTimeout(() => {
        button.dataset.confirming = "0";
        button.textContent = defaultLabel;
      }, 4000);
      return;
    }
    clearTimeout(timer);
    button.dataset.confirming = "0";
    button.textContent = defaultLabel;
    await action();
  });
}

attachTwoStepConfirm($("clearAllMediaBtn"), "🗑 Clear all media", "Confirm delete all?", () =>
  deleteRunOrAsin({ all: true, btn: $("clearAllMediaBtn") }),
);

$("contentUploadBtn")?.addEventListener("click", () => $("contentUploadInput")?.click());
$("contentUploadInput")?.addEventListener("change", async (event) => {
  const target = currentType === "reels" ? "reel" : "carousel";
  try {
    await uploadMediaFiles(event.target.files, { runId: currentRunId || "", target });
  } catch (err) {
    alert(err.message);
  } finally {
    event.target.value = "";
  }
});

function toggle(name) {
  const at = selection.order.indexOf(name);
  if (at >= 0) selection.order.splice(at, 1);
  else selection.order.push(name);
  saveSel();
  renderContent();
}

function openLightbox(file) {
  const box = $("lightbox");
  box.textContent = "";
  if (file.kind === "video") {
    const video = document.createElement("video");
    video.src = file.url;
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    box.appendChild(video);
  } else {
    const img = document.createElement("img");
    img.src = file.url;
    img.alt = file.name;
    box.appendChild(img);
  }
  box.hidden = false;
}

$("lightbox").addEventListener("click", (event) => {
  if (event.target !== $("lightbox")) return;
  $("lightbox").hidden = true;
  $("lightbox").textContent = "";
});

function goStart(asin) {
  dismissed = true;
  $("startError").hidden = true;
  $("asin").value = typeof asin === "string" ? asin : "";
  show("start");
  $("asin").focus();
  renderStart();
}

$("historyNew").addEventListener("click", goStart);
$("openHistory").addEventListener("click", () => openHistory());
$("backHistory").addEventListener("click", () => openHistory());

$("backToTypes").addEventListener("click", () => {
  currentType = null;
  show("types");
  renderTypes();
});

$("sendToPosts").addEventListener("click", () => {
  if (!currentRunId || !currentType) return;
  const items = filesOf(currentType);
  if (currentType === "reels") {
    const picked = selection.order[0] || items[0]?.name || null;
    if (picked) {
      const prev = loadPostDraft(currentRunId, "reel");
      savePostDraftData(currentRunId, "reel", { file: picked, caption: prev?.caption ?? "" });
    }
    openPosts(currentRunId, "reel");
  } else {
    const picked = (selection.order.length ? selection.order : items.map((f) => f.name)).slice(0, 10);
    const prev = loadPostDraft(currentRunId, "carousel");
    savePostDraftData(currentRunId, "carousel", { order: picked, caption: prev?.caption ?? "" });
    openPosts(currentRunId, "carousel");
  }
});

function openProgressView() {
  if (!state?.progress || state.progress.phase === "idle") return;
  dismissed = false;
  show("progress");
  renderProgress(state.progress);
}

$("pBack").addEventListener("click", goStart);
$("pBgHome").addEventListener("click", goStart);
$("pBgPosts").addEventListener("click", () => openPosts());
$("bgRunPosts").addEventListener("click", () => openPosts());
$("bgRunProgress").addEventListener("click", openProgressView);
$("status").addEventListener("click", openProgressView);

// ------------------------------------------------------------------ actions

$("genForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const raw = $("asin").value.trim();
  const items = raw.split(/[\r\n,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (items.length === 0) {
    $("asin").focus();
    return;
  }
  $("startError").hidden = true;
  const wasRunning = Boolean(state?.running);
  try {
    dismissed = items.length > 1 || wasRunning;
    const autoVerify = $("autoVerifyCheck") ? $("autoVerifyCheck").checked : true;
    const galleryPrompt = $("homeGalleryPrompt")?.value?.trim() || "";
    const rawCount = $("galleryCountSel")?.value;
    const galleryImageCount = rawCount !== undefined && rawCount !== "" ? Number(rawCount) : undefined;
    const videoPrompt = $("homeVideoPrompt")?.value?.trim() || "";
    const videoFormats = $("videoPresetSel")?.value || "";
    const reelCtaOverlayEnabled = $("homeReelOverlayEnabled") ? $("homeReelOverlayEnabled").checked : undefined;
    const reelCtaOverlayText = $("homeReelOverlayText")?.value?.trim();
    await api("/api/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items,
        autoVerify,
        ...(galleryPrompt ? { galleryPrompt } : {}),
        ...(typeof galleryImageCount === "number" && Number.isFinite(galleryImageCount) ? { galleryImageCount } : {}),
        ...(videoPrompt ? { videoPrompt } : {}),
        ...(videoFormats ? { videoFormats } : {}),
        ...(typeof reelCtaOverlayEnabled === "boolean" ? { reelCtaOverlayEnabled } : {}),
        ...(typeof reelCtaOverlayText === "string" ? { reelCtaOverlayText } : {}),
      }),
    });
    $("asin").value = "";
  } catch (err) {
    $("startError").hidden = false;
    $("startError").textContent = err.message;
  }
});

$("concurrencySel")?.addEventListener("change", async () => {
  const concurrency = Number($("concurrencySel").value || 5);
  try {
    state = await api("/api/concurrency", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concurrency }),
    });
    renderStart();
  } catch {
    // Non-fatal preview sync failure.
  }
});

$("verifyAllBtn")?.addEventListener("click", () => verifyAndCompleteAll($("verifyAllBtn")));

$("homeGalleryPrompt")?.addEventListener("input", () => {
  if ($("homeGalleryPrompt")) $("homeGalleryPrompt").dataset.dirty = "1";
});
$("galleryCountSel")?.addEventListener("change", () => {
  if ($("galleryCountSel")) $("galleryCountSel").dataset.dirty = "1";
});
$("resetHomeGalleryPrompt")?.addEventListener("click", () => {
  if ($("homeGalleryPrompt")) {
    $("homeGalleryPrompt").value = state?.defaultGalleryPrompt ?? DEFAULT_GALLERY_PROMPT;
    $("homeGalleryPrompt").dataset.dirty = "1";
  }
  if ($("galleryCountSel")) {
    $("galleryCountSel").value = "0";
    $("galleryCountSel").dataset.dirty = "1";
  }
});
$("homeVideoPrompt")?.addEventListener("input", () => {
  if ($("homeVideoPrompt")) $("homeVideoPrompt").dataset.dirty = "1";
});
$("homeReelOverlayEnabled")?.addEventListener("change", () => {
  if ($("homeReelOverlayEnabled")) $("homeReelOverlayEnabled").dataset.dirty = "1";
});
$("homeReelOverlayText")?.addEventListener("input", () => {
  if ($("homeReelOverlayText")) $("homeReelOverlayText").dataset.dirty = "1";
});
$("videoPresetSel")?.addEventListener("change", () => {
  if ($("videoPresetSel")) $("videoPresetSel").dataset.dirty = "1";
});
$("resetHomeVideoPrompt")?.addEventListener("click", () => {
  if ($("homeVideoPrompt")) {
    $("homeVideoPrompt").value = state?.defaultVideoPrompt ?? state?.videoPrompt ?? "";
    $("homeVideoPrompt").dataset.dirty = "1";
  }
  if ($("homeReelOverlayEnabled")) {
    $("homeReelOverlayEnabled").checked = true;
    $("homeReelOverlayEnabled").dataset.dirty = "1";
  }
  if ($("homeReelOverlayText")) {
    $("homeReelOverlayText").value = state?.defaultReelCtaOverlay ?? 'Comment "DM" for Link';
    $("homeReelOverlayText").dataset.dirty = "1";
  }
  if ($("videoPresetSel")) {
    $("videoPresetSel").value = "Talking UGC, Talking UGC, Listing Video";
    $("videoPresetSel").dataset.dirty = "1";
  }
});

$("batchStartBtn")?.addEventListener("click", async () => {
  const raw = $("batchAsins").value.trim();
  if (!raw) {
    $("batchAsins").focus();
    return;
  }
  $("startError").hidden = true;
  $("batchStartBtn").disabled = true;
  try {
    dismissed = true;
    const concurrency = Number($("concurrencySel")?.value || 5);
    const autoVerify = $("autoVerifyCheck") ? $("autoVerifyCheck").checked : true;
    const galleryPrompt = $("homeGalleryPrompt")?.value?.trim() || "";
    const rawCount = $("galleryCountSel")?.value;
    const galleryImageCount = rawCount !== undefined && rawCount !== "" ? Number(rawCount) : undefined;
    const videoPrompt = $("homeVideoPrompt")?.value?.trim() || "";
    const videoFormats = $("videoPresetSel")?.value || "";
    const reelCtaOverlayEnabled = $("homeReelOverlayEnabled") ? $("homeReelOverlayEnabled").checked : undefined;
    const reelCtaOverlayText = $("homeReelOverlayText")?.value?.trim();
    await api("/api/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: raw,
        concurrency,
        autoVerify,
        ...(galleryPrompt ? { galleryPrompt } : {}),
        ...(typeof galleryImageCount === "number" && Number.isFinite(galleryImageCount) ? { galleryImageCount } : {}),
        ...(videoPrompt ? { videoPrompt } : {}),
        ...(videoFormats ? { videoFormats } : {}),
        ...(typeof reelCtaOverlayEnabled === "boolean" ? { reelCtaOverlayEnabled } : {}),
        ...(typeof reelCtaOverlayText === "string" ? { reelCtaOverlayText } : {}),
      }),
    });
    $("batchAsins").value = "";
  } catch (err) {
    $("startError").hidden = false;
    $("startError").textContent = err.message;
  } finally {
    $("batchStartBtn").disabled = false;
  }
});

async function loadResults(fromEvent = false) {
  try {
    runs = await api("/api/results");
    renderStart();

    if (view === "history") {
      renderHistory();
    } else if (view === "posts") {
      renderPosts(fromEvent === true);
    } else if (view === "types") {
      if (currentRun()) renderTypes();
      else loadLatest();
    } else if (view === "content") {
      if (currentRun()) renderContent();
      else loadLatest();
    }
  } catch (err) {
    console.error("Could not load results:", err.message);
  }
}

function loadLatest() {
  const run = runs.find((r) => visibleFiles(r).length > 0);
  if (!run) show("start");
  else openTypes(run.id);
}

// ------------------------------------------------------------------ settings

const FIELDS = [
  ["url", "Site URL", "https://platform.pixii.ai/listing-builder"],
  ["country", "Marketplace code", "IN"],
  ["selectors.listingsTile", "“Listings” tile", "role=button:Listings"],
  ["selectors.amazonTile", "“Amazon” tile", "role=button:Amazon"],
  ["selectors.recentWorkItem", "Recent Work entry", "text=Listing - {item}"],
  ["selectors.productInput", "ASIN input", 'input[placeholder*="ASIN" i]'],
  ["selectors.countryTrigger", "Marketplace dropdown", ""],
  ["selectors.countryOption", "Marketplace option", 'text="{name}"'],
  ["selectors.continueButton", "“Continue” button", "role=button:Continue"],
  ["selectors.promptInput", "Describe box", 'textarea[aria-label*="Describe" i]'],
  ["selectors.submitButton", "Orange generate arrow", "role=button:Generate visuals"],
  ["selectors.visualsButton", "“Go to Visuals”", "role=button:Go to Visuals"],
  ["selectors.resultMedia", "Result media", "main img | img"],
  ["selectors.readyMarker", "Ready marker", ""],
  ["selectors.downloadButton", "Download button", ""],
  ["selectors.galleryTile", "“Gallery Image” tile", "role=button:Gallery Image"],
  ["selectors.galleryIdeaBox", "Gallery “Describe your idea”", 'textarea[placeholder*="lifestyle" i]'],
  ["selectors.galleryGenerateButton", "“Generate Visual” button", "role=button:Generate Visual"],
  ["selectors.videoTile", "“Video” tile", "role=button:Video"],
  ["selectors.videoFormatOption", "Video format option", 'text="{format}"'],
  ["selectors.videoIdeaBox", "Video “Describe your idea”", 'textarea[aria-label*="Describe" i]'],
  ["selectors.videoGenerateButton", "Video “Generate” button", 'button[aria-label*="Generate" i]'],
];

function readPath(path) {
  if (!state) return "";
  if (path === "url") return state.site.url ?? "";
  if (path === "country") return state.site.country ?? "";
  return state.selectors[path.split(".")[1]] ?? "";
}

function renderFields() {
  const box = $("fields");
  if (box.childElementCount) return; // build once, the values are filled on open
  for (const [path, label, placeholder] of FIELDS) {
    const field = document.createElement("div");
    field.className = "field";
    const id = `cfg-${path.replace(/\./g, "-")}`;
    const tag = document.createElement("label");
    tag.htmlFor = id;
    tag.textContent = label;
    const input = document.createElement("input");
    input.type = "text";
    input.id = id;
    input.dataset.path = path;
    input.placeholder = placeholder;
    input.value = readPath(path);
    input.addEventListener("input", () => {
      settingsDirty = true;
    });
    field.append(tag, input);
    box.appendChild(field);
  }
}

function fillFields() {
  for (const input of $("fields").querySelectorAll("input[data-path]")) input.value = readPath(input.dataset.path);
}

function openDrawer() {
  $("drawer").hidden = false;
  $("scrim").hidden = false;
  if ($("fGalleryCount")) $("fGalleryCount").value = String(state?.galleryImageCount ?? 0);
  if ($("fGalleryPrompt")) $("fGalleryPrompt").value = state?.galleryPrompt ?? state?.defaultGalleryPrompt ?? DEFAULT_GALLERY_PROMPT;
  if ($("fVideoFormats")) $("fVideoFormats").value = Array.isArray(state?.videoFormats) ? state.videoFormats.join(", ") : "Talking UGC, Talking UGC, Listing Video";
  if ($("fVideoPrompt")) $("fVideoPrompt").value = state?.videoPrompt ?? state?.defaultVideoPrompt ?? "";
  if ($("fReelOverlayEnabled")) $("fReelOverlayEnabled").checked = state?.reelCtaOverlayEnabled !== false;
  if ($("fReelOverlayText")) $("fReelOverlayText").value = state?.reelCtaOverlayText ?? state?.defaultReelCtaOverlay ?? 'Comment "DM" for Link';
  fillFields();
  void refreshMobileRemoteStatus();
}

async function refreshMobileRemoteStatus() {
  const stEl = $("mobileRemoteStatus");
  const dlEl = $("downloadApkLink");
  if (!stEl) return;
  try {
    const info = await api("/api/mobile/info");
    const parts = [];
    if (info.lanUrl) parts.push(`Wi-Fi: ${info.lanUrl}`);
    if (info.tunnelUrl) parts.push(`Remote: ${info.tunnelUrl}`);
    if (info.cloudUrl) parts.push(`24/7 Cloud: ${info.cloudUrl}`);
    stEl.textContent = parts.join(" · ") || "Ready";
    if (dlEl) dlEl.hidden = !info.apkAvailable;
  } catch {
    stEl.textContent = "Could not load remote endpoints.";
  }
}

$("copyMobilePairBtn")?.addEventListener("click", async () => {
  const btn = $("copyMobilePairBtn");
  try {
    const info = await api("/api/mobile/info");
    const pairing = JSON.stringify({
      cloudUrl: info.cloudUrl || "",
      tunnelUrl: info.tunnelUrl || "",
      lanUrl: info.lanUrl || "",
      token: info.accessToken || "",
    });
    await navigator.clipboard.writeText(pairing);
    if (btn) {
      btn.textContent = "Copied pairing JSON!";
      setTimeout(() => { btn.textContent = "Copy pairing config"; }, 1800);
    }
  } catch (err) {
    alert(err.message);
  }
});

function closeDrawer() {
  $("drawer").hidden = true;
  $("scrim").hidden = true;
}

$("openSettings").addEventListener("click", openDrawer);
$("closeSettings").addEventListener("click", closeDrawer);
$("scrim").addEventListener("click", closeDrawer);
$("fGalleryCount")?.addEventListener("change", () => {
  settingsDirty = true;
});
$("fGalleryPrompt")?.addEventListener("input", () => {
  settingsDirty = true;
});
$("resetCfgGalleryPrompt")?.addEventListener("click", () => {
  if ($("fGalleryCount")) $("fGalleryCount").value = "0";
  if ($("fGalleryPrompt")) $("fGalleryPrompt").value = state?.defaultGalleryPrompt ?? DEFAULT_GALLERY_PROMPT;
  settingsDirty = true;
});
$("fVideoFormats")?.addEventListener("input", () => {
  settingsDirty = true;
});
$("fVideoPrompt")?.addEventListener("input", () => {
  settingsDirty = true;
});
$("fReelOverlayEnabled")?.addEventListener("change", () => {
  settingsDirty = true;
});
$("fReelOverlayText")?.addEventListener("input", () => {
  settingsDirty = true;
});
$("resetCfgVideoPrompt")?.addEventListener("click", () => {
  if ($("fVideoFormats")) $("fVideoFormats").value = "Talking UGC, Talking UGC, Listing Video";
  if ($("fVideoPrompt")) $("fVideoPrompt").value = state?.defaultVideoPrompt ?? state?.videoPrompt ?? "";
  if ($("fReelOverlayEnabled")) $("fReelOverlayEnabled").checked = true;
  if ($("fReelOverlayText")) $("fReelOverlayText").value = state?.defaultReelCtaOverlay ?? 'Comment "DM" for Link';
  settingsDirty = true;
});

$("openBrowser").addEventListener("click", async () => {
  try {
    await api("/api/browser/open", { method: "POST" });
  } catch (err) {
    alert(err.message);
  }
});

$("closeBrowser").addEventListener("click", async () => {
  try {
    await api("/api/browser/close", { method: "POST" });
  } catch (err) {
    alert(err.message);
  }
});

$("saveCfg").addEventListener("click", async () => {
  const selectors = {};
  let url = "";
  let country = "";
  for (const input of $("fields").querySelectorAll("input[data-path]")) {
    const path = input.dataset.path;
    const value = input.value.trim();
    if (path === "url") url = value;
    else if (path === "country") country = value;
    else selectors[path.split(".")[1]] = value;
  }
  try {
    state = await api("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url,
        country,
        galleryImageCount: Number($("fGalleryCount")?.value ?? 0),
        galleryPrompt: $("fGalleryPrompt")?.value ?? state?.defaultGalleryPrompt ?? DEFAULT_GALLERY_PROMPT,
        videoFormats: $("fVideoFormats")?.value ?? "",
        videoPrompt: $("fVideoPrompt")?.value ?? state?.defaultVideoPrompt ?? "",
        reelCtaOverlayEnabled: $("fReelOverlayEnabled") ? $("fReelOverlayEnabled").checked : true,
        reelCtaOverlayText: $("fReelOverlayText")?.value?.trim() ?? state?.defaultReelCtaOverlay ?? 'Comment "DM" for Link',
        selectors,
      }),
    });
    settingsDirty = false;
    if ($("homeGalleryPrompt")) delete $("homeGalleryPrompt").dataset.dirty;
    if ($("galleryCountSel")) delete $("galleryCountSel").dataset.dirty;
    if ($("homeVideoPrompt")) delete $("homeVideoPrompt").dataset.dirty;
    if ($("homeReelOverlayEnabled")) delete $("homeReelOverlayEnabled").dataset.dirty;
    if ($("homeReelOverlayText")) delete $("homeReelOverlayText").dataset.dirty;
    if ($("videoPresetSel")) delete $("videoPresetSel").dataset.dirty;
    firstState = true;
    renderState();
    closeDrawer();
  } catch (err) {
    alert(`Could not save:\n\n${err.message}`);
  }
});

// ------------------------------------------------------------------ instagram + posts

let ig = { connected: false, username: null, igUserId: null, brand: "aurnecom", error: null, fbPage: null };
const PUBLISH_TARGETS_KEY = "studio_publish_targets_v1";
const BATCH_TARGETS_KEY = "studio_batch_targets_v1";

function targetsListFromValue(val) {
  if (val === "both") return ["instagram", "facebook"];
  if (val === "facebook") return ["facebook"];
  return ["instagram"];
}

function getSelectedTargets(selectEl) {
  if (!selectEl || selectEl.hidden || !ig.fbPage?.linkedPage) return ["instagram"];
  return targetsListFromValue(selectEl.value);
}

function syncTargetSelectors() {
  const fb = ig.fbPage || null;
  const linked = fb?.linkedPage || null;
  const applySelect = (sel, storageKey) => {
    if (!sel) return;
    let saved = null;
    try {
      saved = localStorage.getItem(storageKey);
    } catch {}
    if (!ig.connected || !linked) {
      sel.value = "instagram";
      sel.hidden = true;
      return;
    }
    sel.hidden = false;
    sel.value = saved && ["instagram", "both", "facebook"].includes(saved) ? saved : fb.ready ? "both" : "instagram";
  };
  applySelect($("publishTargetsSel"), PUBLISH_TARGETS_KEY);
  applySelect($("batchTargetsSel"), BATCH_TARGETS_KEY);

  const banner = $("fbCapBanner");
  if (banner) {
    if (!ig.connected || !linked) {
      banner.hidden = true;
      banner.textContent = "";
      banner.style.color = "";
    } else if (fb.ready) {
      banner.hidden = false;
      banner.style.color = "";
      banner.textContent = `Linked Facebook Page: ${linked.pageName} (${linked.pageId}) ✓ Ready for Carousel & Reel`;
    } else {
      banner.hidden = false;
      banner.style.color = "#fbbf24";
      const missingText = Array.isArray(fb.missing) && fb.missing.length ? fb.missing.join(", ") : "pages_manage_posts";
      banner.textContent = `Linked Facebook Page: ${linked.pageName} (${linked.pageId}) — token missing ${missingText} (Instagram works; in Meta App Dashboard add "Manage everything on your Page" -> ${missingText}, use Development Mode or App Review, and reconnect token)`;
    }
  }

  const batchNote = $("fbPageStatusNote");
  if (batchNote) {
    if (!ig.connected || !linked) {
      batchNote.hidden = true;
      batchNote.textContent = "";
    } else if (fb.ready) {
      batchNote.hidden = false;
      batchNote.textContent = `FB: ${linked.pageName} ✓`;
    } else {
      batchNote.hidden = false;
      batchNote.textContent = `FB: ${linked.pageName} (needs pages_manage_posts)`;
    }
  }
}
let postRunId = null;
let postMode = "carousel"; // "carousel" | "reel"
let postOrder = [];
let postReel = null;
let dragPayload = null;
const publishingKeys = new Set();
const batchSelectedAsins = new Set();
let publishQueueState = { publishConcurrency: 3, activeCount: 0, queuedCount: 0, jobs: [] };
let musicData = { ffmpegAvailable: true, presets: [], uploads: [], igTracks: [], igLoaded: false, igNote: "" };
let activeMusic = { source: "none", delivery: "carousel_slide1", audioId: null, presetId: null, uploadName: null, downloadUrl: null, title: null, artist: null };
let productFor = null;
let composerRunId = null;

function currentPublishKey(runId = postRunId, mode = postMode) {
  return runId ? `${runId}:${mode}` : "";
}

function isJobPublishing(runId = postRunId, mode = postMode) {
  const k = currentPublishKey(runId, mode);
  if (!k) return false;
  if (publishingKeys.has(k)) return true;
  return (publishQueueState.jobs ?? []).some((j) => j.runId === runId && j.mode === mode && (j.phase === "queued" || j.phase === "running"));
}

async function loadIg(refresh = false) {
  try {
    ig = await api(`/api/instagram${refresh ? "?refresh=1" : ""}`);
  } catch (err) {
    ig = { ...ig, connected: false, error: err.message };
  }
  renderIg();
}

function renderIg() {
  if (!$("igDot")) return;
  $("igDot").className = `igdot${ig.connected ? " ok" : ""}`;
  $("igWho").textContent =
    ig.connected && ig.fbPage?.linkedPage
      ? `@${ig.username} · FB: ${ig.fbPage.linkedPage.pageName}`
      : ig.connected
        ? `@${ig.username}`
        : "Instagram";
  $("igErr").hidden = ig.connected || !ig.error;
  $("igErr").textContent = ig.connected ? "" : ig.error || "";
  $("igToggle").textContent = ig.connected ? "Change account" : "Connect account";
  $("igId").placeholder = ig.igUserId ? `IG id · ${ig.igUserId}` : "IG user id (optional)";
  syncTargetSelectors();
  updateBatchControls();
  updatePublishButton();
}

function updatePublishButton() {
  const button = $("publish");
  if (!button) return;
  const hasMedia = postMode === "reel" ? Boolean(postReel) : postOrder.length > 0;
  const hasCaption = Boolean($("caption").value.trim());
  const busyHere = isJobPublishing();
  const targets = getSelectedTargets($("publishTargetsSel"));
  const hasFb = targets.includes("facebook");
  const hasIg = targets.includes("instagram");
  const fbName = ig.fbPage?.linkedPage?.pageName || "FB Page";
  const destLabel = hasIg && hasFb ? `IG + FB (${fbName})` : hasFb ? `Facebook (${fbName})` : "Instagram";
  if (postMode === "reel") {
    button.textContent = busyHere ? "Publishing Reel…" : `Publish Reel to ${destLabel}`;
  } else if (activeMusic.source !== "none" && activeMusic.delivery === "slideshow_reel") {
    button.textContent = busyHere
      ? "Publishing Slideshow Reel…"
      : hasFb
        ? `Publish Musical Slideshow Reel (${destLabel})`
        : "Publish Musical Slideshow Reel";
  } else if (activeMusic.source !== "none") {
    button.textContent = busyHere
      ? "Publishing Musical Carousel…"
      : hasFb
        ? `Publish Carousel + Song (${destLabel})`
        : "Publish Carousel + Song";
  } else {
    button.textContent = busyHere ? "Publishing Carousel…" : `Publish Carousel to ${destLabel}`;
  }
  button.disabled = !ig.connected || busyHere || !hasMedia || !hasCaption;

  const blocker = $("pubBlocker");
  if (!blocker) return;
  blocker.textContent = "";
  if (busyHere || !button.disabled) {
    blocker.hidden = true;
    return;
  }

  const msg = document.createElement("span");
  if (!ig.connected) {
    msg.textContent = `Publish locked — Instagram is not connected (${ig.error || "token missing or expired"}).`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "pubReconnectBtn";
    btn.className = "btn ghost small";
    btn.textContent = "Reconnect Instagram →";
    btn.addEventListener("click", () => {
      $("igForm").hidden = false;
      $("igForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
      $("igToken").focus();
    });
    blocker.append(msg, btn);
  } else if (!hasMedia) {
    msg.textContent =
      postMode === "reel"
        ? "Publish locked — pick 1 Reel video above before publishing."
        : "Publish locked — select at least 1 Carousel image above before publishing.";
    blocker.appendChild(msg);
  } else if (!hasCaption) {
    msg.textContent = "Publish locked — write or generate an Instagram caption before publishing.";
    blocker.appendChild(msg);
  }
  blocker.hidden = false;
}

function openPosts(runId, mode) {
  dismissed = true;
  const groups = historyGroups();
  const wanted = runId || postRunId;
  const validRun = (id) =>
    runs.some((r) => r.id === id && (carouselFilesOf(r).length > 0 || reelFilesOf(r).length > 0));
  postRunId = wanted && validRun(wanted) ? wanted : groups[0]?.latest.id ?? null;
  if (mode === "carousel" || mode === "reel") postMode = mode;
  show("posts");
  loadAudioPresets();
  refreshPublishJobs();
  renderPosts();
}

const postKey = (runId, mode = postMode) => `studio:post:${runId}:${mode}`;

function defaultMusicState() {
  return { source: "none", delivery: "carousel_slide1", audioId: null, presetId: null, uploadName: null, downloadUrl: null, title: null, artist: null };
}

function loadPostDraft(runId, mode = postMode) {
  try {
    const raw =
      localStorage.getItem(postKey(runId, mode)) ??
      (mode === "carousel" ? localStorage.getItem(`studio:post:${runId}`) : null);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return {
      order: Array.isArray(parsed.order) ? parsed.order.filter((name) => typeof name === "string") : [],
      file: typeof parsed.file === "string" ? parsed.file : null,
      caption: typeof parsed.caption === "string" ? parsed.caption : "",
      music: parsed.music && typeof parsed.music === "object" ? parsed.music : null,
    };
  } catch {
    return null;
  }
}

function savePostDraftData(runId, mode, data) {
  try {
    localStorage.setItem(postKey(runId, mode), JSON.stringify(data));
  } catch {
    /* the draft just won't survive a reload */
  }
}

function savePostDraft() {
  if (!postRunId) return;
  if (postMode === "reel") {
    savePostDraftData(postRunId, "reel", { file: postReel, caption: $("caption").value });
  } else {
    savePostDraftData(postRunId, "carousel", { order: postOrder, caption: $("caption").value, music: activeMusic });
  }
}

function renderPosts(preserveActive = false) {
  const groups = historyGroups();
  const allValid = (id) =>
    runs.some((r) => r.id === id && (carouselFilesOf(r).length > 0 || reelFilesOf(r).length > 0));
  if (groups.length > 0 && !allValid(postRunId)) {
    postRunId = groups[0].latest.id;
  }

  const totalGens = groups.reduce((sum, g) => sum + g.generations.length, 0);
  $("postMeta").textContent = groups.length
    ? `${groups.length} ASIN${groups.length === 1 ? "" : "s"} · ${totalGens} generation${totalGens === 1 ? "" : "s"}`
    : "";

  const list = $("postList");
  list.textContent = "";

  if (groups.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "Generate content first — the ASINs you made show up here.";
    list.appendChild(empty);
    $("composer").hidden = true;
    composerRunId = null;
    return;
  }

  for (const group of groups) {
    const section = document.createElement("div");
    section.className = "pgroup";
    section.dataset.asin = group.item;

    const head = document.createElement("div");
    head.className = "pgroup-head";
    const checkWrap = document.createElement("label");
    checkWrap.style.display = "inline-flex";
    checkWrap.style.alignItems = "center";
    checkWrap.style.gap = "6px";
    checkWrap.style.cursor = "pointer";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "pcheck";
    cb.checked = batchSelectedAsins.has(group.item);
    cb.addEventListener("change", () => {
      if (cb.checked) batchSelectedAsins.add(group.item);
      else batchSelectedAsins.delete(group.item);
      updateBatchControls();
    });
    const asinEl = document.createElement("span");
    asinEl.className = "pgroup-asin";
    asinEl.textContent = group.item;
    checkWrap.append(cb, asinEl);
    const countEl = document.createElement("span");
    countEl.className = "pgroup-count";
    countEl.textContent = `${group.generations.length} gen${group.generations.length === 1 ? "" : "s"}`;
    head.append(checkWrap, countEl);
    section.appendChild(head);

    group.generations.forEach((run, idx) => {
      const images = carouselFilesOf(run);
      const reels = reelFilesOf(run);
      const pubCount = (run.published ?? []).length;

      const item = document.createElement("button");
      item.type = "button";
      item.className = `pitem${run.id === postRunId ? " on" : ""}`;
      item.dataset.runId = run.id;

      const thumb = document.createElement("div");
      thumb.className = "pthumb";
      const cover = images[0] ?? reels[0];
      if (cover) thumb.appendChild(thumbEl(cover));

      const meta = document.createElement("div");
      meta.className = "pmeta";
      const name = document.createElement("span");
      name.className = "pname";
      const genNum = group.generations.length - idx;
      const latestTag = group.generations.length > 1 && idx === 0 ? "Latest · " : "";
      name.textContent = `${latestTag}Gen #${genNum} · ${formatGenLabel(run)}`;
      const count = document.createElement("span");
      count.className = "pcount";
      count.textContent = [
        images.length ? `${images.length} img${images.length === 1 ? "" : "s"} → Carousel` : "",
        reels.length ? `${reels.length} → Reel${reels.length === 1 ? "" : "s"}` : "",
        pubCount ? `${pubCount} posted ✓` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      meta.append(name, count);

      item.append(thumb, meta);
      item.addEventListener("click", () => openPosts(run.id));
      section.appendChild(item);
    });

    list.appendChild(section);
  }

  if (preserveActive && !$("composer").hidden && composerRunId && composerRunId === postRunId) {
    const current = runs.find((item) => item.id === postRunId);
    if (current) renderPublishedHistory(current);
    return;
  }

  renderComposer();
}

function upsertScrapeRecord(record) {
  if (!record?.asin) return;
  const asin = String(record.asin).toUpperCase();
  const idx = scrapes.findIndex((s) => s.asin === asin);
  if (idx >= 0) scrapes[idx] = record;
  else scrapes.unshift(record);
}

function renderPostAsinCard(run) {
  const targetAsin =
    extractAsin($("asinScrapeInput").value) ||
    extractAsin(run?.asin) ||
    extractAsin(run?.item) ||
    ($("asinScrapeInput").value.trim() || run?.item || "").toUpperCase();
  const record = targetAsin ? scrapes.find((s) => s.asin === targetAsin) ?? null : null;

  $("asinCard").classList.toggle("ready", Boolean(record));
  const thumb = $("asinCardThumb");
  if (record?.summary?.thumbnail) {
    thumb.src = record.summary.thumbnail;
    thumb.alt = record.summary.title || targetAsin;
    thumb.hidden = false;
  } else {
    thumb.removeAttribute("src");
    thumb.hidden = true;
  }

  const list = $("asinBullets");
  list.textContent = "";

  if (!record) {
    $("asinCardTitle").textContent = targetAsin ? `${targetAsin} — Not scraped yet` : "Product data for AI captions & CTA";
    $("asinCardMeta").textContent = targetAsin
      ? "Will scrape Amazon once via Apify and cache it for all future captions."
      : "Enter a 10-character Amazon ASIN to pull product bullets & specs once via Apify.";
    $("asinFetchBtn").textContent = "⌕ Fetch ASIN data";
    $("asinFetchBtn").title = "Scrape product details once from Amazon via Apify and save locally";
    $("asinDetails").hidden = true;
    return;
  }

  const s = record.summary ?? {};
  const item = record.item ?? {};
  const features = Array.isArray(item.features)
    ? item.features.map((f) => String(f ?? "").trim()).filter(Boolean)
    : [];
  const desc = typeof item.description === "string" ? item.description.trim() : "";

  if (s.title && !$("productName").value.trim()) {
    $("productName").value = s.title;
  }

  $("asinCardTitle").textContent = s.title || targetAsin;
  const priceTag = s.price != null ? `${s.currency ?? ""}${s.price}` : null;
  $("asinCardMeta").textContent = [
    "Cached",
    s.brand,
    priceTag,
    s.inStock === true ? "In stock" : null,
    features.length ? `${features.length} bullet${features.length === 1 ? "" : "s"}` : null,
    "Reused automatically (no re-scrape)",
  ]
    .filter(Boolean)
    .join(" · ");
  $("asinFetchBtn").textContent = "↻ Refresh ASIN";
  $("asinFetchBtn").title = "Optional: force a fresh Apify scrape (AI captions already reuse cached data automatically)";

  for (const bullet of features.slice(0, 5)) {
    const li = document.createElement("li");
    li.textContent = bullet;
    list.appendChild(li);
  }
  if (features.length === 0 && desc) {
    const li = document.createElement("li");
    li.textContent = desc.slice(0, 260) + (desc.length > 260 ? "…" : "");
    list.appendChild(li);
  }

  const hasFacts = list.childElementCount > 0;
  $("asinDetailsSummary").textContent = features.length
    ? `Scraped Amazon facts powering AI caption & CTA (${features.length} bullets)`
    : "Scraped Amazon description powering AI caption & CTA";
  $("asinDetails").hidden = !hasFacts;
  if (hasFacts) $("asinDetails").open = true;
}

function renderComposer() {
  const run = runs.find((item) => item.id === postRunId);
  if (!run) {
    $("composer").hidden = true;
    composerRunId = null;
    return;
  }
  $("composer").hidden = false;
  composerRunId = run.id;

  const images = carouselFilesOf(run);
  const videos = reelFilesOf(run);

  if (postMode === "reel" && videos.length === 0 && images.length > 0) postMode = "carousel";
  else if (postMode === "carousel" && images.length === 0 && videos.length > 0) postMode = "reel";

  $("tabCarousel").classList.toggle("on", postMode === "carousel");
  $("tabCarousel").setAttribute("aria-selected", String(postMode === "carousel"));
  $("tabCarousel").disabled = images.length === 0;
  $("tabReel").classList.toggle("on", postMode === "reel");
  $("tabReel").setAttribute("aria-selected", String(postMode === "reel"));
  $("tabReel").disabled = videos.length === 0;

  $("carouselPane").hidden = postMode !== "carousel";
  $("reelPane").hidden = postMode !== "reel";
  $("captionLabel").textContent = postMode === "reel" ? "Reel Caption" : "Carousel Caption";
  $("aiCaption").textContent = postMode === "reel" ? "✨ Write Reel caption" : "✨ Write Carousel caption";

  const cDraft = loadPostDraft(run.id, "carousel");
  if (cDraft) {
    postOrder = cDraft.order.filter((name) => images.some((file) => file.name === name)).slice(0, 10);
  } else {
    postOrder = images.slice(0, 10).map((file) => file.name);
  }

  const rDraft = loadPostDraft(run.id, "reel");
  if (rDraft?.file && videos.some((v) => v.name === rDraft.file)) {
    postReel = rDraft.file;
  } else {
    postReel = videos[0]?.name ?? null;
  }

  const activeDraft = postMode === "reel" ? rDraft : cDraft;
  $("caption").value = activeDraft?.caption ?? "";
  activeMusic = cDraft?.music ? { ...defaultMusicState(), ...cDraft.music } : defaultMusicState();

  if (productFor !== run.id) {
    productFor = run.id;
    const runAsin = runAsinKey(run);
    $("asinScrapeInput").value = /^[A-Z0-9]{10}$/.test(runAsin) ? runAsin : "";
    const scraped = scrapes.find((s) => s.asin === runAsin);
    $("productName").value = scraped?.summary?.title ?? "";
    $("asinScrapeNote").hidden = true;
    $("asinScrapeNote").textContent = "";
  }

  renderPostAsinCard(run);

  $("composerTitle").textContent = runAsinKey(run);
  const genBadge = $("composerGen");
  if (genBadge) {
    const genText = run.generationId || run.id;
    genBadge.textContent = `gen ${genText}`;
    genBadge.hidden = !genText;
  }
  applyVerifyChip($("composerVerifyChip"), run);
  const compRerun = $("composerRerunBtn");
  if (compRerun) {
    compRerun.textContent = run.verification?.complete === false ? "⚡ Complete missing" : "↻ Rerun ASIN";
    compRerun.onclick = () => rerunAsin(runAsinKey(run), compRerun);
  }
  const compDel = $("composerDeleteBtn");
  if (compDel) {
    compDel.onclick = () => deleteRunOrAsin({ runId: run.id, btn: compDel });
  }
  const extraPostCount = images.filter((f) => f.source === "prompt").length;
  $("composerMeta").textContent =
    postMode === "reel"
      ? `${videos.length} reel${videos.length === 1 ? "" : "s"} mapped from videos`
      : extraPostCount > 0
        ? `${images.length} images (${images.length - extraPostCount} default + ${extraPostCount} ★ prompt) · ${postOrder.length}/10 selected`
        : `${images.length} carousel image${images.length === 1 ? "" : "s"} · ${postOrder.length}/10 selected`;
  $("carouselCount").textContent = `${postOrder.length} / 10 carousel images · drag cards to reorder or drop image tiles here`;

  if (postMode === "reel") {
    renderReelStage(videos, run);
  } else {
    renderPostStrip(images);
    renderPostGrid(images);
    renderMusicBox();
  }

  updateBatchControls();
  renderPublishQueue();
  renderPublishedHistory(run);
  updateCaptionCount();
  renderIg();
}

function renderReelStage(videos, run = runs.find((item) => item.id === postRunId)) {
  const playerWrap = $("reelPlayerWrap");
  playerWrap.textContent = "";
  const active = videos.find((v) => v.name === postReel) ?? videos[0] ?? null;
  postReel = active?.name ?? null;
  const withCacheBust = (url) => {
    if (!url || !run?.reelCtaOverlayUpdatedAt) return url;
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}v=${encodeURIComponent(String(run.reelCtaOverlayUpdatedAt))}`;
  };
  const overlayMap = run?.reelCtaOverlayFiles && typeof run.reelCtaOverlayFiles === "object" ? run.reelCtaOverlayFiles : {};
  const activeOverlayText =
    (active && overlayMap[active.name]) || (run?.reelCtaOverlayApplied && Object.keys(overlayMap).length === 0 ? run.reelCtaOverlayText : "") || "";

  if (active) {
    const video = document.createElement("video");
    video.src = withCacheBust(active.url);
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    playerWrap.appendChild(video);
  } else {
    const empty = document.createElement("div");
    empty.className = "muted small";
    empty.textContent = "No reels generated for this listing yet.";
    playerWrap.appendChild(empty);
  }

  const overlayInput = $("postReelOverlayText");
  if (overlayInput && document.activeElement !== overlayInput && !overlayInput.dataset.dirty) {
    overlayInput.value = activeOverlayText || run?.reelCtaOverlayText || state?.reelCtaOverlayText || state?.defaultReelCtaOverlay || 'Comment "DM" for Link';
  }
  const overlayStatus = $("reelOverlayStatus");
  if (overlayStatus) {
    overlayStatus.textContent = activeOverlayText ? `Applied: ${activeOverlayText}` : "Not applied to this Reel yet";
    overlayStatus.style.color = activeOverlayText ? "var(--ok, #22c55e)" : "";
  }
  if ($("applyReelOverlayOneBtn")) $("applyReelOverlayOneBtn").disabled = !active;
  if ($("applyReelOverlayAllBtn")) $("applyReelOverlayAllBtn").disabled = videos.length === 0;
  if ($("removeReelOverlayBtn")) $("removeReelOverlayBtn").disabled = !active || !activeOverlayText;

  const picker = $("reelPicker");
  picker.textContent = "";
  videos.forEach((file, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `rcard${file.name === postReel ? " on" : ""}`;

    const thumb = document.createElement("div");
    thumb.className = "rthumb";
    thumb.appendChild(thumbEl({ ...file, url: withCacheBust(file.url) }));

    const meta = document.createElement("div");
    meta.className = "pmeta";
    const title = document.createElement("span");
    title.className = "pname";
    title.textContent = `Reel ${idx + 1} · ${file.name}`;
    const sub = document.createElement("span");
    sub.className = "pcount";
    const badgeText = overlayMap[file.name] || (run?.reelCtaOverlayApplied && Object.keys(overlayMap).length === 0 ? run.reelCtaOverlayText : "");
    sub.textContent = `${(file.size / (1024 * 1024)).toFixed(1)} MB · ${badgeText ? `CTA: ${badgeText}` : "No overlay"}`;
    meta.append(title, sub);

    btn.append(thumb, meta);
    btn.addEventListener("click", () => {
      postReel = file.name;
      if ($("postReelOverlayText")) delete $("postReelOverlayText").dataset.dirty;
      savePostDraft();
      renderComposer();
    });
    picker.appendChild(btn);
  });
}

async function applyPostReelOverlay({ scope = "one", remove = false } = {}) {
  const run = runs.find((item) => item.id === postRunId);
  if (!run) return;
  const text = $("postReelOverlayText")?.value?.trim() || "";
  if (!remove && !text) {
    alert("Enter overlay text first.");
    return;
  }
  const files = scope === "one" && postReel ? [postReel] : [];
  const note = $("reelOverlayNote");
  const btns = [$("applyReelOverlayOneBtn"), $("applyReelOverlayAllBtn"), $("removeReelOverlayBtn")].filter(Boolean);
  for (const b of btns) b.disabled = true;
  if (note) note.textContent = remove ? "Removing overlay…" : scope === "all" ? "Stamping overlay onto all Reels…" : "Stamping overlay onto Reel…";
  try {
    const res = await api("/api/runs/reel-overlay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: run.id, ...(files.length ? { files } : {}), text, remove }),
    });
    if ($("postReelOverlayText")) delete $("postReelOverlayText").dataset.dirty;
    await loadResults();
    renderComposer();
    if (note) {
      note.textContent = res.failed?.length
        ? `Updated ${res.stamped?.length ?? 0} reel(s), failed: ${res.failed.join(", ")}`
        : remove
          ? `Removed overlay from ${res.stamped?.length ?? 0} reel(s).`
          : `Overlay "${text}" applied to ${res.stamped?.length ?? 0} reel(s).`;
    }
  } catch (err) {
    if (note) note.textContent = `Overlay error: ${err.message}`;
    alert(`Could not update Reel overlay:\n\n${err.message}`);
  } finally {
    renderComposer();
  }
}

$("postReelOverlayText")?.addEventListener("input", () => {
  if ($("postReelOverlayText")) $("postReelOverlayText").dataset.dirty = "1";
});
$("applyReelOverlayOneBtn")?.addEventListener("click", () => void applyPostReelOverlay({ scope: "one" }));
$("applyReelOverlayAllBtn")?.addEventListener("click", () => void applyPostReelOverlay({ scope: "all" }));
$("removeReelOverlayBtn")?.addEventListener("click", () => void applyPostReelOverlay({ scope: "one", remove: true }));

function renderPublishedHistory(run) {
  const box = $("pubHistory");
  const list = run.published ?? [];
  box.textContent = "";
  box.hidden = list.length === 0;
  if (list.length === 0) return;

  const heading = document.createElement("h4");
  heading.textContent = list.some((e) => e.fbPostId || (e.platforms ?? []).includes("facebook")) ? "Published" : "Published to Instagram";
  box.appendChild(heading);

  for (const entry of list.slice(0, 5)) {
    const row = document.createElement("div");
    row.className = "pub-item";

    const badge = document.createElement("span");
    badge.className = "chip ok";
    badge.textContent = entry.mode === "reel" ? "Reel" : `Carousel (${entry.files?.length ?? 0})`;

    const platforms = Array.isArray(entry.platforms) && entry.platforms.length > 0 ? entry.platforms : ["instagram"];
    const info = document.createElement("span");
    info.className = "muted";
    const musicNote = entry.musicTitle ? ` · 🎵 ${entry.musicTitle}` : "";
    const targetParts = [];
    if (platforms.includes("instagram")) targetParts.push(`@${entry.username}`);
    if (platforms.includes("facebook")) targetParts.push(`FB:${entry.fbPageName || "Page"}`);
    if (entry.fbError && !entry.fbPostId) targetParts.push(`FB skipped: ${entry.fbError}`);
    info.textContent = `${targetParts.join(" + ") || `@${entry.username}`} · ${fmtTime(entry.publishedAt)}${musicNote}`;

    row.append(badge, info);
    const hasDistinctFb = Boolean(entry.fbPermalink && entry.fbPermalink !== entry.permalink);
    const igHref = platforms.includes("instagram") ? entry.permalink : null;
    if (igHref) {
      const link = document.createElement("a");
      link.href = igHref;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = hasDistinctFb ? "Open IG ↗" : "Open on Instagram ↗";
      row.appendChild(link);
    }
    if (entry.fbPermalink && (hasDistinctFb || !platforms.includes("instagram"))) {
      const fbLink = document.createElement("a");
      fbLink.href = entry.fbPermalink;
      fbLink.target = "_blank";
      fbLink.rel = "noreferrer";
      fbLink.textContent = "Open FB ↗";
      row.appendChild(fbLink);
    }
    if (entry.mode === "reel" && entry.mediaId && platforms.includes("instagram")) {
      const dmShortcut = document.createElement("button");
      dmShortcut.type = "button";
      dmShortcut.className = "btn link small";
      dmShortcut.style.marginLeft = "auto";
      dmShortcut.textContent = "Auto-DM link →";
      dmShortcut.addEventListener("click", () => openAutoDm(entry.mediaId));
      row.appendChild(dmShortcut);
    }
    box.appendChild(row);
  }
}

function bindStripContainerDrop() {
  const wrap = $("postStrip");
  if (!wrap || wrap.dataset.dropBound === "1") return;
  wrap.dataset.dropBound = "1";

  wrap.addEventListener("dragover", (event) => {
    if (!dragPayload) return;
    event.preventDefault();
    wrap.classList.add("drop-active");
  });
  wrap.addEventListener("dragleave", (event) => {
    if (!wrap.contains(event.relatedTarget)) wrap.classList.remove("drop-active");
  });
  wrap.addEventListener("drop", (event) => {
    wrap.classList.remove("drop-active");
    if (!dragPayload) return;
    event.preventDefault();

    if (dragPayload.source === "grid") {
      const name = dragPayload.name;
      const existing = postOrder.indexOf(name);
      if (existing >= 0) {
        postOrder.splice(existing, 1);
        postOrder.push(name);
      } else if (postOrder.length >= 10) {
        $("pubNote").textContent = "An Instagram carousel holds 10 items — remove one first.";
        dragPayload = null;
        return;
      } else {
        postOrder.push(name);
      }
    } else if (dragPayload.source === "strip") {
      const [moved] = postOrder.splice(dragPayload.index, 1);
      if (moved) postOrder.push(moved);
    }

    dragPayload = null;
    savePostDraft();
    renderComposer();
  });
}

function movePostCard(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= postOrder.length) return;
  const [moved] = postOrder.splice(index, 1);
  postOrder.splice(target, 0, moved);
  savePostDraft();
  renderComposer();
}

function renderPostStrip(items) {
  bindStripContainerDrop();
  const wrap = $("postStrip");
  wrap.textContent = "";

  if (postOrder.length === 0) {
    const empty = document.createElement("div");
    empty.className = "strip-empty";
    empty.textContent = "Drag images here or click below to build this generation's Instagram Carousel.";
    wrap.appendChild(empty);
    return;
  }

  postOrder.forEach((name, index) => {
    const file = items.find((candidate) => candidate.name === name);
    if (!file) return;

    const card = document.createElement("div");
    card.className = "scard";
    card.draggable = true;
    card.title = "Drag to reorder";
    card.append(thumbEl(file));

    const num = document.createElement("span");
    num.className = "num";
    num.textContent = String(index + 1);

    const remove = document.createElement("button");
    remove.className = "rm";
    remove.type = "button";
    remove.textContent = "✕";
    remove.title = "Remove";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      togglePost(name);
    });

    card.append(num, remove);

    if (index > 0) {
      const left = document.createElement("button");
      left.className = "mv left";
      left.type = "button";
      left.textContent = "◀";
      left.title = "Move earlier";
      left.addEventListener("click", (e) => {
        e.stopPropagation();
        movePostCard(index, -1);
      });
      card.appendChild(left);
    }
    if (index < postOrder.length - 1) {
      const right = document.createElement("button");
      right.className = "mv right";
      right.type = "button";
      right.textContent = "▶";
      right.title = "Move later";
      right.addEventListener("click", (e) => {
        e.stopPropagation();
        movePostCard(index, 1);
      });
      card.appendChild(right);
    }

    card.addEventListener("dragstart", (event) => {
      dragPayload = { source: "strip", index };
      event.dataTransfer?.setData("text/plain", name);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => {
      card.classList.remove("dragging");
      $("postStrip")?.classList.remove("drop-active");
      dragPayload = null;
    });
    card.addEventListener("dragover", (event) => {
      if (!dragPayload) return;
      event.preventDefault();
      card.classList.add("over");
    });
    card.addEventListener("dragleave", (event) => {
      if (!card.contains(event.relatedTarget)) card.classList.remove("over");
    });
    card.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
      card.classList.remove("over");
      $("postStrip")?.classList.remove("drop-active");
      if (!dragPayload) return;

      if (dragPayload.source === "strip") {
        if (dragPayload.index === index) return;
        const [moved] = postOrder.splice(dragPayload.index, 1);
        postOrder.splice(index, 0, moved);
      } else if (dragPayload.source === "grid") {
        const droppedName = dragPayload.name;
        const existing = postOrder.indexOf(droppedName);
        if (existing >= 0) {
          postOrder.splice(existing, 1);
          postOrder.splice(index, 0, droppedName);
        } else if (postOrder.length >= 10) {
          $("pubNote").textContent = "An Instagram carousel holds 10 items — remove one first.";
          dragPayload = null;
          return;
        } else {
          postOrder.splice(index, 0, droppedName);
        }
      }

      dragPayload = null;
      savePostDraft();
      renderComposer();
    });

    wrap.appendChild(card);
  });
}

function renderPostGrid(items) {
  const grid = $("postGrid");
  grid.textContent = "";

  for (const file of items) {
    const index = postOrder.indexOf(file.name);
    const on = index >= 0;

    const tile = document.createElement("button");
    tile.type = "button";
    tile.draggable = true;
    tile.className = `tile${on ? " on" : ""}${file.kind === "video" ? " video" : ""}`;
    tile.title = on ? "Click to remove, or drag into carousel strip" : "Click or drag into carousel strip";
    tile.append(thumbEl(file));
    appendTileSourceBadge(tile, file);

    const check = document.createElement("span");
    check.className = "check";
    check.textContent = "✓";
    tile.appendChild(check);

    if (on) {
      const order = document.createElement("span");
      order.className = "order";
      order.textContent = String(index + 1);
      tile.appendChild(order);
    }

    const peek = document.createElement("span");
    peek.className = "peek";
    peek.textContent = file.kind === "video" ? "▶" : "⤢";
    peek.title = "Preview";
    peek.addEventListener("click", (event) => {
      event.stopPropagation();
      openLightbox(file);
    });
    tile.appendChild(peek);

    const del = document.createElement("span");
    del.className = "del-tile";
    del.textContent = "✕";
    del.title = "Delete image";
    del.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteMediaFile(postRunId, file.name);
    });
    tile.appendChild(del);

    tile.addEventListener("dragstart", (event) => {
      dragPayload = { source: "grid", name: file.name };
      event.dataTransfer?.setData("text/plain", file.name);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "copyMove";
    });
    tile.addEventListener("dragend", () => {
      $("postStrip")?.classList.remove("drop-active");
      dragPayload = null;
    });

    tile.addEventListener("click", () => togglePost(file.name));
    grid.appendChild(tile);
  }
}

$("tabCarousel").addEventListener("click", () => {
  if (postMode === "carousel") return;
  savePostDraft();
  postMode = "carousel";
  renderComposer();
});

$("tabReel").addEventListener("click", () => {
  if (postMode === "reel") return;
  savePostDraft();
  postMode = "reel";
  renderComposer();
});

$("btnAllImages").addEventListener("click", () => {
  const run = runs.find((item) => item.id === postRunId);
  if (!run) return;
  postOrder = carouselFilesOf(run)
    .slice(0, 10)
    .map((f) => f.name);
  savePostDraft();
  renderComposer();
});

$("btnClearCarousel").addEventListener("click", () => {
  postOrder = [];
  savePostDraft();
  renderComposer();
});

$("postUploadBtn")?.addEventListener("click", () => $("postUploadInput")?.click());
$("postUploadInput")?.addEventListener("change", async (event) => {
  const run = runs.find((item) => item.id === postRunId);
  if (!run) return;
  try {
    await uploadMediaFiles(event.target.files, {
      runId: run.id,
      asin: runAsinKey(run),
      target: postMode,
      noteEl: $("pubNote"),
    });
  } catch (err) {
    $("pubNote").textContent = err.message;
  } finally {
    event.target.value = "";
  }
});

function togglePost(name) {
  const at = postOrder.indexOf(name);
  if (at >= 0) {
    postOrder.splice(at, 1);
  } else if (postOrder.length >= 10) {
    $("pubNote").textContent = "An Instagram carousel holds 10 items — remove one first.";
    return;
  } else {
    postOrder.push(name);
  }
  savePostDraft();
  renderComposer();
}

function updateCaptionCount() {
  $("capCount").textContent = `${$("caption").value.length} / 2200`;
  updatePublishButton();
}

$("caption").addEventListener("input", () => {
  savePostDraft();
  updateCaptionCount();
});

$("asinScrapeInput").addEventListener("input", () => {
  const run = runs.find((item) => item.id === postRunId);
  const typed = extractAsin($("asinScrapeInput").value) || $("asinScrapeInput").value.trim().toUpperCase();
  const matched = /^[A-Z0-9]{10}$/.test(typed) ? scrapes.find((s) => s.asin === typed) : null;
  if (matched?.summary?.title && !$("productName").value.trim()) {
    $("productName").value = matched.summary.title;
  }
  renderPostAsinCard(run);
});

$("asinFetchBtn").addEventListener("click", async () => {
  const run = runs.find((item) => item.id === postRunId);
  const asin =
    extractAsin($("asinScrapeInput").value) ||
    extractAsin(run?.asin) ||
    extractAsin(run?.item) ||
    ($("asinScrapeInput").value.trim() || run?.item || "").toUpperCase();
  const note = $("asinScrapeNote");
  if (!/^[A-Z0-9]{10}$/.test(asin)) {
    note.hidden = false;
    note.textContent = "Enter a valid 10-character Amazon ASIN.";
    $("asinScrapeInput").focus();
    return;
  }
  if (scraping) {
    note.hidden = false;
    note.textContent = "Another Apify scrape is already in progress…";
    return;
  }

  scraping = true;
  $("asinScrapeInput").value = asin;
  const alreadyCached = scrapes.some((s) => s.asin === asin);
  const btn = $("asinFetchBtn");
  btn.disabled = true;
  btn.textContent = "Fetching…";
  if ($("scrapeGo")) $("scrapeGo").disabled = true;
  note.hidden = false;
  note.textContent = alreadyCached ? `Refreshing ${asin} from Amazon via Apify…` : `Starting Apify scraper for ${asin}…`;

  try {
    const record = await api("/api/scrape", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asin, refresh: alreadyCached }),
    });
    upsertScrapeRecord(record);
    if (record.summary?.title) $("productName").value = record.summary.title;
    renderPostAsinCard(run);
    if (view === "scrape") renderScrapes();
    note.textContent = record.cached
      ? `Using saved ASIN cache for ${record.asin} — reused automatically for all captions.`
      : `Scraped & cached ${record.asin}${record.summary?.title ? " — ready for AI captions & CTA without re-scraping." : "."}`;
  } catch (err) {
    note.textContent = err.message;
  } finally {
    scraping = false;
    btn.disabled = false;
    if ($("scrapeGo")) $("scrapeGo").disabled = false;
    renderPostAsinCard(run);
  }
});

$("aiCaption").addEventListener("click", async () => {
  const run = runs.find((item) => item.id === postRunId);
  if (!run) return;

  const targetAsin =
    extractAsin($("asinScrapeInput").value) ||
    extractAsin(run.asin) ||
    extractAsin(run.item) ||
    runAsinKey(run);
  const useApify = $("useApifyCaption").checked;
  const hasCached = targetAsin ? scrapes.some((s) => s.asin === targetAsin) : false;

  const button = $("aiCaption");
  button.disabled = true;
  $("pubNote").textContent =
    hasCached
      ? `Writing ${postMode === "reel" ? "Reel" : "Carousel"} caption (using cached ASIN info)…`
      : useApify && /^[A-Z0-9]{10}$/.test(targetAsin)
        ? `Scraping ${targetAsin} once via Apify & writing ${postMode === "reel" ? "Reel" : "Carousel"} caption…`
        : `Writing ${postMode === "reel" ? "Reel" : "Carousel"} caption…`;
  try {
    const result = await api("/api/caption", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        asin: targetAsin,
        runId: run.id,
        product: $("productName").value.trim(),
        count: postMode === "reel" ? 1 : Math.max(1, postOrder.length),
        mode: postMode,
        useApify,
      }),
    });
    if (result.scrape) {
      upsertScrapeRecord(result.scrape);
      renderPostAsinCard(run);
      if (view === "scrape") renderScrapes();
    }
    $("caption").value = result.text || "";
    if (result.product && !$("productName").value.trim()) $("productName").value = result.product;
    savePostDraft();
    updateCaptionCount();
    const scrapeTag = result.usedScrape
      ? result.scrapeCached
        ? " (cached ASIN data — no re-scrape)"
        : " (scraped once via Apify & saved)"
      : "";
    $("pubNote").textContent =
      result.provider === "template"
        ? `AI keys unavailable — basic caption written${scrapeTag}.`
        : `${postMode === "reel" ? "Reel" : "Carousel"} caption + CTA written with ${result.provider === "gemini" ? "Gemini" : "Groq"}${scrapeTag}.`;
  } catch (err) {
    $("pubNote").textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

function updateBatchControls() {
  const selBtn = $("batchPublishSelBtn");
  const readyBtn = $("batchPublishReadyBtn");
  const selConc = $("pubConcurrencySel");
  if (selConc && publishQueueState.publishConcurrency) {
    selConc.value = String(publishQueueState.publishConcurrency);
  }
  if (selBtn) {
    selBtn.textContent = `Publish Selected (${batchSelectedAsins.size})`;
    selBtn.disabled = !ig.connected || batchSelectedAsins.size === 0;
  }
  if (readyBtn) {
    readyBtn.disabled = !ig.connected || historyGroups().length === 0;
  }
}

function renderPublishQueue() {
  const panel = $("pubQueuePanel");
  const list = $("pubQueueList");
  if (!panel || !list) return;
  const jobs = [...(publishQueueState.jobs ?? [])].reverse();
  panel.hidden = jobs.length === 0;
  if (jobs.length === 0) return;

  const activeCount = jobs.filter((j) => j.phase === "running" || j.phase === "queued").length;
  $("pubQueueTitle").textContent = activeCount > 0 ? `⚡ Publishing (${activeCount} active / queued)` : "Recent Parallel Publishes";
  $("pubQueueMeta").textContent = `${publishQueueState.publishConcurrency || 3} parallel workers`;

  list.textContent = "";
  for (const job of jobs.slice(0, 8)) {
    const row = document.createElement("div");
    row.className = "pub-qrow";
    const chip = document.createElement("span");
    chip.className = `chip ${job.phase === "done" ? "ok" : job.phase === "error" ? "warn" : ""}`;
    chip.textContent = job.phase === "running" ? "Live" : job.phase === "queued" ? "Queued" : job.phase === "done" ? "Posted ✓" : "Error";

    const title = document.createElement("strong");
    const mTag = job.musicTitle ? ` 🎵 ${job.musicTitle}` : "";
    title.textContent = `${job.asin} · ${job.effectiveMode === "reel" ? "Reel" : "Carousel"}${mTag}`;

    const stage = document.createElement("span");
    stage.className = "muted";
    stage.textContent = [job.stage || job.error || "", job.fbError && job.phase === "done" ? `FB: ${job.fbError}` : ""]
      .filter(Boolean)
      .join(" · ");

    row.append(chip, title, stage);
    const hasFbLink = Boolean(job.fbPermalink && job.fbPermalink !== job.permalink);
    const hasIg = !Array.isArray(job.platforms) || job.platforms.includes("instagram");
    if (job.permalink) {
      const a = document.createElement("a");
      a.href = job.permalink;
      a.target = "_blank";
      a.rel = "noreferrer";
      a.className = "btn link small";
      a.style.marginLeft = "auto";
      a.textContent = hasFbLink ? "Open IG ↗" : hasIg ? "Open post ↗" : "Open FB ↗";
      row.appendChild(a);
    }
    if (hasFbLink) {
      const fbA = document.createElement("a");
      fbA.href = job.fbPermalink;
      fbA.target = "_blank";
      fbA.rel = "noreferrer";
      fbA.className = "btn link small";
      if (!job.permalink) fbA.style.marginLeft = "auto";
      fbA.textContent = "Open FB ↗";
      row.appendChild(fbA);
    }
    list.appendChild(row);
  }
}

async function refreshPublishJobs() {
  try {
    publishQueueState = await api("/api/instagram/publish/jobs");
    renderPublishQueue();
    updateBatchControls();
    updatePublishButton();
  } catch {}
}

function previewMusicUrl(url) {
  const player = $("musicPreviewAudio");
  if (!player) return;
  if (!url) {
    player.pause();
    player.removeAttribute("src");
    player.hidden = true;
    return;
  }
  player.src = url;
  player.hidden = false;
  player.play().catch(() => {});
}

async function loadAudioPresets() {
  try {
    const res = await api("/api/audio/presets");
    musicData.ffmpegAvailable = res.ffmpegAvailable !== false;
    musicData.presets = Array.isArray(res.presets) ? res.presets : [];
    musicData.uploads = Array.isArray(res.uploads) ? res.uploads : [];
    if (view === "posts" && postMode === "carousel") renderMusicBox();
  } catch {}
}

async function searchIgMusic(query = "instrumental") {
  const list = $("musicIgList");
  if (list) {
    list.textContent = "Searching Instagram music catalog…";
  }
  try {
    const res = await api(`/api/audio/search?q=${encodeURIComponent(query)}`);
    musicData.igTracks = Array.isArray(res.tracks) ? res.tracks : [];
    musicData.igLoaded = true;
    musicData.igNote = res.note || "";
    renderMusicBox();
  } catch (err) {
    musicData.igNote = err.message;
    renderMusicBox();
  }
}

let activeMusicTab = "none";

function renderTrackList(container, items, isSelectedFn, onSelect, onDelete = null) {
  if (!container) return;
  container.textContent = "";
  if (items.length === 0) return;
  for (const item of items) {
    const row = document.createElement("div");
    row.className = `mtrack${isSelectedFn(item) ? " on" : ""}`;
    row.addEventListener("click", () => onSelect(item));

    const meta = document.createElement("div");
    meta.className = "mtrack-meta";
    const t = document.createElement("span");
    t.className = "mtrack-title";
    t.textContent = item.title;
    const sub = document.createElement("span");
    sub.className = "mtrack-sub";
    sub.textContent = item.sub || "";
    meta.append(t, sub);
    row.appendChild(meta);

    if (item.previewUrl) {
      const pBtn = document.createElement("button");
      pBtn.type = "button";
      pBtn.className = "btn ghost small";
      pBtn.textContent = "▶ Preview";
      pBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        previewMusicUrl(item.previewUrl);
      });
      row.appendChild(pBtn);
    }
    if (typeof onDelete === "function") {
      const dBtn = document.createElement("button");
      dBtn.type = "button";
      dBtn.className = "btn ghost small danger";
      dBtn.textContent = "✕";
      dBtn.title = "Delete uploaded track";
      dBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        onDelete(item);
      });
      row.appendChild(dBtn);
    }
    container.appendChild(row);
  }
}

function renderMusicBox() {
  if (!$("musicBox")) return;
  const label = $("musicSelectedLabel");
  if (activeMusic.source === "none") {
    label.textContent = "None (silent photos)";
    if (activeMusicTab === "none") activeMusicTab = "none";
  } else {
    const modeNote = activeMusic.delivery === "slideshow_reel" ? "Slideshow Reel" : "Slide 1 Video";
    label.textContent = `${activeMusic.title || activeMusic.presetId || activeMusic.uploadName || "Track"} · ${modeNote}`;
    if (activeMusicTab === "none") activeMusicTab = activeMusic.source;
  }

  for (const [id, key] of [
    ["musicTabNone", "none"],
    ["musicTabIg", "ig"],
    ["musicTabPreset", "preset"],
    ["musicTabUpload", "upload"],
  ]) {
    $(id)?.classList.toggle("on", activeMusicTab === key);
  }

  $("musicControls").hidden = activeMusicTab === "none";
  $("musicIgPane").hidden = activeMusicTab !== "ig";
  $("musicPresetPane").hidden = activeMusicTab !== "preset";
  $("musicUploadPane").hidden = activeMusicTab !== "upload";

  if ($("musicDeliverySel")) {
    $("musicDeliverySel").value = activeMusic.delivery || "carousel_slide1";
  }
  if ($("musicApiHint") && !musicData.ffmpegAvailable) {
    $("musicApiHint").textContent = "FFmpeg was not detected on PATH — install ffmpeg to render instrumental audio onto slides.";
  }

  if (activeMusicTab === "ig") {
    if (!musicData.igLoaded && ig.connected) {
      void searchIgMusic($("musicSearchInput")?.value.trim() || "instrumental");
    } else if (musicData.igTracks.length === 0) {
      $("musicIgList").textContent = musicData.igNote || "No Instagram music tracks found — try searching 'piano', 'lofi', or switch to Built-in Instrumentals.";
    } else {
      renderTrackList(
        $("musicIgList"),
        musicData.igTracks.map((t) => ({
          id: t.audioId,
          title: t.title,
          sub: `${t.artist || "Instagram Audio"}${t.durationMs ? ` · ${Math.round(t.durationMs / 1000)}s` : ""}`,
          previewUrl: t.downloadUrl,
          raw: t,
        })),
        (item) => activeMusic.source === "ig" && activeMusic.audioId === item.id,
        (item) => {
          activeMusic = {
            ...activeMusic,
            source: "ig",
            audioId: item.raw.audioId,
            presetId: null,
            uploadName: null,
            downloadUrl: item.raw.downloadUrl,
            title: item.raw.title,
            artist: item.raw.artist,
          };
          savePostDraft();
          renderMusicBox();
          updatePublishButton();
        },
      );
    }
  }

  if (activeMusicTab === "preset") {
    renderTrackList(
      $("musicPresetPane"),
      musicData.presets.map((p) => ({
        id: p.id,
        title: p.title,
        sub: `${p.mood} · ${p.durationSec}s`,
        previewUrl: p.url,
        raw: p,
      })),
      (item) => activeMusic.source === "preset" && activeMusic.presetId === item.id,
      (item) => {
        activeMusic = {
          ...activeMusic,
          source: "preset",
          presetId: item.raw.id,
          audioId: null,
          uploadName: null,
          downloadUrl: null,
          title: item.raw.title,
          artist: item.raw.artist,
        };
        savePostDraft();
        renderMusicBox();
        updatePublishButton();
      },
    );
  }

  if (activeMusicTab === "upload") {
    renderTrackList(
      $("musicUploadList"),
      musicData.uploads.map((u) => ({
        id: u.name,
        title: u.name,
        sub: `${(u.bytes / 1024).toFixed(0)} KB · Uploaded instrumental`,
        previewUrl: u.url,
        raw: u,
      })),
      (item) => activeMusic.source === "upload" && activeMusic.uploadName === item.id,
      (item) => {
        activeMusic = {
          ...activeMusic,
          source: "upload",
          uploadName: item.raw.name,
          presetId: null,
          audioId: null,
          downloadUrl: null,
          title: item.raw.name,
          artist: "Custom",
        };
        savePostDraft();
        renderMusicBox();
        updatePublishButton();
      },
      async (item) => {
        try {
          const res = await api("/api/audio/delete", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: item.raw.name }),
          });
          musicData.uploads = Array.isArray(res.uploads) ? res.uploads : [];
          if (activeMusic.source === "upload" && activeMusic.uploadName === item.raw.name) {
            activeMusic = defaultMusicState();
            savePostDraft();
            updatePublishButton();
          }
          renderMusicBox();
        } catch (err) {
          $("pubNote").textContent = err.message;
        }
      },
    );
  }
}

$("musicTabNone")?.addEventListener("click", () => {
  activeMusicTab = "none";
  activeMusic = defaultMusicState();
  previewMusicUrl(null);
  savePostDraft();
  renderMusicBox();
  updatePublishButton();
});
$("musicTabIg")?.addEventListener("click", () => {
  activeMusicTab = "ig";
  renderMusicBox();
});
$("musicTabPreset")?.addEventListener("click", () => {
  activeMusicTab = "preset";
  if (activeMusic.source === "none" && musicData.presets[0]) {
    activeMusic = { ...activeMusic, source: "preset", presetId: musicData.presets[0].id, title: musicData.presets[0].title, artist: musicData.presets[0].artist };
    savePostDraft();
    updatePublishButton();
  }
  renderMusicBox();
});
$("musicTabUpload")?.addEventListener("click", () => {
  activeMusicTab = "upload";
  renderMusicBox();
});
$("musicDeliverySel")?.addEventListener("change", () => {
  activeMusic.delivery = $("musicDeliverySel").value === "slideshow_reel" ? "slideshow_reel" : "carousel_slide1";
  savePostDraft();
  renderMusicBox();
  updatePublishButton();
});
$("musicSearchBtn")?.addEventListener("click", () => {
  void searchIgMusic($("musicSearchInput")?.value.trim() || "instrumental");
});
$("musicUploadInput")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $("musicUploadStatus").textContent = `Uploading ${file.name}…`;
  try {
    const buf = await file.arrayBuffer();
    const res = await api("/api/audio/upload", {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-filename": file.name },
      body: buf,
    });
    await loadAudioPresets();
    activeMusic = { ...activeMusic, source: "upload", uploadName: res.name, presetId: null, audioId: null, downloadUrl: null, title: res.name, artist: "Custom" };
    $("musicUploadStatus").textContent = `Ready: ${res.name}`;
    savePostDraft();
    renderMusicBox();
    updatePublishButton();
  } catch (err) {
    $("musicUploadStatus").textContent = err.message;
  }
});

$("pubConcurrencySel")?.addEventListener("change", async () => {
  try {
    const res = await api("/api/instagram/publish/concurrency", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ concurrency: Number($("pubConcurrencySel").value) || 3 }),
    });
    publishQueueState.publishConcurrency = res.publishConcurrency;
    renderPublishQueue();
  } catch (err) {
    $("batchStatusNote").textContent = err.message;
  }
});

async function triggerBatchPublish(asinsTarget) {
  const modeVal = $("batchModeSel")?.value || "both";
  const modes = modeVal === "both" ? ["carousel", "reel"] : [modeVal];
  const batchTargets = getSelectedTargets($("batchTargetsSel"));
  const groups = historyGroups();
  const chosenGroups =
    asinsTarget && asinsTarget.length > 0
      ? groups.filter((g) => asinsTarget.includes(g.item))
      : groups.filter((g) => {
          const pub = g.latest.published ?? [];
          return modes.some(
            (m) =>
              !pub.some((p) => {
                if (p.mode !== m) return false;
                const pTargets = Array.isArray(p.platforms) && p.platforms.length > 0 ? p.platforms : ["instagram"];
                return batchTargets.every((t) => pTargets.includes(t));
              }),
          );
        });
  const items = [];
  for (const g of chosenGroups) {
    const imgs = carouselFilesOf(g.latest).slice(0, 10).map((f) => f.name);
    const vids = reelFilesOf(g.latest);
    if (modes.includes("carousel") && imgs.length > 0) {
      items.push({
        runId: g.latest.id,
        asin: g.item,
        mode: "carousel",
        files: imgs,
        ...(activeMusic.source !== "none" ? { music: activeMusic } : {}),
      });
    }
    if (modes.includes("reel") && vids.length > 0) {
      items.push({
        runId: g.latest.id,
        asin: g.item,
        mode: "reel",
        files: [vids[0].name],
      });
    }
  }
  if (items.length === 0) {
    $("batchStatusNote").textContent = "No eligible ASIN posts to queue for selected modes.";
    return;
  }
  $("batchStatusNote").textContent = `Drafting AI captions & queueing ${items.length} job(s)…`;
  try {
    const res = await api("/api/instagram/publish/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items,
        concurrency: Number($("pubConcurrencySel")?.value) || 3,
        defaultPlatforms: batchTargets,
      }),
    });
    publishQueueState.jobs = res.allJobs ?? publishQueueState.jobs;
    renderPublishQueue();
    $("batchStatusNote").textContent = `Queued ${res.queuedCount} parallel post(s)${res.skipped?.length ? ` (${res.skipped.length} skipped)` : ""}.`;
  } catch (err) {
    $("batchStatusNote").textContent = err.message;
  }
}

$("batchPublishSelBtn")?.addEventListener("click", () => {
  void triggerBatchPublish([...batchSelectedAsins]);
});
$("batchPublishReadyBtn")?.addEventListener("click", () => {
  void triggerBatchPublish(null);
});
$("publishTargetsSel")?.addEventListener("change", () => {
  try {
    localStorage.setItem(PUBLISH_TARGETS_KEY, $("publishTargetsSel").value);
  } catch {}
  updatePublishButton();
});
$("batchTargetsSel")?.addEventListener("change", () => {
  try {
    localStorage.setItem(BATCH_TARGETS_KEY, $("batchTargetsSel").value);
  } catch {}
  updateBatchControls();
});

$("publish").addEventListener("click", async () => {
  const run = runs.find((item) => item.id === postRunId);
  const files = postMode === "reel" ? (postReel ? [postReel] : []) : postOrder;
  const key = currentPublishKey(run?.id, postMode);
  if (!run || !key || isJobPublishing(run.id, postMode) || files.length === 0) return;

  publishingKeys.add(key);
  updatePublishButton();
  $("pubNote").textContent = "Queued in parallel pool…";
  const musicPayload = postMode === "carousel" && activeMusic.source !== "none" ? activeMusic : null;
  const publishTargets = getSelectedTargets($("publishTargetsSel"));
  try {
    const result = await api("/api/instagram/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: run.id,
        mode: postMode,
        files,
        caption: $("caption").value,
        asin: run.item,
        platforms: publishTargets,
        ...(musicPayload ? { music: musicPayload } : {}),
      }),
    });
    if (postRunId === run.id) {
      const note = $("pubNote");
      const modeLabel = result.mode === "reel" ? "Reel" : "Carousel";
      const targets = Array.isArray(result.platforms) && result.platforms.length ? result.platforms : ["instagram"];
      const parts = [];
      if (targets.includes("instagram")) parts.push(`@${result.username}`);
      if (result.fbPostId) parts.push(`FB:${result.fbPageName || "Page"}`);
      note.textContent = `Posted ${modeLabel} to ${parts.join(" + ") || `@${result.username}`} ✓ `;
      const hasDistinctFb = Boolean(result.fbPermalink && result.fbPermalink !== result.permalink);
      if (result.permalink) {
        const link = document.createElement("a");
        link.href = result.permalink;
        link.target = "_blank";
        link.rel = "noreferrer";
        link.textContent = hasDistinctFb ? "Open IG" : "Open the post";
        note.appendChild(link);
      }
      if (hasDistinctFb) {
        if (result.permalink) note.append(" · ");
        const fbLink = document.createElement("a");
        fbLink.href = result.fbPermalink;
        fbLink.target = "_blank";
        fbLink.rel = "noreferrer";
        fbLink.textContent = "Open FB";
        note.appendChild(fbLink);
      }
      if (result.fbError && !result.fbPostId) {
        note.append(` (FB skipped: ${result.fbError})`);
      }
    }
    await loadResults();
  } catch (err) {
    if (postRunId === run.id) $("pubNote").textContent = err.message;
    if (/token|expired|session|oauth|\b190\b/i.test(err.message)) {
      await loadIg(true);
    }
  } finally {
    publishingKeys.delete(key);
    updatePublishButton();
  }
});

$("igToggle").addEventListener("click", () => {
  $("igForm").hidden = !$("igForm").hidden;
});

$("igCancel").addEventListener("click", () => {
  $("igForm").hidden = true;
});

$("igForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    ig = await api("/api/instagram/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: $("igToken").value.trim(),
        igUserId: $("igId").value.trim(),
        appId: $("igAppId")?.value.trim() || "",
        appSecret: $("igAppSecret")?.value.trim() || "",
      }),
    });
    $("igToken").value = "";
    if ($("igAppSecret")) $("igAppSecret").value = "";
    $("igForm").hidden = true;
    renderIg();
  } catch (err) {
    $("igErr").hidden = false;
    $("igErr").textContent = err.message;
  }
});

for (const button of document.querySelectorAll(".rbtn")) {
  button.addEventListener("click", () => {
    const target = button.dataset.goto;
    if (target === "start") goStart();
    else if (target === "chat") openChat();
    else if (target === "accounts") openAccounts();
    else if (target === "scrape") openScrape();
    else if (target === "posts") openPosts();
    else if (target === "autodm") openAutoDm();
    else if (target === "history") openHistory();
  });
}

$("homeChatLink")?.addEventListener("click", () => openChat());

// ------------------------------------------------------------------ pixii accounts pool

let pool = { rotateAfterNewGeneration: true, cursor: 0, total: 0, enabledCount: 0, readyCount: 0, activeAccountId: null, accounts: [] };

async function loadPool() {
  try {
    pool = await api("/api/accounts");
    if (state) state.accounts = pool;
  } catch (err) {
    console.error("Could not load accounts:", err.message);
  }
  renderStart();
  if (view === "accounts") renderAccounts();
}

function openAccounts() {
  dismissed = true;
  $("accError").hidden = true;
  show("accounts");
  renderAccounts();
  loadPool();
}

function setAccError(msg) {
  $("accError").hidden = !msg;
  $("accError").textContent = msg || "";
}

function renderAccounts() {
  const data = state?.accounts ?? pool;
  const list = data.accounts ?? [];
  const next = list.find((a) => a.isNext);
  const usedCount = list.filter((a) => a.status === "used").length;
  const unusedCount = list.filter((a) => a.enabled && a.status !== "used" && a.status !== "exhausted").length;
  $("accMeta").textContent = list.length
    ? `${list.length} account${list.length === 1 ? "" : "s"} · ${usedCount} used · ${unusedCount} unused · ${next ? `Next: ${next.label}` : "No unused accounts"}`
    : "Using single .browser-profile";
  $("accAutoRotate").checked = data.rotateAfterNewGeneration !== false;
  $("accRotateBtn").disabled = unusedCount < 2;
  if ($("accDeleteUsedBtn")) {
    $("accDeleteUsedBtn").hidden = usedCount === 0;
    $("accDeleteUsedBtn").textContent = `🗑 Remove used (${usedCount})`;
  }
  $("accCloseBrowser").hidden = !state?.browser?.open;

  const box = $("accList");
  box.textContent = "";

  if (list.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent =
      "No accounts in the pool yet. Add Pixii accounts above (or click “Import current profile”) — Content Studio will automatically mark each account Used after one generation and switch to the next.";
    box.appendChild(empty);
    return;
  }

  for (const acc of list) {
    const isUsed = acc.status === "used";
    const card = document.createElement("div");
    card.className = `acc-card${acc.isNext ? " next" : ""}${acc.enabled && !isUsed ? "" : " off"}`;

    const info = document.createElement("div");
    info.className = "acc-info";

    const title = document.createElement("div");
    title.className = "acc-title";
    const name = document.createElement("span");
    name.textContent = acc.label;
    title.appendChild(name);

    if (acc.isNext) {
      const badge = document.createElement("span");
      badge.className = "chip accent";
      badge.textContent = "Next up";
      title.appendChild(badge);
    }

    const sessChip = document.createElement("span");
    if (!acc.enabled) {
      sessChip.className = "chip";
      sessChip.textContent = "Disabled";
    } else if (isUsed) {
      sessChip.className = "chip used";
      sessChip.textContent = "Used";
    } else if (acc.status === "exhausted") {
      sessChip.className = "chip warn";
      sessChip.textContent = "Exhausted";
    } else if (acc.sessionExists) {
      sessChip.className = "chip ok";
      sessChip.textContent = "Session saved";
    } else {
      sessChip.className = "chip warn";
      sessChip.textContent = "Needs sign-in";
    }
    title.appendChild(sessChip);

    const meta = document.createElement("div");
    meta.className = "acc-meta";
    meta.textContent = [
      acc.email || acc.profileDir,
      `${acc.generations} generation${acc.generations === 1 ? "" : "s"}`,
      acc.lastUsedAt ? `Used ${fmtTime(acc.lastUsedAt)}` : "Never used",
      acc.hasPassword ? "Auto-login ready" : "",
      acc.lastError ? `Error: ${acc.lastError}` : "",
    ]
      .filter(Boolean)
      .join(" · ");

    info.append(title, meta);

    const actions = document.createElement("div");
    actions.className = "acc-actions";

    if (!acc.isNext && acc.enabled && !isUsed && acc.status !== "exhausted") {
      const useBtn = document.createElement("button");
      useBtn.type = "button";
      useBtn.className = "btn small";
      useBtn.textContent = "Use next";
      useBtn.addEventListener("click", async () => {
        setAccError("");
        try {
          pool = await api("/api/accounts/rotate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: acc.id }),
          });
          if (state) state.accounts = pool;
          renderAccounts();
          renderStart();
        } catch (err) {
          setAccError(err.message);
        }
      });
      actions.appendChild(useBtn);
    }

    if (acc.enabled) {
      const usedBtn = document.createElement("button");
      usedBtn.type = "button";
      usedBtn.className = "btn ghost small acc-used-btn";
      const resetMode = isUsed || acc.status === "exhausted";
      usedBtn.textContent = resetMode ? "Mark unused" : "Mark used";
      usedBtn.addEventListener("click", async () => {
        setAccError("");
        try {
          pool = await api("/api/accounts/update", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              id: acc.id,
              status: resetMode ? (acc.sessionExists ? "ready" : "needs_login") : "used",
              lastError: null,
            }),
          });
          if (state) state.accounts = pool;
          renderAccounts();
          renderStart();
        } catch (err) {
          setAccError(err.message);
        }
      });
      actions.appendChild(usedBtn);
    }

    const signBtn = document.createElement("button");
    signBtn.type = "button";
    signBtn.className = "btn small";
    signBtn.textContent = acc.hasPassword && !acc.sessionExists ? "Auto sign-in" : "Open browser";
    signBtn.addEventListener("click", async () => {
      setAccError("");
      signBtn.disabled = true;
      try {
        state = await api("/api/accounts/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: acc.id, autoLogin: acc.hasPassword }),
        });
        renderState();
        if (state?.loginError) setAccError(state.loginError);
      } catch (err) {
        setAccError(err.message);
      } finally {
        signBtn.disabled = false;
      }
    });
    actions.appendChild(signBtn);

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "btn ghost small";
    toggleBtn.textContent = acc.enabled ? "Disable" : "Enable";
    toggleBtn.addEventListener("click", async () => {
      setAccError("");
      try {
        pool = await api("/api/accounts/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: acc.id, enabled: !acc.enabled, ...(acc.status === "exhausted" && !acc.enabled ? { status: "ready" } : {}) }),
        });
        if (state) state.accounts = pool;
        renderAccounts();
        renderStart();
      } catch (err) {
        setAccError(err.message);
      }
    });
    actions.appendChild(toggleBtn);

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn ghost small acc-edit-btn";
    editBtn.textContent = "✎ Edit";

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn ghost small danger";
    delBtn.textContent = "Remove";
    delBtn.addEventListener("click", async () => {
      setAccError("");
      try {
        pool = await api("/api/accounts/delete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: acc.id }),
        });
        if (state) state.accounts = pool;
        renderAccounts();
        renderStart();
      } catch (err) {
        setAccError(err.message);
      }
    });
    actions.append(editBtn, delBtn);

    const editForm = document.createElement("form");
    editForm.className = "crud-form acc-edit-form";
    editForm.hidden = true;
    const rowInputs = document.createElement("div");
    rowInputs.className = "crud-row";
    const lblIn = document.createElement("input");
    lblIn.type = "text";
    lblIn.placeholder = "Label";
    lblIn.value = acc.label || "";
    const emailIn = document.createElement("input");
    emailIn.type = "text";
    emailIn.placeholder = "Email";
    emailIn.value = acc.email || "";
    const passIn = document.createElement("input");
    passIn.type = "password";
    passIn.placeholder = "New password (leave blank to keep)";
    rowInputs.append(lblIn, emailIn, passIn);

    const editBtns = document.createElement("div");
    editBtns.className = "dm-row";
    const saveAccBtn = document.createElement("button");
    saveAccBtn.type = "submit";
    saveAccBtn.className = "btn primary small";
    saveAccBtn.textContent = "Save account";
    const cancelAccBtn = document.createElement("button");
    cancelAccBtn.type = "button";
    cancelAccBtn.className = "btn ghost small";
    cancelAccBtn.textContent = "Cancel";
    cancelAccBtn.addEventListener("click", () => {
      editForm.hidden = true;
    });
    editBtns.append(saveAccBtn, cancelAccBtn);
    editForm.append(rowInputs, editBtns);

    editBtn.addEventListener("click", () => {
      editForm.hidden = !editForm.hidden;
    });
    editForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      setAccError("");
      try {
        pool = await api("/api/accounts/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: acc.id,
            label: lblIn.value.trim(),
            email: emailIn.value.trim(),
            ...(passIn.value.trim() ? { password: passIn.value.trim() } : {}),
          }),
        });
        if (state) state.accounts = pool;
        renderAccounts();
        renderStart();
      } catch (err) {
        setAccError(err.message);
      }
    });

    card.append(info, actions, editForm);
    box.appendChild(card);
  }
}

$("accAutoRotate").addEventListener("change", async () => {
  setAccError("");
  try {
    pool = await api("/api/accounts/toggle-rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: $("accAutoRotate").checked }),
    });
    if (state) state.accounts = pool;
    renderAccounts();
  } catch (err) {
    setAccError(err.message);
  }
});

$("accImportDefault").addEventListener("click", async () => {
  setAccError("");
  try {
    pool = await api("/api/accounts/import-default", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    if (state) state.accounts = pool;
    renderAccounts();
    renderStart();
  } catch (err) {
    setAccError(err.message);
  }
});

$("accRotateBtn").addEventListener("click", async () => {
  setAccError("");
  try {
    pool = await api("/api/accounts/rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    if (state) state.accounts = pool;
    renderAccounts();
    renderStart();
  } catch (err) {
    setAccError(err.message);
  }
});

$("accDeleteUsedBtn")?.addEventListener("click", async () => {
  setAccError("");
  try {
    pool = await api("/api/accounts/delete-used", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deleteProfile: true }),
    });
    if (state) state.accounts = pool;
    renderAccounts();
    renderStart();
  } catch (err) {
    setAccError(err.message);
  }
});

$("accCloseBrowser").addEventListener("click", async () => {
  try {
    state = await api("/api/browser/close", { method: "POST" });
    renderState();
    loadPool();
  } catch (err) {
    setAccError(err.message);
  }
});

$("accAddForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  setAccError("");
  const label = $("accLabel").value.trim();
  const email = $("accEmail").value.trim();
  const password = $("accPass").value.trim();
  if (!email && !label) {
    $("accEmail").focus();
    return;
  }
  try {
    pool = await api("/api/accounts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label, email, password }),
    });
    $("accLabel").value = "";
    $("accEmail").value = "";
    $("accPass").value = "";
    if (state) state.accounts = pool;
    renderAccounts();
    renderStart();
  } catch (err) {
    setAccError(err.message);
  }
});

$("accBulkBtn").addEventListener("click", async () => {
  setAccError("");
  const bulk = $("accBulkText").value.trim();
  if (!bulk) return;
  try {
    pool = await api("/api/accounts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bulk }),
    });
    $("accBulkText").value = "";
    if (state) state.accounts = pool;
    renderAccounts();
    renderStart();
  } catch (err) {
    setAccError(err.message);
  }
});

// ------------------------------------------------------------------ amazon scrapping studio

let scrapes = [];
let scrapeAsinOpen = null;
let scraping = false;

async function loadScrapes() {
  try {
    scrapes = await api("/api/scrapes");
  } catch (err) {
    console.error("Could not load scrapes:", err.message);
    scrapes = [];
  }
  if (view === "scrape") renderScrapes();
  if (view === "history") renderHistory();
  if (view === "posts") renderPostAsinCard(runs.find((item) => item.id === postRunId) ?? null);
}

function openScrape() {
  dismissed = true;
  show("scrape");
  renderScrapes();
  loadScrapes();
}

function renderScrapes() {
  $("scrapeMeta").textContent = scrapes.length ? `${scrapes.length} product${scrapes.length === 1 ? "" : "s"}` : "";
  if ($("scrapeClearAllBtn")) $("scrapeClearAllBtn").hidden = scrapes.length === 0;

  const list = $("scrapeList");
  list.textContent = "";

  if (scrapes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "Nothing scraped yet.";
    list.appendChild(empty);
    renderScrapeDetail(null);
    return;
  }

  if (!scrapes.some((record) => record.asin === scrapeAsinOpen)) scrapeAsinOpen = scrapes[0].asin;

  for (const record of scrapes) {
    const summary = record.summary ?? {};
    const row = document.createElement("button");
    row.type = "button";
    row.className = `pitem${record.asin === scrapeAsinOpen ? " on" : ""}`;

    const thumb = document.createElement("div");
    thumb.className = "pthumb";
    if (summary.thumbnail) {
      const img = document.createElement("img");
      img.src = summary.thumbnail;
      img.alt = record.asin;
      img.referrerPolicy = "no-referrer";
      thumb.appendChild(img);
    }

    const meta = document.createElement("div");
    meta.className = "pmeta";
    const name = document.createElement("span");
    name.className = "pname";
    name.textContent = record.asin;
    const count = document.createElement("span");
    count.className = "pcount";
    count.textContent = [
      summary.price != null ? `${summary.currency ?? ""}${summary.price}` : "",
      summary.brand || "",
    ]
      .filter(Boolean)
      .join(" · ");
    meta.append(name, count);

    row.append(thumb, meta);
    row.addEventListener("click", () => {
      scrapeAsinOpen = record.asin;
      renderScrapes();
    });
    list.appendChild(row);
  }

  renderScrapeDetail(scrapes.find((record) => record.asin === scrapeAsinOpen) ?? null);
}

function sdSection(title, body) {
  const section = document.createElement("div");
  section.className = "sd-section";
  const heading = document.createElement("h4");
  heading.textContent = title;
  section.append(heading, body);
  return section;
}

function renderScrapeDetail(record) {
  const box = $("scrapeDetail");
  box.textContent = "";

  if (!record) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = scrapes.length
      ? "Pick a product on the left."
      : "Paste an ASIN above to pull its live Amazon data — title, price, bullets, description, attributes and images.";
    box.appendChild(empty);
    return;
  }

  const summary = record.summary ?? {};
  const item = record.item ?? {};

  const head = document.createElement("div");
  head.className = "sd-head";

  const cover = document.createElement("div");
  cover.className = "sd-cover";
  if (summary.thumbnail) {
    const img = document.createElement("img");
    img.src = summary.thumbnail;
    img.alt = summary.asin || record.asin;
    img.referrerPolicy = "no-referrer";
    cover.appendChild(img);
  }

  const info = document.createElement("div");
  info.className = "sd-info";

  const title = document.createElement("div");
  title.className = "sd-title";
  title.textContent = summary.title || record.asin;

  const price = document.createElement("div");
  price.className = "sd-price";
  const current = document.createElement("b");
  current.textContent = summary.price != null ? `${summary.currency ?? ""}${summary.price}` : "—";
  price.appendChild(current);
  if (summary.listPrice && summary.price && summary.listPrice > summary.price) {
    const was = document.createElement("s");
    was.textContent = `${summary.currency ?? ""}${summary.listPrice}`;
    const off = document.createElement("span");
    off.className = "muted small";
    off.textContent = `${Math.round((1 - summary.price / summary.listPrice) * 100)}% off`;
    price.append(was, off);
  }

  const tags = document.createElement("div");
  tags.className = "sd-tags";
  const chips = [
    summary.brand ? `Brand · ${summary.brand}` : "",
    summary.stockText || (summary.inStock ? "In stock" : ""),
    summary.stars ? `★ ${summary.stars}` : "",
    summary.reviews ? `${summary.reviews} reviews` : "",
    summary.seller ? `Seller · ${summary.seller}` : "",
    summary.imageCount ? `${summary.imageCount} images` : "",
  ].filter(Boolean);
  for (const text of chips) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = text;
    tags.appendChild(chip);
  }

  const crumbs = document.createElement("div");
  crumbs.className = "muted small";
  crumbs.textContent = summary.category || "";

  info.append(title, price, tags, crumbs);
  head.append(cover, info);
  box.appendChild(head);

  const images = Array.isArray(item.highResolutionImages) ? item.highResolutionImages.slice(0, 12) : [];
  if (images.length > 1) {
    const gallery = document.createElement("div");
    gallery.className = "sd-gallery";
    for (const src of images) {
      const img = document.createElement("img");
      img.src = src;
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      gallery.appendChild(img);
    }
    box.appendChild(gallery);
  }

  const actions = document.createElement("div");
  actions.className = "sd-actions";

  const use = document.createElement("button");
  use.type = "button";
  use.className = "btn primary";
  use.textContent = "Use in Studio";
  use.addEventListener("click", () => goStart(summary.asin || record.asin));

  const again = document.createElement("button");
  again.type = "button";
  again.className = "btn";
  again.textContent = "Re-scrape";
  again.addEventListener("click", () => runScrape(summary.asin || record.asin, true));

  const open = document.createElement("a");
  open.className = "btn ghost";
  open.href = summary.url || record.url;
  open.target = "_blank";
  open.rel = "noreferrer";
  open.textContent = "Open on Amazon";

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "btn sd-edit-btn";
  editBtn.textContent = "✎ Edit";
  editBtn.addEventListener("click", () => renderScrapeEditor(record));

  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "btn ghost danger sd-del-btn";
  delBtn.textContent = "🗑 Delete";
  delBtn.addEventListener("click", async () => {
    try {
      await api("/api/scrape/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ asin: record.asin }),
      });
      await loadScrapes();
      renderScrapes();
    } catch (err) {
      $("scrapeError").hidden = false;
      $("scrapeError").textContent = err.message;
    }
  });

  actions.append(use, again, open, editBtn, delBtn);
  box.appendChild(actions);

  const features = Array.isArray(item.features) ? item.features.filter((line) => typeof line === "string") : [];
  if (features.length) {
    const list = document.createElement("ul");
    list.className = "sd-features";
    for (const line of features.slice(0, 12)) {
      const li = document.createElement("li");
      li.textContent = line;
      list.appendChild(li);
    }
    box.appendChild(sdSection("Bullets", list));
  }

  const attributes = Array.isArray(item.attributes)
    ? item.attributes.filter((pair) => pair && pair.key && pair.value)
    : [];
  if (attributes.length) {
    const grid = document.createElement("div");
    grid.className = "sd-attrs";
    for (const pair of attributes.slice(0, 18)) {
      const row = document.createElement("div");
      const key = document.createElement("span");
      key.textContent = String(pair.key).slice(0, 48);
      const value = document.createElement("span");
      value.textContent = String(pair.value).slice(0, 90);
      row.append(key, value);
      grid.appendChild(row);
    }
    box.appendChild(sdSection("Attributes", grid));
  }

  if (typeof item.description === "string" && item.description.trim()) {
    const description = document.createElement("div");
    description.className = "sd-desc";
    description.textContent = item.description.trim();
    box.appendChild(sdSection("Description", description));
  }

  const raw = document.createElement("details");
  const rawLabel = document.createElement("summary");
  rawLabel.textContent = "Raw JSON";
  rawLabel.style.cursor = "pointer";
  rawLabel.style.color = "var(--muted)";
  rawLabel.style.fontSize = "12.5px";
  const pre = document.createElement("pre");
  pre.className = "raw";
  pre.textContent = JSON.stringify(item, null, 2);
  raw.append(rawLabel, pre);
  box.appendChild(raw);
}

async function runScrape(asin, refresh) {
  if (scraping) return;
  scraping = true;
  $("scrapeError").hidden = true;
  $("scrapeStage").hidden = false;
  $("scrapeStageText").textContent = "Starting the Apify run…";
  $("scrapeGo").disabled = true;

  try {
    const record = await api("/api/scrape", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asin, refresh: refresh === true }),
    });
    scrapeAsinOpen = record.asin;
    await loadScrapes();
    renderScrapes();
    $("scrapeStageText").textContent = record.cached ? "Loaded the earlier scrape." : "Scraped and saved.";
    setTimeout(() => {
      if (view === "scrape") $("scrapeStage").hidden = true;
    }, 3_500);
  } catch (err) {
    $("scrapeError").hidden = false;
    $("scrapeError").textContent = err.message;
    $("scrapeStage").hidden = true;
  } finally {
    scraping = false;
    $("scrapeGo").disabled = false;
  }
}

$("scrapeForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const asin = $("scrapeAsin").value.trim().toUpperCase();
  if (!asin) {
    $("scrapeAsin").focus();
    return;
  }
  runScrape(asin, false);
});

function renderScrapeEditor(record = null) {
  const box = $("scrapeDetail");
  if (!box) return;
  box.textContent = "";
  const form = document.createElement("form");
  form.className = "crud-form sd-edit-form";

  const heading = document.createElement("h3");
  heading.textContent = record ? `Edit ${record.asin}` : "Add or edit Amazon product info";

  const row1 = document.createElement("div");
  row1.className = "crud-row";
  const asinIn = document.createElement("input");
  asinIn.type = "text";
  asinIn.placeholder = "ASIN (e.g. B0HS9XKTQT)";
  asinIn.value = record?.asin ?? extractAsin($("scrapeAsin").value) ?? "";
  if (record) asinIn.readOnly = true;

  const brandIn = document.createElement("input");
  brandIn.type = "text";
  brandIn.placeholder = "Brand";
  brandIn.value = record?.summary?.brand ?? "";

  const priceIn = document.createElement("input");
  priceIn.type = "text";
  priceIn.placeholder = "Price (e.g. 299)";
  priceIn.value = record?.summary?.price != null ? String(record.summary.price) : "";
  row1.append(asinIn, brandIn, priceIn);

  const titleIn = document.createElement("input");
  titleIn.type = "text";
  titleIn.placeholder = "Product title";
  titleIn.value = record?.summary?.title ?? "";

  const urlIn = document.createElement("input");
  urlIn.type = "text";
  urlIn.placeholder = "Amazon URL (optional)";
  urlIn.value = record?.summary?.url ?? record?.url ?? "";

  const featuresIn = document.createElement("textarea");
  featuresIn.placeholder = "Bullet points (one per line)";
  featuresIn.value = Array.isArray(record?.item?.features) ? record.item.features.join("\n") : "";

  const descIn = document.createElement("textarea");
  descIn.placeholder = "Product description";
  descIn.value = typeof record?.item?.description === "string" ? record.item.description : "";

  const rowBtns = document.createElement("div");
  rowBtns.className = "dm-row";
  const saveBtn = document.createElement("button");
  saveBtn.type = "submit";
  saveBtn.className = "btn primary small sd-save-btn";
  saveBtn.textContent = "Save product";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn ghost small";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => renderScrapes());
  rowBtns.append(saveBtn, cancelBtn);

  form.append(heading, row1, titleIn, urlIn, featuresIn, descIn, rowBtns);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    $("scrapeError").hidden = true;
    try {
      const saved = await api("/api/scrape/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          asin: asinIn.value.trim(),
          title: titleIn.value.trim(),
          brand: brandIn.value.trim() || null,
          price: priceIn.value.trim() === "" ? null : Number(priceIn.value.trim()),
          url: urlIn.value.trim() || undefined,
          features: featuresIn.value,
          description: descIn.value.trim(),
        }),
      });
      scrapeAsinOpen = saved.asin;
      await loadScrapes();
      renderScrapes();
    } catch (err) {
      $("scrapeError").hidden = false;
      $("scrapeError").textContent = err.message;
    }
  });
  box.appendChild(form);
}

$("scrapeManualBtn")?.addEventListener("click", () => renderScrapeEditor(null));
attachTwoStepConfirm($("scrapeClearAllBtn"), "Clear all", "Confirm clear all?", async () => {
  await api("/api/scrape/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ all: true }),
  });
  await loadScrapes();
  renderScrapes();
});

// ------------------------------------------------------------------ chatbot assistant

let chatState = { messages: [], busy: false, pipeline: null };

function openChat() {
  dismissed = true;
  $("chatError").hidden = true;
  show("chat");
  renderChat();
  loadChat();
  setTimeout(() => $("chatInput")?.focus(), 40);
}

async function loadChat() {
  try {
    chatState = await api("/api/chat");
  } catch (err) {
    console.error("Could not load chat:", err.message);
  }
  renderChat();
}

function appendFormattedChatText(container, text) {
  const regex = /(https:\/\/[^\s<>()]+|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  for (const match of text.matchAll(regex)) {
    const idx = match.index ?? 0;
    if (idx > last) container.appendChild(document.createTextNode(text.slice(last, idx)));
    const token = match[0];
    if (token.startsWith("https://")) {
      const a = document.createElement("a");
      a.href = token;
      a.target = "_blank";
      a.rel = "noreferrer";
      a.textContent = token;
      container.appendChild(a);
    } else {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      container.appendChild(strong);
    }
    last = idx + token.length;
  }
  if (last < text.length) container.appendChild(document.createTextNode(text.slice(last)));
}

function renderChat() {
  const meta = $("chatPipelineMeta");
  if (meta) {
    meta.textContent = chatState.pipeline
      ? `Running pipeline: ${chatState.pipeline.asin} (${chatState.pipeline.stage}) · ${(chatState.pipeline.publishModes || []).join(" + ")} → Instagram`
      : "Add mails · generate · share ASIN on Instagram";
  }

  const typing = $("chatTyping");
  if (typing) {
    const showTyping = Boolean(chatState.busy || chatState.pipeline);
    typing.hidden = !showTyping;
    $("chatTypingText").textContent = chatState.busy
      ? "Assistant is working…"
      : chatState.pipeline
        ? `Pipeline running for ${chatState.pipeline.asin} (${chatState.pipeline.stage}) — feel free to use Posts or History while this finishes.`
        : "";
  }
  if ($("chatSendBtn")) $("chatSendBtn").disabled = Boolean(chatState.busy);

  const feed = $("chatFeed");
  if (!feed) return;
  feed.textContent = "";

  const list = chatState.messages ?? [];
  if (list.length === 0) {
    const welcome = document.createElement("div");
    welcome.className = "chat-welcome";
    const h = document.createElement("strong");
    h.textContent = "Content Studio Assistant";
    const p = document.createElement("p");
    p.textContent = "Tell me what you want done in plain language — I can manage your Pixii account pool, generate assets, and post ASINs to Instagram.";
    const ex = document.createElement("div");
    ex.className = "chat-examples";
    ex.textContent =
      "• Add mails: paste email:password lines directly\n" +
      "• Generate: \"generate B0HS84CF1R\"\n" +
      "• Share to IG: \"post B0HS84CF1R carousel on Instagram\" or \"generate B0... and share carousel & reel on Instagram\"";
    welcome.append(h, p, ex);
    feed.appendChild(welcome);
    return;
  }

  for (const m of list) {
    const card = document.createElement("div");
    card.className = `cmsg ${m.role === "user" ? "user" : "bot"}`;
    const body = document.createElement("div");
    appendFormattedChatText(body, m.text || "");
    card.appendChild(body);

    if (Array.isArray(m.actions) && m.actions.length > 0) {
      const row = document.createElement("div");
      row.className = "cactions";
      for (const act of m.actions) {
        const badge = document.createElement("span");
        badge.className = `cact ${act.ok ? "ok" : "err"}`;
        badge.textContent = `${act.ok ? "✓" : "✕"} ${act.summary}`;
        row.appendChild(badge);
      }
      card.appendChild(row);
    }
    feed.appendChild(card);
  }
  feed.scrollTop = feed.scrollHeight;
}

async function sendChatText(rawText) {
  const message = String(rawText ?? "").trim();
  if (!message || chatState.busy) return;
  $("chatError").hidden = true;
  chatState = {
    ...chatState,
    busy: true,
    messages: [...(chatState.messages ?? []), { id: "pending", role: "user", text: message, createdAt: new Date().toISOString() }],
  };
  $("chatInput").value = "";
  renderChat();
  try {
    const res = await api("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message }),
    });
    chatState = { messages: res.messages ?? [], busy: false, pipeline: res.pipeline ?? null };
    renderChat();
  } catch (err) {
    chatState.busy = false;
    $("chatError").hidden = false;
    $("chatError").textContent = err.message;
    renderChat();
  }
}

$("chatForm")?.addEventListener("submit", (event) => {
  event.preventDefault();
  sendChatText($("chatInput").value);
});

$("chatInput")?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendChatText($("chatInput").value);
  }
});

$("chatResetBtn")?.addEventListener("click", async () => {
  $("chatError").hidden = true;
  try {
    const res = await api("/api/chat/reset", { method: "POST" });
    chatState = { messages: res.messages ?? [], busy: false, pipeline: res.pipeline ?? null };
    renderChat();
  } catch (err) {
    $("chatError").hidden = false;
    $("chatError").textContent = err.message;
  }
});

for (const btn of document.querySelectorAll("#chatStarters [data-chat-send], #chatStarters [data-chat-fill]")) {
  btn.addEventListener("click", () => {
    const toSend = btn.getAttribute("data-chat-send");
    const toFill = btn.getAttribute("data-chat-fill");
    if (toSend) {
      sendChatText(toSend);
    } else if (toFill) {
      $("chatInput").value = toFill;
      $("chatInput").focus();
    }
  });
}

// ------------------------------------------------------------------ published reels auto-dm

let autoDmData = { reels: [], state: { pollingEnabled: false, pollIntervalSec: 30, defaultLink: null, archivedMediaIds: [], rules: {}, logs: [], lastRunAt: null }, cloud: null, capabilities: null };
let autoDmFocusMediaId = null;
let dmShowArchived = false;

function openAutoDm(focusMediaId) {
  dismissed = true;
  if (focusMediaId) autoDmFocusMediaId = focusMediaId;
  $("dmError").hidden = true;
  $("dmNote").hidden = true;
  show("autodm");
  renderAutoDm();
  loadAutoDm(false);
}

async function loadAutoDm(refresh = false) {
  try {
    autoDmData = await api(`/api/autodm${refresh ? "?refresh=1" : ""}`);
  } catch (err) {
    $("dmError").hidden = false;
    $("dmError").textContent = err.message;
  }
  if (view === "autodm") renderAutoDm();
}

function setDmStatus(errMsg, okMsg) {
  $("dmError").hidden = !errMsg;
  $("dmError").textContent = errMsg || "";
  $("dmNote").hidden = !okMsg;
  $("dmNote").textContent = okMsg || "";
}

function renderAutoDm() {
  const reels = autoDmData.reels ?? [];
  const stateObj = autoDmData.state ?? { pollingEnabled: false, defaultLink: null, rules: {}, logs: [] };
  const cloud = autoDmData.cloud;
  const archivedReels = reels.filter((r) => r.archived);
  const unarchivedReels = reels.filter((r) => !r.archived);
  const visibleReels = dmShowArchived ? reels : unarchivedReels;
  const activeCount = reels.filter((r) => r.rule?.enabled).length;

  $("dmMeta").textContent = `${reels.length} published Reel${reels.length === 1 ? "" : "s"} · ${activeCount} Auto-DM rule${activeCount === 1 ? "" : "s"} active${archivedReels.length ? ` (${archivedReels.length} archived)` : ""}`;
  $("dmPollToggle").checked = Boolean(stateObj.pollingEnabled);

  const recentAllLogs = [...(stateObj.logs ?? []), ...(cloud?.logs ?? [])].sort((a, b) =>
    String(b.at || "").localeCompare(String(a.at || "")),
  );
  const latestLog = recentAllLogs[0] || null;
  const activeDmErr = cloud?.lastError || (latestLog && !latestLog.ok ? latestLog.error : "") || "";

  const cloudEl = $("dmCloudStatus");
  if (cloudEl) {
    if (cloud?.configured) {
      cloudEl.hidden = false;
      cloudEl.className = `chip ${cloud.ok && cloud.pollingEnabled && !activeDmErr ? "ok" : "warn"}`;
      const intervalMs = cloud.fastPoller?.intervalMs;
      const speedNote = cloud.fastPoller?.armed && intervalMs ? ` (~${Math.max(1, Math.round(intervalMs / 1000))}s)` : "";
      cloudEl.textContent = cloud.ok
        ? cloud.pollingEnabled
          ? activeDmErr
            ? `☁️ 24/7 Cloudflare ON${speedNote} · Action needed · ${cloud.activeRules}/${cloud.totalRules} rules`
            : `☁️ 24/7 Cloudflare ON${speedNote} · ${cloud.activeRules}/${cloud.totalRules} rules`
          : `☁️ Cloudflare Paused · ${cloud.activeRules}/${cloud.totalRules} rules`
        : `☁️ Cloudflare offline: ${cloud.lastError || "check worker"}`;
    } else {
      cloudEl.hidden = true;
    }
  }

  const lastActivityAt = cloud?.lastPollAt && (!stateObj.lastRunAt || cloud.lastPollAt > stateObj.lastRunAt)
    ? cloud.lastPollAt
    : stateObj.lastRunAt;
  $("dmLastRun").textContent = lastActivityAt ? `Last activity ${fmtTime(lastActivityAt)}` : "Ready (no recent comment activity)";

  const defLinkIn = $("dmDefaultLinkInput");
  if (defLinkIn && document.activeElement !== defLinkIn) {
    defLinkIn.value = stateObj.defaultLink || cloud?.defaultLink || "";
  }

  const banner = $("dmCapBanner");
  const caps = autoDmData.capabilities;
  if (activeDmErr) {
    banner.hidden = false;
    banner.className = "dm-banner";
    banner.textContent = `Auto-DM paused by Meta/Instagram error: ${activeDmErr}`;
  } else if (caps) {
    banner.hidden = false;
    banner.className = `dm-banner${caps.ready ? " ok" : ""}`;
    banner.textContent = caps.note;
  } else {
    banner.hidden = true;
  }

  const archBar = $("dmArchiveBar");
  if (archBar) {
    archBar.hidden = archivedReels.length === 0;
    if (archivedReels.length > 0) {
      $("dmArchiveSummary").textContent = `${archivedReels.length} older Reel${archivedReels.length === 1 ? "" : "s"} archived from view (24/7 Auto-DM rules stay active for them & any newly uploaded Reel)`;
      $("dmToggleArchivedBtn").textContent = dmShowArchived ? "Hide archived" : `Show archived (${archivedReels.length})`;
    }
  }

  const list = $("dmReelList");
  list.textContent = "";

  if (visibleReels.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = archivedReels.length > 0
      ? "Auto-DM page history is clear. Every newly uploaded Reel will appear here and auto-enable 24/7 replies automatically."
      : "No published Reels found yet. Upload a Reel on Instagram and 24/7 Auto-DM will auto-enable automatically.";
    list.appendChild(empty);
  } else {
    for (const reel of visibleReels) {
      const rule = reel.rule;
      const isFocused = autoDmFocusMediaId && autoDmFocusMediaId === reel.mediaId;
      const card = document.createElement("div");
      card.className = `dm-card${rule?.enabled ? " on" : ""}`;
      card.dataset.mediaId = reel.mediaId;
      if (isFocused) card.style.boxShadow = "0 0 0 2px var(--accent)";

      const thumb = document.createElement("div");
      thumb.className = "dm-thumb";
      if (reel.thumbnailUrl) {
        const img = document.createElement("img");
        img.src = reel.thumbnailUrl;
        img.alt = "";
        img.referrerPolicy = "no-referrer";
        thumb.appendChild(img);
      } else {
        thumb.textContent = "Reel";
      }

      const body = document.createElement("div");
      body.className = "dm-body";

      const head = document.createElement("div");
      head.className = "dm-head";
      const title = document.createElement("strong");
      title.textContent = reel.asin ? `${reel.asin} · Reel` : `Reel ${reel.mediaId.slice(-6)}`;
      head.appendChild(title);

      const chip = document.createElement("span");
      chip.className = `chip${rule?.enabled ? " ok" : ""}`;
      chip.textContent = rule?.enabled ? `Auto-DM ON (${rule.sentCount ?? 0} sent)` : rule ? "Saved (OFF)" : "Unmapped";
      head.appendChild(chip);

      if (reel.timestamp) {
        const ts = document.createElement("span");
        ts.className = "muted small";
        ts.textContent = fmtTime(reel.timestamp);
        head.appendChild(ts);
      }

      if (reel.permalink) {
        const a = document.createElement("a");
        a.href = reel.permalink;
        a.target = "_blank";
        a.rel = "noreferrer";
        a.className = "btn link small";
        a.style.marginLeft = "auto";
        a.textContent = "Open Reel ↗";
        head.appendChild(a);
      }

      const capLine = document.createElement("div");
      capLine.className = "dm-caption";
      capLine.textContent = (reel.caption || "").replace(/\s+/g, " ").trim() || reel.mediaId;

      const fields = document.createElement("div");
      fields.className = "dm-fields";

      const linkRow = document.createElement("div");
      linkRow.className = "dm-row";
      const linkInput = document.createElement("input");
      linkInput.type = "url";
      linkInput.className = "dm-link-input";
      linkInput.style.flex = "1";
      linkInput.placeholder = reel.suggestedLink ? `Default: ${reel.suggestedLink}` : "https://www.amazon.in/dp/...";
      linkInput.value = rule?.link || reel.suggestedLink || "";
      linkRow.appendChild(linkInput);

      if (reel.suggestedLink) {
        const fillBtn = document.createElement("button");
        fillBtn.type = "button";
        fillBtn.className = "btn ghost small";
        fillBtn.textContent = `Use ${reel.asin || "ASIN"} link`;
        fillBtn.hidden = linkInput.value.trim() === reel.suggestedLink;
        linkInput.addEventListener("input", () => {
          fillBtn.hidden = linkInput.value.trim() === reel.suggestedLink;
        });
        fillBtn.addEventListener("click", () => {
          linkInput.value = reel.suggestedLink;
          fillBtn.hidden = true;
          linkInput.focus();
        });
        linkRow.appendChild(fillBtn);
      }

      const brandHandle = (ig?.username || autoDmData.instagram?.username || "aurnecom").replace(/^@+/, "");
      const hasResolvedLink = Boolean(rule?.link || reel.suggestedLink || stateObj.defaultLink);
      const defVar1 = hasResolvedLink
        ? `Hi {name}, thanks for commenting! Grab yours directly here: {link}\n\nRegards,\n@${brandHandle}`
        : `Hi {name}, thanks for commenting! Reply here anytime and we'll help you with the product details.\n\nRegards,\n@${brandHandle}`;
      const defVar2 = hasResolvedLink
        ? `Hey {name}! Here's the direct product link to check details & price: {link}\n\nBest regards,\n@${brandHandle}`
        : `Hey {name}! Thanks for watching our Reel — let us know if you'd like the product details right here.\n\nBest regards,\n@${brandHandle}`;
      const savedVars = Array.isArray(rule?.variations) && rule.variations.length ? rule.variations : rule?.message ? [rule.message] : [];

      const varsGrid = document.createElement("div");
      varsGrid.className = "dm-vars";

      const makeVarBox = (label, cls, initialVal, placeholderText) => {
        const wrap = document.createElement("div");
        wrap.className = "dm-varbox";
        const top = document.createElement("div");
        top.className = "dm-varlabel";
        const lSpan = document.createElement("span");
        lSpan.textContent = label;
        const cSpan = document.createElement("span");
        cSpan.textContent = `${initialVal.length} chars`;
        top.append(lSpan, cSpan);

        const ta = document.createElement("textarea");
        ta.className = cls;
        ta.placeholder = placeholderText;
        ta.value = initialVal;
        ta.addEventListener("input", () => {
          cSpan.textContent = `${ta.value.length} chars`;
        });
        wrap.append(top, ta);
        return { wrap, ta, cSpan };
      };

      const v1 = makeVarBox("Variation 1 ({name}, CTA & Regards)", "dm-msg-input dm-msg-1", savedVars[0] ?? defVar1, defVar1);
      const v2 = makeVarBox("Variation 2 (alternates per comment)", "dm-msg-2", savedVars[1] ?? (savedVars.length === 0 ? defVar2 : ""), "Optional 2nd short DM variation");
      varsGrid.append(v1.wrap, v2.wrap);

      const defCommentReplies = hasResolvedLink
        ? [
            "Hi {name}, check your DM — just sent the link!",
            "Sent to your DMs, {name}! Check Message Requests if you don't see it.",
            "Link dropped in your DM, {name}! Please check your inbox.",
          ]
        : [
            "Hi {name}, check your DM — just messaged you!",
            "Sent you a DM, {name}! Check Message Requests if you don't see it.",
            "Dropped you a message in DM, {name}! Please check your inbox.",
          ];
      const savedCommentReplies = Array.isArray(rule?.commentReplies) && rule.commentReplies.length ? rule.commentReplies : defCommentReplies;

      const creplyWrap = document.createElement("div");
      creplyWrap.className = "dm-varbox";
      const creplyTop = document.createElement("div");
      creplyTop.className = "dm-varlabel";
      const creplyCheckLabel = document.createElement("label");
      creplyCheckLabel.className = "toggle-row";
      creplyCheckLabel.style.fontSize = "12px";
      const creplyCheck = document.createElement("input");
      creplyCheck.type = "checkbox";
      creplyCheck.className = "dm-creply-enabled";
      creplyCheck.checked = rule ? rule.commentReplyEnabled !== false : true;
      const creplySpan = document.createElement("span");
      creplySpan.textContent = "Also reply under comment after DM sends";
      creplyCheckLabel.append(creplyCheck, creplySpan);
      const creplyHint = document.createElement("span");
      creplyHint.textContent = "1 per line (rotated)";
      creplyTop.append(creplyCheckLabel, creplyHint);

      const creplyInput = document.createElement("textarea");
      creplyInput.className = "dm-creply-input";
      creplyInput.placeholder = defCommentReplies.join("\n");
      creplyInput.value = savedCommentReplies.join("\n");
      creplyInput.disabled = !creplyCheck.checked;
      creplyCheck.addEventListener("change", () => {
        creplyInput.disabled = !creplyCheck.checked;
      });
      creplyWrap.append(creplyTop, creplyInput);

      const kwInput = document.createElement("input");
      kwInput.type = "text";
      kwInput.className = "dm-kw-input";
      kwInput.placeholder = "Trigger keywords (optional, comma-separated e.g. link, price, buy — empty = every comment)";
      kwInput.value = (rule?.keywords ?? []).join(", ");

      const actions = document.createElement("div");
      actions.className = "dm-row";

      const enLabel = document.createElement("label");
      enLabel.className = "toggle-row";
      const enCheck = document.createElement("input");
      enCheck.type = "checkbox";
      enCheck.className = "dm-enabled-input";
      enCheck.checked = rule ? rule.enabled : true;
      const enSpan = document.createElement("span");
      enSpan.textContent = "Auto-DM enabled";
      enLabel.append(enCheck, enSpan);

      const genBtn = document.createElement("button");
      genBtn.type = "button";
      genBtn.className = "btn small dm-gen-btn";
      genBtn.textContent = "✨ AI DMs (2)";
      genBtn.addEventListener("click", async () => {
        setDmStatus("", "");
        genBtn.disabled = true;
        genBtn.textContent = "Writing…";
        try {
          const res = await api("/api/autodm/generate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              mediaId: reel.mediaId,
              asin: reel.asin,
              link: linkInput.value.trim(),
              count: 2,
              useApify: true,
            }),
          });
          if (Array.isArray(res.variations) && res.variations.length > 0) {
            v1.ta.value = res.variations[0] ?? "";
            v2.ta.value = res.variations[1] ?? "";
            v1.cSpan.textContent = `${v1.ta.value.length} chars`;
            v2.cSpan.textContent = `${v2.ta.value.length} chars`;
          }
          if (Array.isArray(res.commentReplies) && res.commentReplies.length > 0) {
            creplyInput.value = res.commentReplies.join("\n");
          }
          setDmStatus("", `Generated ${res.variations?.length ?? 0} DM + ${res.commentReplies?.length ?? 0} comment-reply variations via ${res.provider} — review & click Save rule.`);
        } catch (err) {
          setDmStatus(err.message, "");
        } finally {
          genBtn.disabled = false;
          genBtn.textContent = "✨ AI DMs (2)";
        }
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "btn primary small dm-save-btn";
      saveBtn.textContent = "Save rule";
      saveBtn.addEventListener("click", async () => {
        setDmStatus("", "");
        try {
          const variations = [v1.ta.value.trim(), v2.ta.value.trim()].filter(Boolean);
          const commentReplies = creplyInput.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          autoDmData = await api("/api/autodm/rule", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              mediaId: reel.mediaId,
              asin: reel.asin,
              link: linkInput.value.trim(),
              variations,
              commentReplyEnabled: creplyCheck.checked,
              commentReplies,
              keywords: kwInput.value.trim(),
              enabled: enCheck.checked,
            }),
          });
          renderAutoDm();
          setDmStatus("", `Saved Auto-DM link (${variations.length} variation${variations.length === 1 ? "" : "s"}) for ${reel.asin || reel.mediaId}`);
        } catch (err) {
          setDmStatus(err.message, "");
        }
      });

      const testBtn = document.createElement("button");
      testBtn.type = "button";
      testBtn.className = "btn small";
      testBtn.textContent = "Check comments";
      testBtn.addEventListener("click", async () => {
        setDmStatus("", "");
        testBtn.disabled = true;
        try {
          const res = await api("/api/autodm/run", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mediaId: reel.mediaId }),
          });
          autoDmData = res;
          renderAutoDm();
          const r = res.report;
          setDmStatus(
            r.failed > 0 ? `${r.failed} DM send(s) failed — see activity log / Meta token scopes.` : "",
            `Checked ${r.checkedComments} comment(s): ${r.matched} matched, ${r.sent} DM sent${r.commentReplied ? `, ${r.commentReplied} comment replied` : ""}.`,
          );
        } catch (err) {
          setDmStatus(err.message, "");
        } finally {
          testBtn.disabled = false;
        }
      });

      actions.append(enLabel, genBtn, saveBtn, testBtn);
      if (rule) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn ghost small";
        delBtn.textContent = "Remove";
        delBtn.addEventListener("click", async () => {
          setDmStatus("", "");
          autoDmData = await api("/api/autodm/rule", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mediaId: reel.mediaId, delete: true }),
          });
          renderAutoDm();
        });
        actions.appendChild(delBtn);
      }

      if (rule?.lastError) {
        const errSpan = document.createElement("div");
        errSpan.className = "small";
        errSpan.style.color = "var(--err)";
        errSpan.textContent = `Last error: ${rule.lastError}`;
        fields.append(linkRow, varsGrid, creplyWrap, kwInput, actions, errSpan);
      } else {
        fields.append(linkRow, varsGrid, creplyWrap, kwInput, actions);
      }

      body.append(head, capLine, fields);
      card.append(thumb, body);
      list.appendChild(card);
    }
  }

  const combinedLogs = [];
  const seenLogKeys = new Set();
  for (const entry of [...(stateObj.logs ?? []), ...(cloud?.logs ?? [])]) {
    const key = `${entry.commentId || ""}|${entry.at || ""}`;
    if (seenLogKeys.has(key)) continue;
    seenLogKeys.add(key);
    combinedLogs.push(entry);
  }
  combinedLogs.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
  const logs = combinedLogs;
  $("dmLogCount").textContent = String(logs.length);
  const logsBox = $("dmLogs");
  logsBox.textContent = "";
  if (logs.length === 0) {
    const none = document.createElement("div");
    none.className = "muted small";
    none.textContent = "No comment replies sent or matched yet.";
    logsBox.appendChild(none);
  } else {
    for (const entry of logs.slice(0, 30)) {
      const row = document.createElement("div");
      row.className = "dm-log";
      const st = document.createElement("span");
      st.className = `chip ${entry.ok ? "ok" : "warn"}`;
      st.textContent = entry.ok
        ? entry.dryRun
          ? "Dry-run"
          : entry.source
            ? `Sent (${entry.source})`
            : "Sent"
        : "Failed";
      const txt = document.createElement("span");
      const crNote = entry.commentReplyOk
        ? ` · Comment reply: "${entry.commentReplyText}"`
        : entry.commentReplyError
          ? ` · Comment reply failed: ${entry.commentReplyError}`
          : "";
      txt.textContent = `@${entry.username}: "${entry.commentText}" → ${entry.ok ? entry.replyText : entry.error}${crNote}`;
      const when = document.createElement("span");
      when.className = "muted small";
      when.style.marginLeft = "auto";
      when.textContent = fmtTime(entry.at);
      row.append(st, txt, when);
      logsBox.appendChild(row);
    }
  }
}

$("dmRefreshBtn")?.addEventListener("click", () => loadAutoDm(true));
attachTwoStepConfirm($("dmClearHistoryBtn"), "Clear history", "Confirm clear history?", async () => {
  setDmStatus("", "");
  autoDmData = await api("/api/autodm/history/clear", { method: "POST" });
  dmShowArchived = false;
  renderAutoDm();
  setDmStatus("", "Cleared Auto-DM Reels page history & 24/7 Cloudflare logs. Future new Reels auto-enable automatically.");
});
$("dmToggleArchivedBtn")?.addEventListener("click", () => {
  dmShowArchived = !dmShowArchived;
  renderAutoDm();
});
$("dmUnarchiveAllBtn")?.addEventListener("click", async () => {
  setDmStatus("", "");
  try {
    autoDmData = await api("/api/autodm/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ unarchiveAll: true }),
    });
    dmShowArchived = false;
    renderAutoDm();
  } catch (err) {
    setDmStatus(err.message, "");
  }
});
$("dmSaveDefaultLinkBtn")?.addEventListener("click", async () => {
  setDmStatus("", "");
  try {
    autoDmData = await api("/api/autodm/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ defaultLink: $("dmDefaultLinkInput").value.trim() }),
    });
    renderAutoDm();
    setDmStatus("", autoDmData.state?.defaultLink ? `Saved fallback link for new Reels: ${autoDmData.state.defaultLink}` : "Cleared fallback default link.");
  } catch (err) {
    setDmStatus(err.message, "");
  }
});
$("dmClearLogsBtn")?.addEventListener("click", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  try {
    autoDmData = await api("/api/autodm/logs/clear", { method: "POST" });
    renderAutoDm();
  } catch (err) {
    setDmStatus(err.message, "");
  }
});

$("dmPollToggle")?.addEventListener("change", async () => {
  setDmStatus("", "");
  try {
    autoDmData = await api("/api/autodm/toggle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pollingEnabled: $("dmPollToggle").checked }),
    });
    renderAutoDm();
  } catch (err) {
    setDmStatus(err.message, "");
  }
});

$("dmRunBtn")?.addEventListener("click", async () => {
  setDmStatus("", "");
  $("dmRunBtn").disabled = true;
  try {
    const res = await api("/api/autodm/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    autoDmData = res;
    renderAutoDm();
    const r = res.report;
    setDmStatus(
      r.failed > 0 ? `${r.failed} DM(s) failed — check Meta token permissions / activity log.` : "",
      `Checked ${r.checkedRules} Reel(s), ${r.checkedComments} comment(s): ${r.matched} matched, ${r.sent} sent.`,
    );
  } catch (err) {
    setDmStatus(err.message, "");
  } finally {
    $("dmRunBtn").disabled = false;
  }
});

// ------------------------------------------------------------------ boot

const events = new EventSource("/api/events");
events.addEventListener("log", (event) => appendLog(JSON.parse(event.data)));
events.addEventListener("chat", (event) => {
  chatState = JSON.parse(event.data);
  if (view === "chat") renderChat();
});
events.addEventListener("autodm", (event) => {
  autoDmData = JSON.parse(event.data);
  if (view === "autodm") renderAutoDm();
});
events.addEventListener("state", (event) => {
  state = JSON.parse(event.data);
  renderState();
  if (firstState) {
    firstState = false;
    if (state.progress?.phase !== "running") show("start");
  }
});
events.addEventListener("progress", (event) => {
  if (!state) return;
  state.progress = JSON.parse(event.data);
  renderState();
});
events.addEventListener("results", () => loadResults(true));
events.addEventListener("publish", (event) => {
  const data = JSON.parse(event.data);
  if (data?.text && (!data.asin || runs.find((r) => r.id === postRunId)?.item === data.asin || data.asin === postRunId)) {
    $("pubNote").textContent = data.text;
  }
});
events.addEventListener("publishJobs", (event) => {
  publishQueueState = JSON.parse(event.data);
  renderPublishQueue();
  updateBatchControls();
  updatePublishButton();
});
events.addEventListener("scrapes", loadScrapes);
events.addEventListener("scrape", (event) => {
  const data = JSON.parse(event.data);
  if (!data?.text) return;
  if (view === "scrape") $("scrapeStageText").textContent = data.text;
  if (view === "posts") {
    $("asinScrapeNote").hidden = false;
    $("asinScrapeNote").textContent = data.text;
  }
});

show("start");
renderFields();
loadIg();
loadPool();
loadScrapes();
loadResults();
loadChat();
