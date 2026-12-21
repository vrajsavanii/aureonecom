/**
 * Content Studio AI Copilot (`src/agent.ts`).
 *
 * Lets users interact naturally in chat to manage the Pixii account pool
 * (add mails, rotate, mark used/unused), scrape Amazon ASINs, start background
 * Pixii generations, and draft AI captions + publish Carousels/Reels to
 * Instagram — even in an automated background pipeline (ASIN -> generate -> post).
 *
 * Supports native tool calling via Groq -> Gemini, with a deterministic command
 * router fallback so core workflows also work reliably offline / in tests.
 */
import { extractSharedPasswordDirective, type PublicAccountView, type PublicPoolSnapshot } from "./accounts";
import type { ScrapeRecord } from "./amazon";
import type { CarouselMusicOption } from "./audio";
import type { CaptionResult } from "./captions";
import type { PublishTarget } from "./instagram";

export type { PublishTarget };

export type ChatAction = {
  tool: string;
  summary: string;
  ok: boolean;
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  actions?: ChatAction[];
};

export type PublishMode = "carousel" | "reel";

export type StudioLibraryItem = {
  asin: string;
  latestSavedAt: string | null;
  generations: Array<{
    runId: string;
    generationId: string;
    savedAt: string | null;
    carousels: Array<{ name: string }>;
    reels: Array<{ name: string }>;
    published: Array<{ mode: PublishMode; mediaId: string; permalink: string | null; publishedAt: string }>;
  }>;
};

export type StudioSnapshot = {
  country: string;
  running: boolean;
  progress: { phase: string; item: string | null; note: string; runId: string | null };
  accounts: PublicPoolSnapshot;
  instagram: { connected: boolean; username: string | null; igUserId: string | null; brand: string; error: string | null };
  igAccounts?: Array<{ igUserId: string; username: string; active: boolean }>;
  library: StudioLibraryItem[];
  scrapes: Array<{ asin: string; title: string; brand: string | null; price: number | null; currency: string | null }>;
};

export type PublishResult = {
  mediaId: string;
  permalink: string | null;
  mode: PublishMode;
  username: string;
  caption?: string;
  provider?: string;
  platforms?: PublishTarget[];
  fbPageName?: string | null;
  fbPostId?: string | null;
  fbPermalink?: string | null;
  fbError?: string | null;
};

export type AgentDeps = {
  getSnapshot: () => Promise<StudioSnapshot>;
  addAccounts: (input: { bulk?: string; email?: string; password?: string; label?: string }) => Promise<{
    added: number;
    skipped: number;
    updated?: number;
    needsPasswordEmails?: string[];
    nextAccountCanRun?: boolean;
    accounts: PublicAccountView[];
    nextAccountLabel: string | null;
    alreadyExisted?: boolean;
  }>;
  connectInstagram?: (input: { token: string; igUserId?: string }) => Promise<{
    connected: boolean;
    username: string | null;
    igUserId: string | null;
    accounts?: Array<{ igUserId: string; username: string; active: boolean }>;
    days?: number | null;
  }>;
  manageAccount: (input: {
    action: "list" | "rotate" | "mark_used" | "mark_unused" | "enable" | "disable" | "remove" | "remove_used";
    accountQuery?: string;
  }) => Promise<{ message: string; pool: PublicPoolSnapshot }>;
  scrapeAsin: (asin: string, refresh?: boolean) => Promise<ScrapeRecord & { cached?: boolean }>;
  writeCaption?: (input: {
    asin: string;
    mode?: PublishMode;
    product?: string;
    useApify?: boolean;
  }) => Promise<CaptionResult & { scrapeCached?: boolean }>;
  startGeneration: (input: {
    asin: string;
    asins?: string[];
    country?: string;
    prompt?: string;
    galleryPrompt?: string;
    galleryImageCount?: number;
    videoFormats?: string[] | string;
    videoPrompt?: string;
    concurrency?: number;
    autoVerify?: boolean;
    forceFresh?: boolean;
    targetAccount?: string;
  }) => Promise<{
    queued: boolean;
    asin: string;
    queuedAsins?: string[];
    accountLabel: string | null;
    accountEmail: string | null;
  }>;
  verifyOrRerunAsins?: (input: {
    asin?: string;
    autoQueue?: boolean;
    forceFresh?: boolean;
    concurrency?: number;
  }) => Promise<{
    scanned: number;
    repairedFiles: number;
    incompleteAsins: string[];
    queuedAsins: string[];
    skippedActive: string[];
  }>;
  publishAsin: (input: {
    asin: string;
    modes: PublishMode[];
    caption?: string;
    useApify?: boolean;
    music?: CarouselMusicOption | null;
    targetAccount?: string;
    platforms?: PublishTarget[];
  }) => Promise<{ runId: string; asin: string; published: PublishResult[]; captions: CaptionResult[] }>;
  publishBatch?: (input: {
    asins?: string[];
    modes: PublishMode[];
    concurrency?: number;
    music?: CarouselMusicOption | null;
    useApify?: boolean;
    targetAccount?: string;
    platforms?: PublishTarget[];
  }) => Promise<{
    queuedCount: number;
    skipped: Array<{ asin: string; reason: string }>;
    jobs: Array<{ id: string; asin: string; mode: PublishMode; phase: string }>;
  }>;
  runPipeline: (input: {
    asin: string;
    publishModes: PublishMode[];
    country?: string;
    prompt?: string;
    targetAccount?: string;
    platforms?: PublishTarget[];
  }) => Promise<
    | { stage: "published_existing"; runId: string; asin: string; published: PublishResult[] }
    | { stage: "started_background"; asin: string; accountLabel: string | null; publishModes: PublishMode[] }
  >;
  manageReelAutoDm?: (input: {
    action: "list" | "set" | "delete" | "run" | "test";
    mediaId?: string;
    asin?: string;
    link?: string;
    message?: string;
    commentReplyEnabled?: boolean;
    commentReplies?: string[];
    keywords?: string;
    enabled?: boolean;
  }) => Promise<unknown>;
};

type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

const AGENT_TOOLS: ToolSpec[] = [
  {
    name: "get_studio_status",
    description:
      "Read current Pixii account pool (emails, used/unused/next), active background generation status, connected Instagram handle, cached Amazon scrapes, and generated ASINs (carousel images & reel videos).",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "add_accounts_pool",
    description:
      "Add or update Pixii email accounts in the pool. Accepts bulk multiline text (email:password, email,password, email password, label | email | password, bare email, or shared-password lines/clauses like 'same password: <pw>') or single email/password/label fields. Updates missing/changed passwords on existing accounts and keeps used mails marked used.",
    parameters: {
      type: "object",
      properties: {
        accountsText: { type: "string", description: "Multiline list or single account string (email:password or email password)" },
        email: { type: "string" },
        password: { type: "string" },
        label: { type: "string" },
      },
    },
  },
  {
    name: "connect_instagram_account",
    description:
      "Connect or update a Meta/Instagram Page access token (EAA... or IG...) and optionally target a specific IG user ID.",
    parameters: {
      type: "object",
      properties: {
        token: { type: "string", description: "Meta/Instagram access token (never repeat it back in prose)" },
        igUserId: { type: "string", description: "Optional specific IG user ID to select" },
      },
      required: ["token"],
    },
  },
  {
    name: "manage_accounts_pool",
    description: "Inspect, rotate/switch next, mark used/unused, enable/disable, remove one account, or remove all used accounts in the Pixii pool.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "rotate", "mark_used", "mark_unused", "enable", "disable", "remove", "remove_used"] },
        accountQuery: { type: "string", description: "Account email, label, or id substring when targeting a specific account" },
      },
      required: ["action"],
    },
  },
  {
    name: "scrape_asin",
    description:
      "Return cached Amazon product title, brand, price, bullets, and images if already scraped (no duplicate Apify run), or scrape once via Apify if missing. Never set refresh=true unless explicitly asked to re-scrape.",
    parameters: {
      type: "object",
      properties: {
        asin: { type: "string", description: "10-character Amazon ASIN (e.g. B0HS84CF1R)" },
        refresh: { type: "boolean", description: "Force live re-scrape even if cached" },
      },
      required: ["asin"],
    },
  },
  {
    name: "write_caption",
    description:
      "Write an Instagram Carousel or Reel caption + CTA for an ASIN. Automatically reuses already-scraped Amazon product info without re-scraping Apify (only scrapes once if uncached).",
    parameters: {
      type: "object",
      properties: {
        asin: { type: "string", description: "10-character Amazon ASIN" },
        mode: { type: "string", enum: ["carousel", "reel"], description: "Caption format (default 'carousel')" },
        product: { type: "string", description: "Optional product name override" },
      },
      required: ["asin"],
    },
  },
  {
    name: "start_generation",
    description:
      "Start Pixii image & video generation in the background for one or multiple ASINs in parallel using separate unused Pixii accounts (generates default listing images + 3 high-conversion Gallery Image shots + 3 Hindi DM-link Reels). Automatically marks accounts used when done.",
    parameters: {
      type: "object",
      properties: {
        asin: { type: "string", description: "10-character Amazon ASIN or Amazon URL" },
        asins: {
          type: "array",
          items: { type: "string" },
          description: "Multiple ASINs to generate concurrently in parallel (uses 1 Pixii account per worker)",
        },
        country: { type: "string", description: "Optional 2-letter marketplace (e.g. IN, US)" },
        prompt: { type: "string", description: "Optional creative instruction" },
        galleryPrompt: {
          type: "string",
          description: "Optional prompt (single or 3 lines) for the 3 high-conversion Gallery Image shots generated after default images",
        },
        galleryImageCount: { type: "number", description: "Optional extra Gallery Image count (0–6, default 3)" },
        videoFormats: {
          type: "array",
          items: { type: "string" },
          description: "Optional Reel formats to generate (default ['Talking UGC','Talking UGC','Listing Video']; pass [] to skip videos)",
        },
        videoPrompt: {
          type: "string",
          description: "Optional prompt for Hindi DM-link Reels (defaults to 10s Hindi hook + demo + comment-for-DM-link CTA)",
        },
        concurrency: { type: "number", description: "Max parallel workers (1–5, default 5)" },
        autoVerify: { type: "boolean", description: "Verify completed files and auto-rerun if images/reels are missing (default true)" },
        forceFresh: { type: "boolean", description: "Force a fresh full generation instead of opening Recent Work" },
        targetAccount: { type: "string", description: "Optional target Instagram @username or igUserId for per-page branding & watermark" },
      },
      required: [],
    },
  },
  {
    name: "publish_asin_to_instagram",
    description:
      "Write Apify-grounded AI caption(s) and publish already-generated Carousel images and/or Reel video for an ASIN to the connected Instagram account and optionally its linked Facebook Page. Carousel + Reel modes publish in parallel.",
    parameters: {
      type: "object",
      properties: {
        asin: { type: "string", description: "10-character Amazon ASIN that already has generated media" },
        modes: {
          type: "array",
          items: { type: "string", enum: ["carousel", "reel"] },
          description: "Which formats to post. Default ['carousel'] unless user asks for reel or both.",
        },
        platforms: {
          type: "array",
          items: { type: "string", enum: ["instagram", "facebook"] },
          description: "Target destinations (['instagram'], ['facebook'], or ['instagram','facebook']). Omit to default to ['instagram'].",
        },
        caption: { type: "string", description: "Optional custom caption; leave omitted to auto-generate AI caption from Apify" },
        targetAccount: { type: "string", description: "Optional connected Instagram @username or igUserId to publish onto instead of default" },
        instrumentalPreset: {
          type: "string",
          enum: ["lofi-chill", "warm-piano", "ambient-zen", "upbeat-acoustic"],
          description: "Optional built-in instrumental song for Carousel posts",
        },
        musicDelivery: {
          type: "string",
          enum: ["carousel_slide1", "slideshow_reel"],
          description: "How carousel instrumental audio should be packaged (carousel_slide1 keeps swipeable Carousel; slideshow_reel converts slides to musical Reel)",
        },
      },
      required: ["asin"],
    },
  },
  {
    name: "publish_parallel_batch",
    description:
      "Publish multiple generated ASINs to Instagram concurrently in parallel (Carousels, Reels, or both, with optional built-in instrumental music for carousels). Automatically drafts missing AI captions.",
    parameters: {
      type: "object",
      properties: {
        asins: {
          type: "array",
          items: { type: "string" },
          description: "10-character ASINs to publish in parallel (omit to publish all ready unposted ASINs)",
        },
        modes: {
          type: "array",
          items: { type: "string", enum: ["carousel", "reel"] },
          description: "Formats to publish per ASIN (e.g. ['carousel'], ['reel'], or ['carousel','reel'])",
        },
        platforms: {
          type: "array",
          items: { type: "string", enum: ["instagram", "facebook"] },
          description: "Target destinations (['instagram'], ['facebook'], or ['instagram','facebook'])",
        },
        concurrency: { type: "number", description: "Parallel publish workers (1–5, default 3)" },
        instrumentalPreset: {
          type: "string",
          enum: ["lofi-chill", "warm-piano", "ambient-zen", "upbeat-acoustic"],
          description: "Optional built-in instrumental song applied to carousels",
        },
        musicDelivery: {
          type: "string",
          enum: ["carousel_slide1", "slideshow_reel"],
          description: "Delivery mode when instrumentalPreset is selected",
        },
      },
      required: [],
    },
  },
  {
    name: "run_asin_pipeline",
    description:
      "End-to-end ASIN workflow: if assets exist, immediately drafts AI caption(s) and posts to Instagram; if not generated yet, starts Pixii generation in the background and automatically posts Carousel/Reel to Instagram as soon as generation completes.",
    parameters: {
      type: "object",
      properties: {
        asin: { type: "string", description: "10-character Amazon ASIN" },
        publishModes: {
          type: "array",
          items: { type: "string", enum: ["carousel", "reel"] },
          description: "Formats to publish once assets are ready (e.g. ['carousel'], ['reel'], or ['carousel','reel'])",
        },
        platforms: {
          type: "array",
          items: { type: "string", enum: ["instagram", "facebook"] },
          description: "Optional destinations (['instagram'], ['facebook'], or ['instagram','facebook'])",
        },
        country: { type: "string" },
        prompt: { type: "string" },
        targetAccount: { type: "string", description: "Optional connected Instagram @username or igUserId to publish onto instead of default" },
      },
      required: ["asin", "publishModes"],
    },
  },
  {
    name: "manage_reel_autodm",
    description:
      "List published Instagram Reels and configure or run per-Reel Auto-DM Private Reply mappings (product link, DM template, trigger keywords). Only applies to published Reels.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "set", "delete", "run", "test"] },
        mediaId: { type: "string", description: "Published Reel Instagram mediaId" },
        asin: { type: "string", description: "ASIN associated with a published Reel (used to match if mediaId omitted)" },
        link: { type: "string", description: "Product/affiliate https URL to DM commenters" },
        message: { type: "string", description: "DM template (supports {name}, {username}, {link}, @{brand})" },
        commentReplyEnabled: { type: "boolean", description: "Post a short public reply on the comment after sending DM (default true)" },
        commentReplies: { type: "array", items: { type: "string" }, description: "Up to 4 short comment-reply variations (e.g. 'Check your DM!')" },
        keywords: { type: "string", description: "Comma-separated keywords; omit/empty to reply to all comments" },
        enabled: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "verify_or_rerun_asin",
    description:
      "Verify all generated ASINs (or a specific ASIN) for missing carousel images or reels, recover any missing saved media URLs over HTTP without spending credits, and optionally queue incomplete or targeted ASINs to rerun cleanly.",
    parameters: {
      type: "object",
      properties: {
        asin: { type: "string", description: "Optional 10-character ASIN to verify/rerun; omit to check all generated ASINs" },
        autoQueue: { type: "boolean", description: "Queue still-incomplete ASINs (or the target ASIN when forceFresh=true) for regeneration (default true)" },
        forceFresh: { type: "boolean", description: "Force fresh generation for the specified ASIN even if already complete" },
        concurrency: { type: "number", description: "Max parallel workers (1–5, default 5)" },
      },
      required: [],
    },
  },
];

const SYSTEM_PROMPT = `You are the Content Studio Assistant — an interactive operator for an Amazon-to-Instagram content automation workspace.

Capabilities via your tools:
1. Pool management: add Pixii emails/passwords (add_accounts_pool), switch/rotate, mark used/unused, enable/disable, inspect status. Each Pixii mail runs 1 new generation, marks Used automatically, and switches to the next mail.
2. Amazon Scraping & Reuse: fetch product facts/bullets/pricing via Apify (scrape_asin), or write captions directly with write_caption. Once an ASIN has been scraped once, write_caption and publishing automatically reuse its cached data from disk — NEVER call scrape_asin with refresh=true unless the user explicitly asks to re-scrape.
3. Background Generation: start generating default listing images + 3 high-conversion prompt images + 3 Hindi DM-link Reels via Pixii (start_generation). Runs in the background so the user can keep browsing Posts/Home/History.
4. Instagram Publishing & End-to-End Pipeline: share an ASIN on Instagram by drafting grounded AI captions (from Apify) and posting Carousel and/or Reel (publish_asin_to_instagram when generated assets already exist, or run_asin_pipeline when user wants generate -> auto-post).

Strict Rules:
- Never expose or repeat passwords or secret API tokens in replies.
- ONLY execute actions requested in the user's LATEST message. Never repeat or re-trigger ASIN generations, scrapes, or publishes mentioned only in older messages unless explicitly requested again now.
- Always check get_studio_status before claiming which ASINs, assets, or accounts exist.
- Only execute publish_asin_to_instagram or run_asin_pipeline when the user asks to post/publish/share on Instagram. If the user pastes only a bare ASIN without instructions, check get_studio_status and ask cleanly whether they want to Generate, Scrape, or Generate + Post (Carousel/Reel/Both).
- When the user specifies "reel", publish/queue ["reel"]. When "carousel", ["carousel"]. When "both" or "carousel and reel", ["carousel","reel"]. When they say "post/share <ASIN> on insta" without specifying format, default to ["carousel"].
- Never invent media IDs, permalinks, or filenames — report strictly what tool outputs returned. Keep replies concise, actionable, and easy to read.`;

function normalizeAsin(raw: unknown): string {
  const s = String(raw ?? "").trim().toUpperCase();
  const urlMatch = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i.exec(s);
  if (urlMatch) return urlMatch[1].toUpperCase();
  const tokenMatch = /\b(B0[A-Z0-9]{8}|[A-Z0-9]{10})\b/.exec(s);
  return tokenMatch ? tokenMatch[1].toUpperCase() : s;
}

function normalizeModes(raw: unknown): PublishMode[] {
  if (Array.isArray(raw)) {
    const out: PublishMode[] = [];
    for (const v of raw) {
      if (v === "carousel" || v === "reel") {
        if (!out.includes(v)) out.push(v);
      }
    }
    if (out.length > 0) return out;
  }
  return ["carousel"];
}

function normalizePlatforms(raw: unknown): PublishTarget[] | undefined {
  if (Array.isArray(raw)) {
    const out: PublishTarget[] = [];
    for (const v of raw) {
      const s = String(v ?? "").trim().toLowerCase();
      if (s === "instagram" || s === "ig") {
        if (!out.includes("instagram")) out.push("instagram");
      } else if (s === "facebook" || s === "fb") {
        if (!out.includes("facebook")) out.push("facebook");
      }
    }
    return out.length > 0 ? out : undefined;
  }
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "both") return ["instagram", "facebook"];
    if (s === "facebook" || s === "fb") return ["facebook"];
    if (s === "instagram" || s === "ig") return ["instagram"];
  }
  return undefined;
}

function formatPublishResultSummary(p: PublishResult): string {
  const parts: string[] = [];
  const hasIg = !p.platforms || p.platforms.includes("instagram");
  if (hasIg) parts.push(`@${p.username}: ${p.permalink ?? p.mediaId}`);
  if (p.fbPostId) parts.push(`FB ${p.fbPageName || "Page"}: ${p.fbPermalink ?? p.fbPostId}`);
  if (p.fbError && !p.fbPostId) parts.push(`FB skipped: ${p.fbError}`);
  return `${p.mode.toUpperCase()} (${parts.join(" | ") || p.permalink || p.mediaId})`;
}

function summarizeSnapshot(s: StudioSnapshot) {
  return {
    country: s.country,
    running: s.running,
    progress: s.progress,
    instagram: s.instagram.connected ? `@${s.instagram.username} (connected)` : `Disconnected (${s.instagram.error ?? "no token"})`,
    instagramAccounts: s.igAccounts ?? [],
    pixiiPool: {
      total: s.accounts.total,
      used: s.accounts.usedCount,
      unusedRunnable: s.accounts.accounts.filter((a) => a.enabled && a.status !== "used" && a.status !== "exhausted").length,
      nextAccount: s.accounts.accounts.find((a) => a.isNext)?.email || s.accounts.activeAccountId,
      accounts: s.accounts.accounts.map((a) => ({
        id: a.id,
        label: a.label,
        email: a.email,
        status: a.status,
        generations: a.generations,
        isNext: a.isNext,
      })),
    },
    generatedAsins: s.library.map((item) => ({
      asin: item.asin,
      carousels: item.generations[0]?.carousels.length ?? 0,
      reels: item.generations[0]?.reels.length ?? 0,
      published: item.generations[0]?.published ?? [],
    })),
    scrapedAsins: s.scrapes.map((x) => ({ asin: x.asin, title: x.title, brand: x.brand })),
  };
}

export async function executeAgentTool(
  name: string,
  args: Record<string, unknown>,
  deps: AgentDeps,
): Promise<{ ok: boolean; summary: string; data: unknown }> {
  try {
    switch (name) {
      case "get_studio_status": {
        const snap = summarizeSnapshot(await deps.getSnapshot());
        return {
          ok: true,
          summary: `${snap.pixiiPool.unusedRunnable}/${snap.pixiiPool.total} unused mails · ${snap.generatedAsins.length} ASINs ready`,
          data: snap,
        };
      }
      case "add_accounts_pool": {
        const res = await deps.addAccounts({
          bulk: typeof args.accountsText === "string" ? args.accountsText : undefined,
          email: typeof args.email === "string" ? args.email : undefined,
          password: typeof args.password === "string" ? args.password : undefined,
          label: typeof args.label === "string" ? args.label : undefined,
        });
        const parts = [`Added ${res.added} mail(s)`];
        if (res.updated) parts.push(`updated password for ${res.updated}`);
        if (res.skipped) parts.push(`preserved ${res.skipped} existing`);
        if (res.needsPasswordEmails?.length) parts.push(`${res.needsPasswordEmails.length} need password or Sign in`);
        return {
          ok: true,
          summary: parts.join(", "),
          data: {
            added: res.added,
            skipped: res.skipped,
            updated: res.updated ?? 0,
            needsPasswordEmails: res.needsPasswordEmails ?? [],
            nextAccountCanRun: res.nextAccountCanRun ?? Boolean(res.nextAccountLabel),
            totalPool: res.accounts.length,
            nextAccount: res.nextAccountLabel,
          },
        };
      }
      case "connect_instagram_account": {
        if (!deps.connectInstagram) throw new Error("Instagram token connection is not enabled in this runner");
        const token = String(args.token ?? "").trim();
        const igUserId = typeof args.igUserId === "string" ? args.igUserId.trim() : undefined;
        if (!token) throw new Error("Missing Meta/Instagram access token");
        const res = await deps.connectInstagram({ token, ...(igUserId ? { igUserId } : {}) });
        const handle = res.username ? `@${res.username}` : res.igUserId || "account";
        return {
          ok: true,
          summary: `Connected Instagram ${handle}${res.days ? ` (${res.days}-day token)` : ""}`,
          data: {
            connected: res.connected,
            username: res.username,
            igUserId: res.igUserId,
            accounts: res.accounts ?? [],
            days: res.days ?? null,
          },
        };
      }
      case "manage_accounts_pool": {
        const action = String(args.action ?? "list") as
          | "list"
          | "rotate"
          | "mark_used"
          | "mark_unused"
          | "enable"
          | "disable"
          | "remove"
          | "remove_used";
        const accountQuery = typeof args.accountQuery === "string" ? args.accountQuery : undefined;
        const res = await deps.manageAccount({ action, accountQuery });
        return { ok: true, summary: res.message, data: res };
      }
      case "scrape_asin": {
        const asin = normalizeAsin(args.asin);
        const rec = await deps.scrapeAsin(asin, args.refresh === true);
        const cached = Boolean((rec as { cached?: boolean }).cached);
        return {
          ok: true,
          summary: `${cached ? "Loaded cached info for" : "Scraped"} ${rec.asin}: ${(rec.summary.title ?? "").slice(0, 60)}${cached ? " (no re-scrape needed)" : ""}`,
          data: {
            asin: rec.asin,
            cached,
            title: rec.summary.title,
            brand: rec.summary.brand,
            price: rec.summary.price,
            currency: rec.summary.currency,
            bullets: (rec.item?.features ?? []).slice(0, 5),
          },
        };
      }
      case "write_caption": {
        if (!deps.writeCaption) throw new Error("Caption writer is not enabled in this runner");
        const asin = normalizeAsin(args.asin);
        const mode: PublishMode = args.mode === "reel" ? "reel" : "carousel";
        const product = typeof args.product === "string" ? args.product : undefined;
        const cap = await deps.writeCaption({ asin, mode, product, useApify: true });
        const sourceNote = cap.usedScrape
          ? cap.scrapeCached !== false
            ? "reused cached ASIN info — no re-scrape"
            : "scraped once via Apify & saved"
          : "no Apify scrape data";
        return {
          ok: true,
          summary: `Wrote ${mode} caption for ${asin} (${cap.provider}, ${sourceNote})`,
          data: {
            asin,
            mode,
            text: cap.text,
            cta: cap.cta,
            provider: cap.provider,
            usedScrape: cap.usedScrape,
            scrapeCached: cap.scrapeCached !== false,
          },
        };
      }
      case "start_generation": {
        const rawList = Array.isArray(args.asins)
          ? args.asins.map((x) => normalizeAsin(x)).filter(Boolean)
          : [];
        const single = args.asin ? normalizeAsin(args.asin) : "";
        const asins = [...new Set([...rawList, ...(single ? [single] : [])])];
        if (asins.length === 0) throw new Error("Provide at least one 10-character Amazon ASIN");
        const targetAccount = typeof args.targetAccount === "string" && args.targetAccount.trim() ? args.targetAccount.trim() : undefined;
        const res = await deps.startGeneration({
          asin: asins[0],
          ...(asins.length > 1 ? { asins } : {}),
          country: typeof args.country === "string" ? args.country : undefined,
          prompt: typeof args.prompt === "string" ? args.prompt : undefined,
          ...(typeof args.galleryPrompt === "string" && args.galleryPrompt.trim() ? { galleryPrompt: args.galleryPrompt.trim() } : {}),
          ...(typeof args.galleryImageCount === "number" ? { galleryImageCount: args.galleryImageCount } : {}),
          ...(Array.isArray(args.videoFormats)
            ? { videoFormats: args.videoFormats.map((x) => String(x ?? "").trim()).filter(Boolean) }
            : typeof args.videoFormats === "string" && args.videoFormats.trim()
              ? { videoFormats: args.videoFormats.trim() }
              : {}),
          ...(typeof args.videoPrompt === "string" && args.videoPrompt.trim() ? { videoPrompt: args.videoPrompt.trim() } : {}),
          ...(typeof args.concurrency === "number" ? { concurrency: args.concurrency } : {}),
          ...(typeof args.autoVerify === "boolean" ? { autoVerify: args.autoVerify } : {}),
          ...(typeof args.forceFresh === "boolean" ? { forceFresh: args.forceFresh } : {}),
          ...(targetAccount ? { targetAccount } : {}),
        });
        const label = res.queuedAsins && res.queuedAsins.length > 1 ? res.queuedAsins.join(", ") : res.asin;
        return {
          ok: true,
          summary: `Started background generation for ${label}${res.accountEmail ? ` (first worker: ${res.accountEmail})` : ""}`,
          data: res,
        };
      }
      case "publish_asin_to_instagram": {
        const asin = normalizeAsin(args.asin);
        const modes = normalizeModes(args.modes);
        const platforms = normalizePlatforms(args.platforms);
        const presetId = typeof args.instrumentalPreset === "string" && args.instrumentalPreset.trim() ? args.instrumentalPreset.trim() : null;
        const delivery = args.musicDelivery === "slideshow_reel" ? "slideshow_reel" : "carousel_slide1";
        const targetAccount = typeof args.targetAccount === "string" && args.targetAccount.trim() ? args.targetAccount.trim() : undefined;
        const res = await deps.publishAsin({
          asin,
          modes,
          caption: typeof args.caption === "string" ? args.caption : undefined,
          useApify: true,
          ...(targetAccount ? { targetAccount } : {}),
          ...(platforms ? { platforms } : {}),
          ...(presetId ? { music: { source: "preset", presetId, delivery } } : {}),
        });
        return {
          ok: true,
          summary: `Published ${res.published.map(formatPublishResultSummary).join(", ")}`,
          data: res,
        };
      }
      case "publish_parallel_batch": {
        if (!deps.publishBatch) throw new Error("Parallel batch publish is not enabled in this runner");
        const asins = Array.isArray(args.asins)
          ? [...new Set(args.asins.map((x) => normalizeAsin(x)).filter(Boolean))]
          : undefined;
        const modes = normalizeModes(args.modes);
        const platforms = normalizePlatforms(args.platforms);
        const presetId = typeof args.instrumentalPreset === "string" && args.instrumentalPreset.trim() ? args.instrumentalPreset.trim() : null;
        const delivery = args.musicDelivery === "slideshow_reel" ? "slideshow_reel" : "carousel_slide1";
        const targetAccount = typeof args.targetAccount === "string" && args.targetAccount.trim() ? args.targetAccount.trim() : undefined;
        const res = await deps.publishBatch({
          asins,
          modes,
          concurrency: typeof args.concurrency === "number" ? args.concurrency : undefined,
          ...(targetAccount ? { targetAccount } : {}),
          ...(platforms ? { platforms } : {}),
          ...(presetId ? { music: { source: "preset", presetId, delivery } } : {}),
          useApify: true,
        });
        const targetText = platforms?.includes("facebook")
          ? (platforms.includes("instagram") ? "IG + FB Page" : "Facebook Page")
          : "Instagram";
        return {
          ok: true,
          summary: `Queued ${res.queuedCount} parallel ${targetText} publish job(s)${res.skipped.length ? ` (${res.skipped.length} skipped)` : ""}`,
          data: res,
        };
      }
      case "run_asin_pipeline": {
        const asin = normalizeAsin(args.asin);
        const publishModes = normalizeModes(args.publishModes);
        const platforms = normalizePlatforms(args.platforms);
        const targetAccount = typeof args.targetAccount === "string" && args.targetAccount.trim() ? args.targetAccount.trim() : undefined;
        const res = await deps.runPipeline({
          asin,
          publishModes,
          country: typeof args.country === "string" ? args.country : undefined,
          prompt: typeof args.prompt === "string" ? args.prompt : undefined,
          ...(targetAccount ? { targetAccount } : {}),
          ...(platforms ? { platforms } : {}),
        });
        return {
          ok: true,
          summary:
            res.stage === "published_existing"
              ? `Published ${asin}: ${res.published.map(formatPublishResultSummary).join(", ")}`
              : `Pipeline started for ${asin} (${publishModes.join(" + ")} → ${(platforms ?? ["instagram"]).join(" + ")} after generation)`,
          data: res,
        };
      }
      case "manage_reel_autodm": {
        if (!deps.manageReelAutoDm) throw new Error("Auto-DM is not enabled in this runner");
        const action = String(args.action ?? "list") as "list" | "set" | "delete" | "run" | "test";
        const res = (await deps.manageReelAutoDm({
          action,
          mediaId: typeof args.mediaId === "string" ? args.mediaId : undefined,
          asin: args.asin ? normalizeAsin(args.asin) : undefined,
          link: typeof args.link === "string" ? args.link : undefined,
          message: typeof args.message === "string" ? args.message : undefined,
          commentReplyEnabled: typeof args.commentReplyEnabled === "boolean" ? args.commentReplyEnabled : undefined,
          commentReplies: Array.isArray(args.commentReplies) ? args.commentReplies.filter((x): x is string => typeof x === "string") : undefined,
          keywords: typeof args.keywords === "string" ? args.keywords : undefined,
          enabled: typeof args.enabled === "boolean" ? args.enabled : undefined,
        })) as Record<string, any>;
        return { ok: true, summary: String(res?.message || `Auto-DM ${action} done`), data: res };
      }
      case "verify_or_rerun_asin": {
        if (!deps.verifyOrRerunAsins) throw new Error("Run verification/rerun is not enabled in this runner");
        const target = args.asin ? normalizeAsin(args.asin) : undefined;
        const res = await deps.verifyOrRerunAsins({
          asin: target,
          autoQueue: args.autoQueue !== false,
          forceFresh: args.forceFresh === true,
          ...(typeof args.concurrency === "number" ? { concurrency: args.concurrency } : {}),
        });
        const parts = [`Checked ${res.scanned} ASIN(s)`];
        if (res.repairedFiles > 0) parts.push(`recovered ${res.repairedFiles} missed file(s)`);
        if (res.queuedAsins.length > 0) parts.push(`queued rerun for ${res.queuedAsins.join(", ")}`);
        else if (res.incompleteAsins.length > 0) parts.push(`incomplete: ${res.incompleteAsins.join(", ")}`);
        else parts.push("all complete ✓");
        return { ok: true, summary: parts.join(" · "), data: res };
      }
      default:
        return { ok: false, summary: `Unknown tool ${name}`, data: { error: `Unknown tool: ${name}` } };
    }
  } catch (err) {
    const message = (err as Error).message;
    return { ok: false, summary: `${name} failed: ${message}`, data: { error: message } };
  }
}

function buildConversationWindow(history: ChatMessage[]) {
  return history.slice(-14).map((m) => ({
    role: m.role,
    content: m.text,
  }));
}

async function runWithGroq(
  history: ChatMessage[],
  deps: AgentDeps,
): Promise<{ text: string; actions: ChatAction[] } | null> {
  const key = (process.env.GROQ_API_KEY ?? "").trim();
  if (!key) return null;
  const model = (process.env.GROQ_MODEL ?? "").trim() || "openai/gpt-oss-120b";
  const actions: ChatAction[] = [];

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: SYSTEM_PROMPT },
    ...buildConversationWindow(history),
  ];

  const tools = AGENT_TOOLS.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  for (let step = 0; step < 6; step++) {
    let json: Record<string, any> = {};
    let res: Response;
    try {
      res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          temperature: 0.25,
          max_completion_tokens: 1800,
          messages,
          tools,
          tool_choice: "auto",
        }),
        signal: AbortSignal.timeout(45_000),
      });
      json = (await res.json().catch(() => ({}))) as Record<string, any>;
    } catch (err) {
      if (actions.length > 0) {
        return {
          text: actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
          actions,
        };
      }
      throw err;
    }
    if (!res.ok) {
      if (actions.length > 0) {
        return {
          text: actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
          actions,
        };
      }
      throw new Error(`Groq ${res.status}: ${json?.error?.message ?? "request failed"}`);
    }
    const msg = json?.choices?.[0]?.message;
    if (!msg) {
      if (actions.length > 0) {
        return {
          text: actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
          actions,
        };
      }
      return null;
    }

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (toolCalls.length === 0) {
      const content = String(msg.content ?? "").trim();
      if (!content && actions.length === 0) return null;
      return {
        text: content || actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
        actions,
      };
    }

    messages.push({
      role: "assistant",
      content: msg.content ?? null,
      tool_calls: toolCalls,
    });

    for (const call of toolCalls) {
      const fnName = String(call?.function?.name ?? "");
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(String(call?.function?.arguments ?? "{}")) as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
      const result = await executeAgentTool(fnName, parsedArgs, deps);
      actions.push({ tool: fnName, summary: result.summary, ok: result.ok });
      messages.push({
        role: "tool",
        tool_call_id: String(call.id),
        content: JSON.stringify(result),
      });
    }
  }

  return {
    text: actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
    actions,
  };
}

async function runWithGemini(
  history: ChatMessage[],
  deps: AgentDeps,
): Promise<{ text: string; actions: ChatAction[] } | null> {
  const key = (process.env.GEMINI_API_KEY ?? "").trim();
  if (!key) return null;
  const model = (process.env.GEMINI_MODEL ?? "").trim() || "gemini-3.8-flash";
  const actions: ChatAction[] = [];

  const contents: Array<Record<string, unknown>> = buildConversationWindow(history).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  const functionDeclarations = AGENT_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));

  for (let step = 0; step < 6; step++) {
    let res: Response;
    let json: Record<string, any> = {};
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents,
          tools: [{ functionDeclarations }],
        }),
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) throw new Error(`Gemini ${res.status}`);
      json = (await res.json().catch(() => ({}))) as Record<string, any>;
    } catch (err) {
      if (actions.length > 0) {
        return {
          text: actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
          actions,
        };
      }
      throw err;
    }
    const candidateParts = json?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(candidateParts) || candidateParts.length === 0) {
      if (actions.length > 0) {
        return {
          text: actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
          actions,
        };
      }
      return null;
    }

    const fnCalls = candidateParts.filter((p: any) => p?.functionCall);
    if (fnCalls.length === 0) {
      const text = candidateParts.map((p: any) => p?.text ?? "").join("").trim();
      if (!text && actions.length === 0) return null;
      return {
        text: text || actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
        actions,
      };
    }

    contents.push({ role: "model", parts: candidateParts });
    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of fnCalls) {
      const fnName = String(part.functionCall.name ?? "");
      const args = (part.functionCall.args ?? {}) as Record<string, unknown>;
      const result = await executeAgentTool(fnName, args, deps);
      actions.push({ tool: fnName, summary: result.summary, ok: result.ok });
      responseParts.push({
        functionResponse: { name: fnName, response: result },
      });
    }
    contents.push({ role: "user", parts: responseParts });
  }

  return {
    text: actions.map((a) => `${a.ok ? "✓" : "✕"} ${a.summary}`).join("\n"),
    actions,
  };
}

function parseModesFromText(text: string): PublishMode[] {
  const lower = text.toLowerCase();
  const wantsReel = /\breel(s)?\b|\bvideo\b/.test(lower);
  const wantsCarousel = /\bcarousel\b|\bslide(s)?\b|\bimage(s)?\b/.test(lower);
  const wantsBoth = /\bboth\b/.test(lower) || (wantsReel && wantsCarousel);
  if (wantsBoth) return ["carousel", "reel"];
  if (wantsReel) return ["reel"];
  return ["carousel"];
}

function parsePlatformsFromText(text: string): PublishTarget[] | undefined {
  const lower = text.toLowerCase();
  const wantsFb = /\b(facebook|fb)\b/.test(lower);
  const wantsIg = /\b(instagram|insta|ig)\b/.test(lower);
  if (wantsFb && wantsIg) return ["instagram", "facebook"];
  if (/\b(both platforms?|all platforms?|cross[- ]?post)\b/.test(lower)) return ["instagram", "facebook"];
  if (wantsFb) return ["facebook"];
  return undefined;
}

/**
 * Handles pasted Pixii account credentials, password updates, or Meta/IG access tokens
 * deterministically before contacting LLMs — avoids leaking secrets to external providers,
 * eliminates latency, and guarantees old chat history never triggers unwanted runs.
 */
async function handleDirectCredentialOrTokenTurn(
  userText: string,
  deps: AgentDeps,
  onlyWhenPure = false,
): Promise<{ text: string; actions: ChatAction[] } | null> {
  const actions: ChatAction[] = [];
  const trimmed = userText.trim();
  const lower = trimmed.toLowerCase();
  const hasAsinCommand =
    /\bB0[A-Z0-9]{8}\b|\/(?:dp|gp\/product)\/[A-Z0-9]{10}/i.test(trimmed) &&
    /\b(generat\w*|create|make|render|post|publish|share|upload|scrape|caption)\b/i.test(lower);

  if (onlyWhenPure && hasAsinCommand) return null;

  // 0. Meta / Instagram access token pasted directly
  const tokenMatch = /\b((?:EAA|IG)[A-Za-z0-9._-]{25,})\b/.exec(trimmed);
  if (tokenMatch && deps.connectInstagram && !hasAsinCommand) {
    const r = await executeAgentTool("connect_instagram_account", { token: tokenMatch[1] }, deps);
    actions.push({ tool: "connect_instagram_account", summary: r.summary, ok: r.ok });
    return { text: r.summary, actions };
  }

  const rawLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^(?:[-*]|\d+[.)])\s+/, ""))
    .filter(Boolean);
  const keptAccountLines: string[] = [];
  let emailLineCount = 0;
  let hasSharedDirective = false;
  for (const line of rawLines) {
    if (/https?:\/\/(www\.)?amazon\./i.test(line)) continue;
    const directive = extractSharedPasswordDirective(line);
    if (directive?.isStandalone) {
      hasSharedDirective = true;
      keptAccountLines.push(line);
      continue;
    }
    if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(line)) {
      emailLineCount++;
      if (directive) hasSharedDirective = true;
      keptAccountLines.push(
        line
          .replace(/^(?:please\s+)?(?:add|use|import|new)\s+(?:pixii\s+)?(?:account|mail|id)s?\s*[:\-]?\s*/i, "")
          .trim(),
      );
    }
  }

  // 0b. Explicit password update sentence: "password for <email> is <pw>" / "set password <email> <pw>"
  const pwSentence =
    emailLineCount <= 1 && !hasSharedDirective
      ? /\b(?:set|update|change|add|use)?\s*password\s+(?:for|of)?\s*([^\s@]+@[^\s@]+\.[^\s@]+)\s*(?:to|is|=|:|\s)\s*(\S+)/i.exec(
          trimmed,
        )
      : null;
  if (pwSentence && !hasAsinCommand) {
    const r = await executeAgentTool("add_accounts_pool", { email: pwSentence[1], password: pwSentence[2] }, deps);
    actions.push({ tool: "add_accounts_pool", summary: r.summary, ok: r.ok });
    const d = r.data as Record<string, any>;
    return {
      text: r.ok
        ? `Updated your Pixii account pool: added ${d.added} mail(s)${d.updated ? `, updated password for ${d.updated}` : ""}${d.skipped ? `, preserved ${d.skipped} already in pool` : ""}. Total: ${d.totalPool}. Next runnable: ${d.nextAccount ?? "none"}.`
        : r.summary,
      actions,
    };
  }

  // 1. Account lines / emails pasted directly (preserving shared-password directives)
  if (emailLineCount > 0 && !/\b(mark used|mark unused|remove|delete|disable|enable)\b/.test(lower)) {
    const cleaned = keptAccountLines.join("\n");
    const r = await executeAgentTool("add_accounts_pool", { accountsText: cleaned }, deps);
    actions.push({ tool: "add_accounts_pool", summary: r.summary, ok: r.ok });
    if (!r.ok) return { text: r.summary, actions };
    const d = r.data as Record<string, any>;
    const needsPw = Array.isArray(d.needsPasswordEmails) ? (d.needsPasswordEmails as string[]) : [];
    const lines: string[] = [
      `Updated your Pixii account pool: added ${d.added} mail(s)${d.updated ? `, updated password for ${d.updated}` : ""}${d.skipped ? `, preserved ${d.skipped} already in pool` : ""}. Total: ${d.totalPool}. Next up: ${d.nextAccount ?? "none remaining"}.`,
    ];
    if (needsPw.length > 0) {
      lines.push(
        `Warning: ${needsPw.join(", ")} ha${needsPw.length === 1 ? "s" : "ve"} no Pixii password or saved login session yet (needs_login). Paste \`email:password\` here or click Sign in in the Accounts tab so automation can log in.`,
      );
    }
    return { text: lines.join("\n"), actions };
  }

  return null;
}

/** Deterministic parser used when LLM keys are disabled/unavailable (offline tests, direct commands). */
async function runDeterministicFallback(
  userText: string,
  deps: AgentDeps,
): Promise<{ text: string; actions: ChatAction[] }> {
  const actions: ChatAction[] = [];
  const trimmed = userText.trim();
  const lower = trimmed.toLowerCase();

  // 1. Account lines / passwords / Meta tokens
  const directCreds = await handleDirectCredentialOrTokenTurn(userText, deps, false);
  if (directCreds) return directCreds;

  // 2. Pool management actions
  if (/\b(remove|delete|clear|clean)\b/.test(lower) && /\bused\b/.test(lower) && /\b(account|mail|pool)\b/.test(lower)) {
    const r = await executeAgentTool("manage_accounts_pool", { action: "remove_used" }, deps);
    actions.push({ tool: "manage_accounts_pool", summary: r.summary, ok: r.ok });
    return { text: r.summary, actions };
  }
  if (/\b(rotate|switch(\s+to)?\s+next)\b/.test(lower) && /\b(account|mail|pool)\b/.test(lower)) {
    const r = await executeAgentTool("manage_accounts_pool", { action: "rotate" }, deps);
    actions.push({ tool: "manage_accounts_pool", summary: r.summary, ok: r.ok });
    return { text: r.summary, actions };
  }
  const emailMatch = /([^\s@]+@[^\s@]+\.[^\s@]+)/.exec(trimmed)?.[1];
  if (/\bmark\s+unused\b|\breset\b/.test(lower) && emailMatch) {
    const r = await executeAgentTool("manage_accounts_pool", { action: "mark_unused", accountQuery: emailMatch }, deps);
    actions.push({ tool: "manage_accounts_pool", summary: r.summary, ok: r.ok });
    return { text: r.summary, actions };
  }
  if (/\bmark\s+used\b/.test(lower) && emailMatch) {
    const r = await executeAgentTool("manage_accounts_pool", { action: "mark_used", accountQuery: emailMatch }, deps);
    actions.push({ tool: "manage_accounts_pool", summary: r.summary, ok: r.ok });
    return { text: r.summary, actions };
  }

  // 3. ASIN detection for generate / rerun / verify / scrape / publish / pipeline
  const wantsVerifyAll = /\b(verify|incomplete|missing|complete\s+missing|fix\s+missing|repair)\b/.test(lower);
  const wantsRerun = /\b(re-?run|redo|retry|regenerate|re-?generate)\b/.test(lower);

  const allAsins = [
    ...new Set([
      ...[...trimmed.matchAll(/\b(B0[A-Z0-9]{8})\b/gi)].map((m) => m[1].toUpperCase()),
      ...[...trimmed.matchAll(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/gi)].map((m) => m[1].toUpperCase()),
    ]),
  ];
  const asin = allAsins[0];

  if (!asin && (wantsVerifyAll || wantsRerun) && deps.verifyOrRerunAsins) {
    const r = await executeAgentTool("verify_or_rerun_asin", { autoQueue: true }, deps);
    actions.push({ tool: "verify_or_rerun_asin", summary: r.summary, ok: r.ok });
    return { text: r.summary, actions };
  }

  if (asin) {
    const wantsPost = /\b(post|publish|share|upload)\b|\binsta(gram)?\b|\bfacebook\b/.test(lower);
    const wantsCaption = /\b(caption|captions|copy|cta|hashtags?)\b/.test(lower);
    const wantsGen = /\b(generat\w*|create|make|render|build|parallel|batch)\b/.test(lower);
    const wantsScrape = /\b(scrape|fetch|details|apify)\b/.test(lower);

    if (wantsCaption && !wantsPost && deps.writeCaption) {
      const mode = parseModesFromText(trimmed)[0] ?? "carousel";
      const r = await executeAgentTool("write_caption", { asin, mode }, deps);
      actions.push({ tool: "write_caption", summary: r.summary, ok: r.ok });
      if (!r.ok) return { text: r.summary, actions };
      const d = r.data as Record<string, any>;
      return {
        text: `${r.summary}:\n\n${d.text ?? ""}`,
        actions,
      };
    }

    if ((wantsRerun || wantsVerifyAll) && !wantsPost) {
      if (deps.verifyOrRerunAsins) {
        const r = await executeAgentTool(
          "verify_or_rerun_asin",
          { asin, autoQueue: true, forceFresh: wantsRerun },
          deps,
        );
        actions.push({ tool: "verify_or_rerun_asin", summary: r.summary, ok: r.ok });
        return { text: r.summary, actions };
      }
      const r = await executeAgentTool("start_generation", { asin, forceFresh: true }, deps);
      actions.push({ tool: "start_generation", summary: r.summary, ok: r.ok });
      return { text: r.summary, actions };
    }

    if (wantsPost) {
      const modes = parseModesFromText(trimmed);
      const platforms = parsePlatformsFromText(trimmed);
      const targetMatch = /(?:^|\s)@([A-Za-z0-9._]{2,40})\b/.exec(trimmed);
      const targetAccount = targetMatch ? targetMatch[1] : undefined;
      if (allAsins.length > 1 && deps.publishBatch) {
        const wantsMusic = /\b(instrumental|music|song|lofi|piano|ambient)\b/.test(lower);
        const r = await executeAgentTool(
          "publish_parallel_batch",
          {
            asins: allAsins,
            modes,
            ...(platforms ? { platforms } : {}),
            ...(targetAccount ? { targetAccount } : {}),
            ...(wantsMusic ? { instrumentalPreset: "lofi-chill", musicDelivery: "carousel_slide1" } : {}),
          },
          deps,
        );
        actions.push({ tool: "publish_parallel_batch", summary: r.summary, ok: r.ok });
        return { text: r.summary, actions };
      }
      const r = await executeAgentTool(
        "run_asin_pipeline",
        {
          asin,
          publishModes: modes,
          ...(platforms ? { platforms } : {}),
          ...(targetAccount ? { targetAccount } : {}),
        },
        deps,
      );
      actions.push({ tool: "run_asin_pipeline", summary: r.summary, ok: r.ok });
      if (!r.ok) return { text: r.summary, actions };
      const d = r.data as Record<string, any>;
      if (d.stage === "published_existing") {
        const links = (d.published as PublishResult[])
          .map((p) => `- ${formatPublishResultSummary(p)}`)
          .join("\n");
        return { text: `Published ${asin}:\n${links}`, actions };
      }
      return {
        text: `Started background generation + auto-post pipeline for ${asin} (${modes.join(" + ")} → ${(platforms ?? ["instagram"]).join(" + ")}) using ${d.accountLabel ?? "current profile"}. I'll post the live link(s) right here as soon as generation completes.`,
        actions,
      };
    }

    if (wantsGen) {
      const targetMatch = /(?:^|\s)@([A-Za-z0-9._]{2,40})\b/.exec(trimmed);
      const targetAccount = targetMatch ? targetMatch[1] : undefined;
      const r = await executeAgentTool(
        "start_generation",
        {
          ...(allAsins.length > 1 ? { asin: allAsins[0], asins: allAsins } : { asin }),
          ...(targetAccount ? { targetAccount } : {}),
        },
        deps,
      );
      actions.push({ tool: "start_generation", summary: r.summary, ok: r.ok });
      if (!r.ok) return { text: r.summary, actions };
      const d = r.data as Record<string, any>;
      const listText = d.queuedAsins?.length > 1 ? d.queuedAsins.join(", ") : asin;
      return {
        text: `Started ${d.queuedAsins?.length > 1 ? "parallel " : ""}background generation for ${listText}${d.accountEmail ? ` (starting on ${d.accountEmail})` : ""}. You can continue using Posts, History, or Studio while it runs.`,
        actions,
      };
    }

    if (wantsScrape) {
      const r = await executeAgentTool("scrape_asin", { asin }, deps);
      actions.push({ tool: "scrape_asin", summary: r.summary, ok: r.ok });
      return { text: r.summary, actions };
    }
  }

  // 3b. Reel Auto-DM mapping via chat (e.g. "map https://... to reel <mediaId|ASIN>" or "list auto dm")
  const httpLink = /(https?:\/\/[^\s<>()]+)/i.exec(trimmed)?.[1];
  if (/\bauto[\s-]?dm\b|\breel\s+link\b|\bprivate\s+repl/i.test(lower) || (httpLink && /\breel\b|\bcomment\b/i.test(lower))) {
    if (httpLink && (asin || /\b\d{10,22}\b/.test(trimmed))) {
      const mediaMatch = /\b(\d{10,22})\b/.exec(trimmed)?.[1];
      const r = await executeAgentTool(
        "manage_reel_autodm",
        { action: "set", ...(mediaMatch ? { mediaId: mediaMatch } : {}), ...(asin ? { asin } : {}), link: httpLink, enabled: true },
        deps,
      );
      actions.push({ tool: "manage_reel_autodm", summary: r.summary, ok: r.ok });
      return { text: r.summary, actions };
    }
    const r = await executeAgentTool("manage_reel_autodm", { action: "list" }, deps);
    actions.push({ tool: "manage_reel_autodm", summary: r.summary, ok: r.ok });
    return { text: r.summary, actions };
  }

  // 4. Status / inventory summary
  const r = await executeAgentTool("get_studio_status", {}, deps);
  actions.push({ tool: "get_studio_status", summary: r.summary, ok: r.ok });
  const snap = r.data as ReturnType<typeof summarizeSnapshot>;
  if (asin) {
    const existing = snap.generatedAsins.find((g) => g.asin === asin);
    return {
      text: existing
        ? `${asin} is ready (${existing.carousels} carousel images, ${existing.reels} reels). Tell me "post ${asin} carousel on Instagram" or "post ${asin} reel on Instagram" whenever you want me to share it.`
        : `${asin} isn't generated yet (${snap.pixiiPool.unusedRunnable} unused Pixii mail(s) available). Tell me "generate ${asin}" or "generate ${asin} and post on Instagram".`,
      actions,
    };
  }
  return {
    text:
      `Studio status:\n` +
      `- Pixii pool: ${snap.pixiiPool.unusedRunnable} unused of ${snap.pixiiPool.total} (Next: ${snap.pixiiPool.nextAccount ?? "none"})\n` +
      `- Instagram: ${snap.instagram}\n` +
      `- Library ASINs: ${snap.generatedAsins.map((x) => `${x.asin} (${x.carousels} imgs, ${x.reels} reels)`).join(", ") || "none yet"}\n\n` +
      `Try: paste \`email:password\` lines to add mails, \`generate B0...\`, or \`share B0... on Instagram\`.`,
    actions,
  };
}

export async function runChatTurn(history: ChatMessage[], deps: AgentDeps): Promise<{ text: string; actions: ChatAction[]; provider: "groq" | "gemini" | "router" }> {
  const lastUser = [...history].reverse().find((m) => m.role === "user")?.text ?? "";
  // Route pure account credential pastes, password updates, or Meta tokens deterministically upfront
  // so secrets never leave the machine and stale chat history cannot trigger unwanted ASIN runs.
  const directCreds = await handleDirectCredentialOrTokenTurn(lastUser, deps, true);
  if (directCreds) return { ...directCreds, provider: "router" };

  for (const [provider, fn] of [
    ["groq", () => runWithGroq(history, deps)],
    ["gemini", () => runWithGemini(history, deps)],
  ] as const) {
    try {
      const res = await fn();
      if (res) return { ...res, provider };
    } catch {
      // Fall through cleanly only when no tool actions were executed yet.
    }
  }

  const fallback = await runDeterministicFallback(lastUser, deps);
  return { ...fallback, provider: "router" };
}
