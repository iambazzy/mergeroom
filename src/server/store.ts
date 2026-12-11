/**
 * Durable storage for one room: a write-ahead log plus periodic keyframes.
 *
 *   wal.ndjson          append-only, one record per op:  <crc32> {"n":42,"ts":..,"op":{..}}
 *   snap-<n>.json       keyframe: the full document after exactly n ops, and the WAL byte offset
 *
 * - Writes are group-committed: while one fsync is in flight, new records pile up and go out
 *   together on the next one, so throughput rises with load instead of collapsing.
 * - Every record carries a CRC. After a crash the log is read up to the first record that is
 *   torn or corrupt and truncated there, so a power cut loses at most the unacknowledged tail.
 * - Startup loads the newest keyframe and replays only the log after it.
 * - History ("time travel") reuses the same pieces: nearest keyframe, then replay to op n.
 *
 * The log is never truncated, so any past version can be rebuilt.
 */

import { crc32 } from "node:zlib";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Doc } from "../core/doc.ts";
import type { Op, Snapshot } from "../core/types.ts";
import type { Metrics } from "./metrics.ts";

export interface WalRecord {
  n: number;
  ts: number;
  op: Op;
}

export interface KeyframeMeta {
  n: number;
  ts: number;
  /** Byte offset in wal.ndjson just after record n. */
  offset: number;
}

/** A keyframe file is two lines: this metadata as JSON, then the snapshot as JSON. */
async function readMeta(path: string): Promise<KeyframeMeta | null> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(256);
    const { bytesRead } = await fh.read(buf, 0, 256, 0);
    const end = buf.subarray(0, bytesRead).indexOf(10);
    return end < 0 ? null : (JSON.parse(buf.subarray(0, end).toString()) as KeyframeMeta);
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

async function readSnapshot(path: string): Promise<Snapshot> {
  const text = await readFile(path, "utf8");
  return JSON.parse(text.slice(text.indexOf("\n") + 1)) as Snapshot;
}

export interface StoreOptions {
  /** Call fsync after each group commit. Turning it off trades durability for speed. */
  fsync: boolean;
  /** Take a keyframe every this many ops. */
  keyframeEvery: number;
  /** Wait this long before flushing, to batch more records per fsync. */
  commitDelayMs: number;
}

const WAL = "wal.ndjson";
const SNAP = /^snap-(\d+)\.json$/;

export function encodeRecord(rec: WalRecord): string {
  const json = JSON.stringify(rec);
  return `${crc32(json).toString(16).padStart(8, "0")} ${json}\n`;
}

function decodeRecord(line: string): WalRecord | null {
  if (line.length < 11 || line[8] !== " ") return null;
  const json = line.slice(9);
  if (crc32(json).toString(16).padStart(8, "0") !== line.slice(0, 8)) return null;
  try {
    return JSON.parse(json) as WalRecord;
  } catch {
    return null;
  }
}

/** Stream a WAL from a byte offset. Stops at the first invalid record and reports where it was. */
export async function scanWal(
  path: string,
  from: number,
  onRecord: (rec: WalRecord, end: number) => boolean | void,
): Promise<{ validEnd: number; size: number; clean: boolean }> {
  let size = 0;
  try {
    size = (await stat(path)).size;
  } catch {
    return { validEnd: from, size: 0, clean: true };
  }
  if (from >= size) return { validEnd: Math.min(from, size), size, clean: from === size };
  let pos = from;
  let carry = Buffer.alloc(0);
  let stopped = false;
  let bad = false;
  const stream = createReadStream(path, { start: from, highWaterMark: 1 << 20 });
  for await (const chunk of stream) {
    let buf: Buffer = carry.length ? Buffer.concat([carry, chunk as Buffer]) : (chunk as Buffer);
    let nl: number;
    while ((nl = buf.indexOf(10)) >= 0) {
      const rec = decodeRecord(buf.subarray(0, nl).toString("utf8"));
      if (!rec) {
        bad = true;
        break;
      }
      pos += nl + 1;
      buf = buf.subarray(nl + 1);
      if (onRecord(rec, pos) === false) {
        stopped = true;
        break;
      }
    }
    carry = Buffer.from(buf);
    if (bad || stopped) {
      stream.destroy();
      break;
    }
  }
  // A torn final line (no newline) counts as corruption: it was never acknowledged.
  return { validEnd: pos, size, clean: stopped || (!bad && carry.length === 0) };
}

export class RoomStore {
  readonly dir: string;
  /** Number of records in the log (the op index of the newest one). */
  n = 0;
  /** Bytes in the log including records still buffered in memory. */
  offset = 0;
  /** Highest record number that is known to be on disk. */
  synced = 0;
  lastKeyframe = 0;
  /** Set if the log was cut back to remove a torn or corrupt tail during open(). */
  recoveredTail = false;

  private fh!: FileHandle;
  private buf: string[] = [];
  private flushing = false;
  private waiters: { upTo: number; resolve: () => void; reject: (e: Error) => void }[] = [];
  private failed: Error | null = null;
  private keyframes: { n: number; ts: number }[] = [];
  private readonly opts: StoreOptions;
  private readonly metrics: Metrics | undefined;
  private snapQueue: Promise<void> = Promise.resolve();

  private constructor(dir: string, opts: StoreOptions, metrics?: Metrics) {
    this.dir = dir;
    this.opts = opts;
    this.metrics = metrics;
  }

  /** Open (creating if needed), recover, and return the store with the rebuilt document. */
  static async open(
    dir: string,
    opts: StoreOptions,
    replica: string,
    docOpts: { patches: boolean },
    metrics?: Metrics,
    onReplay?: (op: Op) => void,
  ): Promise<{ store: RoomStore; doc: Doc }> {
    await mkdir(dir, { recursive: true });
    const store = new RoomStore(dir, opts, metrics);
    const walPath = join(dir, WAL);
    const walSize = await stat(walPath).then((s) => s.size, () => 0);

    // Newest keyframe that is readable and does not point past the end of the log.
    const names = (await readdir(dir)).filter((f) => SNAP.test(f)).sort();
    const metas: (KeyframeMeta & { name: string })[] = [];
    for (const name of names) {
      const meta = await readMeta(join(dir, name));
      if (meta) {
        metas.push({ ...meta, name });
        store.keyframes.push({ n: meta.n, ts: meta.ts });
      }
    }
    let doc = new Doc(replica, docOpts);
    let start = 0;
    let startN = 0;
    for (const meta of [...metas].reverse()) {
      if (meta.offset > walSize) continue;
      try {
        doc = Doc.fromSnapshot(replica, await readSnapshot(join(dir, meta.name)), docOpts);
        start = meta.offset;
        startN = meta.n;
        break;
      } catch {
        continue;
      }
    }

    let n = startN;
    const res = await scanWal(walPath, start, (rec) => {
      if (rec.n !== n + 1) return false; // gap or reorder: treat as corruption
      doc.applyRemote([rec.op]);
      onReplay?.(rec.op);
      n = rec.n;
    });
    store.fh = await open(walPath, "a+");
    if (res.validEnd < res.size) {
      await store.fh.truncate(res.validEnd);
      store.recoveredTail = true;
    }
    store.n = store.synced = n;
    store.offset = res.validEnd;
    store.lastKeyframe = startN;
    return { store, doc };
  }

  /** Queue a record. Cheap and synchronous; durability is awaited separately with durable(). */
  append(op: Op, ts = Date.now()): number {
    if (this.failed) throw this.failed;
    const line = encodeRecord({ n: this.n + 1, ts, op });
    this.n++;
    this.offset += Buffer.byteLength(line);
    this.buf.push(line);
    if (!this.flushing) {
      this.flushing = true;
      if (this.opts.commitDelayMs > 0) setTimeout(() => void this.flush(), this.opts.commitDelayMs);
      else setImmediate(() => void this.flush());
    }
    return this.n;
  }

  /** Resolves once record `n` (default: everything appended so far) is on disk. */
  durable(n = this.n): Promise<void> {
    if (this.failed) return Promise.reject(this.failed);
    if (n <= this.synced) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ upTo: n, resolve, reject }));
  }

  get dirty(): boolean {
    return this.synced < this.n;
  }

  private async flush(): Promise<void> {
    try {
      while (this.buf.length > 0) {
        const chunk = this.buf.join("");
        const upTo = this.n;
        this.buf = [];
        const t0 = performance.now();
        await this.fh.write(chunk);
        if (this.opts.fsync) {
          await this.fh.sync();
          this.metrics?.inc("wal_fsyncs_total");
        }
        this.metrics?.observe("commit", performance.now() - t0);
        this.metrics?.inc("wal_bytes_total", chunk.length);
        this.synced = upTo;
        const ready = this.waiters.filter((w) => w.upTo <= upTo);
        this.waiters = this.waiters.filter((w) => w.upTo > upTo);
        for (const w of ready) w.resolve();
      }
    } catch (err) {
      this.failed = err instanceof Error ? err : new Error(String(err));
      for (const w of this.waiters) w.reject(this.failed);
      this.waiters = [];
    } finally {
      this.flushing = false;
    }
  }

  /** True when the next keyframe is due. */
  keyframeDue(): boolean {
    return this.n - this.lastKeyframe >= this.opts.keyframeEvery;
  }

  /**
   * Write a keyframe for the document as it is right now (it must match record `this.n`).
   * The file only appears after the log up to that point is durable, and it is renamed into
   * place, so a reader never sees a keyframe that is ahead of the log.
   */
  keyframe(snapshot: Snapshot): Promise<void> {
    const n = this.n;
    const offset = this.offset;
    const ts = Date.now();
    this.lastKeyframe = n;
    this.snapQueue = this.snapQueue.then(async () => {
      await this.durable(n);
      const name = `snap-${String(n).padStart(12, "0")}.json`;
      const tmp = join(this.dir, `${name}.tmp`);
      const meta: KeyframeMeta = { n, ts, offset };
      await writeFile(tmp, `${JSON.stringify(meta)}\n${JSON.stringify(snapshot)}`);
      await rename(tmp, join(this.dir, name));
      this.keyframes.push({ n, ts });
      this.metrics?.inc("keyframes_total");
    });
    return this.snapQueue;
  }

  /** Rebuild the document as it was after exactly `n` ops. */
  async at(n: number, replica = "history"): Promise<{ doc: Doc; n: number; ts: number }> {
    const target = Math.max(0, Math.min(n, this.synced));
    let doc = new Doc(replica, { patches: false });
    let start = 0;
    let have = 0;
    let ts = 0;
    for (const kf of [...this.keyframes].sort((a, b) => b.n - a.n)) {
      if (kf.n > target) continue;
      const path = join(this.dir, `snap-${String(kf.n).padStart(12, "0")}.json`);
      try {
        const meta = await readMeta(path);
        if (!meta) continue;
        doc = Doc.fromSnapshot(replica, await readSnapshot(path), { patches: false });
        start = meta.offset;
        have = meta.n;
        ts = meta.ts;
        break;
      } catch {
        continue;
      }
    }
    if (have < target) {
      await scanWal(join(this.dir, WAL), start, (rec) => {
        if (rec.n <= have) return;
        doc.applyRemote([rec.op]);
        have = rec.n;
        ts = rec.ts;
        if (have >= target) return false;
      });
    }
    return { doc, n: have, ts };
  }

  async close(): Promise<void> {
    await this.durable().catch(() => undefined);
    await this.snapQueue.catch(() => undefined);
    await this.fh.close();
  }
}
