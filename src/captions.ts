/**
 * Caption and CTA writing for the Instagram composer.
 *
 * Uses cached/live Apify Amazon scrape data (title, brand, bullets, specs,
 * description) when available so AI writes grounded product copy and a strong
 * Amazon CTA. Tries Gemini first, then Groq, then a built-in template.
 */
import { amazonDomain, type ScrapeRecord } from "./amazon";
import { parseBrandHashtags, type IgBrandProfile } from "./branding";

export type CaptionResult = {
  text: string;
  cta: string;
  provider: "gemini" | "groq" | "template";
  product: string | null;
  usedScrape: boolean;
};

type Parts = { caption: string; cta: string; hashtags: string[] };
type Input = {
  asin: string;
  product?: string;
  brand: string;
  brandProfile?: Partial<IgBrandProfile> | null;
  count: number;
  marketplace?: string;
  mode?: "carousel" | "reel";
  scrape?: ScrapeRecord | null;
};

const decode = (value: string) =>
  value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

/** Reads the product title from the public Amazon page; null when it is blocked. */
export async function fetchProductTitle(asin: string): Promise<string | null> {
  if (!/^[A-Z0-9]{10}$/i.test(asin.trim())) return null;
  try {
    const res = await fetch(`https://www.amazon.in/dp/${encodeURIComponent(asin.trim())}`, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "accept-language": "en-IN,en;q=0.9",
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match = /<title>([\s\S]*?)<\/title>/i.exec(html);
    if (!match) return null;
    const title = decode(match[1])
      .replace(/\s+/g, " ")
      .split(/\s*:\s*Amazon\.[a-z.]+\s*:/i)[0]
      .trim();
    return title.slice(0, 220) || null;
  } catch {
    return null;
  }
}

function formatScrapeContext(scrape?: ScrapeRecord | null): string {
  if (!scrape) return "";
  const lines: string[] = [];
  const { summary, item } = scrape;

  if (summary?.brand) lines.push(`Brand: ${summary.brand}`);
  if (summary?.category) lines.push(`Category: ${summary.category}`);
  if (summary?.price != null) {
    const curr = summary.currency ?? "";
    const mrp = summary.listPrice != null && summary.listPrice > summary.price ? ` (MRP ${curr}${summary.listPrice})` : "";
    lines.push(`Current listing price: ${curr}${summary.price}${mrp}`);
  }

  const features = Array.isArray(item?.features)
    ? item.features
        .map((f) => String(f ?? "").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 6)
    : [];
  if (features.length) {
    lines.push("Key Features:");
    for (const bullet of features) {
      lines.push(`- ${bullet.slice(0, 220)}`);
    }
  }

  const attrs = Array.isArray(item?.attributes)
    ? item.attributes
        .map((a) => {
          const key = String(a?.key ?? "").replace(/\s+/g, " ").trim();
          const val = String(a?.value ?? "").replace(/\s+/g, " ").trim();
          return key && val && !/return\s+policy/i.test(key) ? `${key}: ${val}` : "";
        })
        .filter(Boolean)
        .slice(0, 8)
    : [];
  if (attrs.length) {
    lines.push(`Key Specs: ${attrs.join(" | ").slice(0, 360)}`);
  }

  const desc = typeof item?.description === "string" ? item.description.replace(/\s+/g, " ").trim() : "";
  if (desc) {
    lines.push(`Description: ${desc.slice(0, 600)}`);
  }

  return lines.join("\n");
}

function buildPrompt(
  input: Required<Pick<Input, "asin" | "brand" | "count">> & {
    product: string;
    marketplace: string;
    domain: string;
    mode: "carousel" | "reel";
    scrape?: ScrapeRecord | null;
    brandProfile?: Partial<IgBrandProfile> | null;
  },
) {
  const formatLine =
    input.mode === "reel"
      ? "The post: a short-form Instagram Reel video showcasing the product."
      : `The post: an Instagram carousel of ${input.count} product images and/or short clips.`;
  const styleRule =
    input.mode === "reel"
      ? "- Start with a short scroll-stopping hook, then 1–2 concise sentences, under 700 characters, concrete and confident. Never say 'swipe through'."
      : "- Two short paragraphs, under 900 characters, concrete and confident.";
  const scrapeContext = formatScrapeContext(input.scrape);
  const factSection = scrapeContext ? `\nVerified Amazon product facts (Apify):\n${scrapeContext}\n` : "\n";
  const groundingRule = scrapeContext
    ? "- Highlight real benefits and specs strictly from the Product title and Verified Amazon product facts above. Never invent unverified claims, ratings, or guarantees."
    : "- Only mention what the product name itself says. Never invent specs, prices, discounts, ratings or reviews.";

  const brandName = String(input.brandProfile?.brandName ?? "").trim();
  const niche = String(input.brandProfile?.niche ?? "").trim();
  const brandContext = [
    brandName && brandName.toLowerCase() !== input.brand.toLowerCase() ? `Page display name: ${brandName}` : "",
    niche ? `Page niche & voice: ${niche}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return `Write one Instagram caption for a product featured by @${input.brand} (${input.marketplace}).

Product: ${input.product || `Featured product`}
Brand handle: @${input.brand}
${brandContext ? `${brandContext}\n` : ""}${formatLine}${factSection}
Rules:
${styleRule}
${groundingRule}
- Never mention any Amazon ASIN code (like B0...) and never tell shoppers to search Amazon or tap link in bio.
- End with one clear, friendly call to action in "cta" telling shoppers to DM or comment "link" to get the product link (e.g. 'DM "link" or comment "link" to get the link of the product!').
- 6 to 10 lowercase hashtags, relevant to the product and not spammy (never include ASIN hashtags).

Reply with JSON only, no prose:
{"caption":"...","cta":"...","hashtags":["...","..."]}`;
}

const DEFAULT_DM_CTA = 'DM "link" or comment "link" to get the direct link of the product!';

function sanitizeCaptionCta(rawCta: string): string {
  const clean = rawCta.replace(/\bB0[A-Z0-9]{8}\b/gi, "").replace(/\s{2,}/g, " ").trim();
  if (!clean || /\bsearch\b.*\bamazon/i.test(clean) || !/\b(dm|link|comment)\b/i.test(clean)) {
    return DEFAULT_DM_CTA;
  }
  return clean;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const match = /\{[\s\S]*\}/.exec(raw);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseParts(raw: string): Parts | null {
  const json = extractJsonObject(raw);
  if (!json) return null;
  const caption = typeof json.caption === "string" ? json.caption.trim() : "";
  if (!caption) return null;
  const hashtags = Array.isArray(json.hashtags)
    ? json.hashtags.filter((tag): tag is string => typeof tag === "string")
    : [];
  const cta = typeof json.cta === "string" ? json.cta.trim() : "";
  return { caption, cta, hashtags };
}

function assemble(parts: Parts): string {
  const tags = [...new Set(parts.hashtags.map((tag) => `#${tag.replace(/^#+/, "").replace(/[^A-Za-z0-9_]/g, "")}`))]
    .filter((tag) => tag.length > 1 && !/^#b0[a-z0-9]{8}$/i.test(tag))
    .slice(0, 12);
  return [parts.caption.trim(), sanitizeCaptionCta(parts.cta), tags.join(" ")]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 2200);
}

async function queryGeminiJson(prompt: string, temperature = 0.85): Promise<Record<string, unknown> | null> {
  const key = (process.env.GEMINI_API_KEY ?? "").trim();
  if (!key) return null;
  const model = (process.env.GEMINI_MODEL ?? "").trim() || "gemini-3.8-flash";

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature, responseMimeType: "application/json" },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    let msg = "";
    try {
      msg = (JSON.parse(errText) as any)?.error?.message ?? "";
    } catch {
      // ignore non-json error bodies
    }
    throw new Error(`Gemini ${res.status}${msg ? `: ${msg}` : ""}`);
  }
  const json = (await res.json()) as any;
  const text = (json?.candidates?.[0]?.content?.parts ?? [])
    .map((part: any) => part?.text ?? "")
    .join("");
  return extractJsonObject(text);
}

async function queryGroqJson(prompt: string, temperature = 0.8): Promise<Record<string, unknown> | null> {
  const key = (process.env.GROQ_API_KEY ?? "").trim();
  if (!key) return null;
  const model = (process.env.GROQ_MODEL ?? "").trim() || "openai/gpt-oss-120b";

  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature,
        // gpt-oss spends part of this budget on hidden reasoning; too small a
        // budget comes back with empty content.
        max_completion_tokens: 2000,
        reasoning_effort: "low",
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "You reply with one JSON object and nothing else." },
          { role: "user", content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(35_000),
    });
    const json = (await res.json()) as any;
    if (!res.ok) {
      if ((res.status >= 500 || res.status === 429) && attempt === 1) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw new Error(`Groq ${res.status}: ${json?.error?.message ?? "failed"}`);
    }
    const parsed = extractJsonObject(json?.choices?.[0]?.message?.content ?? "");
    if (parsed || attempt === 2) return parsed;
    await new Promise((r) => setTimeout(r, 1200));
  }
  return null;
}

async function askAiJson<T>(
  prompt: string,
  parse: (obj: Record<string, unknown>) => T | null,
  temperature = 0.85,
): Promise<{ result: T; provider: "gemini" | "groq" } | null> {
  const failures: string[] = [];
  for (const [provider, run] of [
    ["gemini", () => queryGeminiJson(prompt, temperature)],
    ["groq", () => queryGroqJson(prompt, temperature)],
  ] as const) {
    try {
      const raw = await run();
      const parsed = raw ? parse(raw) : null;
      if (parsed) return { result: parsed, provider };
      failures.push(`${provider}: empty reply`);
    } catch (err) {
      failures.push(`${provider}: ${(err as Error).message}`);
    }
  }
  if (failures.length > 0) {
    console.warn(`  ! caption AI unavailable (${failures.join(" | ")}) — using the built-in template`);
  }
  return null;
}

function templateCaption(product: string, asin: string, brand: string, mode: "carousel" | "reel", _domain: string): Parts {
  const name = product || `this ${brand ? `@${brand} ` : ""}pick`;
  const cleanBrand = brand.replace(/^@/, "").replace(/[^A-Za-z0-9_]/g, "").toLowerCase();
  return {
    caption:
      mode === "reel"
        ? `${name}\n\nWatch it in action — clean, practical, and built for everyday use.`
        : `${name}\n\nAvailable now — swipe through to see every detail up close.`,
    cta: DEFAULT_DM_CTA,
    hashtags: [cleanBrand || "amazonfinds", "amazonfinds", "amazonindia", "homeimprovement", "amazonmusthaves", "shopnow"],
  };
}

export async function writeCaption(input: Input): Promise<CaptionResult> {
  const scrapedTitle =
    input.scrape?.summary?.title?.trim() ||
    (typeof input.scrape?.item?.title === "string" ? input.scrape.item.title.trim() : "") ||
    "";
  // Reuse cached scrape data when present instead of hitting Amazon live HTML again.
  const product =
    input.product?.trim() ||
    scrapedTitle ||
    (input.scrape ? "" : (await fetchProductTitle(input.asin)) || "");
  const brand = input.brand.replace(/^@/, "");
  const mode: "carousel" | "reel" = input.mode === "reel" ? "reel" : "carousel";
  const market = (input.marketplace ?? "IN").toUpperCase();
  const domain = amazonDomain(market);
  const usedScrape = Boolean(input.scrape);

  const extraTags = parseBrandHashtags(input.brandProfile?.hashtags);
  const prompt = buildPrompt({
    asin: input.asin,
    brand,
    count: Math.max(1, input.count),
    marketplace: market === "IN" ? "India" : market,
    domain,
    product,
    mode,
    scrape: input.scrape,
    brandProfile: input.brandProfile,
  });

  const ai = await askAiJson(
    prompt,
    (raw) => {
      const caption = typeof raw.caption === "string" ? raw.caption.trim() : "";
      if (!caption) return null;
      const hashtags = Array.isArray(raw.hashtags) ? raw.hashtags.filter((tag): tag is string => typeof tag === "string") : [];
      const cta = typeof raw.cta === "string" ? raw.cta.trim() : "";
      return { caption, cta, hashtags: [...extraTags, ...hashtags] };
    },
    0.9,
  );
  if (ai) {
    const cleanCta = sanitizeCaptionCta(ai.result.cta);
    return { text: assemble(ai.result), cta: cleanCta, provider: ai.provider, product: product || null, usedScrape };
  }

  const tpl = templateCaption(product, input.asin, brand, mode, domain);
  tpl.hashtags = [...extraTags, ...tpl.hashtags];
  return { text: assemble(tpl), cta: tpl.cta, provider: "template", product: product || null, usedScrape };
}

export type DmRepliesResult = {
  variations: string[];
  commentReplies: string[];
  provider: "gemini" | "groq" | "template";
  usedScrape: boolean;
};

function shortProductLabel(raw: string): string {
  const cleaned = raw
    .replace(/\s*[|\-–(].*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length >= 4 && cleaned.length <= 42 ? cleaned : "this pick";
}

function normalizeDmVariation(text: string, brand: string): string {
  let out = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!/\{name\}|\{username\}/i.test(out)) {
    out = `Hi {name}, ${out}`;
  }
  if (!/\{link\}/i.test(out)) {
    out = `${out} {link}`;
  }
  if (!/regards|best|warmly|cheers|team\s+@/i.test(out)) {
    out = `${out}\n\nRegards,\n@${brand}`;
  }
  return out.slice(0, 360).trim();
}

function normalizeCommentReplyVariation(text: string): string {
  let out = text
    .replace(/\{link\}|https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!/\{name\}|\{username\}/i.test(out)) {
    out = `Hi {name}, ${out}`;
  }
  return out.slice(0, 140).trim();
}

export function templateDmReplies(input: { product?: string; brand: string }): string[] {
  const brand = input.brand.replace(/^@+/, "") || "aurnecom";
  const label = shortProductLabel(input.product ?? "");
  return [
    `Hi {name}, thanks for commenting! Grab ${label} directly here: {link}\n\nRegards,\n@${brand}`,
    `Hey {name}! Here is the link for ${label} — tap below to check details & order: {link}\n\nBest regards,\n@${brand}`,
  ];
}

export function templateCommentReplies(): string[] {
  return [
    "Hi {name}, check your DM — just sent the link!",
    "Sent to your DMs, {name}! Check Message Requests if you don't see it.",
    "Link dropped in your DM, {name}! Please check your inbox.",
  ];
}

/**
 * Generates 1–2 short, personalized Instagram Auto-DM reply variations per Reel
 * plus 3 short public comment replies telling commenters to check their DM.
 */
export async function writeDmReplies(input: {
  asin?: string | null;
  product?: string;
  reelCaption?: string;
  brand: string;
  marketplace?: string;
  scrape?: ScrapeRecord | null;
  count?: 1 | 2;
}): Promise<DmRepliesResult> {
  const brand = input.brand.replace(/^@+/, "") || "aurnecom";
  const count = input.count === 1 ? 1 : 2;
  const scrapedTitle = input.scrape?.summary?.title?.trim() || "";
  const product = input.product?.trim() || scrapedTitle || "";
  const usedScrape = Boolean(input.scrape);
  const shortLabel = shortProductLabel(product);

  const contextLines = [
    product ? `Product: ${product}` : "",
    input.asin ? `ASIN: ${input.asin}` : "",
    input.reelCaption ? `Reel caption snippet: ${input.reelCaption.replace(/\s+/g, " ").trim().slice(0, 260)}` : "",
    formatScrapeContext(input.scrape),
  ]
    .filter(Boolean)
    .join("\n");

  const prompt = `Write ${count} distinct, very short Instagram DM auto-reply variations PLUS 3 distinct ultra-short public comment replies for @${brand}.

${contextLines || `Product reference: ${shortLabel}`}

Strict rules for EACH DM variation ("variations"):
- Keep it SHORT and natural like a real Instagram DM: max 220 characters total (2–3 short lines, NO hashtags).
- Start with the user's Instagram name placeholder verbatim: {name} (e.g., "Hi {name}," or "Hey {name}!").
- Include 1 concise, helpful CTA inviting them to view or order via the literal placeholder {link} (keep {link} exact, do NOT invent any URL).
- End on its own final line with a brief warm sign-off including Regards and @${brand} (e.g., "Regards,\\n@${brand}" or "Best regards,\\n@${brand}").

Strict rules for EACH public comment reply ("commentReplies"):
- Posted publicly under the user's comment AFTER sending the DM.
- Ultra-short (max 95 characters), friendly, natural variation telling them the link was sent via DM / inbox / Message Requests (e.g., "Hi {name}, check your DM — just sent the link!" or "Sent to your DMs, {name}! Check requests too.").
- MUST include {name}, MUST NOT include {link} or any URL, and each of the 3 should sound different so Instagram doesn't treat them as duplicate spam.

Reply with JSON only:
{"variations":["...","..."],"commentReplies":["...","...","..."]}`;

  const ai = await askAiJson(
    prompt,
    (raw) => {
      const list = Array.isArray(raw.variations)
        ? raw.variations.filter((x): x is string => typeof x === "string" && x.trim().length > 10)
        : [];
      if (list.length === 0) return null;
      const normalized = [...new Set(list.map((v) => normalizeDmVariation(v, brand)))].slice(0, count);
      if (normalized.length === 0) return null;
      const rawReplies = Array.isArray(raw.commentReplies)
        ? raw.commentReplies.filter((x): x is string => typeof x === "string" && x.trim().length > 8)
        : [];
      const commentReplies = rawReplies.length > 0
        ? [...new Set(rawReplies.map(normalizeCommentReplyVariation))].filter(Boolean).slice(0, 3)
        : templateCommentReplies();
      return { variations: normalized, commentReplies: commentReplies.length ? commentReplies : templateCommentReplies() };
    },
    0.85,
  );

  if (ai) {
    const variations =
      count === 2 && ai.result.variations.length === 1
        ? [ai.result.variations[0], templateDmReplies({ product, brand })[1]]
        : ai.result.variations;
    return { variations, commentReplies: ai.result.commentReplies, provider: ai.provider, usedScrape };
  }

  return {
    variations: templateDmReplies({ product, brand }).slice(0, count),
    commentReplies: templateCommentReplies(),
    provider: "template",
    usedScrape,
  };
}
