/**
 * One-off sign-in for the persistent profile. Credentials come from the
 * environment (PIXII_EMAIL / PIXII_PASSWORD) so they never live in the repo.
 *
 *   PIXII_EMAIL=... PIXII_PASSWORD=... bun run login.ts
 */
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const OUT = path.resolve(".probe");
const email = process.env.PIXII_EMAIL ?? "";
const password = process.env.PIXII_PASSWORD ?? "";
if (!email || !password) {
  console.error("Set PIXII_EMAIL and PIXII_PASSWORD first.");
  process.exit(1);
}

await mkdir(OUT, { recursive: true });
const ctx = await chromium.launchPersistentContext(path.resolve(".browser-profile"), {
  headless: false,
  viewport: { width: 1440, height: 900 },
  args: ["--disable-blink-features=AutomationControlled"],
});
const page = ctx.pages()[0] ?? (await ctx.newPage());

try {
  await page.goto("https://platform.pixii.ai/login", { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(3_000);

  await page.locator('input[type="email"]').first().fill(email);
  await page.locator('input[type="password"]').first().fill(password);
  await page.getByRole("button", { name: /^Login$/i }).first().click();

  try {
    await page.waitForURL((u) => !/\/login/i.test(u.toString()), { timeout: 60_000 });
  } catch {
    // Wrong password or a captcha: the page just stays put.
  }

  await page.waitForTimeout(6_000);
  await page.screenshot({ path: path.join(OUT, "31-after-login.png") });
  const body = await page.evaluate(() => (document.body.innerText ?? "").replace(/\s+/g, " ").slice(0, 400));
  console.log("url:", page.url());
  console.log("signed in:", !/\/login/i.test(page.url()));
  console.log("page:", body);
} catch (err) {
  console.error("login failed:", (err as Error).message.split("\n")[0]);
  await page.screenshot({ path: path.join(OUT, "99-login-fail.png") }).catch(() => {});
} finally {
  await ctx.close().catch(() => {});
}
