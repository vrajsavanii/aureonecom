/**
 * Everything site-specific lives here.
 *
 * You can edit the defaults below, or use the web UI's Settings panel
 * (`bun run ui`), which writes ./config.local.json and overrides them without
 * touching code. The local file is git-ignored.
 *
 * Selectors may list fallbacks separated by  ` |  ` — the first one that exists
 * on the page wins. Three ways to write one:
 *
 *   role=button:Continue                       a button/link whose label contains "Continue"
 *   text="Amazon"                              an element whose exact text is Amazon
 *   input[placeholder*="ASIN" i]               plain CSS
 *
 * How to get one: open the site in Chrome, right click the element, "Inspect",
 * then right click the highlighted line and copy "Copy selector".
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type SiteConfig = {
  /** Only for logging. */
  name: string;
  /** Index page that shows the "What should we work on?" tiles. */
  url: string;
  /** Two-letter marketplace used by the ASIN box (IN, US, UK...). */
  country: string;
  selectors: {
    /** The "Listings" tile. Required. */
    listingsTile: string;
    /** The "Amazon" tile on the listings page. Required. */
    amazonTile: string;
    /**
     * Optional: an entry under the sidebar's "Recent Work" for this product.
     * `{item}` = the ASIN. When it exists the run opens it instead of analysing the
     * product again, so repeated runs are fast and free.
     */
    recentWorkItem: string;
    /** The "Amazon ASIN, Walmart ID or product URL" box. Required. */
    productInput: string;
    /** The marketplace chip/dropdown next to it. Leave empty to keep the site default. */
    countryTrigger: string;
    /** The option to click inside that dropdown. `{country}` = IN, `{name}` = India. */
    countryOption: string;
    /** The "Continue" button that opens the describe screen. Required. */
    continueButton: string;
    /** Optional: the "describe what you want to generate" box on the next screen. */
    promptInput: string;
    /** Optional: the round submit arrow that actually starts the generation. */
    submitButton: string;
    /**
     * Optional: the "Go to Visuals" button on the strategy page. The arrow above
     * only runs the analysis; the visuals only exist after this is clicked.
     */
    visualsButton: string;
    /** The generated visuals/videos themselves. Required. */
    resultMedia: string;
    /**
     * Optional: an element that only exists once a generation has finished.
     * Leave empty to wait until more media appears than were there before.
     */
    readyMarker: string;
    /** Optional: per-result download button, clicked to save the full-res file. */
    downloadButton: string;
    /** Optional: the "Gallery Image" tile in the right-hand campaign panel. */
    galleryTile: string;
    /** Optional: the "Describe your idea" textarea inside Gallery Image. */
    galleryIdeaBox: string;
    /** Optional: the "Generate Visual" button inside Gallery Image. Set empty to skip extra images. */
    galleryGenerateButton: string;
    /** Optional legacy: the "Video" tile in the right-hand panel. */
    videoTile: string;
    /** Optional legacy: an option in the panel's format dropdown. `{name}` = the format. */
    videoFormatOption: string;
    /** Optional legacy: the "Describe your idea" box in that panel. */
    videoIdeaBox: string;
    /** Optional legacy: the orange "Generate Video" button. Empty skips video generation. */
    videoGenerateButton: string;
  };
  /** Optional number of extra high-conversion prompt images generated via Gallery Image (0 by default: default images + 3 Hindi Reels). */
  galleryImageCount: number;
  /** Prompt(s) entered in Gallery Image's "Describe your idea" box (one line per shot or a single high-conversion brief). */
  galleryPrompt: string;
  /** Legacy optional video formats (empty by default now that listings generate default + 3 prompt images). */
  videoFormats: string[];
  /** Legacy optional video prompt. */
  videoPrompt: string;
  /** Whether to stamp a centered bottom-safe-zone CTA pill overlay onto generated Reels. */
  reelCtaOverlayEnabled: boolean;
  /** Text rendered in the Reel CTA pill overlay (e.g. `Comment "DM" for Link`). */
  reelCtaOverlayText: string;
  timing: {
    /** How long a single generation may take before the run fails. */
    resultTimeoutMs: number;
    /** Extra pause after the result appears, so the page finishes loading it. */
    settleMs: number;
    /** How long one video may take before the run fails. */
    videoTimeoutMs: number;
  };
  output: {
    /** Results smaller than this many bytes are skipped (icons, avatars, 1px). */
    minBytes: number;
  };
};

const OVERRIDE_FILE = path.join(fileURLToPath(new URL("..", import.meta.url)), "config.local.json");

export const DEFAULT_GALLERY_PROMPTS = [
  "High-conversion lifestyle hero: show the product actively solving a real everyday problem in a bright modern Indian home, natural hand interaction, clean composition with clear focal point",
  "Conversion trust close-up: crisp macro studio angle showing durable build quality, real hand-held size scale context, and top ergonomic benefits with minimal bold callouts",
  "Ready-to-buy upgrade shot: aesthetic flat-lay with daily essentials under warm natural light showing effortless daily convenience and clear value contrast",
] as const;

export const DEFAULT_GALLERY_PROMPT = DEFAULT_GALLERY_PROMPTS.join("\n");

export const DEFAULT_VIDEO_PROMPT =
  '10s max Hindi Reel (<=10s, Hindi voiceover + Hindi text overlay in both Talking UGC & Listing Video; CTA: comment anything to get the product link): [0-2s Hook] Problem close-up in Hindi; [2-7s Demo] Real use & top 2 benefits; [7-10s CTA] End MUST speak clearly in Hindi & display closing text: "प्रोडक्ट लिंक पाने के लिए कुछ भी कमेंट करें, लिंक DM में पाएं"';

export const DEFAULT_REEL_CTA_OVERLAY = 'Comment "DM" for Link';

/**
 * Resolves `count` distinct high-conversion Gallery Image prompts from user input:
 * - 3+ non-empty lines (or `---` blocks): uses each line 1-to-1
 * - 1 custom prompt: pairs it with high-conversion angle cues so all shots vary
 * - empty: uses DEFAULT_GALLERY_PROMPTS
 */
export function resolveGalleryPrompts(rawPrompt: string | undefined | null, count = 3): string[] {
  const n = Math.max(0, Math.min(6, Math.round(Number(count) || 0)));
  if (n === 0) return [];
  const clean = String(rawPrompt ?? "").trim();
  if (!clean) {
    return Array.from({ length: n }, (_, i) => DEFAULT_GALLERY_PROMPTS[i % DEFAULT_GALLERY_PROMPTS.length]);
  }
  const blocks = (clean.includes("\n---") ? clean.split(/\n-{3,}\n/g) : clean.split(/\r?\n+/))
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("#"));

  if (blocks.length >= n) return blocks.slice(0, n);
  if (blocks.length === 1) {
    const base = blocks[0];
    return Array.from({ length: n }, (_, i) => {
      if (i === 0 && n === 1) return base;
      const cue = DEFAULT_GALLERY_PROMPTS[i % DEFAULT_GALLERY_PROMPTS.length];
      return `${base} (${cue})`;
    });
  }
  return Array.from({ length: n }, (_, i) => {
    if (i < blocks.length) return blocks[i];
    const cue = DEFAULT_GALLERY_PROMPTS[i % DEFAULT_GALLERY_PROMPTS.length];
    return `${blocks[0]} (${cue})`;
  });
}

const DEFAULTS: SiteConfig = {
  name: "Pixii — Listing Builder",
  url: "https://platform.pixii.ai/listing-builder",
  country: "IN",
  selectors: {
    listingsTile: 'role=button:Listings | text="Listings"',
    amazonTile: 'role=button:Amazon | text="Amazon"',
    recentWorkItem: 'role=link:Listing - {item} | text="Listing - {item}" | text=Listing - {item}',
    productInput: 'input[placeholder*="ASIN" i] | input[placeholder*="product" i] | input[type="text"]',
    countryTrigger: '[aria-label*="Amazon country" i] | [role="combobox"][aria-label*="ountry" i]',
    countryOption: 'role=option:{name} | text="{name}"',
    continueButton: "role=button:Continue | text=\"Continue\"",
    promptInput: 'textarea[aria-label*="Describe" i] | textarea',
    submitButton: 'role=button:Generate visuals | button[aria-label*="Generate" i]',
    visualsButton: 'role=button:Go to Visuals | text="Go to Visuals"',
    resultMedia: "main img, main video | img, video",
    readyMarker: "",
    downloadButton: "",
    galleryTile: 'role=button:Gallery Image | text="Gallery Image"',
    galleryIdeaBox:
      'textarea[placeholder*="lifestyle" i] | textarea[aria-label*="idea" i] | textarea[placeholder*="idea" i] | textarea[placeholder*="describe" i] | textarea',
    galleryGenerateButton: 'role=button:Generate Visual | text="Generate Visual"',
    videoTile: 'role=button:Video | text="Video"',
    videoFormatOption: 'role=menuitem:{name} | role=option:{name} | text="{name}"',
    videoIdeaBox:
      'textarea[aria-label*="idea" i] | textarea[placeholder*="idea" i] | textarea[aria-label*="prompt" i] | textarea[placeholder*="prompt" i] | textarea',
    videoGenerateButton: 'role=button:Generate Video | text="Generate Video"',
  },
  galleryImageCount: 0,
  galleryPrompt: DEFAULT_GALLERY_PROMPT,
  videoFormats: ["Talking UGC", "Talking UGC", "Listing Video"],
  videoPrompt: DEFAULT_VIDEO_PROMPT,
  reelCtaOverlayEnabled: true,
  reelCtaOverlayText: DEFAULT_REEL_CTA_OVERLAY,
  timing: {
    resultTimeoutMs: 900_000,
    settleMs: 4_000,
    videoTimeoutMs: 600_000,
  },
  output: {
    minBytes: 8_000,
  },
};

const REQUIRED = ["listingsTile", "amazonTile", "productInput", "continueButton", "resultMedia"] as const;
const SELECTOR_KEYS = [
  "listingsTile",
  "amazonTile",
  "recentWorkItem",
  "productInput",
  "countryTrigger",
  "countryOption",
  "continueButton",
  "promptInput",
  "submitButton",
  "visualsButton",
  "resultMedia",
  "readyMarker",
  "downloadButton",
  "galleryTile",
  "galleryIdeaBox",
  "galleryGenerateButton",
  "videoTile",
  "videoFormatOption",
  "videoIdeaBox",
  "videoGenerateButton",
] as const;

export function defaultConfig(): SiteConfig {
  return structuredClone(DEFAULTS);
}

/** Defaults, with ./config.local.json layered on top when it exists. */
export function loadConfig(): SiteConfig {
  const cfg = defaultConfig();
  if (!existsSync(OVERRIDE_FILE)) return cfg;

  try {
    const saved = JSON.parse(readFileSync(OVERRIDE_FILE, "utf8")) as Partial<SiteConfig>;
    if (typeof saved.name === "string" && saved.name.trim()) cfg.name = saved.name.trim();
    if (typeof saved.url === "string" && saved.url.trim()) cfg.url = saved.url.trim();
    if (typeof saved.country === "string" && saved.country.trim()) cfg.country = saved.country.trim();
    for (const key of SELECTOR_KEYS) {
      const value = saved.selectors?.[key];
      if (typeof value === "string") cfg.selectors[key] = value.trim();
    }
    if (typeof saved.galleryImageCount === "number" && Number.isFinite(saved.galleryImageCount)) {
      cfg.galleryImageCount = Math.max(0, Math.min(6, Math.round(saved.galleryImageCount)));
    }
    if (typeof saved.galleryPrompt === "string") {
      cfg.galleryPrompt = saved.galleryPrompt.trim();
    }
    if (Array.isArray(saved.videoFormats)) {
      cfg.videoFormats = saved.videoFormats
        .filter((f): f is string => typeof f === "string")
        .map((f) => f.trim())
        .filter(Boolean);
    }
    if (typeof saved.videoPrompt === "string") {
      cfg.videoPrompt = saved.videoPrompt.trim();
    }
    if (typeof saved.reelCtaOverlayEnabled === "boolean") {
      cfg.reelCtaOverlayEnabled = saved.reelCtaOverlayEnabled;
    }
    if (typeof saved.reelCtaOverlayText === "string") {
      cfg.reelCtaOverlayText = saved.reelCtaOverlayText.trim();
    }
  } catch {
    // A corrupt override file must not stop the app — fall back to defaults.
  }

  return cfg;
}

export function saveConfig(cfg: SiteConfig): void {
  const out = {
    name: cfg.name,
    url: cfg.url,
    country: cfg.country,
    selectors: cfg.selectors,
    galleryImageCount: cfg.galleryImageCount,
    galleryPrompt: cfg.galleryPrompt,
    videoFormats: cfg.videoFormats,
    videoPrompt: cfg.videoPrompt,
    reelCtaOverlayEnabled: cfg.reelCtaOverlayEnabled,
    reelCtaOverlayText: cfg.reelCtaOverlayText,
  };
  writeFileSync(OVERRIDE_FILE, `${JSON.stringify(out, null, 2)}\n`, "utf8");
}

/** Human-readable list of things still unset. Empty means ready to run. */
export function configProblems(cfg: SiteConfig): string[] {
  const problems: string[] = [];
  const s = cfg.selectors;
  const labels: Record<(typeof REQUIRED)[number], string> = {
    listingsTile: "Listings tile",
    amazonTile: "Amazon tile",
    productInput: "ASIN input",
    continueButton: "Continue button",
    resultMedia: "Result media",
  };

  if (!cfg.url.startsWith("http")) problems.push("Site URL must start with http:// or https://");
  if (cfg.url.includes("example.com")) problems.push("Site URL is still the placeholder");

  for (const key of REQUIRED) {
    if (!s[key].trim()) problems.push(`${labels[key]} selector is empty`);
  }
  if (s.resultMedia.trim() === "img") {
    problems.push("Result media selector is still just 'img' — narrow it to the generated visuals");
  }

  return problems;
}
