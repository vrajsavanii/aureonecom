const PIXII_HOST_RE = /^https:\/\/platform\.pixii\.ai\//i;
const STORAGE_KEY_STATE = "pixiiGenState";
const STORAGE_KEY_SETTINGS = "pixiiGenSettings";

const DEFAULT_PROMPT =
  "Create a clean, scroll-stopping product image highlighting natural everyday use, hand-size scale context, and key benefits.";

const DEFAULT_STATE = {
  running: false,
  phase: "idle",
  completed: 0,
  total: 3,
  message: "Ready on Pixii /campaign page",
  error: "",
  tabId: null,
  updatedAt: 0,
  logs: [],
};

const DEFAULT_SETTINGS = {
  prompt: DEFAULT_PROMPT,
  count: 3,
  varyAngles: true,
};

async function enableSidePanelBehavior() {
  try {
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn("setPanelBehavior failed:", err);
  }
}

async function getState() {
  const data = await chrome.storage.local.get(STORAGE_KEY_STATE);
  return { ...DEFAULT_STATE, ...(data[STORAGE_KEY_STATE] || {}) };
}

async function patchState(patch) {
  const current = await getState();
  const next = {
    ...current,
    ...patch,
    updatedAt: Date.now(),
  };
  await chrome.storage.local.set({ [STORAGE_KEY_STATE]: next });
  return next;
}

async function appendLog(text) {
  const current = await getState();
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const logs = [...(Array.isArray(current.logs) ? current.logs : []), `[${time}] ${text}`].slice(-30);
  return patchState({ logs });
}

async function ensureDefaults() {
  const data = await chrome.storage.local.get([STORAGE_KEY_STATE, STORAGE_KEY_SETTINGS]);
  if (!data[STORAGE_KEY_SETTINGS]) {
    await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: DEFAULT_SETTINGS });
  }
  if (!data[STORAGE_KEY_STATE]) {
    await chrome.storage.local.set({ [STORAGE_KEY_STATE]: DEFAULT_STATE });
  }
}

async function getActiveTab() {
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (focused && typeof focused.id === "number" && focused.url && !focused.url.startsWith("chrome-extension://")) {
    return focused;
  }
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
  for (const win of windows) {
    const active = (win.tabs || []).find(
      (t) => t.active && typeof t.id === "number" && t.url && !t.url.startsWith("chrome-extension://"),
    );
    if (active) return active;
  }
  // Only reached when sidepanel.html itself is focused as a standalone browser tab.
  const pixiiTabs = await chrome.tabs.query({ url: "https://platform.pixii.ai/*" });
  if (pixiiTabs.length > 0) {
    return pixiiTabs[pixiiTabs.length - 1] || null;
  }
  const fallback = await chrome.tabs.query({ active: true, currentWindow: true });
  return fallback[0] || null;
}

async function ensureContentScript(tabId) {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: "PIXII_PING" });
    if (ping && ping.ok) return ping;
  } catch {
    // Content script not injected yet on pre-existing tab.
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
  return chrome.tabs.sendMessage(tabId, { type: "PIXII_PING" });
}

async function handleStartGeneration(payload) {
  const tab = await getActiveTab();
  if (!tab || typeof tab.id !== "number") {
    return { ok: false, error: "No active browser tab found." };
  }
  if (!tab.url || !PIXII_HOST_RE.test(tab.url)) {
    return { ok: false, error: "Open a platform.pixii.ai/campaign page in the active tab first." };
  }

  const count = Math.max(1, Math.min(6, Number(payload?.count) || 3));
  const prompt = typeof payload?.prompt === "string" ? payload.prompt : "";
  const varyAngles = payload?.varyAngles !== false;

  await patchState({
    running: true,
    phase: "starting",
    completed: 0,
    total: count,
    message: "Connecting to Pixii page…",
    error: "",
    tabId: tab.id,
    logs: [],
  });
  await appendLog(`Starting generation of ${count} Gallery Image(s)…`);

  try {
    await ensureContentScript(tab.id);
    const res = await chrome.tabs.sendMessage(tab.id, {
      type: "PIXII_START",
      count,
      prompt,
      varyAngles,
    });
    if (!res || !res.ok) {
      const msg = res?.error || "Pixii page could not start generation.";
      await patchState({ running: false, phase: "error", message: msg, error: msg });
      await appendLog(`Error: ${msg}`);
      return { ok: false, error: msg };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await patchState({ running: false, phase: "error", message: msg, error: msg });
    await appendLog(`Error: ${msg}`);
    return { ok: false, error: msg };
  }
}

async function handleStopGeneration() {
  const state = await getState();
  const tab = typeof state.tabId === "number" ? await chrome.tabs.get(state.tabId).catch(() => null) : await getActiveTab();
  if (tab && typeof tab.id === "number" && tab.url && PIXII_HOST_RE.test(tab.url)) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "PIXII_STOP" });
    } catch {
      // Ignore if tab closed or navigated away.
    }
  }
  await patchState({
    running: false,
    phase: "stopped",
    message: `Stopped (${state.completed}/${state.total} generated)`,
  });
  await appendLog("Stop requested by user.");
  return { ok: true };
}

async function handleInspectActiveTab() {
  const tab = await getActiveTab();
  if (!tab || typeof tab.id !== "number") {
    return { ok: false, connected: false, isPixii: false, isCampaign: false, reason: "No active tab" };
  }
  const url = tab.url || "";
  const isPixii = PIXII_HOST_RE.test(url);
  const isCampaign = isPixii && /\/campaign/i.test(url);
  if (!isPixii) {
    return {
      ok: true,
      connected: false,
      isPixii: false,
      isCampaign: false,
      url,
      title: tab.title || "",
      reason: "Open platform.pixii.ai/campaign in your current tab.",
    };
  }
  try {
    const status = await ensureContentScript(tab.id);
    return {
      ok: true,
      connected: true,
      isPixii: true,
      isCampaign,
      url,
      title: tab.title || "",
      pageInfo: status || null,
    };
  } catch (err) {
    return {
      ok: true,
      connected: false,
      isPixii: true,
      isCampaign,
      url,
      title: tab.title || "",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  await enableSidePanelBehavior();
  await ensureDefaults();
});

chrome.runtime.onStartup.addListener(async () => {
  await enableSidePanelBehavior();
});

chrome.tabs.onRemoved.addListener(async (closedTabId) => {
  const state = await getState();
  if (state.running && state.tabId === closedTabId) {
    await patchState({
      running: false,
      phase: "error",
      error: "Pixii tab was closed.",
      message: "Pixii tab closed while generating.",
    });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (!message || typeof message.type !== "string") {
        sendResponse({ ok: false, error: "Invalid message" });
        return;
      }
      if (message.type === "EXT_START") {
        sendResponse(await handleStartGeneration(message));
        return;
      }
      if (message.type === "EXT_STOP") {
        sendResponse(await handleStopGeneration());
        return;
      }
      if (message.type === "EXT_CHECK_TAB") {
        sendResponse(await handleInspectActiveTab());
        return;
      }
      if (message.type === "PIXII_PROGRESS") {
        const patch = {};
        if (typeof message.running === "boolean") patch.running = message.running;
        if (typeof message.phase === "string") patch.phase = message.phase;
        if (typeof message.completed === "number") patch.completed = message.completed;
        if (typeof message.total === "number") patch.total = message.total;
        if (typeof message.message === "string") patch.message = message.message;
        if (typeof message.error === "string") patch.error = message.error;
        await patchState(patch);
        if (typeof message.log === "string" && message.log.trim()) {
          await appendLog(message.log.trim());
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

enableSidePanelBehavior();
