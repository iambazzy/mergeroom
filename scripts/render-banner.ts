/** Renders docs/design/banner.html to the README banner and the GitHub social preview (1280x640). */
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const exe = [process.env.CHROMIUM_PATH, "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome"].find((p) => p && existsSync(p));
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 2 });
await page.goto(new URL("../docs/design/banner.html", import.meta.url).href);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: new URL("../docs/assets/banner.png", import.meta.url).pathname });
await browser.close();
