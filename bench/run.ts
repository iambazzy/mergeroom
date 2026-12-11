/**
 * Reproducible micro and macro benchmarks. `npm run bench` prints a table; `--json` prints JSON.
 * Numbers depend on the machine, so the README quotes them with the hardware they came from.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Doc } from "../src/core/doc.ts";
import { SyncClient } from "../src/client/sync.ts";
import { Server } from "../src/server/server.ts";

const json = process.argv.includes("--json");
const quick = process.argv.includes("--quick");
const results: Record<string, number | string> = {};
const rows: [string, string, string][] = [];
function report(key: string, label: string, value: number, unit: string, digits = 0): void {
  results[key] = Number(value.toFixed(digits));
  rows.push([label, value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }), unit]);
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- 0. memory (measured first, on a clean heap) ----------------------------------------------
const gcNow = () => { globalThis.gc?.(); globalThis.gc?.(); };
gcNow();
const memBase = process.memoryUsage().heapUsed;
const buildMem = new Doc("m", { patches: false });
{
  const rr = rng(3);
  for (let i = 0; i < 100_000; i++) buildMem.insert(Math.floor(rr() * (buildMem.length + 1)), "z");
}
gcNow();
if (globalThis.gc) report("bytesPerChar", "heap per character (100k random inserts)", (process.memoryUsage().heapUsed - memBase) / 100_000, "bytes");

// ---- 1. the CRDT on its own ------------------------------------------------------------------
{
  const N = quick ? 50_000 : 200_000;
  const d = new Doc("a", { patches: false });
  let t = performance.now();
  for (let i = 0; i < N; i++) d.insert(i, "x");
  report("typeLocal", "local typing, append (chars/s)", N / ((performance.now() - t) / 1000), "chars/s");

  const r = rng(7);
  const e = new Doc("b", { patches: false });
  t = performance.now();
  for (let i = 0; i < N; i++) {
    if (e.length > 0 && r() < 0.2) e.delete(Math.floor(r() * e.length), 1);
    else e.insert(Math.floor(r() * (e.length + 1)), "y");
  }
  report("randomLocal", "local random inserts + 20% deletes", N / ((performance.now() - t) / 1000), "ops/s");

  // Remote merge: replay another replica's operation log into a fresh replica.
  const ops = e.takeUnsent();
  const f = new Doc("c", { patches: false });
  t = performance.now();
  for (let i = 0; i < ops.length; i += 100) f.applyRemote(ops.slice(i, i + 100));
  const secs = (performance.now() - t) / 1000;
  if (f.text !== e.text) throw new Error("replay diverged");
  report("remoteApply", "remote apply, random edits", N / secs, "ops/s");

  const g = buildMem;
  const snap = g.snapshot();
  const wire = JSON.stringify(snap).length;
  t = performance.now();
  const h = new Doc("s", { patches: false });
  h.load(JSON.parse(JSON.stringify(snap)));
  report("snapshotLoad", "parse + load 100k-char snapshot", performance.now() - t, "ms", 1);
  report("snapshotSize", "snapshot size, 100k chars random-built", wire / 1024, "KiB", 0);
}

// ---- 2. durability: group commit with real fsync ---------------------------------------------
async function walRun(durability: "strict" | "relaxed", fsync: boolean, writers: number, perWriter: number) {
  const dir = await mkdtemp(join(tmpdir(), "mr-bench-"));
  const server = new Server({ dataDir: dir, config: { durability, store: { fsync, keyframeEvery: 5000, commitDelayMs: 0 }, opsPerSecond: 1e9 } });
  const port = await server.listen(0);
  const clients: SyncClient[] = [];
  for (let i = 0; i < writers; i++) clients.push(new SyncClient({ url: `ws://127.0.0.1:${port}/ws/bench-${durability}`, name: `w${i}`, color: "#000", flushDelayMs: 0 }));
  await Promise.all(clients.map((c) => c.settled()));
  await sleep(200);
  const t = performance.now();
  await Promise.all(
    clients.map(async (c) => {
      for (let i = 0; i < perWriter; i++) {
        c.insert(c.doc.length, "a");
        if (i % 10 === 9) await sleep(0);
      }
      await c.settled(60_000);
    }),
  );
  const secs = (performance.now() - t) / 1000;
  const fsyncs = server.metrics.counters["wal_fsyncs_total"] ?? NaN;
  for (const c of clients) c.destroy();
  await server.close();
  await rm(dir, { recursive: true, force: true });
  return { opsPerSec: (writers * perWriter) / secs, fsyncs: Number(fsyncs) };
}
{
  const writers = quick ? 8 : 32;
  const per = quick ? 200 : 500;
  const strict = await walRun("strict", true, writers, per);
  report("strictAckOps", `server, strict (fsync before ack), ${writers} writers`, strict.opsPerSec, "ops/s");
  if (Number.isFinite(strict.fsyncs)) report("strictFsyncs", "  fsyncs issued for that run", strict.fsyncs, `for ${writers * per} ops`);
  const relaxed = await walRun("relaxed", false, writers, per);
  report("relaxedOps", `server, relaxed (no fsync), ${writers} writers`, relaxed.opsPerSec, "ops/s");
}

// ---- 3. end-to-end latency: keystroke on A to text on B --------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), "mr-bench-"));
  const server = new Server({ dataDir: dir, config: { durability: "strict", store: { fsync: true, keyframeEvery: 5000, commitDelayMs: 0 } } });
  const port = await server.listen(0);
  const room = "latency";
  const mk = (n: string) => new SyncClient({ url: `ws://127.0.0.1:${port}/ws/${room}`, name: n, color: "#000", flushDelayMs: 0 });
  const a = mk("a");
  const b = mk("b");
  const idle = quick ? 4 : 18;
  const bystanders = Array.from({ length: idle }, (_, i) => mk(`i${i}`));
  await Promise.all([a, b, ...bystanders].map((c) => c.settled()));
  await sleep(300);
  const N = quick ? 150 : 600;
  const samples: number[] = [];
  for (let i = 0; i < N; i++) {
    const want = a.doc.length + 1;
    const t = performance.now();
    const arrived = new Promise<void>((res) => {
      const off = b.on("remote", () => {
        if (b.doc.length >= want) {
          off();
          res();
        }
      });
    });
    a.insert(a.doc.length, "k");
    await arrived;
    samples.push(performance.now() - t);
    await sleep(8);
  }
  report("latP50", `keystroke to remote screen, p50 (${idle + 2} clients, fsync on)`, pct(samples, 50), "ms", 2);
  report("latP99", "keystroke to remote screen, p99", pct(samples, 99), "ms", 2);
  for (const c of [a, b, ...bystanders]) c.destroy();
  await server.close();
  await rm(dir, { recursive: true, force: true });
}

// ---- 4. recovery -----------------------------------------------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), "mr-bench-"));
  const ops = quick ? 20_000 : 100_000;
  let s = new Server({ dataDir: dir, config: { durability: "relaxed", store: { fsync: false, keyframeEvery: 1e9, commitDelayMs: 0 }, opsPerSecond: 1e9 } });
  let port = await s.listen(0);
  const c = new SyncClient({ url: `ws://127.0.0.1:${port}/ws/recover`, name: "r", color: "#000", flushDelayMs: 0 });
  await c.settled();
  const r = rng(11);
  for (let i = 0; i < ops; i++) {
    c.insert(Math.floor(r() * (c.doc.length + 1)), "q");
    if (i % 200 === 199) await c.settled(60_000);
  }
  await c.settled(60_000);
  c.destroy();
  await s.close();
  const t = performance.now();
  s = new Server({ dataDir: dir, config: { durability: "relaxed", store: { fsync: false, keyframeEvery: 1e9, commitDelayMs: 0 } } });
  port = await s.listen(0);
  const res = await fetch(`http://127.0.0.1:${port}/api/rooms/recover/text`);
  const text = await res.text();
  report("recoverMs", `cold start, replay ${ops.toLocaleString("en-US")}-op log until first read`, performance.now() - t, "ms");
  if (text.length !== ops) throw new Error(`recovered ${text.length} chars, expected ${ops}`);
  await s.close();
  await rm(dir, { recursive: true, force: true });
}

if (json) console.log(JSON.stringify({ node: process.version, cpu: cpus()[0]?.model, cores: cpus().length, ...results }, null, 2));
else {
  console.log(`\nmergeroom bench  ·  node ${process.version}  ·  ${cpus()[0]?.model} × ${cpus().length}${quick ? "  ·  quick" : ""}\n`);
  const w = Math.max(...rows.map((r) => r[0].length));
  for (const [l, v, u] of rows) console.log(`${l.padEnd(w)}  ${v.padStart(10)}  ${u}`);
  console.log();
}
process.exit(0);
