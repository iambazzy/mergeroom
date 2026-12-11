// Bundle the browser app into public/. Run automatically by `npm start`.
import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("public", { recursive: true });
await build({
  entryPoints: ["web/app.ts"],
  bundle: true,
  minify: true,
  sourcemap: true,
  target: "es2022",
  format: "iife",
  outfile: "public/app.js",
  logLevel: "warning",
});
for (const f of ["index.html", "style.css", "favicon.svg"]) await copyFile(`web/${f}`, `public/${f}`);
console.log("web client built -> public/");
