/**
 * Amazon product data straight from the listing, using Apify.
 *
 * One ASIN = one Apify actor run on `junglee/Amazon-crawler`, which returns the
 * live title, price, stock, bullets, description, attributes and images. Every
 * result is cached in out/scrape/<ASIN>.json so the same ASIN is never paid for
 * twice unless a re-scrape is asked for.
 */
import path from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SCRAPE_DIR = path.join(ROOT, "out", "scrape");

const apifyBase = () => (process.env.APIFY_API_BASE ?? "").trim().replace(/\/+$/, "") || "https://api.apify.com/v2";
const ACTOR = (process.env.APIFY_AMAZON_ACTOR ?? "").trim() || "junglee~Amazon-crawler";
const DEFAULT_MARKET = ((process.env.AMAZON_MARKET ?? "").trim() || "IN").toUpperCase();
const RUN_TIMEOUT_MS = 8 * 60_000;

const MARKET_DOMAINS: Record<string, string> = {
  IN: "amazon.in",
  US: "amazon.com",
  UK: "amazon.co.uk",
  GB: "amazon.co.uk",
  CA: "amazon.ca",
  AU: "amazon.com.au",
  AE: "amazon.ae",
  SA: "amazon.sa",
  SG: "amazon.sg",
  JP: "amazon.co.jp",
  DE: "amazon.de",
  FR: "amazon.fr",
  IT: "amazon.it",
  ES: "amazon.es",
  NL: "amazon.nl",
  SE: "amazon.se",
  PL: "amazon.pl",
  TR: "amazon.com.tr",
  MX: "amazon.com.mx",
  BR: "amazon.com.br",
  EG: "amazon.eg",
};

export function amazonDomain(market = DEFAULT_MARKET): string {
  const code = market.trim().toUpperCase();
  return MARKET_DOMAINS[code] ?? `amazon.${code.toLowerCase()}`;
}

/** Extracts a normalized 10-character Amazon ASIN from a raw ASIN or product URL. */
export function extractAsin(raw: unknown): string | null {
  const text = String(raw ?? "").trim().toUpperCase();
  if (!text) return null;
  const urlMatch = /\/(?:DP|GP\/PRODUCT)\/([A-Z0-9]{10})/i.exec(text);
  if (urlMatch) return urlMatch[1].toUpperCase();
  const b0Match = /\b(B0[A-Z0-9]{8})\b/.exec(text);
  if (b0Match) return b0Match[1].toUpperCase();
  const exact = /^([A-Z0-9]{10})$/.exec(text);
  return exact ? exact[1].toUpperCase() : null;
}

export function hasApifyToken(): boolean {
  return Boolean((process.env.APIFY_TOKEN ?? "").trim());
}

export type ScrapeSummary = {
  asin: string;
  title: string;
  brand: string | null;
  url: string;
  scrapedAt: string;
  price: number | null;
  currency: string | null;
  listPrice: number | null;
  inStock: boolean;
  stockText: string;
  stars: number | null;
  reviews: number | null;
  category: string;
  thumbnail: string;
  imageCount: number;
  seller: string | null;
};

export type ScrapeRecord = {
  asin: string;
  url: string;
  scrapedAt: string;
  summary: ScrapeSummary;
  item: Record<string, any>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function token(): string {
  const value = (process.env.APIFY_TOKEN ?? "").trim();
  if (!value) throw new Error("No Apify token saved — add APIFY_TOKEN to .env");
  return value;
}

async function call(pathname: string, init: RequestInit = {}): Promise<any> {
  const url = `${apifyBase()}${pathname}${pathname.includes("?") ? "&" : "?"}token=${encodeURIComponent(token())}`;
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Some endpoints answer with plain text.
  }
  if (!res.ok) {
    throw new Error(json?.error?.message ?? `Apify ${res.status}: ${text.slice(0, 160)}`);
  }
  return json;
}

const amount = (value: any): number | null => {
  const number = Number(value?.value);
  return Number.isFinite(number) ? number : null;
};

function summarize(item: Record<string, any>, asin: string, url: string, scrapedAt: string): ScrapeSummary {
  const images = Array.isArray(item.highResolutionImages) ? item.highResolutionImages : [];
  return {
    asin: String(item.asin ?? asin).toUpperCase(),
    title: String(item.title ?? "").trim(),
    brand: typeof item.brand === "string" && item.brand.trim() ? item.brand.trim() : null,
    url: typeof item.url === "string" && item.url.startsWith("http") ? item.url : url,
    scrapedAt,
    price: amount(item.price),
    currency: typeof item.price?.currency === "string" ? item.price.currency : null,
    listPrice: amount(item.listPrice),
    inStock: item.inStock === true,
    stockText: typeof item.inStockText === "string" ? item.inStockText : "",
    stars: Number(item.stars) || null,
    reviews: Number(item.reviewsCount) || null,
    category: typeof item.breadCrumbs === "string" ? item.breadCrumbs : "",
    thumbnail: String(item.thumbnailImage ?? images[0] ?? ""),
    imageCount: images.length,
    seller: typeof item.seller?.name === "string" ? item.seller.name : null,
  };
}

/** Runs the actor for one ASIN and waits until the dataset is ready (cache-first unless `forceRefresh: true`). */
export async function scrapeAsin(
  asin: string,
  onStage: (text: string) => void = () => {},
  marketplace = DEFAULT_MARKET,
  options: { forceRefresh?: boolean } = {},
): Promise<ScrapeRecord> {
  const id = extractAsin(asin) ?? asin.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(id)) throw new Error("Enter a 10-character Amazon ASIN");

  if (!options.forceRefresh) {
    const cached = await loadScrape(id);
    if (cached) {
      onStage("Loaded saved ASIN data from cache");
      return cached;
    }
  }

  const market = (marketplace || DEFAULT_MARKET).trim().toUpperCase() || "IN";
  const countryCode = market === "UK" ? "GB" : market;
  const url = `https://www.${amazonDomain(market)}/dp/${id}`;

  onStage("Starting the Apify run");
  const started = await call(`/acts/${ACTOR}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      categoryOrProductUrls: [{ url }],
      maxItemsPerStartUrl: 1,
      countryCode,
      proxyCountry: countryCode,
      scrapeProductDetails: true,
    }),
  });

  const run = started?.data;
  if (!run?.id) throw new Error("Apify did not return a run id");

  const startedAt = Date.now();
  let status = String(run.status ?? "READY");

  while (status === "READY" || status === "RUNNING") {
    if (Date.now() - startedAt > RUN_TIMEOUT_MS) {
      throw new Error("The Apify run is taking too long — try this ASIN again in a minute");
    }
    await sleep(4_000);
    const polled = await call(`/actor-runs/${run.id}`);
    status = String(polled?.data?.status ?? status);
    onStage(`Scraping Amazon · ${Math.round((Date.now() - startedAt) / 1000)}s`);
  }

  if (status !== "SUCCEEDED") {
    const tail = await fetch(`${apifyBase()}/logs/${run.id}?token=${encodeURIComponent(token())}`)
      .then((res) => res.text())
      .then((text) => text.trim().split(/\r?\n/).slice(-3).join(" | "))
      .catch(() => "");
    throw new Error(`Apify run ${status.toLowerCase()}${tail ? `: ${tail.slice(0, 300)}` : ""}`);
  }

  const items = await call(`/datasets/${run.defaultDatasetId}/items?clean=true&limit=5`);
  const item = Array.isArray(items) ? items.find((entry) => entry && (entry.title || entry.asin)) : null;
  if (!item) {
    throw new Error("Apify finished but returned no product data — check the ASIN and marketplace");
  }

  const scrapedAt = new Date().toISOString();
  const record: ScrapeRecord = {
    asin: id,
    url,
    scrapedAt,
    summary: summarize(item, id, url, scrapedAt),
    item,
  };

  await mkdir(SCRAPE_DIR, { recursive: true });
  await writeFile(path.join(SCRAPE_DIR, `${id}.json`), JSON.stringify(record, null, 2), "utf8");
  return record;
}

export async function loadScrape(asin: string): Promise<ScrapeRecord | null> {
  const id = extractAsin(asin) ?? asin.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(id)) return null;
  const file = path.join(SCRAPE_DIR, `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(await readFile(file, "utf8")) as ScrapeRecord;
  } catch {
    return null;
  }
}

/** Every cached product, newest first. */
export async function listScrapes(): Promise<ScrapeRecord[]> {
  if (!existsSync(SCRAPE_DIR)) return [];
  const records: ScrapeRecord[] = [];
  for (const name of await readdir(SCRAPE_DIR)) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    try {
      const record = JSON.parse(await readFile(path.join(SCRAPE_DIR, name), "utf8")) as ScrapeRecord;
      if (record?.asin && record.summary) records.push(record);
    } catch {
      // A half-written file must not break the list.
    }
  }
  return records.sort((a, b) => b.scrapedAt.localeCompare(a.scrapedAt));
}

export type ScrapeManualPatch = {
  asin: string;
  title?: string;
  brand?: string | null;
  price?: number | null;
  currency?: string | null;
  url?: string;
  features?: string[];
  description?: string;
};

/** Creates or updates a product record in out/scrape/<ASIN>.json cleanly. */
export async function saveManualScrape(patch: ScrapeManualPatch, marketplace = DEFAULT_MARKET): Promise<ScrapeRecord> {
  const id = extractAsin(patch.asin) ?? patch.asin.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(id)) throw new Error("Enter a 10-character Amazon ASIN");

  const existing = await loadScrape(id);
  const now = new Date().toISOString();
  const domain = amazonDomain(marketplace);
  const url =
    typeof patch.url === "string" && /^https?:\/\//i.test(patch.url.trim())
      ? patch.url.trim()
      : existing?.url || `https://www.${domain}/dp/${id}`;

  const item: Record<string, any> = { ...(existing?.item ?? {}), asin: id, url };
  if (typeof patch.title === "string") item.title = patch.title.trim();
  if (patch.brand !== undefined) item.brand = typeof patch.brand === "string" ? patch.brand.trim() : null;
  if (patch.price !== undefined) {
    if (patch.price === null || !Number.isFinite(Number(patch.price))) {
      item.price = null;
    } else {
      item.price = {
        value: Number(patch.price),
        currency:
          typeof patch.currency === "string" && patch.currency.trim()
            ? patch.currency.trim()
            : existing?.summary?.currency || "₹",
      };
    }
  } else if (typeof patch.currency === "string" && item.price && typeof item.price === "object") {
    item.price = { ...item.price, currency: patch.currency.trim() };
  }
  if (Array.isArray(patch.features)) {
    item.features = patch.features.map((f) => String(f ?? "").trim()).filter(Boolean);
  }
  if (typeof patch.description === "string") item.description = patch.description.trim();

  const record: ScrapeRecord = {
    asin: id,
    url,
    scrapedAt: now,
    summary: summarize(item, id, url, now),
    item,
  };
  await mkdir(SCRAPE_DIR, { recursive: true });
  await writeFile(path.join(SCRAPE_DIR, `${id}.json`), JSON.stringify(record, null, 2), "utf8");
  return record;
}

/** Deletes a single cached ASIN scrape (or every cached scrape when `all` is true). */
export async function deleteScrape(asin?: string, all = false): Promise<number> {
  if (!existsSync(SCRAPE_DIR)) return 0;
  if (all) {
    let removed = 0;
    for (const name of await readdir(SCRAPE_DIR)) {
      if (!name.toLowerCase().endsWith(".json")) continue;
      await rm(path.join(SCRAPE_DIR, name), { force: true }).catch(() => {});
      removed += 1;
    }
    return removed;
  }
  const id = extractAsin(asin) ?? String(asin ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(id)) return 0;
  const file = path.join(SCRAPE_DIR, `${id}.json`);
  if (!existsSync(file)) return 0;
  await rm(file, { force: true });
  return 1;
}
