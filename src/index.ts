#!/usr/bin/env bun
import path from "node:path";
import { readFile } from "node:fs/promises";
import readline from "node:readline/promises";
import {
  addAccount,
  extendContextCookies25Years,
  importDefaultProfile,
  loadPool,
  pickAccount,
  poolSnapshot,
  recordAccountUsage,
  removeAccount,
  resolveProfileDir,
  rotateAccount,
} from "./accounts";
import { configProblems, loadConfig } from "./config";
import { dedupeAsinGenerations, ensurePixiiLogin, generateOne, launch, migrateLegacyOutputs, PROFILE_DIR } from "./run";

const siteConfig = loadConfig();
const argv = process.argv.slice(2);

function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : "";
}

function has(name: string) {
  return argv.includes(`--${name}`);
}

function die(message: string): never {
  console.error(`\n${message}\n`);
  process.exit(1);
}

const HELP = `
Content automation — walks the listing flow for each ASIN and downloads the visuals.

  bun run check                     Validate the config without opening a browser
  bun run login                     Open the browser, sign in once, save the session
  bun run run --asin B0HS9XKTQT     Generate one listing and download its visuals
  bun run run --file asins.txt      One listing per line (blank lines and # lines skipped)
  bun run accounts [list|add|...]   Manage the Pixii account pool & rotation
  bun run organize                  Move legacy out/ runs into out/<ASIN>/<gen>/{carousels,reels}
  bun run ui                        Open the web UI (browser session, ASINs, results)

Options
  --country IN      Marketplace for the ASIN box (default: from config)
  --headless        Run without a visible window (default is visible; or set PIXII_HEADLESS=1)
  --visible         Show the browser window while generating (default)
  --out <dir>       Where to save (default: ./out)
  --timeout <sec>   Per-generation timeout (default: from config)
  --keep-open       Leave the browser open when the run finishes

Config: src/config.ts (url + selectors). Session: ${PROFILE_DIR}
`;

async function cmdCheck() {
  console.log(`Site:      ${siteConfig.name}`);
  console.log(`URL:       ${siteConfig.url}`);
  console.log("Selectors:");
  for (const [k, v] of Object.entries(siteConfig.selectors)) console.log(`  ${k.padEnd(15)} ${v || "(unset)"}`);
  console.log(`Timeout:   ${siteConfig.timing.resultTimeoutMs / 1000}s per generation`);
  console.log(`Output:    ./out`);

  const problems = configProblems(siteConfig);
  if (problems.length) {
    console.log("\nStill to configure:");
    for (const p of problems) console.log(`  - ${p}`);
    console.log("\nEdit src/config.ts, then run: bun run check");
    process.exit(1);
  }
  console.log("\nConfig looks complete. Next: bun run login");
}

async function cmdLogin() {
  const problems = configProblems(siteConfig).filter((p) => /url/i.test(p));
  if (problems.length) die(problems.join("\n"));

  const context = await launch(true);
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(siteConfig.url, { waitUntil: "domcontentloaded" });

  console.log(`\nBrowser open at ${siteConfig.url}`);
  console.log("Sign in there however you normally do. The session is saved in:");
  console.log(`  ${PROFILE_DIR}`);
  console.log("Come back here and press Enter when you are logged in.\n");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await rl.question("Press Enter to save the session and close the browser... ");
  rl.close();
  await context.close();
  console.log("Session saved.");
}

async function itemsFromArgs(): Promise<string[]> {
  const items: string[] = [];
  const single = flag("asin") || flag("prompt");
  if (single) items.push(single);

  const file = flag("file");
  if (file) {
    const raw = await readFile(path.resolve(file), "utf8");
    items.push(
      ...raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#")),
    );
  }
  return items;
}

async function cmdRun() {
  const problems = configProblems(siteConfig);
  if (problems.length) {
    die(`Config incomplete — run "bun run check" for details:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }

  const items = await itemsFromArgs();
  if (items.length === 0) die('Nothing to generate. Pass --asin B0HS9XKTQT or --file asins.txt');

  const country = flag("country");
  if (country) siteConfig.country = country.trim().toUpperCase().slice(0, 2);

  if (flag("timeout")) {
    const secs = Number(flag("timeout"));
    if (!Number.isFinite(secs) || secs <= 0) die("--timeout expects seconds, e.g. --timeout 240");
    siteConfig.timing.resultTimeoutMs = secs * 1000;
  }

  const outRoot = path.resolve(flag("out") || "out");
  const visible = !has("headless") && (has("visible") || process.env.PIXII_HEADLESS !== "1");

  console.log(`Generating ${items.length} listing(s) into ${outRoot} · marketplace ${siteConfig.country}`);
  let context: Awaited<ReturnType<typeof launch>> | null = null;
  let activeProfileDir = "";
  let ok = 0;
  let failed = 0;

  try {
    for (const [i, item] of items.entries()) {
      const triedIds = new Set<string>();
      while (true) {
        const pool = loadPool();
        const account = pickAccount(pool, triedIds);
        if (pool.accounts.length > 0 && !account) {
          die(
            triedIds.size === 0
              ? "All Pixii accounts in pool are marked Used — add a fresh account or reset one first."
              : "All remaining Pixii accounts in pool failed.",
          );
        }
        if (account) triedIds.add(account.id);
        const profileDir = account ? resolveProfileDir(account) : PROFILE_DIR;
        if (context && activeProfileDir !== profileDir) {
          await context.close().catch(() => {});
          context = null;
        }
        if (!context) {
          context = await launch(visible, 1440, 900, profileDir);
          activeProfileDir = profileDir;
        }

        console.log(
          `\n[${i + 1}/${items.length}] ${item.slice(0, 70)}${account ? ` · account ${account.label}` : ""}`,
        );
        try {
          const result = await generateOne(context, siteConfig, item, outRoot, visible, "", () => {}, account);
          await extendContextCookies25Years(context, profileDir);
          if (account) {
            const { rotatedTo } = recordAccountUsage(account.id, result.didGenerate);
            if (rotatedTo) {
              console.log(`  · rotated Pixii account → ${rotatedTo.label}`);
            }
          }
          ok++;
          console.log(`  saved ${result.files.length} file(s) -> ${result.dir}`);
          for (const f of result.files) console.log(`    ${f}`);
          if (result.files.length === 0) {
            console.warn("  nothing downloaded — see debug.png in the run folder, or narrow the result selector");
          }
          break;
        } catch (err) {
          const msg = (err as Error).message;
          const res = account ? recordAccountUsage(account.id, false, msg, triedIds) : null;
          if (res?.failover && res.rotatedTo) {
            console.warn(`  ! ${account!.label} failed (${msg.split("\n")[0]}); switching → ${res.rotatedTo.label}`);
            continue;
          }
          failed++;
          console.error(`  failed: ${msg}`);
          break;
        }
      }
    }
  } finally {
    if (context && !has("keep-open")) await context.close();
  }

  console.log(`\nDone. ${ok} succeeded, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

async function cmdAccounts() {
  const sub = argv[1] && !argv[1].startsWith("--") ? argv[1] : "list";
  if (sub === "list") {
    const snap = poolSnapshot();
    console.log(`Auto-rotate after new generation: ${snap.rotateAfterNewGeneration ? "ON" : "OFF"}`);
    if (snap.accounts.length === 0) {
      console.log("No accounts in pool yet (falling back to .browser-profile).");
      return;
    }
    for (const acc of snap.accounts) {
      const marker = acc.isNext ? "*" : " ";
      console.log(
        `${marker} ${acc.id.padEnd(16)} ${acc.email.padEnd(28)} ${acc.status.padEnd(12)} gens=${acc.generations} session=${acc.sessionExists ? "yes" : "no"}`,
      );
    }
    return;
  }
  if (sub === "add") {
    const email = flag("email") || "";
    const password = flag("password") || "";
    const label = flag("label") || "";
    if (!email && !label) die("Pass --email you@example.com [--password ...] [--label ...]");
    const { account } = addAccount({ email, password, label });
    console.log(`Added account ${account.id} (${account.email || account.label})`);
    return;
  }
  if (sub === "import-default") {
    const { account, alreadyExisted } = importDefaultProfile(flag("email") || "", flag("label") || "Default Pixii Profile");
    console.log(alreadyExisted ? `Already imported: ${account.id}` : `Imported .browser-profile as ${account.id}`);
    return;
  }
  if (sub === "rotate") {
    const { previous, next } = rotateAccount();
    console.log(next ? `Rotated ${previous?.label ?? "none"} -> ${next.label}` : "No runnable accounts in pool.");
    return;
  }
  if (sub === "remove") {
    const id = flag("id") || argv[2] || "";
    if (!id) die("Pass --id <accountId>");
    const { removed } = removeAccount(id);
    if (!removed) die(`Account "${id}" not found.`);
    console.log(`Removed ${id}.`);
    return;
  }
  if (sub === "login") {
    const id = flag("id") || argv[2] || "";
    const acc = id ? poolSnapshot().accounts.find((a) => a.id === id) : pickAccount();
    if (!acc) die("Account not found in pool.");
    const full = await import("./accounts").then((m) => m.getAccount(acc.id));
    const profileDir = resolveProfileDir(acc);
    const ctx = await launch(true, 1440, 900, profileDir);
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    try {
      await page.goto(siteConfig.url, { waitUntil: "domcontentloaded" });
      if (full?.email && full?.password) {
        await ensurePixiiLogin(page, siteConfig.url, full);
      } else {
        console.log(`\nBrowser open for ${acc.label}. Sign in, then press Enter here.`);
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        await rl.question("Press Enter to save session and close... ");
        rl.close();
      }
      await extendContextCookies25Years(ctx, profileDir);
      recordAccountUsage(acc.id, false);
      console.log(`Session saved (25y cookies) for ${acc.label}.`);
    } finally {
      await ctx.close();
    }
    return;
  }
  die(`Unknown accounts subcommand "${sub}". Use: list | add | import-default | rotate | login | remove`);
}

async function cmdOrganize() {
  const outRoot = path.resolve(flag("out") || "out");
  const { moved, removedEmpty } = await migrateLegacyOutputs(outRoot);
  const deduped = await dedupeAsinGenerations(outRoot);
  console.log(`Organized ${outRoot}: ${moved.length} generation(s) structured, ${removedEmpty.length} empty/debug stub(s) removed.`);
  for (const m of moved) {
    console.log(`  ${m.from} -> ${m.to} (${m.carousels} carousel images, ${m.reels} reels)`);
  }
  for (const d of deduped) {
    console.log(`  Deduped ${d.asin}: kept ${d.kept}, removed ${d.removed.join(", ")}`);
  }
}

async function main() {
  const cmd = argv[0] && !argv[0].startsWith("--") ? argv[0] : "help";
  if (has("help") || cmd === "help") return void console.log(HELP);
  if (cmd === "check") return cmdCheck();
  if (cmd === "login") return cmdLogin();
  if (cmd === "run") return cmdRun();
  if (cmd === "accounts") return cmdAccounts();
  if (cmd === "organize") return cmdOrganize();
  die(`Unknown command "${cmd}".\n${HELP}`);
}

await main();
