const STORAGE_KEY_STATE = "pixiiGenState";
const STORAGE_KEY_SETTINGS = "pixiiGenSettings";

const DEFAULT_PROMPT =
  "Create a clean, scroll-stopping product image highlighting natural everyday use, hand-size scale context, and key benefits.";

const DEFAULT_SETTINGS = {
  prompt: DEFAULT_PROMPT,
  count: 3,
  varyAngles: true,
};

const els = {
  refreshTabBtn: document.getElementById("refreshTabBtn"),
  connBadge: document.getElementById("connBadge"),
  pageCount: document.getElementById("pageCount"),
  connDetail: document.getElementById("connDetail"),
  actionBtn: document.getElementById("actionBtn"),
  statusText: document.getElementById("statusText"),
  counterText: document.getElementById("counterText"),
  progressTrack: document.getElementById("progressTrack"),
  progressFill: document.getElementById("progressFill"),
  errorBox: document.getElementById("errorBox"),
  promptInput: document.getElementById("promptInput"),
  resetPromptBtn: document.getElementById("resetPromptBtn"),
  varyAnglesInput: document.getElementById("varyAnglesInput"),
  clearLogBtn: document.getElementById("clearLogBtn"),
  logList: document.getElementById("logList"),
  pills: Array.from(document.querySelectorAll(".pill[data-count]")),
};

let currentSettings = { ...DEFAULT_SETTINGS };
let currentState = {
  running: false,
  phase: "idle",
  completed: 0,
  total: 3,
  message: "Ready",
  error: "",
  logs: [],
};
let activePageReady = false;

async function saveSettings(patch) {
  currentSettings = { ...currentSettings, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: currentSettings });
  renderSettings();
}

function renderSettings() {
  if (els.promptInput.value !== currentSettings.prompt && document.activeElement !== els.promptInput) {
    els.promptInput.value = currentSettings.prompt;
  }
  els.varyAnglesInput.checked = currentSettings.varyAngles !== false;
  for (const pill of els.pills) {
    const val = Number(pill.getAttribute("data-count"));
    pill.classList.toggle("active", val === Number(currentSettings.count));
  }
  if (!currentState.running) {
    els.actionBtn.textContent = `Generate ${currentSettings.count} Image${currentSettings.count === 1 ? "" : "s"}`;
    if (currentState.phase === "idle") {
      els.counterText.textContent = `0 / ${currentSettings.count}`;
    }
  }
}

function renderState() {
  const running = Boolean(currentState.running);
  const total = Math.max(1, Number(currentState.total) || Number(currentSettings.count) || 3);
  const completed = Math.max(0, Math.min(total, Number(currentState.completed) || 0));
  const pct = Math.round((completed / total) * 100);

  els.statusText.textContent = currentState.message || (running ? "Generating…" : "Ready");
  els.counterText.textContent = `${completed} / ${total}`;
  els.progressFill.style.width = `${pct}%`;
  els.progressTrack.setAttribute("aria-valuemax", String(total));
  els.progressTrack.setAttribute("aria-valuenow", String(completed));

  if (running) {
    els.actionBtn.textContent = "Stop Generating";
    els.actionBtn.classList.add("stop-mode");
    els.actionBtn.disabled = false;
  } else {
    els.actionBtn.textContent = `Generate ${currentSettings.count} Image${currentSettings.count === 1 ? "" : "s"}`;
    els.actionBtn.classList.remove("stop-mode");
    els.actionBtn.disabled = !activePageReady;
  }

  const errText = (currentState.error || "").trim();
  if (errText && currentState.phase === "error") {
    els.errorBox.textContent = errText;
    els.errorBox.classList.remove("hidden");
  } else {
    els.errorBox.textContent = "";
    els.errorBox.classList.add("hidden");
  }

  const logs = Array.isArray(currentState.logs) ? currentState.logs : [];
  els.logList.textContent = "";
  if (logs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "log-empty";
    empty.textContent = "No recent activity yet.";
    els.logList.appendChild(empty);
  } else {
    for (const line of [...logs].reverse()) {
      const div = document.createElement("div");
      div.className = "log-line";
      div.textContent = line;
      els.logList.appendChild(div);
    }
  }
}

async function inspectTab() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "EXT_CHECK_TAB" });
    if (!res || !res.ok || !res.isPixii) {
      activePageReady = false;
      els.connBadge.textContent = "Open Pixii";
      els.connBadge.className = "badge badge-warn";
      els.pageCount.textContent = "—";
      els.connDetail.textContent = "Switch to a platform.pixii.ai/campaign tab, then click Refresh.";
      renderState();
      return;
    }

    if (!res.connected) {
      activePageReady = false;
      els.connBadge.textContent = "Reload Tab";
      els.connBadge.className = "badge badge-err";
      els.pageCount.textContent = "Not attached";
      els.connDetail.textContent = res.reason || "Could not connect to the Pixii tab yet. Reload the tab once.";
      renderState();
      return;
    }

    const info = res.pageInfo || {};
    const existing = Number(info.existingImages) || 0;
    els.pageCount.textContent = `${existing} image${existing === 1 ? "" : "s"} on page`;

    if (res.isCampaign) {
      activePageReady = true;
      els.connBadge.textContent = "Pixii /campaign ready";
      els.connBadge.className = "badge badge-ok";
      els.connDetail.textContent = info.galleryOpen
        ? "Gallery Image panel is already open on this page."
        : "Connected — will open Gallery Image panel automatically on start.";
    } else {
      activePageReady = Boolean(info.hasGalleryTile || info.hasGenerateButton || info.galleryOpen);
      els.connBadge.textContent = activePageReady ? "Pixii ready" : "Open Campaign";
      els.connBadge.className = activePageReady ? "badge badge-ok" : "badge badge-warn";
      els.connDetail.textContent = activePageReady
        ? "Gallery Image panel detected on this Pixii page."
        : "Open your campaign generated images page (/campaign) on platform.pixii.ai.";
    }
    renderState();
  } catch (err) {
    activePageReady = false;
    els.connBadge.textContent = "Disconnected";
    els.connBadge.className = "badge badge-err";
    els.connDetail.textContent = err instanceof Error ? err.message : String(err);
    renderState();
  }
}

async function handleActionClick() {
  if (currentState.running) {
    els.actionBtn.disabled = true;
    await chrome.runtime.sendMessage({ type: "EXT_STOP" });
    await inspectTab();
    return;
  }

  await saveSettings({ prompt: els.promptInput.value });
  const res = await chrome.runtime.sendMessage({
    type: "EXT_START",
    prompt: els.promptInput.value,
    count: currentSettings.count,
    varyAngles: currentSettings.varyAngles,
  });

  if (res && !res.ok && res.error) {
    els.errorBox.textContent = res.error;
    els.errorBox.classList.remove("hidden");
  }
}

async function init() {
  const stored = await chrome.storage.local.get([STORAGE_KEY_SETTINGS, STORAGE_KEY_STATE]);
  if (stored[STORAGE_KEY_SETTINGS]) {
    currentSettings = { ...DEFAULT_SETTINGS, ...stored[STORAGE_KEY_SETTINGS] };
  }
  if (stored[STORAGE_KEY_STATE]) {
    currentState = { ...currentState, ...stored[STORAGE_KEY_STATE] };
  }

  renderSettings();
  renderState();
  await inspectTab();

  els.refreshTabBtn.addEventListener("click", async () => {
    await inspectTab();
  });

  els.actionBtn.addEventListener("click", async () => {
    await handleActionClick();
  });

  let promptSaveTimer = null;
  els.promptInput.addEventListener("input", () => {
    clearTimeout(promptSaveTimer);
    promptSaveTimer = setTimeout(async () => {
      await saveSettings({ prompt: els.promptInput.value });
    }, 200);
  });

  els.resetPromptBtn.addEventListener("click", async () => {
    els.promptInput.value = DEFAULT_PROMPT;
    await saveSettings({ prompt: DEFAULT_PROMPT });
  });

  els.varyAnglesInput.addEventListener("change", async () => {
    await saveSettings({ varyAngles: els.varyAnglesInput.checked });
  });

  for (const pill of els.pills) {
    pill.addEventListener("click", async () => {
      const count = Number(pill.getAttribute("data-count")) || 3;
      await saveSettings({ count });
      renderState();
    });
  }

  els.clearLogBtn.addEventListener("click", async () => {
    const state = (await chrome.storage.local.get(STORAGE_KEY_STATE))[STORAGE_KEY_STATE] || currentState;
    await chrome.storage.local.set({ [STORAGE_KEY_STATE]: { ...state, logs: [] } });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[STORAGE_KEY_SETTINGS] && changes[STORAGE_KEY_SETTINGS].newValue) {
      currentSettings = { ...DEFAULT_SETTINGS, ...changes[STORAGE_KEY_SETTINGS].newValue };
      renderSettings();
    }
    if (changes[STORAGE_KEY_STATE] && changes[STORAGE_KEY_STATE].newValue) {
      currentState = { ...currentState, ...changes[STORAGE_KEY_STATE].newValue };
      renderState();
    }
  });

  chrome.tabs.onActivated.addListener(async () => {
    await inspectTab();
  });

  chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
    if (tab.active && (changeInfo.status === "complete" || typeof changeInfo.url === "string")) {
      await inspectTab();
    }
  });
}

void init();
