/** Command line entry point: `node src/server/main.ts [options]` or `... token --room x`. */

import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mintToken, parseTtl } from "./auth.ts";
import { Server } from "./server.ts";

const HELP = `mergeroom: realtime collaboration server

usage:
  node src/server/main.ts [options]
  node src/server/main.ts token --room <id> [--role read|write] [--ttl 7d] --secret <s>

options:
  --port <n>             listen port                       (default 8787, or $PORT)
  --host <addr>          bind address                      (default 127.0.0.1)
  --data <dir>           where rooms are stored            (default ./data)
  --secret <s>           require signed room tokens        (or $MERGEROOM_SECRET)
  --durability <mode>    strict | relaxed                  (default strict)
  --no-fsync             skip fsync (faster, not crash-safe)
  --keyframe-every <n>   ops between keyframes             (default 2000)
  --commit-delay <ms>    batch window for group commit     (default 0)
  --idle <seconds>       unload empty rooms after          (default 30)
  --quiet                no logging
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string" },
    host: { type: "string" },
    data: { type: "string" },
    secret: { type: "string" },
    durability: { type: "string" },
    "no-fsync": { type: "boolean" },
    "keyframe-every": { type: "string" },
    "commit-delay": { type: "string" },
    idle: { type: "string" },
    room: { type: "string" },
    role: { type: "string" },
    ttl: { type: "string" },
    quiet: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const secret = values.secret ?? process.env.MERGEROOM_SECRET;

if (positionals[0] === "token") {
  if (!secret || !values.room) {
    console.error("token needs --room and --secret (or $MERGEROOM_SECRET)");
    process.exit(2);
  }
  const role = values.role === "read" ? "read" : "write";
  const exp = Math.floor(Date.now() / 1000) + parseTtl(values.ttl ?? "7d");
  console.log(mintToken(secret, { room: values.room, role, exp }));
  process.exit(0);
}

const durability = values.durability === "relaxed" ? "relaxed" : "strict";
const port = Number(values.port ?? process.env.PORT ?? 8787);
const publicDir = resolve(fileURLToPath(new URL("../../public", import.meta.url)));

if (!existsSync(join(publicDir, "app.js"))) await import("../../scripts/build-web.ts"); // first run: build the web client

const server = new Server({
  dataDir: resolve(values.data ?? "data"),
  publicDir,
  ...(secret ? { secret } : {}),
  idleMs: Number(values.idle ?? 30) * 1000,
  config: {
    durability,
    store: {
      fsync: !values["no-fsync"],
      keyframeEvery: Number(values["keyframe-every"] ?? 2000),
      commitDelayMs: Number(values["commit-delay"] ?? 0),
    },
  },
  log: values.quiet ? () => undefined : (event, data) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data })),
});

const bound = await server.listen(port, values.host ?? "127.0.0.1");
console.log(`mergeroom listening on http://${values.host ?? "127.0.0.1"}:${bound}  (durability: ${durability}${secret ? ", tokens required" : ""})`);

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${sig}: flushing rooms...`);
    void server.close().then(() => process.exit(0));
  });
}
