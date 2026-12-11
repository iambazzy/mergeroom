/**
 * Real browsers against a real server. Skipped when no Chromium is available
 * (set CHROMIUM_PATH, or install one with `npx playwright install chromium`).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright";
import type { Browser } from "playwright";
import { harness } from "./harness.ts";
import type { Harness } from "./harness.ts";

const candidates = [process.env.CHROMIUM_PATH, "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome"].filter(Boolean) as string[];
const executablePath = candidates.find((p) => existsSync(p));

describe("browser end to end", { skip: !executablePath && !process.env.CI ? "no Chromium found" : false }, () => {
  let h: Harness;
  let browser: Browser;
  before(async () => {
    h = await harness({ publicDir: process.cwd() + "/public" });
    browser = await chromium.launch(executablePath ? { executablePath } : {});
  });
  after(async () => {
    await browser?.close();
    await h?.stop();
  });

  const text = (page: import("playwright").Page) => page.inputValue("#doc");
  const sameText = async (a: import("playwright").Page, b: import("playwright").Page) => {
    for (let i = 0; i < 100; i++) {
      if ((await text(a)) === (await text(b))) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };

  it("two tabs type at once, show each other's carets, and converge", async () => {
    const ctx = await browser.newContext();
    const a = await ctx.newPage();
    const b = await ctx.newPage();
    await a.goto(`http://127.0.0.1:${h.port}/r/e2e-one?name=Ada`);
    await b.goto(`http://127.0.0.1:${h.port}/r/e2e-one?name=Lin`);
    await a.waitForSelector(".pill:has-text('Live')");
    await b.waitForSelector(".pill:has-text('Live')");
    await a.click("#doc");
    await a.keyboard.type("Hello from Ada. ", { delay: 5 });
    await b.click("#doc");
    await b.keyboard.press("Control+End");
    await b.keyboard.type("Hello from Lin.", { delay: 5 });
    assert.ok(await sameText(a, b), "tabs diverged");
    // Both typed into an empty document at once, so either order is a valid merge;
    // what matters is that neither phrase was interleaved or lost.
    const merged = await text(a);
    assert.ok(merged.includes("Hello from Ada. ") && merged.includes("Hello from Lin."), merged);
    await a.waitForSelector(".caret i:has-text('Lin')");
    await b.waitForSelector(".caret i:has-text('Ada')");
    assert.equal(await a.locator(".avatar").count(), 2);
    await ctx.close();
  });

  it("offline edits in both tabs merge when they come back", async () => {
    const ctx = await browser.newContext();
    const a = await ctx.newPage();
    const b = await ctx.newPage();
    await a.goto(`http://127.0.0.1:${h.port}/r/e2e-two?name=Ada`);
    await b.goto(`http://127.0.0.1:${h.port}/r/e2e-two?name=Lin`);
    await a.waitForSelector(".pill:has-text('Live')");
    await b.waitForSelector(".pill:has-text('Live')");
    await a.click("#doc");
    await a.keyboard.type("Shared.", { delay: 5 });
    assert.ok(await sameText(a, b));

    await a.click("button:has-text('Go offline')");
    await b.click("button:has-text('Go offline')");
    await a.click("#doc");
    await a.keyboard.press("Control+End");
    await a.keyboard.type(" [Ada offline]", { delay: 5 });
    await b.click("#doc");
    await b.keyboard.press("Control+Home");
    await b.keyboard.type("[Lin offline] ", { delay: 5 });
    await a.waitForSelector(".pill:has-text('waiting')");
    assert.notEqual(await text(a), await text(b));

    await a.click("button:has-text('Go online')");
    await b.click("button:has-text('Go online')");
    assert.ok(await sameText(a, b), "did not converge after reconnecting");
    const merged = await text(a);
    assert.ok(merged.includes("[Ada offline]") && merged.includes("[Lin offline]") && merged.includes("Shared."), merged);
    await ctx.close();
  });

  it("history scrubs back in time and restoring is a new edit", async () => {
    const ctx = await browser.newContext();
    const a = await ctx.newPage();
    await a.goto(`http://127.0.0.1:${h.port}/r/e2e-three?name=Ada`);
    await a.waitForSelector(".pill:has-text('Live')");
    await a.click("#doc");
    for (const w of ["first ", "second ", "third"]) {
      await a.keyboard.type(w, { delay: 5 });
      await a.waitForSelector(".pill:has-text('saved')");
      await new Promise((r) => setTimeout(r, 60));
    }
    await a.click("button:has-text('History')");
    await a.waitForSelector(".history.open");
    const max = Number(await a.getAttribute(".history input[type=range]", "max"));
    assert.ok(max >= 3);
    await a.fill(".history input[type=range]", "1");
    await a.waitForFunction(() => !document.querySelector(".preview")?.textContent?.includes("third"));
    const past = (await a.textContent(".preview"))!.replace(/\u200b/g, "");
    assert.ok("first second third".startsWith(past) && past.length < 18, `preview was "${past}"`);
    await a.click("button:has-text('Restore this version')");
    assert.equal(await text(a), past);
    await ctx.close();
  });

  it("the landing page loads and links to a new document", async () => {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${h.port}/`);
    await page.waitForSelector("h1");
    const href = await page.getAttribute("a.btn", "href");
    assert.match(href!, /^\/r\/[a-z]+-[a-z]+-[0-9a-f]{6}$/);
    await page.close();
  });
});
