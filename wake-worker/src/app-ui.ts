/**
 * Installable Mobile PWA interface for Aureon Studio Auto-Post & Restock.
 * Served directly from Cloudflare Workers (`aureon-studio-wake`) with zero external dependencies.
 */

export function renderAppIconSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3b82f6"/>
      <stop offset="100%" stop-color="#06b6d4"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="#0b1220"/>
  <rect x="44" y="44" width="424" height="424" rx="88" fill="url(#g)" opacity="0.16"/>
  <path d="M256 108L376 384H318L294 326H218L194 384H136L256 108ZM256 186L234 274H278L256 186Z" fill="#f8fafc"/>
  <circle cx="378" cy="134" r="32" fill="#fbbf24"/>
</svg>`;
}

export function renderManifestJson(): string {
  return JSON.stringify(
    {
      name: "Aureon Studio",
      short_name: "Aureon",
      description: "Auto-wake Lightning Studio, manage 3x/day peak IST Instagram slots, get restock alerts & paste Pixii accounts from your phone.",
      start_url: "/app",
      scope: "/",
      display: "standalone",
      background_color: "#0b1220",
      theme_color: "#0b1220",
      orientation: "portrait",
      icons: [
        {
          src: "/icon.svg",
          sizes: "any",
          type: "image/svg+xml",
          purpose: "any maskable",
        },
      ],
    },
    null,
    2,
  );
}

export function renderServiceWorkerJs(): string {
  return `self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', (event) => {
  let data = { title: 'Aureon Studio', body: 'Open the app to check your schedule.', url: '/app#restock', tag: 'aureon-alert' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = Object.assign(data, parsed);
    }
  } catch {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icon.svg',
      badge: '/icon.svg',
      tag: data.tag || 'aureon-alert',
      renotify: true,
      requireInteraction: true,
      vibrate: [180, 90, 180],
      data: { url: data.url || '/app#restock' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/app#restock';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if ('focus' in c) {
        c.navigate(target).catch(() => {});
        return c.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});
`;
}

export function renderMobileAppHtml(appUrl: string): string {
  const safeAppUrl = JSON.stringify(appUrl);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#0b1220" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="Aureon" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <link rel="apple-touch-icon" href="/icon.svg" />
  <title>Aureon Studio</title>
  <style>
    :root {
      --bg: #070d18;
      --surface: #0f172a;
      --card: #131f35;
      --line: rgba(148, 163, 184, 0.16);
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #3b82f6;
      --accent-2: #06b6d4;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    body { display: flex; flex-direction: column; }

    header {
      position: sticky; top: 0; z-index: 20;
      padding: calc(12px + env(safe-area-inset-top)) 16px 12px;
      background: rgba(7, 13, 24, 0.9);
      backdrop-filter: blur(14px);
      border-bottom: 1px solid var(--line);
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand img { width: 32px; height: 32px; border-radius: 9px; }
    .brand h1 { margin: 0; font-size: 16.5px; letter-spacing: -0.01em; }
    .brand span { display: block; font-size: 11.5px; color: var(--muted); }
    .status-chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 5px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 700;
      background: #1e293b; color: #cbd5e1;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; }
    .status-chip.ok { background: rgba(34,197,94,.16); color: #4ade80; }
    .status-chip.ok .dot { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
    .status-chip.warn { background: rgba(245,158,11,.16); color: #fbbf24; }
    .status-chip.warn .dot { background: #f59e0b; }

    main {
      flex: 1; overflow-y: auto; width: 100%; max-width: 560px; margin: 0 auto;
      padding: 14px 14px calc(92px + env(safe-area-inset-bottom));
    }
    .pane { display: grid; gap: 12px; }
    .pane[hidden] { display: none; }

    .card {
      background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 16px;
      box-shadow: 0 8px 24px rgba(0,0,0,.22);
    }
    .card.alert-banner {
      background: linear-gradient(135deg, rgba(245,158,11,.18), rgba(239,68,68,.12));
      border-color: rgba(245,158,11,.45);
    }
    .card h2 { margin: 0 0 6px; font-size: 15px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .muted { color: var(--muted); font-size: 12.5px; line-height: 1.45; margin: 0; }
    .big-stat-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 12px; }
    .stat { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 10px 8px; text-align: center; }
    .stat strong { display: block; font-size: 18px; line-height: 1.2; }
    .stat span { font-size: 11px; color: var(--muted); }

    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .between { justify-content: space-between; }
    .btn {
      appearance: none; border: 0; border-radius: 12px; padding: 11px 14px;
      font: inherit; font-size: 13.5px; font-weight: 650; cursor: pointer;
      background: #1e293b; color: #f8fafc; text-decoration: none;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    }
    .btn.primary { background: linear-gradient(135deg, var(--accent), #2563eb); color: #fff; }
    .btn.amber { background: #f59e0b; color: #0b1220; }
    .btn.full { width: 100%; }
    .btn.small { padding: 7px 11px; font-size: 12.5px; border-radius: 10px; }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }

    textarea, input[type="text"] {
      width: 100%; border-radius: 12px; border: 1px solid rgba(148,163,184,.25);
      background: var(--surface); color: var(--text); padding: 12px;
      font: inherit; font-size: 13.5px; outline: none; margin-top: 8px;
    }
    textarea:focus, input[type="text"]:focus { border-color: var(--accent); }
    textarea { min-height: 140px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }

    .list { display: grid; gap: 8px; margin-top: 10px; }
    .item {
      background: var(--surface); border: 1px solid var(--line); border-radius: 12px;
      padding: 10px 12px; display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 13px;
    }
    .item .sub { display: block; color: var(--muted); font-size: 11.5px; margin-top: 2px; }
    .badge {
      padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 700;
      background: #1e293b; color: #cbd5e1; white-space: nowrap;
    }
    .badge.ok { background: rgba(34,197,94,.16); color: #4ade80; }
    .badge.warn { background: rgba(245,158,11,.16); color: #fbbf24; }
    .badge.err { background: rgba(239,68,68,.16); color: #f87171; }
    a.live-link { color: #38bdf8; font-weight: 700; text-decoration: none; font-size: 12px; }

    .msg { font-size: 12.5px; margin-top: 8px; color: #bae6fd; min-height: 18px; }

    .switch {
      position: relative; width: 46px; height: 26px; display: inline-block; flex-shrink: 0;
    }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; inset: 0; background: #334155; border-radius: 999px; transition: .2s; cursor: pointer;
    }
    .slider:before {
      content: ""; position: absolute; width: 20px; height: 20px; left: 3px; top: 3px;
      background: #fff; border-radius: 50%; transition: .2s;
    }
    .switch input:checked + .slider { background: #22c55e; }
    .switch input:checked + .slider:before { transform: translateX(20px); }

    nav.tabbar {
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;
      background: rgba(15, 23, 42, 0.94);
      backdrop-filter: blur(16px);
      border-top: 1px solid var(--line);
      padding: 6px 12px calc(8px + env(safe-area-inset-bottom));
      display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px;
    }
    .tab {
      position: relative; border: 0; background: transparent; color: var(--muted);
      padding: 8px 4px 6px; border-radius: 12px; font: inherit; font-size: 11px; font-weight: 650;
      display: grid; place-items: center; gap: 3px; cursor: pointer;
    }
    .tab .ico { font-size: 18px; line-height: 1; }
    .tab.on { color: #fff; background: rgba(59,130,246,.18); }
    .tab .alert-dot {
      position: absolute; top: 5px; right: 24%; width: 9px; height: 9px; border-radius: 50%;
      background: #f59e0b; box-shadow: 0 0 8px #f59e0b;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <img src="/icon.svg" alt="Aureon" />
      <div>
        <h1>Aureon Studio</h1>
        <span id="subHeader">Instagram Auto-Post · Peak IST</span>
      </div>
    </div>
    <div class="status-chip" id="studioChip"><span class="dot"></span><span id="studioChipText">Checking…</span></div>
  </header>

  <main>
    <!-- STATUS TAB -->
    <section class="pane" id="paneStatus">
      <div class="card alert-banner" id="needAccBanner" hidden>
        <h2>⚠️ Pixii Accounts Needed</h2>
        <p class="muted" id="needAccText" style="color:#fef3c7;">Stock ran low for the active slot. Add fresh Pixii accounts to generate &amp; continue posting.</p>
        <button class="btn amber full" style="margin-top:10px;" type="button" onclick="switchTab('restock')">Add Pixii Accounts Now →</button>
      </div>

      <div class="card">
        <h2>
          <span>3×/Day Auto-Poster</span>
          <label class="switch" title="Toggle scheduled auto-posting">
            <input type="checkbox" id="schedToggle" checked />
            <span class="slider"></span>
          </label>
        </h2>
        <p class="muted" id="nextSlotText">Loading next peak IST slot…</p>
        <div class="big-stat-grid">
          <div class="stat"><strong id="statCar">—</strong><span>Carousels</span></div>
          <div class="stat"><strong id="statReels">—</strong><span>Reels</span></div>
          <div class="stat"><strong id="statAcc">—</strong><span>Unused Pixii</span></div>
        </div>
        <div class="row" style="margin-top:12px;">
          <button class="btn primary" style="flex:1;" id="runNowBtn" type="button">▶ Run Slot Now</button>
          <button class="btn" id="wakeBtn" type="button">⚡ Wake</button>
          <a class="btn" id="studioLink" href="#">Studio ↗</a>
        </div>
      </div>

      <div class="card">
        <h2>
          <span>Active Slot Queue</span>
          <span class="badge" id="phaseBadge">idle</span>
        </h2>
        <p class="muted" id="activeMsg">Waiting for next peak IST slot.</p>
        <div class="list" id="queueList"></div>
      </div>

      <div class="card">
        <h2>Peak IST Posting Windows</h2>
        <p class="muted">Lightning cpu-4 auto-wakes 5 min early and spaces IG posts 6–8 min apart to avoid Meta 2207051.</p>
        <div class="list" id="slotList"></div>
      </div>
    </section>

    <!-- RESTOCK TAB -->
    <section class="pane" id="paneRestock" hidden>
      <div class="card">
        <h2>Add Tomorrow's ASINs &amp; Pixii Accounts</h2>
        <p class="muted">You'll get a daily <strong>9:00 PM IST push notification</strong> prompting you for tomorrow's ASINs. Queue them without posting now, or save &amp; resume immediately.</p>
        <input id="asinBox" type="text" placeholder="ASINs for tomorrow (e.g. B0HM9MTP19 B0HQ1BM77L)" />
        <textarea id="accBox" placeholder="Optional Pixii accounts:&#10;user1@domain.com:Pass123&#10;user2@domain.com:Pass123&#10;all these accounts with same pass : MyPass123"></textarea>
        <button class="btn primary full" style="margin-top:12px;" id="queueTomorrowBtn" type="button">Queue for Tomorrow (No Post Now)</button>
        <button class="btn full" style="margin-top:8px;" id="restockBtn" type="button">Save Accounts &amp; Post / Resume Now</button>
        <button class="btn full" style="margin-top:8px;" id="partialBtn" type="button">Post Already-Ready Stock Now</button>
        <div class="msg" id="restockMsg"></div>
      </div>

      <div class="card">
        <h2>
          <span>Queued for Next Day</span>
          <button class="btn small" id="clearQueueBtn" type="button">Clear</button>
        </h2>
        <p class="muted" id="queuedSummary">No pending accounts or ASINs queued in Worker.</p>
      </div>
    </section>

    <!-- ALERTS & HISTORY TAB -->
    <section class="pane" id="paneAlerts" hidden>
      <div class="card">
        <h2>
          <span>Phone Push Notifications</span>
          <span class="badge" id="pushBadge">Off</span>
        </h2>
        <p class="muted">Direct native browser/PWA push alerts — <strong>no Telegram, no Firebase, zero rate limits</strong>. Instant alert whenever Pixii accounts run low so one tap opens the Restock tab.</p>
        <div class="row" style="margin-top:12px;">
          <button class="btn primary" style="flex:1;" id="enablePushBtn" type="button">Enable Push Alerts</button>
          <button class="btn" id="testPushBtn" type="button">Test</button>
        </div>
        <button class="btn full" id="installBtn" type="button" style="margin-top:8px;" hidden>📲 Install App to Home Screen</button>
        <p class="muted" style="margin-top:10px;font-size:11.5px;">iPhone tip: tap Share → Add to Home Screen first, then open from the icon and tap Enable Push Alerts.</p>
        <div class="msg" id="pushMsg"></div>
      </div>

      <div class="card">
        <h2>Recent Slot History</h2>
        <div class="list" id="histList"><p class="muted">No slot runs recorded yet.</p></div>
      </div>

      <div class="card">
        <form method="POST" action="/api/wake-logout">
          <button class="btn full" type="submit">Lock App (Clear Wake PIN Cookie)</button>
        </form>
      </div>
    </section>
  </main>

  <nav class="tabbar" role="tablist">
    <button class="tab on" data-tab="status" type="button"><span class="ico">📊</span><span>Status</span></button>
    <button class="tab" data-tab="restock" type="button"><span class="ico">➕</span><span>Restock</span><span class="alert-dot" id="restockDot" hidden></span></button>
    <button class="tab" data-tab="alerts" type="button"><span class="ico">🔔</span><span>Alerts</span></button>
  </nav>

  <script>
    const APP_URL = ${safeAppUrl};
    document.getElementById('studioLink').href = APP_URL;
    let deferredPrompt = null;
    let swReg = null;

    function switchTab(name) {
      for (const id of ['status', 'restock', 'alerts']) {
        document.getElementById('pane' + id[0].toUpperCase() + id.slice(1)).hidden = id !== name;
      }
      for (const btn of document.querySelectorAll('.tab')) {
        btn.classList.toggle('on', btn.dataset.tab === name);
      }
      if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
    }

    for (const btn of document.querySelectorAll('.tab')) {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    }
    const initHash = location.hash.replace('#', '');
    if (['status', 'restock', 'alerts'].includes(initHash)) switchTab(initHash);

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      document.getElementById('installBtn').hidden = false;
    });
    document.getElementById('installBtn').onclick = async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
      document.getElementById('installBtn').hidden = true;
    };

    function b64uToUint8(b64u) {
      const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
      const raw = atob((b64u + pad).replace(/-/g, '+').replace(/_/g, '/'));
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
      return out;
    }

    async function initSw() {
      if (!('serviceWorker' in navigator)) return null;
      try {
        swReg = await navigator.serviceWorker.register('/sw.js');
        if ('PushManager' in window && Notification.permission === 'granted') {
          const existing = await swReg.pushManager.getSubscription();
          if (existing) {
            document.getElementById('pushBadge').textContent = 'On';
            document.getElementById('pushBadge').className = 'badge ok';
            document.getElementById('enablePushBtn').textContent = 'Refresh Push Alert';
          }
        }
        return swReg;
      } catch {
        return null;
      }
    }

    async function enablePush() {
      const msg = document.getElementById('pushMsg');
      msg.textContent = 'Enabling push alerts…';
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        msg.textContent = 'Push API unavailable here — open in Chrome (Android) or installed Home Screen app (iOS 16.4+).';
        return;
      }
      try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          msg.textContent = 'Notification permission blocked in browser settings.';
          return;
        }
        const reg = swReg || await initSw() || await navigator.serviceWorker.ready;
        const keyRes = await fetch('/api/push/vapid-key', { cache: 'no-store' });
        if (!keyRes.ok) throw new Error('Could not load push key');
        const { publicKey } = await keyRes.json();
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: b64uToUint8(publicKey),
        });
        const saveRes = await fetch('/api/push/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(sub.toJSON()),
        });
        if (!saveRes.ok) throw new Error('Could not save push subscription');
        document.getElementById('pushBadge').textContent = 'On';
        document.getElementById('pushBadge').className = 'badge ok';
        document.getElementById('enablePushBtn').textContent = 'Refresh Push Alert';
        msg.textContent = 'Phone push alerts enabled! Tap Test to verify.';
        await refresh();
      } catch (err) {
        msg.textContent = 'Error: ' + (err.message || err);
      }
    }

    document.getElementById('enablePushBtn').onclick = () => void enablePush();
    document.getElementById('testPushBtn').onclick = async () => {
      const msg = document.getElementById('pushMsg');
      msg.textContent = 'Sending test push notification…';
      const res = await fetch('/api/schedule/test-alert', { method: 'POST' });
      const d = await res.json();
      msg.textContent = d.sent
        ? ('Sent to ' + (d.delivered || 1) + ' device(s)!' + (d.failed ? ' (' + d.failed + ' failed)' : ''))
        : ('Not sent: ' + (d.reason || 'Tap Enable Push Alerts first.'));
    };

    async function refresh() {
      try {
        const [stRes, schRes] = await Promise.all([
          fetch('/api/status', { cache: 'no-store' }),
          fetch('/api/schedule', { cache: 'no-store' }),
        ]);
        if (stRes.status === 401 || schRes.status === 401) {
          location.href = '/?next=/app';
          return;
        }
        const st = await stRes.json();
        const d = await schRes.json();

        const chip = document.getElementById('studioChip');
        const chipText = document.getElementById('studioChipText');
        if (st.appHealthy) {
          chip.className = 'status-chip ok';
          chipText.textContent = 'Awake';
        } else {
          const ph = String(st.studio?.phase || 'Sleeping').replace(/^CLOUD_SPACE_INSTANCE_STATE_/, '');
          chip.className = 'status-chip warn';
          chipText.textContent = ph;
        }

        document.getElementById('schedToggle').checked = Boolean(d.enabled);
        const nextDt = new Date(d.nextSlot.nextWakeAt);
        document.getElementById('nextSlotText').textContent =
          (d.enabled ? 'Next: ' : 'Paused · would run: ') +
          d.nextSlot.slot.label + ' · wakes ' +
          nextDt.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) +
          ' IST (posts ' + d.nextSlot.slot.postIst + ')';

        const a = d.activeSlot;
        const ss = a?.stockSummary;
        document.getElementById('statCar').textContent = ss ? String(ss.unpublishedCarousels) : '—';
        document.getElementById('statReels').textContent = ss ? String(ss.unpublishedReels) : '—';
        document.getElementById('statAcc').textContent = ss ? String(ss.unusedAccounts) : '—';

        const needsAcc = a?.phase === 'waiting_accounts';
        document.getElementById('needAccBanner').hidden = !needsAcc;
        document.getElementById('restockDot').hidden = !needsAcc;
        if (needsAcc) document.getElementById('needAccText').textContent = a.lastMessage;

        const pb = document.getElementById('phaseBadge');
        pb.textContent = a ? a.phase.replace('_', ' ') : 'idle';
        pb.className = 'badge ' + (a?.phase === 'done' ? 'ok' : needsAcc ? 'warn' : a?.phase === 'error' ? 'err' : '');
        document.getElementById('activeMsg').textContent = a ? a.lastMessage : 'Idle — armed for the next peak IST slot.';

        const ql = document.getElementById('queueList');
        ql.textContent = '';
        for (const q of a?.queue || []) {
          const row = document.createElement('div');
          row.className = 'item';
          const left = document.createElement('div');
          const title = document.createElement('strong');
          title.textContent = q.mode.toUpperCase() + ' · ' + q.asin;
          const sub = document.createElement('span');
          sub.className = 'sub';
          const tStr = new Date(q.dueAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
          sub.textContent = q.error ? q.error.slice(0, 60) : ('Scheduled ' + tStr + ' IST');
          left.append(title, sub);
          if (q.permalink) {
            const lk = document.createElement('a');
            lk.className = 'live-link'; lk.href = q.permalink; lk.target = '_blank'; lk.rel = 'noopener';
            lk.textContent = 'LIVE ↗';
            row.append(left, lk);
          } else {
            const bd = document.createElement('span');
            bd.className = 'badge ' + (q.status === 'done' ? 'ok' : q.status === 'error' ? 'err' : q.status === 'publishing' ? 'warn' : '');
            bd.textContent = q.status;
            row.append(left, bd);
          }
          ql.appendChild(row);
        }

        const sl = document.getElementById('slotList');
        sl.textContent = '';
        for (const s of d.slots || []) {
          const row = document.createElement('div');
          row.className = 'item';
          const left = document.createElement('div');
          const title = document.createElement('strong');
          title.textContent = s.label;
          const sub = document.createElement('span');
          sub.className = 'sub';
          sub.textContent = 'Wake ' + s.wakeIst + ' · 3 Reels + 1 Carousel';
          left.append(title, sub);
          const right = document.createElement('span');
          right.className = 'badge';
          right.textContent = s.postIst;
          row.append(left, right);
          sl.appendChild(row);
        }
        const prepRow = document.createElement('div');
        prepRow.className = 'item';
        const prepLeft = document.createElement('div');
        const prepTitle = document.createElement('strong');
        prepTitle.textContent = 'Daily ASIN Prompt';
        const prepSub = document.createElement('span');
        prepSub.className = 'sub';
        prepSub.textContent = 'Push alert asking for next day ASINs (no wake)';
        prepLeft.append(prepTitle, prepSub);
        const prepBadge = document.createElement('span');
        prepBadge.className = 'badge warn';
        prepBadge.textContent = d.dailyPrepIst || '9:00 PM IST';
        prepRow.append(prepLeft, prepBadge);
        sl.appendChild(prepRow);

        const qs = [];
        if (d.pendingAccountsQueued) qs.push('Pixii accounts waiting for Studio sync');
        if (d.pendingAsins?.length) qs.push('ASINs queued: ' + d.pendingAsins.join(', '));
        document.getElementById('queuedSummary').textContent = qs.length ? qs.join(' · ') : 'No pending accounts or ASINs queued.';

        if (d.pushSubscriptionCount > 0) {
          document.getElementById('pushBadge').textContent = d.pushSubscriptionCount + ' device' + (d.pushSubscriptionCount === 1 ? '' : 's');
          document.getElementById('pushBadge').className = 'badge ok';
        }

        const hl = document.getElementById('histList');
        hl.textContent = '';
        if (!d.history?.length) {
          const p = document.createElement('p');
          p.className = 'muted';
          p.textContent = 'No slot runs recorded yet.';
          hl.appendChild(p);
        } else {
          for (const h of d.history.slice(0, 10)) {
            const row = document.createElement('div');
            row.className = 'item';
            const left = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = h.label;
            const sub = document.createElement('span');
            sub.className = 'sub';
            sub.textContent = String(h.summary || '').slice(0, 95);
            left.append(title, sub);
            const bd = document.createElement('span');
            bd.className = 'badge ' + (h.status === 'done' ? 'ok' : h.status === 'waiting_accounts' || h.status === 'partial' ? 'warn' : 'err');
            bd.textContent = h.status.replace('_', ' ');
            row.append(left, bd);
            hl.appendChild(row);
          }
        }
      } catch {}
    }

    document.getElementById('schedToggle').onchange = async (e) => {
      await fetch('/api/schedule/toggle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: e.target.checked }),
      });
      await refresh();
    };
    document.getElementById('runNowBtn').onclick = async () => {
      const btn = document.getElementById('runNowBtn');
      btn.disabled = true;
      try {
        await fetch('/api/schedule/run-now', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      } finally {
        btn.disabled = false;
        await refresh();
      }
    };
    document.getElementById('wakeBtn').onclick = async () => {
      const btn = document.getElementById('wakeBtn');
      btn.disabled = true;
      try {
        await fetch('/api/wake', { method: 'POST' });
      } finally {
        btn.disabled = false;
        await refresh();
      }
    };
    document.getElementById('queueTomorrowBtn').onclick = async () => {
      const btn = document.getElementById('queueTomorrowBtn');
      const msg = document.getElementById('restockMsg');
      btn.disabled = true;
      msg.textContent = 'Saving ASINs / accounts for tomorrow…';
      try {
        const res = await fetch('/api/restock', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            accountsText: document.getElementById('accBox').value,
            asinsText: document.getElementById('asinBox').value,
            queueOnly: true,
          }),
        });
        const d = await res.json();
        msg.textContent = d.addedSummary || 'Queued!';
        if (res.ok) {
          document.getElementById('accBox').value = '';
          document.getElementById('asinBox').value = '';
        }
      } finally {
        btn.disabled = false;
        await refresh();
      }
    };
    document.getElementById('clearQueueBtn').onclick = async () => {
      const msg = document.getElementById('restockMsg');
      await fetch('/api/schedule/clear-queue', { method: 'POST' });
      msg.textContent = 'Cleared pending queue.';
      await refresh();
    };
    document.getElementById('restockBtn').onclick = async () => {
      const btn = document.getElementById('restockBtn');
      const msg = document.getElementById('restockMsg');
      btn.disabled = true;
      msg.textContent = 'Saving accounts & resuming pipeline…';
      try {
        const res = await fetch('/api/restock', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            accountsText: document.getElementById('accBox').value,
            asinsText: document.getElementById('asinBox').value,
          }),
        });
        const d = await res.json();
        msg.textContent = d.addedSummary || 'Done!';
        if (res.ok) {
          document.getElementById('accBox').value = '';
          document.getElementById('asinBox').value = '';
        }
      } finally {
        btn.disabled = false;
        await refresh();
      }
    };
    document.getElementById('partialBtn').onclick = async () => {
      const msg = document.getElementById('restockMsg');
      const res = await fetch('/api/restock', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ postPartialNow: true }),
      });
      const d = await res.json();
      msg.textContent = d.activeSlot?.lastMessage || d.addedSummary || 'Started!';
      await refresh();
    };

    void initSw();
    void refresh();
    setInterval(refresh, 8000);
  </script>
</body>
</html>`;
}
