/**
 * Local LAN IP discovery and optional Cloudflare Quick Tunnel (`cloudflared`) supervisor.
 *
 * Allows the Aureon mobile APK to reach your PC server seamlessly over Wi-Fi LAN
 * or remotely over 4G/5G via HTTPS without opening router ports.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type TunnelHandle = {
  getUrl: () => string | null;
  stop: () => void;
};

/** Returns reachable non-loopback IPv4 URLs for this PC, prioritizing Wi-Fi/Ethernet interfaces. */
export function getLanUrls(port: number): string[] {
  const ifaces = os.networkInterfaces();
  const preferred: string[] = [];
  const other: string[] = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const addr of list) {
      if (addr.internal || addr.family !== "IPv4") continue;
      if (addr.address.startsWith("169.254.")) continue;
      const url = `http://${addr.address}:${port}`;
      if (/vEthernet|WSL|Docker|VMware|VirtualBox/i.test(name)) {
        other.push(url);
      } else {
        preferred.push(url);
      }
    }
  }
  return [...preferred, ...other];
}

/** Finds an installed `cloudflared` executable on Windows/macOS/Linux. */
export function findCloudflaredBinary(): string | null {
  const explicit = (process.env.CLOUDFLARED_BIN ?? "").trim();
  if (explicit && existsSync(explicit)) return explicit;

  const candidates = [
    path.join(process.env.LOCALAPPDATA ?? "", "Aureon", "bin", "cloudflared.exe"),
    "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
    "C:\\Program Files\\cloudflared\\cloudflared.exe",
    "/usr/local/bin/cloudflared",
    "/opt/homebrew/bin/cloudflared",
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }

  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const binNames = process.platform === "win32" ? ["cloudflared.exe", "cloudflared.cmd"] : ["cloudflared"];
  for (const dir of pathDirs) {
    for (const name of binNames) {
      const full = path.join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/** Starts a managed `cloudflared tunnel --url` process and keeps it alive until `.stop()`. */
export function startCloudflareTunnel(
  port: number,
  options: {
    onUrl: (url: string | null) => void;
    onLog?: (level: "info" | "warn", text: string) => void;
  },
): TunnelHandle {
  const bin = findCloudflaredBinary();
  if (!bin) {
    return { getUrl: () => null, stop: () => {} };
  }

  let stopped = false;
  let currentUrl: string | null = null;
  let pendingUrl: string | null = null;
  let child: ChildProcess | null = null;
  let retryMs = 3_000;
  let timer: NodeJS.Timeout | null = null;

  const waitForDnsAndPublish = async (url: string) => {
    try {
      const host = new URL(url).hostname;
      for (let i = 0; i < 12; i++) {
        if (stopped || pendingUrl !== url) return;
        try {
          const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, {
            headers: { accept: "application/dns-json" },
            signal: AbortSignal.timeout(2_000),
          });
          if (res.ok) {
            const j = (await res.json()) as { Answer?: unknown[] };
            if (Array.isArray(j.Answer) && j.Answer.length > 0) {
              await new Promise((r) => setTimeout(r, 1_000));
              break;
            }
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 800));
      }
    } catch {}
    if (stopped || pendingUrl !== url || currentUrl === url) return;
    currentUrl = url;
    retryMs = 3_000;
    options.onLog?.("info", `Mobile remote tunnel active: ${currentUrl}`);
    options.onUrl(currentUrl);
  };

  const spawnOnce = () => {
    if (stopped) return;
    try {
      child = spawn(bin, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      options.onLog?.("warn", `Cloudflare tunnel spawn failed: ${(err as Error).message}`);
      return;
    }

    const handleChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
      if (m && m[0] !== currentUrl && m[0] !== pendingUrl) {
        pendingUrl = m[0];
        void waitForDnsAndPublish(m[0]);
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);
    child.on("exit", () => {
      child = null;
      pendingUrl = null;
      if (currentUrl) {
        currentUrl = null;
        options.onUrl(null);
      }
      if (!stopped) {
        timer = setTimeout(spawnOnce, retryMs);
        timer.unref();
        retryMs = Math.min(60_000, retryMs * 2);
      }
    });
  };

  spawnOnce();

  return {
    getUrl: () => currentUrl,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (child) {
        try {
          child.kill();
        } catch {}
        child = null;
      }
    },
  };
}
