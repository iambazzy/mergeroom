/**
 * Regenerates the README screenshots from the real app: `node scripts/shoot.ts`.
 * Needs Chromium (see package.json, `npx playwright install chromium`, or set CHROMIUM_PATH).
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import type { Page } from "playwright";
import { Server } from "../src/server/server.ts";

const out = new URL("../docs/assets/", import.meta.url).pathname;
const exe = [process.env.CHROMIUM_PATH, "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome"].find((p) => p && existsSync(p));
const dir = await mkdtemp(join(tmpdir(), "mr-shoot-"));
const server = new Server({ dataDir: dir, publicDir: new URL("../public/", import.meta.url).pathname });
const port = await server.listen(0);
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const live = (p: Page) => p.waitForSelector(".pill:has-text('Live')", { timeout: 8000 }).catch(async (e) => { console.error("pill:", await p.evaluate(() => document.querySelector(".pill")?.textContent ?? document.body.innerText.slice(0, 200))); throw e; });
const type = async (p: Page, s: string) => p.keyboard.type(s, { delay: 12 });

const ctx = await browser.newContext({ viewport: { width: 980, height: 640 }, deviceScaleFactor: 2 });
const ada = await ctx.newPage();
const lin = await ctx.newPage();
const room = "launch-notes";
await ada.goto(`${base}/r/${room}?name=Ada`);
await lin.goto(`${base}/r/${room}?name=Lin`);
await Promise.all([live(ada), live(lin)]);
await ada.fill("input.title", "Launch notes");
await ada.click("#doc");
await type(ada, "Launch checklist\n\n- Freeze the schema on Friday\n- Ship the migration behind a flag\n- Write the rollback plan\n");
await sleep(400);
await lin.click("#doc");
await lin.keyboard.press("Control+End");
await type(lin, "- Page the on-call before cutover\n");
await ada.click("#doc");
await ada.keyboard.press("Control+Home");
await ada.keyboard.press("ArrowDown");
await ada.keyboard.press("ArrowDown");
await ada.keyboard.press("End");
await type(ada, " (Fri 17:00 UTC)");
await sleep(900);
await ada.screenshot({ path: out + "shot-ada.png" });
await lin.screenshot({ path: out + "shot-lin.png" });

// Offline merge: both go offline, both edit, one screenshot while split, one after merging.
await ada.click("button:has-text('Go offline')");
await lin.click("button:has-text('Go offline')");
await ada.click("#doc");
await ada.keyboard.press("Control+End");
await type(ada, "- Announce in #eng (Ada, offline)\n");
await lin.click("#doc");
await lin.keyboard.press("Control+End");
await type(lin, "- Update the status page (Lin, offline)\n");
await sleep(300);
await ada.screenshot({ path: out + "shot-offline.png" });
await ada.click("button:has-text('Go online')");
await lin.click("button:has-text('Go online')");
await ada.waitForFunction(() => (document.querySelector("#doc") as HTMLTextAreaElement).value.includes("Lin, offline"));
await sleep(500);
await ada.screenshot({ path: out + "shot-merged.png" });

// History panel
await ada.click("button:has-text('History')");
await ada.waitForSelector(".history.open");
const max = Number(await ada.getAttribute(".history input[type=range]", "max"));
await ada.fill(".history input[type=range]", String(Math.max(1, Math.floor(max * 0.45))));
await sleep(500);
await ada.screenshot({ path: out + "shot-history.png" });

const land = await browser.newContext({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 });
const lp = await land.newPage();
await lp.goto(`${base}/`);
await sleep(300);
await lp.screenshot({ path: out + "shot-landing.png" });

await browser.close();
await server.close();
await rm(dir, { recursive: true, force: true });
console.log("wrote screenshots to", out);
process.exit(0);
